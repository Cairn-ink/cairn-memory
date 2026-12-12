"""Installation checks through the real provider and the loopback Cairn harness."""
import ast
import importlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from agent import secret_scope
from hermes_cli import config, profiles, version_info

KEY = "agent:test:local:dm:1"
CONTEXT = dict(platform="cli", agent_context="primary", gateway_session_key=KEY)
PRIVATE = "cairn_agent_not_private"
UNSUPPORTED = "cairn_unsupported_context"
INERT = "cairn_not_initialized"


def call(provider, **kwargs):
    return json.loads(provider.handle_tool_call("cairn_recall_memory", {"query": "note"}, **kwargs))


def denied(provider, cloud, code=PRIVATE, session="conversation"):
    assert call(provider, caller_gsk=KEY) == {"ok": False, "error": {"code": code, "retryable": False}}
    assert provider.prefetch("note", session_id=session) == ""
    assert not cloud.requests


@pytest.fixture
def ready(install):
    home, provider, _, hosted = install(initialize=False)
    owners = {p: [" Me ", "123"] for p in hosted.privacy.KNOWN}
    provider.save_config({**json.loads((home / "cairn.json").read_text()), "owner_ids": owners}, home)
    provider.initialize("conversation", hermes_home=home, **CONTEXT)
    return home, provider, hosted.privacy


def second(home, monkeypatch):
    path = home / "profiles" / "parked"
    path.mkdir(parents=True)

    def all_profiles(multiplex, **flags):
        assert multiplex and flags == dict(include_standalone=True, include_parked=True, include_run_elsewhere=True)
        return [("default", home), ("parked", path)]

    monkeypatch.setattr(profiles, "profiles_to_serve", all_profiles)
    return path


def source(home, monkeypatch, where, values):
    if where == "process":
        for k, v in values.items():
            monkeypatch.setenv(k, v)
    elif where == "scope":
        monkeypatch.setattr(secret_scope, "current_secret_scope", lambda: values)
    else:
        if where == "second":
            home = second(home, monkeypatch)
        with (home / ".env").open("a") as stream:
            for k, v in values.items():
                stream.write(f"{k}={v}\n")


@pytest.mark.parametrize("where", ["file", "second", "process", "scope"])
@pytest.mark.parametrize("rule,values", [
    ("H1", {"IRC_SERVER": "server"}),
    ("H2", {"TELEGRAM_BOT_TOKEN": "test", "TELEGRAM_ALLOWED_USERS": "me,other"}),
    ("H3", {"GATEWAY_ALLOW_ALL_USERS": "unknown"}),
    ("H4", {"DISCORD_ALLOWED_ROLES": "role"}),
    ("H6", {"WEBHOOK_ENABLED": "1"}),
])
def test_sources(ready, cloud, monkeypatch, where, rule, values):
    home, provider, privacy = ready
    source(home, monkeypatch, where, values)
    assert rule in privacy.check(home, provider._hosted._config).failed
    denied(provider, cloud)


def test_owner_union(ready, cloud, monkeypatch):
    home, provider, _ = ready
    source(home, monkeypatch, "process", {"TELEGRAM_BOT_TOKEN": "test", "GATEWAY_ALLOWED_USERS": "me"})
    source(home, monkeypatch, "scope", {"TELEGRAM_ALLOWED_USERS": '["ME", 123]'})
    (home / "config.yaml").write_text("platforms: {telegram: {extra: {allow_from: [Me, 123]}}}")
    assert call(provider, caller_gsk=KEY)["ok"]
    cloud.requests.clear()
    monkeypatch.setenv("GATEWAY_ALLOWED_USERS", "me,other")
    denied(provider, cloud)


def test_platform_matrix(ready, cloud, monkeypatch):
    home, provider, privacy = ready
    for platform, keys in privacy.KNOWN.items():
        for key in keys:
            with monkeypatch.context() as patch:
                patch.setenv(key, "1")
                denied(provider, cloud)
                patch.setenv(platform.upper() + "_ALLOWED_USERS", "ME, 123")
                assert call(provider, caller_gsk=KEY)["ok"]
                cloud.requests.clear()
                patch.setenv(platform.upper() + "_ALLOWED_USERS", "*")
                denied(provider, cloud)
    for keys in (privacy.OTHER | privacy.ENTRANCES).values():
        for key in keys:
            with monkeypatch.context() as patch:
                patch.setenv(key, "1")
                denied(provider, cloud)
    for key in (*privacy.GROUP, *(p.upper() + "_ALLOW_ALL_USERS" for p in privacy.ALLOW_ALL),
                "TELEGRAM_ALLOW_BOTS", "SLACK_ALLOW_BOTS", "DISCORD_ALLOW_BOTS", "MATTERMOST_ALLOW_BOTS"):
        with monkeypatch.context() as patch:
            patch.setenv(key, "unexpected")
            denied(provider, cloud)


@pytest.mark.parametrize("platform", ["WHATSAPP", "WHATSAPP_CLOUD"])
@pytest.mark.parametrize("setting", ["DM_POLICY", "GROUP_POLICY", "ALLOW_FROM"])
def test_whatsapp(ready, monkeypatch, cloud, platform, setting):
    home, provider, _ = ready
    (home / "config.yaml").write_text(f"platforms: {{{platform.lower()}: {{extra: {{allowed_users: [me]}}}}}}")
    for value in (["me"] if setting == "ALLOW_FROM" else ["pairing", "allowlist", "disabled"]):
        monkeypatch.setenv(platform + "_" + setting, value)
        assert call(provider, caller_gsk=KEY)["ok"]
        cloud.requests.clear()
    for value in ("open", "unexpected"):
        monkeypatch.setenv(platform + "_" + setting, value)
        denied(provider, cloud)


@pytest.mark.parametrize("where", ["raw", "effective", "second"])
@pytest.mark.parametrize("data", [
    {"platforms": {"other": {}}}, {"platforms": {"telegram": {"enabled": "false"}}},
    {"platforms": {"telegram": {"extra": {"allow_from": ["me", "other"]}}}},
    {"gateway": {"platforms": {"discord": {"allowed_roles": ["role"]}}}},
    {"gateway": {"telegram": {"enabled": True, "allowed_users": "*"}}},
    {"allow_all_users": True}, {"gateway": {"allow_all_users": "maybe"}},
    {"gateway": {"relay_url": "relay"}}, {"gateway": {"profile_routes": [{}]}},
    {"bot_peers": {"peer": {}}}, {"webapp": {"enabled": True}},
    *({"platforms": {p: {}}} for p in ("api_server", "webhook", "msgraph_webhook", "relay", "a2a")),
    *({"platforms": {"whatsapp": {"extra": {"allowed_users": "me", k: "open"}}}}
      for k in ("dm_policy", "group_policy", "allow_from", "allowFrom", "group_allow_from", "groupAllowFrom",
                "group_allowed_chats", "allow_bots", "groups", "group_allow_admin_from")),
    {"platforms": []}, {"platforms": {"telegram": None}}, {"gateway": "bad"},
    {"platforms": {"telegram": {"extra": {"allowed_users": ["me", {}]}}}},
    {"platforms": {"telegram": {"extra": {"allowed_users": "${OWNER}"}}}},
])
def test_config_sources(ready, cloud, monkeypatch, where, data):
    home, provider, _ = ready
    if where == "effective":
        monkeypatch.setattr(config, "load_config_readonly", lambda: data)
    else:
        target = second(home, monkeypatch) if where == "second" else home
        (target / "config.yaml").write_text(json.dumps(data))
    denied(provider, cloud)


@pytest.mark.parametrize("where", ["", "platforms"])
@pytest.mark.parametrize("other", [False, True])
def test_pairing(ready, cloud, monkeypatch, where, other):
    home, provider, _ = ready
    directory = (second(home, monkeypatch) if other else home) / where / "pairing"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "telegram-pending.json").write_text("invalid")
    path = directory / "telegram-approved.json"
    path.write_text('{" ME ": {}}')
    assert call(provider, caller_gsk=KEY)["ok"]
    cloud.requests.clear()
    for value in ('{"other": {}}', '[]', '{'):
        path.write_text(value)
        denied(provider, cloud)
    path.unlink()
    (directory / "unknown-approved.json").write_text('{"me": {}}')
    denied(provider, cloud)


@pytest.mark.parametrize("name,bad", [
    ("config.yaml", "["), ("config.yaml", "[]"), (".env", "BAD='unclosed"),
    ("webhook_subscriptions.json", '{"hook":{}}'), ("webhook_subscriptions.json", "{"),
    ("gateway.json", '{"platforms":{"irc":{}}}'), ("auth.json", '{"credential_pool":{"photon_project":[{}]}}'),
])
def test_bad_files(ready, cloud, monkeypatch, name, bad):
    home, provider, _ = ready
    path = second(home, monkeypatch) / name
    path.write_text(bad)
    denied(provider, cloud)
    path.unlink()
    path.mkdir()
    denied(provider, cloud)


@pytest.mark.parametrize("module,reader", [(profiles, "profiles_to_serve"), (config, "read_user_config_raw"),
    (config, "load_config_readonly"), (secret_scope, "load_env_file"), (secret_scope, "current_secret_scope")])
def test_read_errors(ready, cloud, monkeypatch, module, reader):
    _, provider, _ = ready

    def broken(*args, **kwargs):
        raise PermissionError

    monkeypatch.setattr(module, reader, broken)
    denied(provider, cloud)
    monkeypatch.delattr(module, reader)
    denied(provider, cloud)


def test_failed_config(ready, cloud, monkeypatch):
    _, provider, _ = ready
    monkeypatch.setattr(config, "load_config_readonly", lambda: config.FailedConfigRead(error=ValueError()))
    denied(provider, cloud)


@pytest.mark.parametrize("bad", [None, [], "me", {"": ["me"]}, {"telegram": []}, {"telegram": "me"},
                                 {"telegram": [1]}, {"telegram": ["  "]}, {"telegram": [None]}])
def test_owner_shape(ready, cloud, bad):
    home, provider, _ = ready
    module = importlib.import_module(provider.__class__.__module__)
    for values in (provider._hosted._config, {"node_path": sys.executable, "executable_path": __file__}):
        with pytest.raises(ValueError, match="cairn_invalid_configuration"):
            module.validate_config({**values, "owner_ids": bad})
    (home / "cairn.json").write_text(json.dumps({"owner_ids": bad}))
    denied(provider, cloud)


@pytest.mark.parametrize("key", ["", None, 1, "agent:ns:local", "other:ns:local:dm", "agent:ns:telegram:dm"])
def test_invalid_key(ready, cloud, key):
    home, provider, _ = ready
    with pytest.raises(ValueError, match="^cairn_unsupported_context$"):
        provider.initialize("conversation", hermes_home=home, **{**CONTEXT, "gateway_session_key": key})
    denied(provider, cloud, INERT)


def test_caller(ready, cloud, monkeypatch):
    _, provider, _ = ready
    for kwargs in ({}, {"caller_gsk": "wrong"}, {"caller_gsk": KEY, "platform": "telegram"},
                   {"caller_gsk": KEY, "agent_context": "cron"}):
        assert call(provider, **kwargs) == {"ok": False, "error": {"code": UNSUPPORTED, "retryable": False}}
    assert provider.prefetch("note", session_id="different") == ""
    assert not cloud.requests
    monkeypatch.setattr(provider._hosted, "_gsk", "")
    denied(provider, cloud, UNSUPPORTED)


@pytest.mark.parametrize("kwargs", [{}, {"reason": "rewound"}, {"reason": "reset", "parent_session_id": "conversation"},
    {"reason": "compression"}, {"reason": "compression", "parent_session_id": "wrong"}])
def test_switch(ready, cloud, kwargs):
    home, provider, _ = ready
    provider.on_session_switch("next", **kwargs)
    denied(provider, cloud, INERT, "next")
    provider.initialize("conversation", hermes_home=home, **CONTEXT)
    provider.on_session_switch("next", reason="compression", parent_session_id="conversation")
    assert call(provider, caller_gsk=KEY)["ok"]
    assert provider.prefetch("note", session_id="next")


def test_initial_refusal(install, cloud, monkeypatch):
    home, provider, _, _ = install(initialize=False)
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "test")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me")
    with pytest.raises(ValueError, match="^cairn_agent_not_private$"):
        provider.initialize("conversation", hermes_home=home, **CONTEXT)
    denied(provider, cloud)
    with pytest.raises(ValueError, match="^cairn_unsupported_context$"):
        provider.initialize("conversation", hermes_home=home, **{**CONTEXT, "gateway_session_key": ""})
    denied(provider, cloud, INERT)


def test_hosted_h2_recovery(ready, cloud, monkeypatch):
    home, provider, _ = ready
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "test")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me,other")
    with pytest.raises(ValueError, match="^cairn_agent_not_private$"):
        provider.initialize("conversation", hermes_home=home, **CONTEXT)
    denied(provider, cloud)
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me")
    denied(provider, cloud)
    provider.initialize("conversation", hermes_home=home, **CONTEXT)
    assert call(provider, caller_gsk=KEY)["ok"]
    assert cloud.requests


def test_late_refusal(ready, cloud, monkeypatch):
    _, provider, _ = ready
    client = provider._hosted._client
    send = client.request

    def change(*args, **kwargs):
        response = send(*args, **kwargs)
        monkeypatch.setenv("GATEWAY_ALLOW_ALL_USERS", "yes")
        return response

    monkeypatch.setattr(client, "request", change)
    assert call(provider, caller_gsk=KEY) == {"ok": False, "error": {"code": PRIVATE, "retryable": False}}
    assert len(cloud.requests) == 1


def test_permits(ready, cloud, monkeypatch):
    _, provider, _ = ready
    client = provider._hosted._client
    send = client.request
    used = []

    def capture(*args, **kwargs):
        used.append(kwargs["permit"])
        return send(*args, **kwargs)

    monkeypatch.setattr(client, "request", capture)
    assert call(provider, caller_gsk=KEY)["ok"]
    cloud.requests.clear()
    for kwargs in ({}, {"permit": object()}, {"permit": used[0]}):
        with pytest.raises(ValueError):
            send("GET", cloud.endpoint, budget=1, **kwargs)
        assert not cloud.requests


@pytest.mark.parametrize("old", [True, False])
def test_setup_refusal(install, cloud, monkeypatch, capsys, old):
    home, provider, _, hosted = install()
    originals = {p: (home / p).read_bytes() for p in ("config.yaml", ".env", "cairn.json")}
    if old:
        monkeypatch.setattr(version_info, "get_version_info", lambda: SimpleNamespace(base_version="0.99.0"))
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "test")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "stranger")
    prompts = []
    monkeypatch.setattr("builtins.input", lambda prompt: prompts.append(prompt) or "me")
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: pytest.fail("token asked"))
    capsys.readouterr()
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert prompts == ([] if old else ["Your own telegram account ID (comma-separated if several): "])
    if old:
        assert output.strip() == "Cairn needs Hermes 1.0.0 or later. Nothing saved."
    else:
        assert output.startswith("Cairn was not set up:") and output.endswith("Nothing saved.\n")
        assert "- H2:" in output and "TELEGRAM_ALLOWED_USERS" in output and "default" in output
    assert "stranger" not in output and not cloud.requests
    assert {p: (home / p).read_bytes() for p in originals} == originals


@pytest.mark.parametrize("answer, expected", [("me", ["me"]), ("me, 123", ["me", "123"])])
def test_setup_success(install, cloud, monkeypatch, capsys, answer, expected):
    home, provider, _, hosted = install(configured=False)
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "test")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me")
    answers = iter([answer, "hosted", cloud.endpoint])
    monkeypatch.setattr("builtins.input", lambda prompt: next(answers))
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: "synthetic-memory-token")
    provider.post_setup(home, {})
    assert json.loads((home / "cairn.json").read_text())["owner_ids"] == {"telegram": expected}
    assert capsys.readouterr().out.endswith("Cairn turns itself off while anyone but you can reach this agent.\n")


def test_call_gate_before_dispatch(ready, cloud, monkeypatch):
    _, provider, _ = ready
    monkeypatch.setenv("GATEWAY_ALLOW_ALL_USERS", "true")
    dispatched = []
    monkeypatch.setattr(provider._hosted, "_tool", lambda *args: dispatched.append(True))
    denied(provider, cloud)
    assert not dispatched


@pytest.mark.parametrize("value", ["0", " False ", "NO", "oFF", "true", "1", "yes", "unknown"])
@pytest.mark.parametrize("source_name", ["API_SERVER_ENABLED", "WEBHOOK_ENABLED", "MSGRAPH_WEBHOOK_ENABLED",
                                         "api_server", "webhook", "msgraph_webhook", "relay", "a2a", "webapp"])
def test_h6_flags(ready, cloud, value, source_name):
    home, provider, _ = ready
    if source_name.isupper():
        (home / ".env").write_text(f'{source_name}="{value}"')
    else:
        block = {source_name: {"enabled": value}}
        document = block if source_name == "webapp" else {"platforms": block}
        (home / "config.yaml").write_text(json.dumps(document))
    if value in ("true", "1", "yes", "unknown"):
        denied(provider, cloud)
    else:
        assert call(provider, caller_gsk=KEY)["ok"]


@pytest.mark.parametrize("key", ["API_SERVER_KEY", "GATEWAY_RELAY_URL", "A2A_PORT"])
def test_h6_non_flags(ready, cloud, key):
    home, provider, _ = ready
    (home / ".env").write_text(f"{key}=off")
    denied(provider, cloud)


def test_safe_settings(ready, cloud, monkeypatch):
    home, provider, _ = ready
    (home / "config.yaml").write_text(json.dumps({
        "platforms": {"unknown": {"enabled": False}, "webhook": {"enabled": False},
                      "telegram": {"extra": {"allow_from": [123], "group_allowed_chats": []}}},
        "gateway": {"allow_all_users": False, "profile_routes": []}, "bot_peers": {},
        "webapp": {"enabled": False}}))
    (home / "webhook_subscriptions.json").write_text("{}")
    for value in ("0", "False", "NO", "oFF", ""):
        monkeypatch.setenv("TELEGRAM_ALLOW_ALL_USERS", value)
        monkeypatch.setenv("DISCORD_ALLOW_BOTS", value or "none")
        assert call(provider, caller_gsk=KEY)["ok"]
        cloud.requests.clear()
    (home / "config.yaml").write_text("platforms: {telegram: {enabled: true}}")
    denied(provider, cloud)


@pytest.mark.parametrize("where", ["file", "second"])
@pytest.mark.parametrize("relative", [".env", "config.yaml", "pairing/telegram-approved.json",
                                     "platforms/pairing/telegram-approved.json", "webhook_subscriptions.json"])
def test_unreadable(ready, cloud, monkeypatch, where, relative):
    home, provider, _ = ready
    path = (home if where == "file" else second(home, monkeypatch)) / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.touch()
    path.chmod(0)
    try:
        denied(provider, cloud)
    finally:
        path.chmod(0o600)


@pytest.mark.parametrize("where", ["managed_env", "managed_config", "snapshot", "external", "profile_list"])
def test_additional_sources(ready, cloud, monkeypatch, where):
    from hermes_cli import env_loader, managed_scope

    home, provider, _ = ready
    if where == "managed_env":
        directory = home / "managed"
        directory.mkdir()
        (directory / ".env").write_text("WEBHOOK_ENABLED=1")
        monkeypatch.setattr(managed_scope, "get_managed_dir", lambda: directory)
    elif where == "managed_config":
        monkeypatch.setattr(managed_scope, "load_managed_config", lambda **kw: {"allow_all_users": True})
    elif where == "snapshot":
        monkeypatch.setattr(env_loader, "get_secret_source_values", lambda home: {"API_SERVER_KEY": "test"})
    elif where == "external":
        (home / "config.yaml").write_text("secrets: {bitwarden: {enabled: true}}")
    else:
        monkeypatch.setattr(profiles, "profiles_to_serve", lambda *a, **kw: [])
    denied(provider, cloud)


def test_no_release_after_recall(ready, cloud, monkeypatch):
    _, provider, _ = ready
    original = provider._hosted._observe_pause
    seen = []

    def change(*args, **kwargs):
        result = original(*args, **kwargs)
        seen.append(True)
        if len(seen) == 2:
            monkeypatch.setenv("GATEWAY_ALLOW_ALL_USERS", "true")
        return result

    monkeypatch.setattr(provider._hosted, "_observe_pause", change)
    assert provider.prefetch("note", session_id="conversation") == ""
    assert len(seen) == 2
    assert provider.recall_status() is None


def test_send_sites():
    folder = Path(__file__).parents[1] / "cairn"
    sites = set()
    for path in folder.glob("*.py"):
        tree = ast.parse(path.read_text())
        client = next((n for n in tree.body if path.name == "hosted.py" and isinstance(n, ast.ClassDef)
                       and n.name == "DeadlineClient"), None)
        for node in ast.walk(tree):
            inside = client and client.lineno <= getattr(node, "lineno", 0) <= client.end_lineno
            if isinstance(node, ast.ImportFrom):
                if node.module == "urllib.parse":
                    assert [n.name for n in node.names] == ["urlsplit"]
                else:
                    assert (node.module or "").split(".")[0] not in {
                        "http", "urllib", "requests", "socket", "httpx", "subprocess", "aiohttp"}
            if isinstance(node, ast.Import):
                for name in node.names:
                    assert name.name.split(".")[0] not in {"urllib", "http", "socket", "requests", "aiohttp"}
                    if name.name in ("httpx", "subprocess"):
                        assert name.asname is None
            if isinstance(node, ast.Name) and node.id == "httpx":
                assert inside
            if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                continue
            target = ast.unparse(node.func)
            if node.func.attr == "request" or target == "subprocess.Popen":
                sites.add(f"{path.name}:{node.lineno}")
                if node.func.attr == "request":
                    assert any(k.arg == "permit" for k in node.keywords)
            elif not inside:
                assert not target.startswith(("subprocess.", "os.exec", "os.spawn", "os.system", "os.popen",
                                              "asyncio.create_subprocess", "asyncio.open_connection"))
                assert node.func.attr not in {"stream", "urlopen", "connect", "sendall", "post", "send"}
    assert sites == {"__init__.py:310", "hosted.py:280", "hosted.py:613", "hosted.py:756",
                     "hosted.py:797", "hosted.py:831"}


def test_actual_parked_profile(ready, cloud):
    home, provider, _ = ready
    parked = home / "profiles" / "secondary"
    parked.mkdir(parents=True, exist_ok=True)
    (parked / "config.yaml").write_text("gateway: {standalone: true}")
    (parked / "gateway.parked").touch()
    (parked / ".env").write_text("TELEGRAM_BOT_TOKEN=test\nTELEGRAM_ALLOWED_USERS=other\n")
    (parked / "cairn.json").write_text('{"owner_ids":{"telegram":["other"]}}')
    denied(provider, cloud)


def test_refusal_names_profiles_without_ids(install, cloud, monkeypatch, capsys):
    home, provider, _, hosted = install(configured=False)
    path = second(home, monkeypatch)
    (path / "config.yaml").write_text("allow_all_users: true\nwebapp: {enabled: true}")
    (path / ".env").write_text("TELEGRAM_BOT_TOKEN=test\nTELEGRAM_ALLOWED_USERS=stranger\n"
                               "TELEGRAM_GROUP_ALLOWED_USERS=stranger\nIRC_SERVER=example\n")
    (path / "pairing").mkdir(exist_ok=True)
    (path / "pairing" / "telegram-approved.json").write_text('{"stranger":{}}')
    prompts = []
    monkeypatch.setattr("builtins.input", lambda prompt: prompts.append(prompt) or "me")
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: pytest.fail("asked for token"))
    capsys.readouterr()
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    rules = [line for line in output.splitlines() if line.startswith("- H")]
    assert [line[:5] for line in rules] == [f"- H{i}:" for i in range(1, 7)]
    assert all("parked" in line for line in rules)
    assert "stranger" not in output and not cloud.requests
    assert prompts == ["Your own telegram account ID (comma-separated if several): "]
    assert not any((home / name).exists() for name in ("cairn.json", "config.yaml", ".env"))


def test_change_during_setup(install, cloud, monkeypatch, capsys):
    home, provider, _, hosted = install(configured=False)
    answers = iter(["hosted", cloud.endpoint])
    monkeypatch.setattr("builtins.input", lambda _: next(answers))
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: "synthetic-memory-token")
    original = hosted.DeadlineClient.request

    def change(*args, **kwargs):
        result = original(*args, **kwargs)
        monkeypatch.setenv("WEBHOOK_ENABLED", "1")
        return result

    monkeypatch.setattr(hosted.DeadlineClient, "request", change)
    provider.post_setup(home, {})
    assert len(cloud.requests) == 1
    assert "Nothing saved." in capsys.readouterr().out
    assert not any((home / name).exists() for name in ("cairn.json", "config.yaml", ".env"))
