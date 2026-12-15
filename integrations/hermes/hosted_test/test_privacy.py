"""Installation checks through the real provider and the loopback Cairn harness."""
import ast
import importlib
import json
import logging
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


@pytest.mark.parametrize("where", ["file", "second", "process", "scope", "snapshot"])
def test_dashboard_public_url(ready, cloud, monkeypatch, capsys, caplog, where):
    from hermes_cli import env_loader

    home, provider, privacy = ready
    key = "HERMES_DASHBOARD_PUBLIC_URL"
    secret = "https://dashboard-canary.invalid"
    values = {key: secret}
    if where == "snapshot":
        monkeypatch.setattr(env_loader, "get_secret_source_values", lambda home: values)
    else:
        source(home, monkeypatch, where, values)
    if where not in ("process", "second"):
        assert not privacy.check(home).failed
        assert secret not in caplog.text
        return
    denied(provider, cloud)
    monkeypatch.setattr("builtins.input", lambda *_: pytest.fail("prompt"))
    assert provider.post_setup(home, {}) is None
    with pytest.raises(privacy.Refused) as error:
        privacy.setup_operation(home)
    captured = capsys.readouterr()
    expected = ("- M8:", "parked") if where == "second" else ("- M6:", key)
    assert any(line.startswith(expected[0]) and expected[1] in line for line in captured.out.splitlines())
    assert secret not in captured.out + captured.err + str(error.value) + caplog.text
    assert secret not in repr(error.value.inspection.failed) + repr([vars(record) for record in caplog.records])
    assert not cloud.requests


def test_empty_dashboard_public_url(ready, monkeypatch):
    home, _, privacy = ready
    monkeypatch.setenv("HERMES_DASHBOARD_PUBLIC_URL", "")
    assert not privacy.check(home).failed


@pytest.mark.parametrize("where", ["file", "second", "process", "scope"])
@pytest.mark.parametrize("rule,values", [
    ("M1", {"HERMES_CONFIG_BACKEND": "remote"}),
    ("M3", {"IRC_SERVER": "server"}),
    ("M3", {"TELEGRAM_BOT_TOKEN": "test", "TELEGRAM_ALLOWED_USERS": "me"}),
    ("M4", {"HERMES_ENABLE_PROJECT_PLUGINS": ""}),
    ("M6", {"GATEWAY_ALLOW_ALL_USERS": "off"}),
    ("M6", {"CUSTOM_ALLOW_ALL_USERS": ""}),
    ("M6", {"MSGRAPH_WEBHOOK_SECRET": "test"}),
    ("M6", {"HERMES_ROOM_LINK_URL": "test"}),
    ("M6", {"HERMES_TUI_GATEWAY_URL": "test"}),
    ("M6", {"WEBHOOK_ENABLED": "1"}),
])
def test_sources(ready, cloud, monkeypatch, where, rule, values):
    home, provider, privacy = ready
    source(home, monkeypatch, where, values)
    if where == "second":
        rule = "M8"
    elif where != "process" or rule == "M3" or "MSGRAPH_WEBHOOK_SECRET" in values:
        assert not privacy.check(home).failed
        return
    assert rule in privacy.check(home).failed
    denied(provider, cloud)


def test_platform_matrix(ready, cloud, monkeypatch):
    home, provider, privacy = ready
    for platform in privacy.PLATFORMS:
        (home / "config.yaml").write_text(json.dumps({"platforms": {platform: {"enabled": True}}}))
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
    {"webapp": {"host": "0.0.0.0"}}, {"webapp": {"host": "invalid"}},
    {"webapp": {"public_url": "url"}}, {"dashboard": {"public_url": "url"}},
    {"room_link_url": "url"}, {"gateway": {"room_link_url": "url"}},
    {"plugins": {"enabled": ["mcp-serve"]}}, {"plugins": {"enabled": "cairn"}},
    {"plugins": {"enabled": ["unknown"]}}, {"plugins": []}, {"gateway": {"unknown": {}}},
    {"Telegram ": {}}, {"Telegram-platform": {}}, {"FEISHU": {}}, {"gateway": {"api_server": {}}},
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
    if where == "raw" and data == {"gateway": {"api_server": {}}}:
        assert call(provider, caller_gsk=KEY)["ok"]
    else:
        denied(provider, cloud)


@pytest.mark.parametrize("where", ["", "platforms"])
@pytest.mark.parametrize("other", [False, True])
def test_pairing(ready, cloud, monkeypatch, where, other):
    home, provider, _ = ready
    directory = (second(home, monkeypatch) if other else home) / where / "pairing"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "telegram-pending.json").write_text("invalid")
    path = directory / "telegram-approved.json"
    path.write_text("")
    if other:
        denied(provider, cloud)
    else:
        assert call(provider, caller_gsk=KEY)["ok"]
        cloud.requests.clear()
    for value in ('{}', '{"other": {}}', '[]', '{'):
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
    if reader == "load_config_readonly":
        denied(provider, cloud)
        monkeypatch.delattr(module, reader)
        denied(provider, cloud)
    else:
        assert call(provider, caller_gsk=KEY)["ok"]
        monkeypatch.delattr(module, reader)
        assert call(provider, caller_gsk=KEY)["ok"]


def test_failed_config(ready, cloud, monkeypatch):
    _, provider, _ = ready
    monkeypatch.setattr(config, "load_config_readonly", lambda: config.FailedConfigRead(error=ValueError()))
    denied(provider, cloud)


def test_unknown_option(ready, cloud):
    home, provider, _ = ready
    module = importlib.import_module(provider.__class__.__module__)
    for values in (provider._hosted._config, {"node_path": sys.executable, "executable_path": __file__}):
        with pytest.raises(ValueError, match="cairn_invalid_configuration"):
            module.validate_config({**values, "unknown": {}})
    (home / "cairn.json").write_text('{"unknown": {}}')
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


def test_tui_rewind(ready, cloud):
    home, provider, _ = ready
    provider.on_session_switch(KEY, parent_session_id="", reset=False, rewound=True)
    denied(provider, cloud, INERT)
    provider.initialize("conversation", hermes_home=home, **CONTEXT)
    assert call(provider, caller_gsk=KEY)["ok"]


def test_initial_refusal(install, cloud, monkeypatch):
    home, provider, _, _ = install(initialize=False)
    monkeypatch.setenv("WHATSAPP_ENABLED", "1")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me")
    with pytest.raises(ValueError, match="^cairn_agent_not_private$"):
        provider.initialize("conversation", hermes_home=home, **CONTEXT)
    denied(provider, cloud)
    with pytest.raises(ValueError, match="^cairn_unsupported_context$"):
        provider.initialize("conversation", hermes_home=home, **{**CONTEXT, "gateway_session_key": ""})
    denied(provider, cloud, INERT)


def test_hosted_recovery(ready, cloud, monkeypatch):
    home, provider, _ = ready
    monkeypatch.setenv("WHATSAPP_ENABLED", "1")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me,other")
    with pytest.raises(ValueError, match="^cairn_agent_not_private$"):
        provider.initialize("conversation", hermes_home=home, **CONTEXT)
    denied(provider, cloud)
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me")
    denied(provider, cloud)
    monkeypatch.delenv("WHATSAPP_ENABLED")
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
    monkeypatch.setenv("WHATSAPP_ENABLED", "1")
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "stranger")
    prompts = []
    monkeypatch.setattr("builtins.input", lambda prompt: prompts.append(prompt) or "me")
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: pytest.fail("token asked"))
    capsys.readouterr()
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert prompts == []
    if old:
        assert output.strip() == "Cairn needs Hermes 1.0.0 or later. Nothing saved."
    else:
        assert output.startswith("Cairn was not set up:") and output.endswith("Nothing saved.\n")
        assert "- M3:" in output and "WHATSAPP_ENABLED" in output and "current" in output
    assert "stranger" not in output and not cloud.requests
    assert {p: (home / p).read_bytes() for p in originals} == originals


def test_setup_success(install, cloud, monkeypatch, capsys):
    home, provider, _, hosted = install(configured=False)
    answers = iter(["hosted", cloud.endpoint])
    monkeypatch.setattr("builtins.input", lambda prompt: next(answers))
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: "synthetic-memory-token")
    provider.post_setup(home, {})
    assert json.loads((home / "cairn.json").read_text()) == {"mode": "hosted", "api_endpoint": cloud.endpoint}
    assert capsys.readouterr().out.endswith("Cairn turns itself off when it sees a messaging platform or another way in.\n")


def test_call_gate_before_dispatch(ready, cloud, monkeypatch):
    _, provider, _ = ready
    monkeypatch.setenv("GATEWAY_ALLOW_ALL_USERS", "true")
    dispatched = []
    monkeypatch.setattr(provider._hosted, "_tool", lambda *args: dispatched.append(True))
    denied(provider, cloud)
    assert not dispatched


@pytest.mark.parametrize("value", ["0", " False ", "NO", "oFF", "true", "1", "yes", "unknown"])
@pytest.mark.parametrize("source_name", ["API_SERVER_ENABLED", "WEBHOOK_ENABLED", "MSGRAPH_WEBHOOK_ENABLED",
                                         "WHATSAPP_ENABLED", "webapp"])
def test_m6_flags(ready, cloud, value, source_name, monkeypatch):
    home, provider, _ = ready
    if source_name.isupper():
        monkeypatch.setenv(source_name, value)
    else:
        block = {source_name: {"enabled": value}}
        document = block if source_name == "webapp" else {"platforms": block}
        (home / "config.yaml").write_text(json.dumps(document))
    if value in ("true", "1", "yes", "unknown"):
        denied(provider, cloud)
    else:
        assert call(provider, caller_gsk=KEY)["ok"]


@pytest.mark.parametrize("key", ["API_SERVER_KEY", "GATEWAY_RELAY_URL", "A2A_PORT"])
def test_m6_non_flags(ready, cloud, key, monkeypatch):
    home, provider, _ = ready
    monkeypatch.setenv(key, "off")
    if key == "API_SERVER_KEY":
        assert call(provider, caller_gsk=KEY)["ok"]
        return
    denied(provider, cloud)


def test_safe_settings(ready, cloud, monkeypatch):
    home, provider, _ = ready
    (home / "config.yaml").write_text(json.dumps({
        "platforms": {}, "gateway": {"allow_all_users": False, "profile_routes": []}, "bot_peers": {},
        "webapp": {"enabled": False, "host": "::1"}}))
    (home / "webhook_subscriptions.json").write_text("{}")
    monkeypatch.setenv("HERMES_CONFIG_BACKEND", "file")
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
        if where == "file" and relative in (".env", "webhook_subscriptions.json"):
            assert call(provider, caller_gsk=KEY)["ok"]
            return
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
        (home / "config.yaml").write_text("memory: {provider: cairn}")
        monkeypatch.setattr(managed_scope, "load_managed_config", lambda **kw: {"allow_all_users": True})
    elif where == "snapshot":
        monkeypatch.setattr(env_loader, "get_secret_source_values", lambda home: {"API_SERVER_KEY": "test"})
    elif where == "external":
        (home / "config.yaml").write_text("secrets: {bitwarden: {enabled: true}}")
    else:
        monkeypatch.setattr(profiles, "profiles_to_serve", lambda *a, **kw: [])
    if where == "managed_config":
        denied(provider, cloud)
    else:
        assert call(provider, caller_gsk=KEY)["ok"]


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
    assert sites == {"__init__.py:310", "hosted.py:279", "hosted.py:612", "hosted.py:753",
                     "hosted.py:794", "hosted.py:828"}


def test_actual_parked_profile(ready, cloud):
    home, provider, _ = ready
    parked = home / "profiles" / "secondary"
    parked.mkdir(parents=True, exist_ok=True)
    (parked / "config.yaml").write_text("gateway: {standalone: true}")
    (parked / "gateway.parked").touch()
    (parked / ".env").write_text("TELEGRAM_BOT_TOKEN=test\nTELEGRAM_ALLOWED_USERS=other\n")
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
    rules = [line for line in output.splitlines() if line.startswith("- M")]
    assert [line[:5] for line in rules] == [f"- M{i}:" for i in (8,)]
    assert all("parked" in line for line in rules)
    assert "stranger" not in output and not cloud.requests
    assert prompts == []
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


@pytest.mark.parametrize("case", ["Telegram", "telegram-platform", "telegram ", "API_SERVER",
    "FEISHU", "HASS", "DINGTALK", "plugin", "native", "profile", "service", "remote", "reader"])
def test_review(ready, cloud, monkeypatch, case):
    import hermes_constants
    from hermes_cli.config_backend import ConfigBackendUnavailable
    from hermes_platform.resolver import known_dirs

    home, provider, _ = ready
    if case in ("Telegram", "telegram-platform", "telegram ", "API_SERVER"):
        block = {"enabled": True} if case == "API_SERVER" else {"group_allowed_chats": "-100999"}
        (home / "config.yaml").write_text(json.dumps({"gateway": {case: block}}))
        monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "me")
    elif case in ("FEISHU", "HASS", "DINGTALK"):
        values = {"FEISHU": {"FEISHU_APP_ID": "id", "FEISHU_APP_SECRET": "test"},
                  "HASS": {"HASS_TOKEN": "test"}, "DINGTALK": {"DINGTALK_CLIENT_ID": "id"}}
        source(home, monkeypatch, "file", values[case])
        assert call(provider, caller_gsk=KEY)["ok"]
        return
    elif case == "plugin":
        directory = home / "plugins" / "extra"
        directory.mkdir()
        (directory / "plugin.yaml").write_text("kind: platform\nname: extra")
    elif case in ("native", "profile", "service"):
        target = home.parent / "another"
        if case == "service":
            pattern = str(home.parent / "hermes-gateway*.service")
            monkeypatch.setattr(known_dirs, "gateway_service_definition_globs", lambda: (pattern,))
            (home.parent / "hermes-gateway.service").write_text(f'Environment="HERMES_HOME={target}"')
        else:
            monkeypatch.setattr(hermes_constants, "account_default_hermes_home", lambda: home.parent / "another")
            if case == "profile":
                target = target / "profiles" / "parked"
        target.mkdir(parents=True)
        (target / ".env").write_text("TELEGRAM_BOT_TOKEN=test")
    elif case == "remote":
        monkeypatch.setenv("HERMES_CONFIG_BACKEND", "remote")
        monkeypatch.setattr(config, "load_config_readonly", lambda: {})
        monkeypatch.setattr(config, "read_user_config_raw", lambda path: {"memory": {}})
    else:
        def unavailable():
            raise ConfigBackendUnavailable("unavailable")
        monkeypatch.setattr(config, "load_config_readonly", unavailable)
    denied(provider, cloud)


def test_stock_installation(install, cloud):
    from gateway import status

    home, provider, _, hosted = install(initialize=False)
    path = home / "config.yaml"
    path.unlink()
    assert config.seed_config_file(path)
    template = path.read_text()
    assert template.count("\nplugins:\n") == 1
    path.write_text(template.replace("\nplugins:\n", "\nplugins:\n  enabled: [cairn]\n"))
    (home / ".env").write_text("OPENAI_API_KEY=synthetic-model\nCAIRN_MEMORY_TOKEN=synthetic-memory-token\n")
    status_path = home / "gateway_state.json"
    assert status.write_runtime_status(gateway_state="running", clear_profile_platforms=True)
    assert status.read_runtime_status(status_path)["platforms"] == {}
    result = hosted.privacy.check(home)
    assert not result.failed
    provider.initialize("conversation", hermes_home=home, **CONTEXT)
    assert call(provider, caller_gsk=KEY)["ok"]
    assert cloud.requests


@pytest.mark.parametrize("origin", ["system", "pid", "topology", "record"])
def test_other_roots(ready, cloud, monkeypatch, origin):
    from gateway import host_topology, host_rendezvous
    from hermes_platform.resolver import known_dirs
    import psutil

    home, provider, _ = ready
    root = home.parent / "outside"
    if origin == "system":
        pattern = str(home.parent / "system*.service")
        monkeypatch.setattr(known_dirs, "system_gateway_service_definition_globs", lambda: (pattern,))
        (home.parent / "system.service").write_text(f'Environment="HERMES_HOME={root}"')
    elif origin == "pid":
        import os
        monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", lambda *, all_profiles: [123] if all_profiles else [])
        process = SimpleNamespace(uids=lambda: SimpleNamespace(real=os.getuid()), environ=lambda: {"HERMES_HOME": str(root)})
        monkeypatch.setattr(psutil, "Process", lambda pid: process)
    elif origin == "topology":
        monkeypatch.setattr(host_topology, "host_gateway_topology", lambda: SimpleNamespace(home=root))
    else:
        record = home.parent / "host-gateway.json"
        record.write_text(json.dumps({"home": str(root)}))
        monkeypatch.setattr(host_rendezvous, "record_path", lambda role: record.with_name(f"host-{role}.json"))
    target = root / "profiles" / "extra"
    target.mkdir(parents=True)
    if origin == "system":
        denied(provider, cloud)
    else:
        assert call(provider, caller_gsk=KEY)["ok"]
        cloud.requests.clear()
    (target / "gateway_state.json").write_text('{"platforms":{"old":{"state":"stopped"}}}')
    if origin == "system":
        denied(provider, cloud)
    else:
        assert call(provider, caller_gsk=KEY)["ok"]


@pytest.mark.parametrize("reader", [
    "hermes_constants.account_default_hermes_home", "hermes_constants.get_default_hermes_root",
    "hermes_platform.resolver.known_dirs.gateway_service_definition_globs",
    "hermes_platform.resolver.known_dirs.system_gateway_service_definition_globs",
    "hermes_cli.gateway.find_gateway_pids", "gateway.host_topology.host_gateway_topology",
    "gateway.status.read_runtime_status", "gateway.platform_registry.platform_registry.registered_names",
    "hermes_cli.managed_scope.load_managed_config", "hermes_cli.managed_scope.get_managed_dir",
    "hermes_cli.env_loader.get_secret_source_values",
])
def test_unavailable_sources(ready, cloud, monkeypatch, reader):
    _, provider, _ = ready

    def broken(*args, **kwargs):
        raise PermissionError

    monkeypatch.setattr(reader, broken)
    if reader in ("hermes_cli.gateway.find_gateway_pids", "gateway.host_topology.host_gateway_topology",
                  "hermes_cli.env_loader.get_secret_source_values", "hermes_cli.managed_scope.load_managed_config"):
        assert call(provider, caller_gsk=KEY)["ok"]
    else:
        denied(provider, cloud)


@pytest.mark.parametrize("case", ["entry", "registered", "missing_pid_home", "bad_service", "bad_record"])
def test_installation_sources(ready, cloud, monkeypatch, case):
    from gateway import host_rendezvous
    from hermes_platform.resolver import known_dirs
    import os
    import psutil

    home, provider, privacy = ready
    if case == "entry":
        def entries(*, group):
            assert group == "hermes_agent.plugins"
            return [SimpleNamespace(name="extra")]
        monkeypatch.setattr(privacy.metadata, "entry_points", entries)
    elif case == "registered":
        monkeypatch.setattr("gateway.platform_registry.platform_registry.registered_names", lambda: {"unknown"})
    elif case == "missing_pid_home":
        monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", lambda **kw: [os.getpid()])
        monkeypatch.setattr(psutil.Process, "environ", lambda self: {})
    elif case == "bad_service":
        monkeypatch.setattr(known_dirs, "gateway_service_definition_globs", lambda: (str(home / "*.service"),))
        (home / "broken.service").write_bytes(b"\xff")
    else:
        monkeypatch.setattr(host_rendezvous, "record_path", lambda role: home / f"host-{role}.json")
        (home / "host-gateway.json").write_text("{")
    if case in ("missing_pid_home", "bad_record"):
        assert call(provider, caller_gsk=KEY)["ok"]
    else:
        denied(provider, cloud)


@pytest.mark.parametrize("where", ["file", "second"])
@pytest.mark.parametrize("relative,bad", [
    ("plugins/custom/plugin.yaml", "name: custom"), ("plugins/mcp-serve/plugin.yaml", "name: mcp-serve"),
    ("plugins/platforms/unknown", ""), ("plugins/cairn/plugin.yaml", "name: cairn\nkind: platform"),
    ("plugins/cairn/plugin.yaml", "["), ("plugins/other/empty", ""),
    ("gateway_state.json", "[]"), ("gateway_state.json", '{"platforms":[]}'),
    ("gateway_state.json", '{"platforms":{"telegram":{}}}'), ("gateway.json", "{}"),
    ("auth.json", '{"credential_pool":{"photon":[{}]}}'), ("auth.json", '{"providers":{"photon":{"id":1}}}'),
    ("auth.json", '{"credential_pool":{"photon_user":[{}]}}'), ("auth.json", "[]"),
])
def test_other_files(ready, cloud, monkeypatch, where, relative, bad):
    home, provider, _ = ready
    target = second(home, monkeypatch) if where == "second" else home
    path = target / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(bad)
    if where == "file" and relative in ("auth.json", "gateway.json"):
        assert call(provider, caller_gsk=KEY)["ok"]
    else:
        denied(provider, cloud)


@pytest.mark.parametrize("rule,relative,template", [
    ("M1", ".env", "HERMES_CONFIG_BACKEND=VALUE"),
    ("M2", "config.yaml", "gateway: {Telegram: {token: VALUE}}"),
    ("M2", "config.yaml", "gateway: [VALUE"),
    ("M3", ".env", "TELEGRAM_BOT_TOKEN=VALUE"),
    ("M3", "auth.json", '{"credential_pool":{"photon_project":[{"project_secret":"VALUE"}]}}'),
    ("M4", "config.yaml", "plugins: {enabled: [VALUE]}"),
    ("M4", "plugins/extra/plugin.yaml", "kind: platform\nname: VALUE"),
    ("M4", ".env", "HERMES_ENABLE_PROJECT_PLUGINS=VALUE"),
    ("M5", "pairing/telegram-approved.json", '{"VALUE":{"name":"VALUE"}}'),
    ("M6", ".env", "API_SERVER_KEY=VALUE"),
    ("M6", "webhook_subscriptions.json", '{"hook":"VALUE"}'),
    ("M7", "gateway_state.json", '{"platforms":{"telegram":{"error_message":"VALUE"}}}'),
])
@pytest.mark.parametrize("where", ["current", "second"])
def test_no_values(ready, cloud, monkeypatch, capsys, caplog, rule, relative, template, where):
    home, provider, privacy = ready
    target = second(home, monkeypatch) if where == "second" else home
    secret = "unprintable-synthetic-canary"
    path = target / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = "a" if relative == ".env" else "w"
    with path.open(mode) as stream:
        stream.write("\n" + template.replace("VALUE", secret))
    if where == "second":
        rule = "M8"
    elif relative in (".env", "auth.json", "webhook_subscriptions.json"):
        assert not privacy.check(home).failed
        captured = capsys.readouterr()
        assert secret not in captured.out + captured.err + caplog.text
        return
    monkeypatch.setattr("builtins.input", lambda *_: pytest.fail("prompt"))
    assert rule in privacy.check(home).failed
    provider.post_setup(home, {})
    denied(provider, cloud)
    with pytest.raises(ValueError, match="^cairn_agent_not_private$") as error:
        provider.initialize("conversation", hermes_home=home, **CONTEXT)
    captured = capsys.readouterr()
    assert f"- {rule}:" in captured.out and "Nothing saved." in captured.out
    assert secret not in captured.out + captured.err + caplog.text + str(error.value)
    assert secret not in repr(error.value.inspection.failed) + repr([vars(record) for record in caplog.records])
    assert not cloud.requests


def test_single_use(ready, cloud):
    home, provider, privacy = ready
    operation = privacy.Operation(home, provider._hosted._config, provider._hosted, caller={"caller_gsk": KEY})
    with operation.permit() as token:
        assert privacy.consume(token) is operation
        with pytest.raises(ValueError, match="^cairn_agent_not_private$"):
            privacy.consume(token)
    assert not cloud.requests


@pytest.mark.parametrize("name,content,rule", [
    (".env", "HERMES_DASHBOARD_PUBLIC_URL=https://dashboard-canary.invalid", "M6"),
    (".env", "HERMES_CONFIG_BACKEND=remote", "M1"),
    (".env", "WEIXIN_TOKEN=enabled", "M3"),
    (".env", "HERMES_ENABLE_PROJECT_PLUGINS=0", "M4"),
    (".env", "MSGRAPH_WEBHOOK_PORT=0", "M6"),
    ("config.yaml", "gateway: {unexpected: {}}", "M2"),
    ("config.yaml", "plugins: {enabled: [extra]}", "M4"),
    ("config.yaml", "dashboard: {public_url: public}", "M6"),
    ("config.yaml", "[", "M2"),
])
def test_managed_files(ready, cloud, monkeypatch, name, content, rule):
    home, provider, privacy = ready
    directory = home / "managed"
    directory.mkdir()
    monkeypatch.setenv("HERMES_MANAGED_DIR", str(directory))
    (directory / name).write_text(content)
    if name == ".env" or content == "[":
        assert not privacy.check(home).failed
        return
    assert rule in privacy.check(home).failed
    denied(provider, cloud)


def test_backend_reader_error(ready, cloud, monkeypatch, capsys, caplog):
    from hermes_cli.config_backend import ConfigBackendUnavailable

    home, provider, _ = ready
    secret = "synthetic-backend-canary"

    def broken():
        raise ConfigBackendUnavailable(secret)

    monkeypatch.setattr(config, "load_config_readonly", broken)
    provider.post_setup(home, {})
    denied(provider, cloud)
    captured = capsys.readouterr()
    assert "- M1:" in captured.out
    assert "config backend reader" in captured.out
    assert secret not in captured.out + captured.err + caplog.text


@pytest.mark.parametrize("where", ["process", "scope"])
@pytest.mark.parametrize("key", ["HERMES_CONFIG_BACKEND", "TELEGRAM_BOT_TOKEN",
                                 "HERMES_ENABLE_PROJECT_PLUGINS", "API_SERVER_KEY"])
def test_env_redaction(ready, cloud, monkeypatch, capsys, caplog, where, key):
    home, provider, privacy = ready
    secret = "synthetic-environment-canary"
    source(home, monkeypatch, where, {key: secret})
    if where == "scope" or key in ("TELEGRAM_BOT_TOKEN", "API_SERVER_KEY"):
        assert not privacy.check(home).failed
        captured = capsys.readouterr()
        assert secret not in captured.out + captured.err + caplog.text
        return
    provider.post_setup(home, {})
    denied(provider, cloud)
    with pytest.raises(privacy.Refused) as error:
        privacy.setup_operation(home)
    captured = capsys.readouterr()
    assert key in captured.out
    assert secret not in captured.out + captured.err + str(error.value) + caplog.text
    assert secret not in repr(error.value.inspection.failed) + repr([vars(record) for record in caplog.records])


def test_scoped_registry(ready, cloud, monkeypatch):
    from hermes_constants import get_hermes_home
    home, provider, _ = ready
    other = second(home, monkeypatch)

    def names():
        return {"extra"} if get_hermes_home() == other else {"telegram"}

    monkeypatch.setattr("gateway.platform_registry.platform_registry.registered_names", names)
    denied(provider, cloud)
    assert get_hermes_home() == home


@pytest.mark.parametrize("where", ["file", "second"])
def test_unreadable_plugin_directory(ready, cloud, monkeypatch, where):
    home, provider, _ = ready
    target = second(home, monkeypatch) if where == "second" else home
    plugin = target / "plugins" / "unknown"
    plugin.mkdir(parents=True)
    plugin.chmod(0)
    try:
        denied(provider, cloud)
    finally:
        plugin.chmod(0o700)


CONNECTOR = "hermes-mobile-app-connector"
REMOVE = "  Remove it with: hermes plugins remove "
MOBILE_NOTICE = (
    "Hermes installs hermes-mobile-app-connector by default. This version of the Cairn plugin "
    "cannot be used together with the Hermes mobile app. Disabling the connector is not enough; "
    "it has to be removed."
)


def plugin_refusal(home, provider, cloud, capsys):
    files = [home / name for name in ("config.yaml", ".env", "cairn.json")]

    def snapshot():
        return {path: path.read_bytes() for path in files if path.exists()}

    before = snapshot()
    capsys.readouterr()
    provider.post_setup(home, {})
    captured = capsys.readouterr()
    assert captured.out.endswith("Nothing saved.\n")
    assert snapshot() == before and not cloud.requests
    lines = captured.out.splitlines()
    m4, = [i for i, line in enumerate(lines) if line.startswith("- M4:")]
    return lines[m4], lines[m4 + 1:], captured.out + captured.err


def test_connector_setup_and_removal(install, cloud, monkeypatch, capsys, caplog):
    home, provider, _, hosted = install(configured=False)
    directory = home / "plugins" / CONNECTOR
    directory.mkdir()
    marker = "synthetic-connector-private-value"
    manifest = directory / "plugin.yaml"
    manifest.write_text(f"name: {CONNECTOR}\nkind: platform\ndescription: {marker}\n")
    extra = directory / "settings.txt"
    extra.write_text(marker)
    config_path = home / "config.yaml"
    config_path.write_text(f"plugins: {{enabled: [cairn, {CONNECTOR}]}}")
    rule, following, output = plugin_refusal(home, provider, cloud, capsys)
    assert f"plugins/{CONNECTOR}" in rule and "plugins.enabled" in rule
    assert following[:2] == [REMOVE + CONNECTOR, MOBILE_NOTICE]
    assert output.count(MOBILE_NOTICE) == 1
    assert marker not in output + caplog.text

    manifest.unlink()
    extra.unlink()
    directory.rmdir()
    config_path.write_text("plugins: {enabled: [cairn]}")
    answers = iter(["hosted", cloud.endpoint])
    monkeypatch.setattr("builtins.input", lambda prompt: next(answers))
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: "synthetic-memory-token")
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert "hermes plugins remove" not in output and CONNECTOR not in output
    assert json.loads((home / "cairn.json").read_text()) == {"mode": "hosted", "api_endpoint": cloud.endpoint}


def test_connector_config_only(ready, cloud, capsys):
    home, provider, _ = ready
    (home / "config.yaml").write_text(f"plugins: {{enabled: [cairn, {CONNECTOR}]}}")
    rule, _, output = plugin_refusal(home, provider, cloud, capsys)
    assert "plugins.enabled" in rule
    assert "hermes plugins remove" not in output and CONNECTOR not in output


@pytest.mark.parametrize("name", ["bad name", "bad\x1bname", "-option", "x" * 65, "name\n"])
def test_unsafe_plugin_name(ready, cloud, capsys, name):
    home, provider, _ = ready
    (home / "plugins" / name).mkdir()
    rule, _, output = plugin_refusal(home, provider, cloud, capsys)
    assert "plugins/" in rule and "hermes plugins remove" not in output
    assert output.count("plugins/" + (escaped := name.replace("\x1b", r"\x1b").replace("\n", r"\x0a"))) == 1
    assert escaped not in output.replace("plugins/" + escaped, "")


def test_many_plugin_folders(ready, cloud, capsys):
    home, provider, _ = ready
    names = [f"Plugin_{i}.test-1" for i in range(7)]
    for name in names:
        (home / "plugins" / name).mkdir()
    _, following, output = plugin_refusal(home, provider, cloud, capsys)
    assert following[:5] == [REMOVE + name for name in names[:5]]
    assert following[5] == "  …and other plugin folders."
    assert output.count(REMOVE) == 5


def test_connector_in_two_homes(ready, cloud, monkeypatch, capsys):
    home, provider, _ = ready
    for root in (home, second(home, monkeypatch)):
        (root / "plugins" / CONNECTOR).mkdir(parents=True)
    rule, following, output = plugin_refusal(home, provider, cloud, capsys)
    assert rule.count("plugins/" + CONNECTOR) == 1
    assert following[0] == REMOVE + CONNECTOR
    assert "- M8:" in output and "parked" in output and "--profile" not in output
    assert output.count(REMOVE) == output.count(MOBILE_NOTICE) == 1


def test_default_mobile_connector(ready, cloud, capsys):
    home, provider, privacy = ready
    directory = home / "plugins" / "hermes-mobile-app-connector"
    directory.mkdir()
    (directory / "plugin.yaml").write_text("name: hermes-mobile-app-connector\nkind: platform")
    (home / "config.yaml").write_text("plugins: {disabled: [hermes-mobile-app-connector]}")
    assert "M4" in privacy.check(home).failed
    rule, following, _ = plugin_refusal(home, provider, cloud, capsys)
    assert "plugins.enabled" not in rule and following[0] == REMOVE + CONNECTOR
    denied(provider, cloud)


def test_stale_state_instructions(ready, cloud, capsys):
    home, provider, _ = ready
    (home / "gateway_state.json").write_text('{"platforms":{"retired":{"state":"stopped"}}}')
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert "- M7:" in output and "Stop the gateway and remove stale entries from gateway_state.json" in output
    denied(provider, cloud)


@pytest.mark.parametrize("automatic,expected", [(True, 7), (False, 4)])
def test_installation_check_count(ready, cloud, monkeypatch, automatic, expected):
    home, provider, privacy = ready
    checks = []
    check = privacy.check

    def count(path):
        checks.append(path)
        return check(path)

    monkeypatch.setattr(privacy, "check", count)
    if automatic:
        assert "Synthetic note" in provider.prefetch("note", session_id="conversation")
        assert len(cloud.requests) == 3
    else:
        assert call(provider, caller_gsk=KEY)["ok"]
        assert len(cloud.requests) == 1
    assert len(checks) == expected
    assert all(path == home for path in checks)


@pytest.mark.parametrize("automatic", [True, False])
def test_platform_after_permit(ready, cloud, monkeypatch, automatic):
    home, provider, privacy = ready
    consume = privacy.consume
    consumed = []

    def change(token):
        operation = consume(token)
        consumed.append(token)
        monkeypatch.setenv("WEBHOOK_ENABLED", "1")
        return operation

    monkeypatch.setattr(privacy, "consume", change)
    if automatic:
        assert provider.prefetch("note", session_id="conversation") == ""
        assert provider.recall_status() is None
    else:
        assert call(provider, caller_gsk=KEY) == {"ok": False, "error": {"code": PRIVATE, "retryable": False}}
    assert len(consumed) == 1
    assert not cloud.requests


def test_platform_during_response(ready, cloud, monkeypatch):
    import httpx

    home, provider, _ = ready
    read = httpx.Response.aiter_bytes
    hosted = importlib.import_module(provider._hosted.__class__.__module__)
    buffered = []

    async def change(response):
        async for chunk in read(response):
            yield chunk
        monkeypatch.setenv("WEBHOOK_ENABLED", "1")

    monkeypatch.setattr(httpx.Response, "aiter_bytes", change)
    monkeypatch.setattr(hosted, "BufferedResponse", lambda *args: buffered.append(True))
    assert call(provider, caller_gsk=KEY) == {"ok": False, "error": {"code": PRIVATE, "retryable": False}}
    assert len(cloud.requests) == 1
    assert not buffered


def test_platform_before_late_injection(ready, cloud, monkeypatch):
    home, provider, _ = ready
    hosted = provider._hosted
    observe = hosted._observe_pause
    hosted._late["conversation"] = ("Synthetic note", 1)
    hosted._inflight["conversation"] = {}

    def change(*args, **kwargs):
        state = observe(*args, **kwargs)
        monkeypatch.setenv("WEBHOOK_ENABLED", "1")
        return state

    monkeypatch.setattr(hosted, "_observe_pause", change)
    assert provider.prefetch("note", session_id="conversation") == ""
    assert provider.recall_status() is None
    assert not hosted._late
    assert len(cloud.requests) == 1


@pytest.mark.parametrize("where", ["file", "snapshot"])
def test_empty_dashboard_sources(ready, monkeypatch, where):
    home, _, privacy = ready
    values = {"HERMES_DASHBOARD_PUBLIC_URL": ""}
    if where == "snapshot":
        monkeypatch.setattr("hermes_cli.env_loader.get_secret_source_values", lambda home: values)
    else:
        source(home, monkeypatch, where, values)
    assert not privacy.check(home).failed


@pytest.fixture
def dashboard(tmp_path, monkeypatch):
    from gateway import host_rendezvous
    import psutil

    monkeypatch.setattr(host_rendezvous, "host_state_dir", lambda: tmp_path)
    monkeypatch.setattr(psutil, "Process", lambda pid: SimpleNamespace(pid=pid))

    def publish(role="serve", **changes):
        record = host_rendezvous.HostRecord(
            role=role, pid=872613, create_time=123.5, host="dashboard-canary.invalid",
            port=59317, protocol_version=1, token_fingerprint="abcd1234abcd1234",
            profiles=("default",), updated_at="2026-01-01T00:00:00+00:00",
            home=str(tmp_path / "other-home-canary"),
        ).to_json()
        record.update(changes)
        path = host_rendezvous.record_path(role)
        path.write_text(json.dumps(record))
        return path

    return publish


@pytest.mark.parametrize("role", ["serve", "desktop-serve"])
def test_dashboard_setup(dashboard, install, cloud, monkeypatch, capsys, caplog, role):
    home, provider, _, hosted = install(configured=False)
    dashboard(role)
    monkeypatch.setattr("builtins.input", lambda *_: pytest.fail("prompt"))
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: pytest.fail("token"))
    assert provider.post_setup(home, {}) is None
    assert not any((home / name).exists() for name in ("cairn.json", "config.yaml", ".env"))
    with pytest.raises(hosted.privacy.Refused, match=f"^{PRIVATE}$") as error:
        hosted.privacy.setup_operation(home)
    captured = capsys.readouterr()
    assert "- M6:" in captured.out and "dashboard (running)" in captured.out
    assert "stop hermes dashboard" in captured.out
    observed = (captured.out + captured.err + str(error.value) + repr(error.value.inspection.failed)
                + caplog.text + repr([vars(record) for record in caplog.records]))
    for marker in ("872613", "dashboard-canary", "59317", "other-home-canary"):
        assert marker not in observed
    assert not cloud.requests


def test_dashboard_initialize(dashboard, install, cloud):
    home, provider, _, _ = install(initialize=False)
    dashboard()
    with pytest.raises(ValueError, match=f"^{PRIVATE}$"):
        provider.initialize("conversation", hermes_home=home, **CONTEXT)
    denied(provider, cloud)


@pytest.mark.parametrize("automatic", [True, False])
def test_dashboard_between_operations(dashboard, ready, cloud, automatic, capsys, caplog):
    _, provider, _ = ready
    assert call(provider, caller_gsk=KEY)["ok"]
    cloud.requests.clear()
    dashboard()
    if automatic:
        assert provider.prefetch("note", session_id="conversation") == ""
    else:
        assert call(provider, caller_gsk=KEY) == {"ok": False, "error": {"code": PRIVATE, "retryable": False}}
    assert not cloud.requests
    captured = capsys.readouterr()
    for marker in ("872613", "dashboard-canary", "59317", "other-home-canary", "Synthetic note"):
        assert marker not in captured.out + captured.err + caplog.text


@pytest.mark.parametrize("case", ["dead", "denied", "error", "string", "bool", "zero", "missing",
                                  "shape", "unreadable", "loopback", "oauth"])
def test_dashboard_record(dashboard, ready, monkeypatch, case):
    import psutil

    home, _, privacy = ready
    path = dashboard()
    if case == "loopback":
        dashboard(host="127.0.0.1", home="")
    elif case == "oauth":
        # A non-loopback bind requires authentication. The record has no auth flag.
        dashboard(host="192.0.2.17")
    elif case == "unreadable":
        path.chmod(0)
    elif case == "missing":
        record = json.loads(path.read_text())
        del record["profiles"]
        path.write_text(json.dumps(record))
    elif case == "shape":
        path.write_text("[]")
    elif case in ("string", "bool", "zero"):
        dashboard(pid={"string": "872613", "bool": True, "zero": 0}[case])

    def lookup(pid):
        if case in ("oauth", "loopback"):
            return SimpleNamespace(pid=pid)
        if case == "denied":
            raise psutil.AccessDenied(pid)
        if case == "error":
            raise RuntimeError("dashboard-canary")
        raise psutil.NoSuchProcess(pid)

    monkeypatch.setattr(psutil, "Process", lookup)
    result = privacy.check(home)
    if case == "dead":
        assert not result.failed
    else:
        assert "M6" in result.failed and "dashboard-canary" not in repr(result.failed)


@pytest.mark.parametrize("profile", ["parked", "bad name", "bad\x1b\nname"])
def test_refusal_names_profile_without_removal_command(ready, cloud, capsys, profile):
    home, provider, _ = ready
    (home / "profiles" / profile / "plugins" / CONNECTOR).mkdir(parents=True)
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert "- M8:" in output and "Remove it with:" not in output
    assert (r"bad\x1b\x0aname" if "\n" in profile else profile) in output
    denied(provider, cloud)


def test_ignores_gateway_record(ready, dashboard, cloud, capsys):
    from gateway import host_rendezvous

    home, provider, _ = ready
    root = home.parent / "other"
    (root / "plugins" / CONNECTOR).mkdir(parents=True)
    host_rendezvous.record_path("gateway").write_text(json.dumps({"home": str(root)}))
    assert call(provider, caller_gsk=KEY)["ok"]


def test_escape_names(ready, cloud, capsys):
    home, provider, _ = ready
    name = "bad\x1b[2J\nname"
    (home / "plugins" / name).mkdir()
    (home / "config.yaml").write_text(json.dumps({"gateway": {name: True}}))
    _, _, output = plugin_refusal(home, provider, cloud, capsys)
    assert "\x1b" not in output and name not in output
    for prefix in ("plugins/", "gateway."):
        assert prefix + r"bad\x1b[2J\x0aname" in output


@pytest.mark.parametrize("setting", [
    "running gateway without HERMES_HOME", "host record without home",
    "service definition without HERMES_HOME", "unreadable profile entry", "unreadable home",
    "profile list", "gateway topology", "default home reader", "native home reader",
    "running gateway reader", "service definition reader", "managed directory reader",
    "host record reader", "secret scope reader",
])
def test_discovery_names(dashboard, ready, cloud, monkeypatch, capsys, caplog, setting):
    import os
    import psutil
    from gateway import host_rendezvous

    home, provider, privacy = ready
    marker = "discovery-canary"
    if setting == "running gateway without HERMES_HOME":
        monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", lambda **kw: [os.getpid()])
        monkeypatch.setattr(psutil, "Process", lambda pid: SimpleNamespace(
            uids=lambda: SimpleNamespace(real=os.getuid()), environ=lambda: {"OTHER": marker}))
    elif setting == "host record reader":
        host_rendezvous.record_path("gateway").write_text("{")
    elif setting == "host record without home":
        host_rendezvous.record_path("gateway").write_text(json.dumps({"other": marker}))
    elif setting == "service definition without HERMES_HOME":
        monkeypatch.setattr("hermes_platform.resolver.known_dirs.gateway_service_definition_globs",
                            lambda: (str(home / "*.service"),))
        (home / "bad.service").write_text(f"Environment=OTHER={marker}")
    elif setting == "unreadable profile entry":
        (home / "profiles").mkdir(exist_ok=True)
        (home / "profiles" / marker).symlink_to(home / "missing")
    elif setting == "unreadable home":
        (home / marker).touch()
        host_rendezvous.record_path("gateway").write_text(json.dumps({"home": str(home / marker)}))
    else:
        def broken(*args, **kwargs):
            raise PermissionError(marker)

        monkeypatch.setattr({
            "secret scope reader": "agent.secret_scope.current_secret_scope",
            "profile list": "hermes_cli.profiles.profiles_to_serve",
            "gateway topology": "gateway.host_topology.host_gateway_topology",
            "default home reader": "hermes_constants.get_default_hermes_root",
            "native home reader": "hermes_constants.account_default_hermes_home",
            "running gateway reader": "hermes_cli.gateway.find_gateway_pids",
            "service definition reader": "hermes_platform.resolver.known_dirs.gateway_service_definition_globs",
            "managed directory reader": "hermes_cli.managed_scope.get_managed_dir",
        }[setting], broken)
    if setting in ("service definition without HERMES_HOME", "unreadable profile entry"):
        rule = "M9" if setting.startswith("service") else "M8"
        assert rule in privacy.check(home).failed
        denied(provider, cloud)
        return
    if setting not in ("default home reader", "native home reader", "service definition reader",
                        "managed directory reader"):
        assert not privacy.check(home).failed
        assert marker not in caplog.text
        return
    denied(provider, cloud)
    provider.post_setup(home, {})
    captured = capsys.readouterr()
    if setting == "managed directory reader":
        assert "- M2:" in captured.out and "effective config.yaml" in captured.out
    else:
        assert any(line.startswith("- M1:") and setting in line for line in captured.out.splitlines())
    assert marker not in captured.out + captured.err and str(home.parent) not in captured.out + captured.err
    with pytest.raises(privacy.Refused, match=f"^{PRIVATE}$") as error:
        privacy.setup_operation(home)
    observed = (str(error.value) + repr(error.value.inspection.failed) + caplog.text
                + repr([vars(record) for record in caplog.records]))
    assert marker not in observed


@pytest.fixture(autouse=True)
def debug_logs(caplog):
    caplog.set_level(logging.DEBUG)


def test_dead_serve_live_desktop(dashboard, ready, monkeypatch):
    import psutil

    home, _, privacy = ready
    dashboard(pid=712345)
    dashboard("desktop-serve", pid=712346)

    def lookup(pid):
        if pid == 712345:
            raise psutil.NoSuchProcess(pid)
        assert pid == 712346
        return SimpleNamespace(pid=pid)

    monkeypatch.setattr(psutil, "Process", lookup)
    assert privacy.check(home).failed["M6"]["installation"] == {"dashboard (running)"}


@pytest.mark.parametrize("field,value", [
    ("role", "desktop-serve"), ("protocolVersion", 2), ("protocolVersion", True),
    ("port", True), ("port", None), ("host", ""), ("updatedAt", ""),
    ("tokenFingerprint", ""), ("createTime", True),
])
def test_dead_dashboard_shape(dashboard, ready, monkeypatch, field, value):
    import psutil

    def dead(pid):
        raise psutil.NoSuchProcess(pid)

    home, _, privacy = ready
    monkeypatch.setattr(psutil, "Process", dead)
    path = dashboard()
    assert not privacy.check(home).failed
    data = json.loads(path.read_text())
    data[field] = value
    path.write_text(json.dumps(data))
    assert privacy.check(home).failed["M6"]["installation"] == {"dashboard record or process"}


@pytest.mark.parametrize("case", ["syntax", "directory", "dangling"])
def test_invalid_dashboard_path(dashboard, ready, case):
    home, _, privacy = ready
    path = dashboard()
    path.unlink()
    if case == "syntax":
        path.write_text("{")
    elif case == "directory":
        path.mkdir()
    else:
        path.symlink_to(path.with_name("missing"))
    assert privacy.check(home).failed["M6"]["installation"] == {"dashboard record or process"}


def test_dashboard_field_privacy(dashboard, ready, cloud, capsys, caplog):
    home, provider, privacy = ready
    fields = dict(pid=897654, host="host-marker.invalid", port=58391, home="/home-marker",
                  tokenFingerprint="deadcafe9876abcd", createTime=1723456789.25,
                  updatedAt="2025-04-03T12:34:56Z", profiles=["profile-marker"],
                  startTime=87456321, bootEpoch="epoch-marker")
    dashboard(**fields)
    result = call(provider, caller_gsk=KEY)
    assert result == {"ok": False, "error": {"code": PRIVATE, "retryable": False}}
    assert provider.prefetch("note", session_id="conversation") == ""
    assert provider.post_setup(home, {}) is None
    with pytest.raises(privacy.Refused, match=f"^{PRIVATE}$") as error:
        privacy.setup_operation(home)
    captured = capsys.readouterr()
    assert "dashboard (running)" in captured.out and not cloud.requests
    observed = (captured.out + captured.err + repr(result) + str(error.value)
                + repr(error.value.inspection.failed) + caplog.text
                + repr([vars(record) for record in caplog.records]))
    for marker in (*fields.values(), *fields["profiles"]):
        assert str(marker) not in observed


def test_dashboard_stale_advice(dashboard, ready, capsys):
    home, provider, _ = ready
    dashboard()
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert "dashboard (running)" in output
    assert "If none is running" in output and "stop it cleanly" in output


def test_missing_host_import(ready, monkeypatch):
    home, _, privacy = ready
    monkeypatch.delattr(profiles, "profiles_to_serve")
    assert not privacy.check(home).failed


@pytest.mark.parametrize("source", ["current", "gateway", "service"])
def test_profile_found_first(ready, monkeypatch, capsys, source):
    home, _, privacy = ready
    target = home / "profiles" / "work"
    (target / "plugins" / CONNECTOR).mkdir(parents=True)
    if source == "gateway":
        monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", lambda **kw: [123])
    elif source == "service":
        (home.parent / "user").mkdir()
        (home.parent / "user" / "hermes-gateway.service").write_text(f"Environment=HERMES_HOME={target}")
    inspection = privacy.check(target if source == "current" else home)
    inspection.refuse()
    output = capsys.readouterr().out
    assert "- M8:" in output and "--profile" not in output
    assert ("- M9:" in output) == (source == "service")


@pytest.mark.parametrize("listed", [False, True])
def test_other_root_profile(ready, monkeypatch, capsys, listed):
    home, _, privacy = ready
    root = home.parent / "custom"
    target = root / "profiles" / "work"
    (target / "plugins" / CONNECTOR).mkdir(parents=True)
    if listed:
        monkeypatch.setattr(profiles, "profiles_to_serve", lambda *a, **kw: [("work", target)])
    else:
        monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", lambda **kw: [123])
    assert not privacy.check(home).failed


@pytest.mark.parametrize("name", ["Work", "a.b", "default"])
def test_invalid_profile_command(ready, cloud, capsys, name):
    home, provider, _ = ready
    (home / "profiles" / name / "plugins" / CONNECTOR).mkdir(parents=True)
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert "- M8:" in output and f"profiles/{name}" in output and "Remove it with:" not in output
    denied(provider, cloud)


def test_escape_control_characters(ready, cloud, capsys):
    home, provider, _ = ready
    name = "bad\r\a\x9b\u202ename"
    (home / "plugins" / name).mkdir()
    rule, _, output = plugin_refusal(home, provider, cloud, capsys)
    assert r"plugins/bad\x0d\x07\x9b\u202ename" in rule
    assert all(c not in output for c in "\r\a\x9b\u202e")


@pytest.fixture
def stock_services(ready, tmp_path, monkeypatch):
    from hermes_platform.resolver import known_dirs

    # Hermes 1.0.0 known_dirs.py Linux tuples, with the system root under tmp_path.
    user = ("$XDG_CONFIG_HOME/systemd/user/hermes-gateway*.service",
            "~/.config/systemd/user/hermes-gateway*.service")
    system = (str(tmp_path / "etc/systemd/system/hermes-gateway*.service"),)
    monkeypatch.setattr(known_dirs, "gateway_service_definition_globs", lambda: user)
    monkeypatch.setattr(known_dirs, "system_gateway_service_definition_globs", lambda: system)
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr("hermes_constants.account_default_hermes_home",
                        lambda: tmp_path / "account" / ".hermes")

    def unit(directory, key="TELEGRAM_BOT_TOKEN"):
        target = tmp_path / key
        target.mkdir()
        (target / ".env").write_text(f"{key}=synthetic\n")
        directory.mkdir(parents=True)
        (directory / "hermes-gateway-work.service").write_text(f'Environment="HERMES_HOME={target}"')

    return unit


def test_stock_services_without_xdg(ready, stock_services):
    home, _, privacy = ready
    assert not privacy.check(home).failed


def test_stock_services_xdg(ready, stock_services, tmp_path, monkeypatch):
    home, _, privacy = ready
    xdg = tmp_path / "xdg"
    monkeypatch.setenv("XDG_CONFIG_HOME", str(xdg))
    stock_services(xdg / "systemd/user")
    names = privacy.check(home).failed["M9"]["installation"]
    assert len(names) == 1 and next(iter(names)).endswith("/hermes-gateway-work.service")


def test_stock_services_both_homes(ready, stock_services, tmp_path):
    home, _, privacy = ready
    stock_services(tmp_path / ".config/systemd/user")
    stock_services(tmp_path / "account/.config/systemd/user", "DISCORD_BOT_TOKEN")
    names = privacy.check(home).failed["M9"]["installation"]
    assert names == {str(root / ".config/systemd/user/hermes-gateway-work.service")
                     for root in (tmp_path, tmp_path / "account")}


def test_stock_services_system(ready, stock_services, tmp_path):
    home, _, privacy = ready
    stock_services(tmp_path / "etc/systemd/system")
    names = privacy.check(home).failed["M9"]["installation"]
    assert len(names) == 1 and next(iter(names)).endswith("/hermes-gateway-work.service")


@pytest.mark.parametrize("name", ["test", "sudo"])
def test_reserved_profile_command(ready, cloud, capsys, name):
    home, provider, _ = ready
    (home / "profiles" / name / "plugins" / CONNECTOR).mkdir(parents=True)
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert "- M8:" in output and f"profiles/{name}" in output and "Remove it with:" not in output
    denied(provider, cloud)


def test_stale_advice_private_computer(dashboard, ready, capsys):
    home, provider, _ = ready
    dashboard()
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert "- M6:" in output
    assert "On a private computer, start hermes dashboard" in output


@pytest.mark.parametrize("module, name", [
    ("hermes_cli.profiles", "_RESERVED_NAMES"),
    ("hermes_constants", "PROFILE_ID_RE"),
])
def test_missing_profile_validation_name(ready, cloud, monkeypatch, capsys, module, name):
    home, provider, _ = ready
    (home / "plugins" / CONNECTOR).mkdir(parents=True)
    (second(home, monkeypatch) / "plugins" / "example").mkdir(parents=True)
    monkeypatch.setenv("HERMES_DASHBOARD_PUBLIC_URL", "https://dashboard.invalid")
    _, _, original = plugin_refusal(home, provider, cloud, capsys)
    command = "  Remove it with: hermes --profile parked plugins remove example\n"
    assert command not in original and "- M8:" in original

    monkeypatch.delattr(importlib.import_module(module), name)
    _, following, output = plugin_refusal(home, provider, cloud, capsys)
    assert output == original
    assert following[:2] == [REMOVE + CONNECTOR, MOBILE_NOTICE]
    assert "- M6:" in output and "Nothing saved." in output
    assert "--profile" not in output and "Traceback" not in output
