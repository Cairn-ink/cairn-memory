"""Use a recording bridge double. No installed Cairn executable is needed."""
import importlib
import json
import logging
from pathlib import Path
import shutil
import subprocess
import sys

import pytest
from agent import secret_scope
from hermes_cli import config_backend, profiles
from plugins.memory import load_memory_provider

KEY = "agent:test:local:dm:1"
CONTEXT = dict(platform="cli", agent_context="primary", gateway_session_key=KEY)


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr("hermes_constants.account_default_hermes_home", lambda: tmp_path / ".hermes")
    monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", lambda *, all_profiles: [])
    home = tmp_path / "home"
    shutil.copytree(Path(__file__).parents[1] / "cairn", home / "plugins" / "cairn")
    monkeypatch.setenv("HERMES_HOME", str(home))
    (home / "config.yaml").write_text("memory: {provider: cairn}")
    provider = load_memory_provider("cairn")
    module = importlib.import_module(provider.__class__.__module__)
    provider.save_config({"node_path": sys.executable, "executable_path": __file__}, home)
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


def test_local_dashboard_public_url(initialized, monkeypatch, capsys, caplog):
    monkeypatch.setenv("HERMES_DASHBOARD_PUBLIC_URL", "https://dashboard-canary.invalid")
    denied(initialized)
    home, provider, _, _ = initialized
    assert provider.post_setup(home, {}) is None
    captured = capsys.readouterr()
    assert "HERMES_DASHBOARD_PUBLIC_URL" in captured.out
    assert "dashboard-canary.invalid" not in captured.out + captured.err + caplog.text + repr(caplog.records)


@pytest.mark.parametrize("where", ["file", "second", "scope", "process"])
@pytest.mark.parametrize("values", [
    {"RAFT_PROFILE": "test"}, {"TELEGRAM_BOT_TOKEN": "test", "TELEGRAM_ALLOWED_USERS": "other"},
    {"GATEWAY_ALLOW_ALL_USERS": "yes"}, {"HERMES_ENABLE_PROJECT_PLUGINS": "0"}, {"HERMES_CONFIG_BACKEND": "remote"}, {"A2A_PORT": "9900"},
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
    if where in ("file", "scope") or (where == "process" and ("RAFT_PROFILE" in values or "TELEGRAM_BOT_TOKEN" in values)):
        assert tool(provider, caller_gsk=KEY)["value"] == "private"
        provider.initialize("one", hermes_home=home, **CONTEXT)
        assert tool(provider, caller_gsk=KEY)["value"] == "private"
        return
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
    for directory in (False, True):
        if directory:
            path.unlink()
            path.mkdir()
        if file in (".env", "webhook_subscriptions.json"):
            assert tool(initialized[1], caller_gsk=KEY)["value"] == "private"
        else:
            denied(initialized)


def test_discovery_refuses(local, monkeypatch):
    _, provider, calls, _ = local

    def broken(path):
        raise OSError

    monkeypatch.setattr(config_backend, "read_config_doc", broken)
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
        monkeypatch.setenv("WEBHOOK_ENABLED", "1")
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
    monkeypatch.setenv("WEBHOOK_ENABLED", "1")
    original = {p: (home / p).read_bytes() for p in ("cairn.json", "config.yaml", ".env")}
    prompts = []
    monkeypatch.setattr("builtins.input", lambda prompt: prompts.append(prompt) or "me")
    monkeypatch.setattr("getpass.getpass", lambda *_: pytest.fail("asked for secret"))
    provider.post_setup(home, {})
    assert prompts == []
    assert {p: (home / p).read_bytes() for p in original} == original
    output = capsys.readouterr().out
    assert "stranger" not in output and "Nothing saved." in output
    assert not calls

    monkeypatch.delenv("WEBHOOK_ENABLED")
    path.write_text("")
    answers = iter(["local", "", "", "", "", ""])
    monkeypatch.setattr("builtins.input", lambda *_: next(answers))
    monkeypatch.setattr("getpass.getpass", lambda *_: "")
    provider.post_setup(home, {})
    assert json.loads((home / "cairn.json").read_text())["node_path"] == sys.executable
    assert not calls


def test_local_recovery(initialized, monkeypatch):
    home, provider, calls, _ = initialized
    monkeypatch.setenv("WEBHOOK_ENABLED", "1")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me,other")
    with pytest.raises(ValueError, match="^cairn_agent_not_private$"):
        provider.initialize("one", hermes_home=home, **CONTEXT)
    denied(initialized)
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me")
    denied(initialized)
    monkeypatch.delenv("WEBHOOK_ENABLED")
    provider.initialize("one", hermes_home=home, **CONTEXT)
    assert tool(provider, caller_gsk=KEY)["value"] == "private"
    assert calls == ["started"]


def test_local_grants(initialized, monkeypatch):
    home, provider, calls, _ = initialized
    privacy = importlib.import_module(provider.__class__.__module__).privacy
    for key in privacy.FLAGS | privacy.ACCESS:
        with monkeypatch.context() as patch:
            patch.setenv(key, "1")
            denied(initialized)
    for document in ({"webapp": {"enabled": True}}, {"gateway": {"profile_routes": ["route"]}},
                     {"bot_peers": {"peer": {}}}, {"gateway": {"relay_url": "relay"}},
                     {"platforms": {"unknown": {}}}, {"platforms": {"telegram": {"extra": {"allow_from": "*"}}}},
                     *({"platforms": {p: {"enabled": True}}} for p in privacy.ENTRANCES)):
        (home / "config.yaml").write_text(json.dumps(document))
        denied(initialized)
    (home / "config.yaml").write_text("platforms: {telegram: {extra: {allow_from: [ME]}}}")
    denied(initialized)


def test_local_tui_rewind(initialized):
    _, provider, _, _ = initialized
    provider.on_session_switch(KEY, parent_session_id="", reset=False, rewound=True)
    denied(initialized, "cairn_not_initialized")


@pytest.mark.parametrize("relative,content", [
    (".env", "HERMES_CONFIG_BACKEND=CANARY"),
    ("config.yaml", "gateway: {unknown: {token: CANARY}}"),
    (".env", "FEISHU_APP_ID=CANARY"),
    ("config.yaml", "plugins: {enabled: [CANARY]}"),
    ("pairing/telegram-approved.json", '{"CANARY":{}}'),
    (".env", "API_SERVER_KEY=CANARY"),
    ("gateway_state.json", '{"platforms":{"telegram":{"message":"CANARY"}}}'),
])
def test_other_home_blocks_bridge(initialized, relative, content, capsys, caplog):
    home, provider, calls, _ = initialized
    target = home / "profiles" / "secondary" / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    secret = "synthetic-local-canary"
    target.write_text(content.replace("CANARY", secret))
    denied(initialized)
    with pytest.raises(ValueError, match="^cairn_agent_not_private$") as error:
        provider.initialize("one", hermes_home=home, **CONTEXT)
    captured = capsys.readouterr()
    assert secret not in str(error.value) + captured.out + captured.err + caplog.text
    assert not calls


def test_local_installation_check_count(initialized, monkeypatch):
    _, provider, calls, bridge = initialized
    privacy = importlib.import_module(provider.__class__.__module__).privacy
    check = privacy.check
    communicate = bridge.communicate

    def count(path):
        calls.append("check")
        return check(path)

    def send(*args, **kwargs):
        calls.append("send")
        return communicate(*args, **kwargs)

    monkeypatch.setattr(privacy, "check", count)
    monkeypatch.setattr(bridge, "communicate", send)
    assert tool(provider, caller_gsk=KEY)["value"] == "private"
    assert calls == ["check", "check", "started", "check", "send", "check"]
    calls.clear()
    assert provider.prefetch("note", session_id="one") == ""
    assert not calls


@pytest.mark.parametrize("after_start", [False, True])
def test_local_platform_before_send(initialized, monkeypatch, after_start):
    home, provider, calls, bridge = initialized
    privacy = importlib.import_module(provider.__class__.__module__).privacy
    target, name = (bridge, "__init__") if after_start else (privacy, "consume")
    original = getattr(target, name)

    def change(*args, **kwargs):
        result = original(*args, **kwargs)
        monkeypatch.setenv("WEBHOOK_ENABLED", "1")
        return result

    monkeypatch.setattr(target, name, change)
    monkeypatch.setattr(bridge, "communicate", lambda *a, **kw: pytest.fail("sent request"))
    assert tool(provider, caller_gsk=KEY) == {"ok": False, "error": {"code": "cairn_agent_not_private", "retryable": False}}
    assert calls == (["started"] if after_start else [])
    assert provider._process is None


@pytest.fixture(autouse=True)
def debug_logs(caplog):
    caplog.set_level(logging.DEBUG)


def test_live_dashboard_blocks_bridge(initialized, monkeypatch, capsys, caplog):
    import psutil
    from types import SimpleNamespace
    from hermes_cli import version_info
    from gateway import host_rendezvous as hr

    home, provider, calls, _ = initialized
    monkeypatch.setattr(version_info, "get_version_info", lambda: SimpleNamespace(base_version="1.0.0"))
    monkeypatch.setattr(psutil, "Process", lambda pid: object())
    record = hr.HostRecord(
        role="serve", pid=876321, create_time=1734590123.5, host="local-marker.invalid",
        port=53179, protocol_version=1, token_fingerprint="abcd5678abcd5678",
        profiles=("profile-marker",), updated_at="2025-07-08T01:23:45Z", home="/local-marker",
    )
    hr.record_path(record.role).write_text(json.dumps(record.to_json()))
    denied(initialized)
    assert provider.post_setup(home, {}) is None
    assert calls == []
    captured = capsys.readouterr()
    assert "dashboard (running)" in captured.out
    observed = captured.out + captured.err + caplog.text + repr([vars(r) for r in caplog.records])
    for marker in (record.pid, record.create_time, record.host, record.port, record.token_fingerprint,
                   *record.profiles, record.updated_at, record.home):
        assert str(marker) not in observed
