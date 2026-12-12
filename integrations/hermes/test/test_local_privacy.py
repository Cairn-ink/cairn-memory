"""Use a recording bridge double. No installed Cairn executable is needed."""
import importlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

import pytest
from agent import secret_scope
from hermes_cli import config, profiles
from plugins.memory import load_memory_provider

KEY = "agent:test:local:dm:1"
CONTEXT = dict(platform="cli", agent_context="primary", gateway_session_key=KEY)


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    home = tmp_path / "home"
    shutil.copytree(Path(__file__).parents[1] / "cairn", home / "plugins" / "cairn")
    monkeypatch.setenv("HERMES_HOME", str(home))
    (home / "config.yaml").write_text("memory: {provider: cairn}")
    provider = load_memory_provider("cairn")
    module = importlib.import_module(provider.__class__.__module__)
    provider.save_config({"node_path": sys.executable, "executable_path": __file__,
                          "owner_ids": {"telegram": ["me"]}}, home)
    calls = []

    class Bridge:
        returncode = 0

        def __init__(self, *args, **kwargs):
            calls.append("started")

        def communicate(self, data, timeout):
            if json.loads(data)["operation"] == "list":
                return json.dumps([{"name": n, "inputSchema": {}} for n in module.TOOLS]).encode(), b""
            return b'{"ok":true,"value":"private"}', b""

        def poll(self):
            return 0

    monkeypatch.setattr(subprocess, "Popen", Bridge)
    yield home, provider, calls, Bridge
    provider.shutdown()


@pytest.fixture
def initialized(local):
    home, provider, calls, _ = local
    assert provider.get_tool_schemas()
    assert calls == ["started"]
    calls.clear()
    provider.initialize("one", hermes_home=home, **CONTEXT)
    return local


def tool(provider, **kwargs):
    return json.loads(provider.handle_tool_call("cairn_inspect_memory", {}, **kwargs))


def denied(local, code="cairn_agent_not_private"):
    _, provider, calls, _ = local
    assert tool(provider, caller_gsk=KEY) == {"ok": False, "error": {"code": code, "retryable": False}}
    assert provider.prefetch("note", session_id="one") == ""
    assert calls == []


@pytest.mark.parametrize("where", ["file", "second", "scope", "process"])
@pytest.mark.parametrize("values", [
    {"RAFT_PROFILE": "test"}, {"TELEGRAM_BOT_TOKEN": "test", "TELEGRAM_ALLOWED_USERS": "other"},
    {"GATEWAY_ALLOW_ALL_USERS": "yes"}, {"DISCORD_ALLOW_BOTS": "yes"}, {"A2A_PORT": "9900"},
])
def test_local_sources(initialized, monkeypatch, where, values):
    home, provider, calls, _ = initialized
    if where == "process":
        for k, v in values.items():
            monkeypatch.setenv(k, v)
    elif where == "scope":
        monkeypatch.setattr(secret_scope, "current_secret_scope", lambda: values)
    else:
        target = home
        if where == "second":
            target = home / "profiles" / "another"
            target.mkdir(parents=True)
            monkeypatch.setattr(profiles, "profiles_to_serve", lambda *a, **kw: [("another", target)])
        (target / ".env").write_text("".join(f"{k}={v}\n" for k, v in values.items()))
    denied(initialized)
    with pytest.raises(ValueError, match="cairn_agent_not_private"):
        provider.initialize("one", hermes_home=home, **CONTEXT)
    denied(initialized)


@pytest.mark.parametrize("file,value", [
    ("config.yaml", "gateway: {allow_all_users: true}"), ("config.yaml", "["),
    ("pairing/telegram-approved.json", '{"other":{}}'), ("platforms/pairing/telegram-approved.json", "[]"),
    ("webhook_subscriptions.json", "[1]"), (".env", "bad='"),
])
def test_local_files(initialized, file, value):
    home, _, _, _ = initialized
    path = home / file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(value)
    denied(initialized)
    path.unlink()
    path.mkdir()
    denied(initialized)


def test_discovery_refuses(local, monkeypatch):
    _, provider, calls, _ = local

    def broken():
        raise OSError

    monkeypatch.setattr(config, "load_config_readonly", broken)
    with pytest.raises(ValueError, match="cairn_agent_not_private"):
        provider.get_tool_schemas()
    assert calls == []


@pytest.mark.parametrize("change", [{"platform": "telegram"}, {"agent_context": "cron"},
    {"gateway_session_key": ""}, {"gateway_session_key": "agent:test:telegram:dm:1"}])
def test_local_context(initialized, change):
    home, provider, _, _ = initialized
    with pytest.raises(ValueError, match="^cairn_unsupported_context$"):
        provider.initialize("one", hermes_home=home, **{**CONTEXT, **change})
    denied(initialized, "cairn_not_initialized")


@pytest.mark.parametrize("switch", [{}, {"reason": "reset"}, {"reason": "rewound"},
    {"reason": "compression"}, {"reason": "compression", "parent_session_id": "other"}])
def test_local_switch(initialized, switch):
    home, provider, calls, _ = initialized
    provider.on_session_switch("two", **switch)
    denied(initialized, "cairn_not_initialized")
    provider.initialize("one", hermes_home=home, **CONTEXT)
    provider.on_session_switch("two", reason="compression", parent_session_id="one")
    assert tool(provider, caller_gsk=KEY)["value"] == "private"
    assert calls == ["started"]


def test_local_caller_and_permit(initialized):
    home, provider, calls, _ = initialized
    for kwargs in ({}, {"caller_gsk": "other"}, {"platform": "telegram", "caller_gsk": KEY}):
        assert tool(provider, **kwargs) == {"ok": False, "error": {"code": "cairn_unsupported_context", "retryable": False}}
    for permit in (None, object()):
        with pytest.raises(ValueError, match="cairn_agent_not_private"):
            provider._request("call", home / "unused", "me", permit=permit)
    assert calls == []


def test_local_after_response(initialized, monkeypatch):
    home, provider, calls, bridge = initialized
    original = bridge.communicate

    def change(*args, **kwargs):
        answer = original(*args, **kwargs)
        (home / ".env").write_text("DISCORD_ALLOWED_ROLES=other")
        return answer

    monkeypatch.setattr(bridge, "communicate", change)
    assert tool(provider, caller_gsk=KEY) == {"ok": False, "error": {"code": "cairn_agent_not_private", "retryable": False}}
    assert calls == ["started"]


def test_local_setup(local, monkeypatch, capsys):
    from types import SimpleNamespace
    from hermes_cli import version_info

    home, provider, calls, _ = local
    monkeypatch.setattr(version_info, "get_version_info", lambda: SimpleNamespace(base_version="1.0.0"))
    path = home / ".env"
    path.write_text("TELEGRAM_BOT_TOKEN=test\nTELEGRAM_ALLOWED_USERS=stranger\n")
    original = {p: (home / p).read_bytes() for p in ("cairn.json", "config.yaml", ".env")}
    prompts = []
    monkeypatch.setattr("builtins.input", lambda prompt: prompts.append(prompt) or "me")
    monkeypatch.setattr("getpass.getpass", lambda *_: pytest.fail("asked for secret"))
    provider.post_setup(home, {})
    assert prompts == ["Your own telegram account ID (comma-separated if several): "]
    assert {p: (home / p).read_bytes() for p in original} == original
    output = capsys.readouterr().out
    assert "stranger" not in output and "Nothing saved." in output
    assert not calls

    path.write_text("TELEGRAM_BOT_TOKEN=test\nTELEGRAM_ALLOWED_USERS=me\n")
    answers = iter(["Me,123", "local", "", "", "", "", ""])
    monkeypatch.setattr("builtins.input", lambda *_: next(answers))
    monkeypatch.setattr("getpass.getpass", lambda *_: "")
    provider.post_setup(home, {})
    assert json.loads((home / "cairn.json").read_text())["owner_ids"] == {"telegram": ["Me", "123"]}
    assert not calls


def test_local_h2_recovery(initialized, monkeypatch):
    home, provider, calls, _ = initialized
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "test")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me,other")
    with pytest.raises(ValueError, match="^cairn_agent_not_private$"):
        provider.initialize("one", hermes_home=home, **CONTEXT)
    denied(initialized)
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me")
    denied(initialized)
    provider.initialize("one", hermes_home=home, **CONTEXT)
    assert tool(provider, caller_gsk=KEY)["value"] == "private"
    assert calls == ["started"]


def test_local_grants(initialized, monkeypatch):
    home, provider, calls, _ = initialized
    privacy = importlib.import_module(provider.__class__.__module__).privacy
    for keys in (privacy.OTHER | privacy.ENTRANCES).values():
        for key in keys:
            with monkeypatch.context() as patch:
                patch.setenv(key, "test")
                denied(initialized)
    for key in (*privacy.GROUP, *(p.upper() + "_ALLOW_ALL_USERS" for p in privacy.ALLOW_ALL),
                "DISCORD_ALLOW_BOTS", "SLACK_ALLOW_BOTS", "MATTERMOST_ALLOW_BOTS", "TELEGRAM_ALLOW_BOTS",
                "WHATSAPP_DM_POLICY", "WHATSAPP_GROUP_POLICY", "WHATSAPP_CLOUD_DM_POLICY", "WHATSAPP_CLOUD_GROUP_POLICY"):
        with monkeypatch.context() as patch:
            patch.setenv(key, "open")
            denied(initialized)
    for document in ({"webapp": {"enabled": True}}, {"gateway": {"profile_routes": ["route"]}},
                     {"bot_peers": {"peer": {}}}, {"gateway": {"relay_url": "relay"}},
                     {"platforms": {"unknown": {}}}, {"platforms": {"telegram": {"extra": {"allow_from": "*"}}}},
                     *({"platforms": {p: {"enabled": True}}} for p in privacy.ENTRANCES)):
        (home / "config.yaml").write_text(json.dumps(document))
        denied(initialized)
    (home / "config.yaml").write_text("platforms: {telegram: {extra: {allow_from: [ME]}}}")
    assert tool(provider, caller_gsk=KEY)["value"] == "private"
    assert calls == ["started"]
