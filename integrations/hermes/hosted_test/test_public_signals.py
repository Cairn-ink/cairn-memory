"""Profile-local public signals, exercised with synthetic Hermes state."""
import ast
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import pytest

KEY = "agent:test:local:dm:1"
CONTEXT = dict(platform="cli", agent_context="primary", gateway_session_key=KEY)


def tool(provider):
    return json.loads(provider.handle_tool_call("cairn_recall_memory", {"query": "note"}, caller_gsk=KEY))


@pytest.fixture
def bound(install, monkeypatch):
    monkeypatch.setattr("hermes_cli.plugin_session.session_source", lambda: "cli")
    home, provider, _, hosted = install(initialize=False, cap="2500")
    provider.initialize("conversation", hermes_home=home, **CONTEXT)
    return home, provider, hosted.privacy


@pytest.mark.parametrize("label", ["cli", "oneshot", "", "tui", "gui", "acp", "tool", "future", 7, None])
def test_session_source(bound, monkeypatch, cloud, label):
    home, provider, privacy = bound

    def source():
        if label is None:
            raise RuntimeError
        return label

    monkeypatch.setattr("hermes_cli.plugin_session.session_source", source)
    privacy.setup_operation(home)
    if label in ("cli", "oneshot"):
        provider.initialize("conversation", hermes_home=home, **CONTEXT)
        assert tool(provider)["ok"]
        assert "Synthetic note" in provider.prefetch("note", session_id="conversation")
    else:
        result = tool(provider)
        recall = provider.prefetch("note", session_id="conversation")
        assert result["error"]["code"] == "cairn_unsupported_context"
        assert recall == "" and not cloud.requests
        with pytest.raises(privacy.Refused, match="cairn_unsupported_context"):
            provider.initialize("conversation", hermes_home=home, **CONTEXT)


def fingerprints():
    return {k: hashlib.sha256(os.fsencode(v)).digest() for k, v in os.environ.items()}


@pytest.mark.parametrize("connected", [False, True])
def test_process_platform_and_environment(bound, monkeypatch, connected):
    home, _, privacy = bound
    if connected:
        monkeypatch.setenv("WHATSAPP_ENABLED", "1")
    before = fingerprints()
    result = privacy.check(home)
    assert fingerprints() == before
    if connected:
        assert result.failed["M3"]["current"] == {"WHATSAPP_ENABLED"}
    else:
        assert not result.failed


@pytest.mark.parametrize("answer", [(), None, "error", "platform"])
def test_connected_only(bound, monkeypatch, answer):
    from gateway.config import Platform
    home, _, privacy = bound
    reads = []

    class Config:
        def __getattribute__(self, key):
            reads.append(key)
            return object.__getattribute__(self, key)

        def get_connected_platforms(self):
            if answer == "error":
                raise RuntimeError("private-marker")
            return [Platform.TELEGRAM] if answer == "platform" else answer

    monkeypatch.setattr("gateway.config.GatewayConfig.from_dict", lambda data: Config())
    result = privacy.check(home)
    assert reads == ["get_connected_platforms"]
    assert "M3" in result.failed and "private-marker" not in repr(result.failed)
    if answer == "platform":
        assert result.failed["M3"]["current"] == {"telegram"}


@pytest.mark.parametrize("config", [{"platforms": {"telegram": {}}}, {"gateway": {"future": 1}},
                                     {"webapp": {"enabled": True}}])
def test_config_first(bound, monkeypatch, config):
    home, _, privacy = bound
    monkeypatch.setattr("hermes_cli.config_backend.read_config_doc", lambda path: config)
    monkeypatch.setattr("gateway.config.GatewayConfig.from_dict", lambda data: pytest.fail("P1 before P2"))
    assert privacy.check(home).failed


def test_yaml_bridge_does_not_change_environment(bound):
    home, _, privacy = bound
    (home / "config.yaml").write_text("require_mention: true\n")
    before = fingerprints()
    privacy.check(home)
    after = fingerprints()
    assert {k for k in before.keys() | after.keys() if before.get(k) != after.get(k)} == set()


def test_registry_without_override(bound, monkeypatch):
    home, _, privacy = bound
    monkeypatch.setattr("hermes_constants.set_hermes_home_override", lambda *_: pytest.fail("override"))
    monkeypatch.setattr("gateway.platform_registry.platform_registry.registered_names", lambda: {"future"})
    assert "M7" in privacy.check(home).failed


def test_runtime_platforms(bound, monkeypatch):
    home, _, privacy = bound
    monkeypatch.setattr("gateway.status.read_runtime_status", lambda: {"platforms": {"future": {}}})
    monkeypatch.setattr("gateway.status.live_gateway_pid_for_home", lambda path: None)
    assert "gateway_state.json platforms" in privacy.check(home).failed["M7"]["current"]


def test_late_token_and_live_gateway(bound, monkeypatch, cloud):
    home, provider, privacy = bound
    operation = privacy.Operation(home, {}, provider._hosted, caller={"caller_gsk": KEY})
    (home / ".env").write_text("TELEGRAM_BOT_TOKEN=synthetic-late-token\n")
    assert "TELEGRAM_BOT_TOKEN" not in os.environ
    operation.verify()
    assert tool(provider)["ok"]
    cloud.requests.clear()
    seen = []
    monkeypatch.setattr("gateway.status.live_gateway_pid_for_home", lambda path: seen.append(path) or 42)
    with pytest.raises(privacy.Refused, match="cairn_agent_not_private"):
        operation.verify()
    assert tool(provider)["error"]["code"] == "cairn_agent_not_private"
    assert not cloud.requests and seen == [home, home]


def test_own_gateway_process(bound, monkeypatch, cloud):
    home, provider, privacy = bound
    operation = privacy.Operation(home, {}, provider._hosted, caller={"caller_gsk": KEY})
    monkeypatch.setattr("gateway.status.live_gateway_pid_for_home", lambda path: os.getpid())
    operation.verify()
    assert tool(provider)["ok"]
    assert "Synthetic note" in provider.prefetch("note", session_id="conversation")
    cloud.requests.clear()
    monkeypatch.setattr("gateway.status.read_runtime_status", lambda: {"platforms": {"telegram": {"state": "connecting"}}})
    with pytest.raises(privacy.Refused, match="cairn_agent_not_private") as refused:
        operation.verify()
    assert set(refused.value.inspection.failed) == {"M7"}
    assert tool(provider)["error"]["code"] == "cairn_agent_not_private"
    assert provider.prefetch("note", session_id="conversation") == ""
    assert not cloud.requests
    monkeypatch.setattr("gateway.status.read_runtime_status", lambda: None)
    monkeypatch.setattr("gateway.status.live_gateway_pid_for_home", lambda path: os.getpid() + 1)
    with pytest.raises(privacy.Refused, match="cairn_agent_not_private") as refused:
        operation.verify()
    assert set(refused.value.inspection.failed) == {"M10"}


@pytest.mark.parametrize("kind", ["folder", "enabled", "entry", "project"])
def test_plugin_sources(bound, monkeypatch, kind):
    from gateway.config import load_gateway_config
    home, _, privacy = bound
    if kind == "folder":
        folder = home / "plugins" / "future"
        folder.mkdir()
        (folder / "plugin.yaml").write_text("name: future\nkind: platform\n")
    elif kind == "enabled":
        (home / "config.yaml").write_text("plugins: {enabled: [future]}")
    elif kind == "entry":
        monkeypatch.setattr(privacy.metadata, "entry_points", lambda *, group: [SimpleNamespace(name="future")])
    else:
        monkeypatch.setenv("HERMES_ENABLE_PROJECT_PLUGINS", "1")
    assert load_gateway_config().get_connected_platforms() == []
    assert "M4" in privacy.check(home).failed


def test_approval_size_only(bound):
    home, _, privacy = bound
    path = home / "pairing" / "future-approved.json"
    path.parent.mkdir(exist_ok=True)
    path.touch()
    assert not privacy.check(home).failed
    path.write_text("{}")
    assert "M5" in privacy.check(home).failed


def test_default_plugin_removals(bound, capsys):
    home, provider, _ = bound
    names = ["hermes-mobile-app-connector", "qqbot", "weixin"]
    for name in names + ["aaa", "aab", "aac"]:
        (home / "plugins" / name).mkdir()
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    for name in names:
        assert f"hermes plugins remove {name}\n" in output


def test_dashboard_shape(bound):
    from gateway import host_rendezvous as hr
    home, _, privacy = bound
    hr.record_path(hr.ROLE_SERVE).write_text("{}")
    assert "M6" in privacy.check(home).failed


def test_idle_webhook(bound):
    home, _, privacy = bound
    (home / "webhook_subscriptions.json").write_text('{"hook":{}}')
    assert not privacy.check(home).failed


@pytest.mark.parametrize("kind", ["profile", "root", "native", "unit", "plist", "unreadable"])
def test_one_home(bound, monkeypatch, tmp_path, kind):
    home, _, privacy = bound
    if kind == "profile":
        (home / "profiles").mkdir(exist_ok=True)
        (home / "profiles" / "extra").touch()
    elif kind == "root":
        monkeypatch.setattr("hermes_constants.get_default_hermes_root", lambda: tmp_path)
    elif kind == "native":
        (tmp_path / ".hermes").mkdir(exist_ok=True)
    else:
        folder = tmp_path / "system"
        folder.mkdir()
        if kind == "unreadable":
            folder.chmod(0)
        elif kind == "plist":
            monkeypatch.setattr("hermes_platform.resolver.known_dirs.gateway_service_definition_globs",
                                lambda: (str(folder / "ai.hermes.gateway*.plist"),))
            (folder / "ai.hermes.gateway.plist").touch()
        else:
            (folder / "hermes-gateway.service").symlink_to("absent")
    try:
        expected = "M9" if kind in ("unit", "plist") else "M8"
        assert ("M1" if kind == "unreadable" else expected) in privacy.check(home).failed
    finally:
        if kind == "unreadable":
            folder.chmod(0o700)


def test_named_flags_only(bound, monkeypatch):
    home, _, privacy = bound
    monkeypatch.setenv("CUSTOM_ALLOW_ALL_USERS", "")
    monkeypatch.setenv("MSGRAPH_WEBHOOK_SECRET", "synthetic")
    original = type(os.environ).__getitem__

    def guard(self, key):
        if key == "MSGRAPH_WEBHOOK_SECRET":
            pytest.fail("credential read")
        return original(self, key)

    monkeypatch.setattr(type(os.environ), "__getitem__", guard)
    failed = privacy.check(home).failed
    assert failed["M6"]["current"] == {"CUSTOM_ALLOW_ALL_USERS"}


@pytest.mark.parametrize("section", ["telegram", "api_server"])
def test_explicit_tuning_block(bound, section):
    from hermes_cli.config import DEFAULT_CONFIG

    home, _, privacy = bound
    path = home / "config.yaml"
    if section == "api_server":
        default = DEFAULT_CONFIG["gateway"]["api_server"]
        path.write_text(json.dumps({"gateway": {"api_server": default}}))
        assert not privacy.check(home).failed
        for block in ({}, {**default, "max_concurrent_runs": default["max_concurrent_runs"] + 1}):
            path.write_text(json.dumps({"gateway": {"api_server": block}}))
            assert "M2" in privacy.check(home).failed
    else:
        path.write_text(json.dumps({section: DEFAULT_CONFIG[section]}))
        assert "M2" in privacy.check(home).failed


@pytest.mark.parametrize("root", ["[]", "false", "0", "hermes", "- memory"])
def test_non_mapping_root(bound, root):
    home, _, privacy = bound
    path = home / "config.yaml"
    path.write_text(root)
    assert privacy.check(home).failed["M2"]["current"] == {"config.yaml"}
    path.write_text("")
    assert not privacy.check(home).failed


def test_webapp_fallback(bound):
    from hermes_cli.config import load_config_readonly
    from hermes_cli.config_read_errors import FailedConfigRead

    home, _, privacy = bound
    path = home / "config.yaml"
    path.write_text("webapp: {enabled: true}\n")
    assert load_config_readonly()["webapp"]["enabled"] is True
    path.write_text("- memory\n- webapp\n")
    fallback = load_config_readonly()
    assert isinstance(fallback, FailedConfigRead) and fallback["webapp"]["enabled"] is True
    assert "M2" in privacy.check(home).failed


def test_merge_fallback(bound):
    from hermes_cli.config import load_config_readonly
    from hermes_cli.config_read_errors import FailedConfigRead, get_active_config_parse_failure

    home, _, privacy = bound
    path = home / "config.yaml"
    path.write_text("max_turns: 5\nagent: x\n")
    assert isinstance(load_config_readonly(), FailedConfigRead)
    assert get_active_config_parse_failure() is not None
    assert privacy.check(home).failed["M2"]["current"] == {"config.yaml fallback"}
    path.write_text("max_turns: 5\nagent: {}\n")
    assert get_active_config_parse_failure() is None
    assert not privacy.check(home).failed


@pytest.mark.parametrize("case", ["import", "missing", "noncallable", "required", "raises", "empty"])
def test_fallback_signal(bound, monkeypatch, case):
    from hermes_cli import config_read_errors

    home, provider, privacy = bound
    operation = privacy.Operation(home, {}, provider._hosted, caller={"caller_gsk": KEY})
    operation.verify()

    def broken():
        raise RuntimeError("private-marker")

    name = "get_active_config_parse_failure"
    if case == "import":
        monkeypatch.setitem(sys.modules, config_read_errors.__name__, None)
    elif case == "missing":
        monkeypatch.delattr(config_read_errors, name)
    else:
        values = {"noncallable": None, "required": lambda arg: None, "raises": broken, "empty": lambda: ""}
        monkeypatch.setattr(config_read_errors, name, values[case])
    for verify in (lambda: privacy.setup_operation(home), operation.verify):
        with pytest.raises(privacy.Refused) as refused:
            verify()
        assert refused.value.inspection.failed["M2"]["current"] == {"config.yaml fallback"}


def assert_no_canary(provider, canary):
    from collections.abc import Mapping
    from types import ModuleType

    package = provider.__class__.__module__
    seen = {}

    def walk(value):
        if id(value) in seen:
            return
        seen[id(value)] = value
        if isinstance(value, (str, bytes, bytearray)):
            assert canary not in str(value)
        elif isinstance(value, Mapping):
            for key, item in value.items():
                walk(key)
                walk(item)
        elif isinstance(value, (tuple, list, set, frozenset)):
            for item in value:
                walk(item)
        elif not isinstance(value, ModuleType) and hasattr(value, "__dict__"):
            if (getattr(value, "__module__", "") or "").startswith(package) or isinstance(value, SimpleNamespace):
                walk(vars(value))

    walk(vars(provider))
    for name, module in list(sys.modules.items()):
        if name == package or name.startswith(package + "."):
            for key, value in vars(module).items():
                if key != "__builtins__":
                    walk(value)


@pytest.mark.parametrize("rollback", [False, True])
def test_setup_argument(install, cloud, monkeypatch, caplog, capsys, rollback):
    from copy import deepcopy
    from hermes_cli import config
    from hermes_yaml import safe_load

    home, provider, _, hosted = install(configured=False)
    path = home / "config.yaml"
    literal = "${CAIRN_SETUP_CANARY}"
    canary = "synthetic-setup-value"
    path.write_text('model: {api_key: "${CAIRN_SETUP_CANARY}"}\nmemory: {provider: previous}\n')
    monkeypatch.setenv("CAIRN_SETUP_CANARY", canary)
    argument = config.load_config()
    assert argument["model"]["api_key"] == canary
    original = deepcopy(argument)
    activated = deepcopy(original)
    activated["memory"]["provider"] = "cairn"
    answers = iter(["hosted", cloud.endpoint])
    monkeypatch.setattr("builtins.input", lambda *_: next(answers))
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: "synthetic-memory-token")
    saves = []
    save = config.save_config

    def observe(data):
        assert data is argument
        save(data)
        saves.append((deepcopy(data), path.read_text(), (home / "cairn.json").read_text()))

    def display(message):
        if rollback and message.startswith("Cairn activated."):
            raise OSError
        print(message)

    monkeypatch.setattr(config, "save_config", observe)
    monkeypatch.setattr(hosted, "print", display, raising=False)
    caplog.set_level("DEBUG")
    provider.post_setup(home, argument)
    output = capsys.readouterr()
    assert ("Cairn setup failed." if rollback else "Cairn activated.") in output.out
    assert [data for data, _, _ in saves] == ([activated, original] if rollback else [activated])
    assert argument == (original if rollback else activated)
    for data, yaml, settings in saves:
        assert canary not in yaml and canary not in settings
        document = safe_load(yaml)
        assert document["model"]["api_key"] == literal
        assert document["memory"]["provider"] == data["memory"]["provider"]
    assert path.read_text() == saves[-1][1]
    target = home / "cairn.json"
    if rollback:
        assert not target.exists()
    else:
        assert canary not in target.read_text()
    assert cloud.requests and canary not in repr(cloud.requests)
    assert canary not in caplog.text + output.out + output.err
    assert_no_canary(provider, canary)


def test_seeded_activation(install):
    from hermes_cli.config import load_config, save_config, seed_config_file

    home, _, _, hosted = install(configured=False)
    assert seed_config_file(home / "config.yaml")
    config = load_config()
    config.setdefault("memory", {})["provider"] = "cairn"
    save_config(config)
    assert not hosted.privacy.check(home).failed


def test_config_entry_point():
    root = Path(__file__).parents[1] / "cairn"
    modules = {"hermes_cli.config", "hermes_cli.config_effective", "agent.safe_worker_policy"}
    readers = {
        "load_config", "load_config_readonly", "read_raw_config", "read_raw_config_readonly",
        "read_user_config_raw", "read_config_doc", "read_config_doc_readonly", "read_yaml_layers",
        "load_gateway_config", "worker_config_snapshot", "_worker_config_snapshot", "current_secret_scope",
        "get_secret", "_expand_env_vars", "get_env_value", "get_config_path",
    }
    imports = {
        ("privacy.py", "_Profile.config"): {"hermes_cli.config.DEFAULT_CONFIG",
                                            "hermes_cli.config_backend.read_config_doc"},
        ("hosted.py", "post_setup"): {f"hermes_cli.config.{name}" for name in
                                      ("get_env_value", "remove_env_value", "save_config", "save_env_value")},
        ("hosted.py", ""): {"agent.secret_scope.get_secret"},
        ("__init__.py", ""): {"agent.secret_scope.get_secret"},
    }
    uses = {
        ("privacy.py", "_Profile.config"): {"read_config_doc"},
        ("hosted.py", "post_setup"): {"get_env_value"},
        ("hosted.py", "profile_token"): {"get_secret"},
        ("__init__.py", "CairnMemoryProvider._request"): {"get_secret"},
    }
    violations = []

    def scan(node, file, scope=""):
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            scope = f"{scope}.{node.name}".strip(".")
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            source = node.module if isinstance(node, ast.ImportFrom) else ""
            for alias in node.names:
                name = f"{source}.{alias.name}" if source else alias.name
                if name in modules or source in modules or alias.name.split(".")[-1] in readers:
                    if name not in imports.get((file, scope), ()) or alias.asname:
                        violations.append((file, node.lineno, name))
            if source in {"hermes_cli", "agent"} and any(a.name == "*" for a in node.names):
                violations.append((file, node.lineno, source))
        if isinstance(node, ast.Attribute):
            owner = ast.unparse(node.value)
            if f"{aliases.get(owner, owner)}.{node.attr}" in modules or node.attr in readers:
                violations.append((file, node.lineno, ast.unparse(node)))
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id in readers:
            if node.id not in uses.get((file, scope), ()):
                violations.append((file, node.lineno, node.id))
        for child in ast.iter_child_nodes(node):
            scan(child, file, scope)

    for path in root.rglob("*.py"):
        file = path.relative_to(root).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=file)
        aliases = {a.asname: a.name for node in ast.walk(tree) if isinstance(node, ast.Import)
                   for a in node.names if a.asname and a.name in {"hermes_cli", "agent"}}
        scan(tree, file)
    assert not violations


def worker_check(home):
    import importlib.util

    def offline(event, args):
        if event in {"socket.connect", "socket.getaddrinfo"}:
            raise RuntimeError

    sys.addaudithook(offline)
    from agent.safe_worker_policy import _bind_worker_config

    assert "hermes_cli.config" not in sys.modules
    secret = "synthetic-worker-value"
    _bind_worker_config({"memory": {"provider": "cairn"}, "model": {"api_key": secret}})
    import hermes_constants
    from gateway import host_rendezvous
    from hermes_platform.resolver import known_dirs

    hermes_constants.account_default_hermes_home = lambda: home
    host_rendezvous.host_state_dir = lambda: home
    known_dirs.gateway_service_definition_globs = lambda: ()
    known_dirs.system_gateway_service_definition_globs = lambda: ()
    home.mkdir()
    literal = "${CAIRN_WORKER_CANARY}"
    (home / "config.yaml").write_text(json.dumps({"memory": {"provider": "cairn"}, "model": {"api_key": literal}}))
    spec = importlib.util.spec_from_file_location("privacy", Path(__file__).parents[1] / "cairn" / "privacy.py")
    privacy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(privacy)
    held = []

    def trace(frame, event, result):
        if event == "return" and frame.f_code is privacy._Profile.config.__code__:
            data = frame.f_locals.get("data", {})
            held.append((data.get("model", {}).get("api_key") == literal, secret in repr(data)))

    sys.setprofile(trace)
    try:
        privacy._Profile(privacy.Inspection(), "current").config(home)
        privacy.check(home)
    finally:
        sys.setprofile(None)
    print(held == [(True, False), (True, False)])


def test_worker_config(tmp_path):
    home = tmp_path / ".hermes"
    script = "import runpy, sys, pathlib; runpy.run_path(sys.argv[1])['worker_check'](pathlib.Path(sys.argv[2]))"
    process = subprocess.run([sys.executable, "-B", "-c", script, __file__, str(home)],
                             capture_output=True, text=True, stdin=subprocess.DEVNULL,
                             env={"HOME": str(tmp_path), "HERMES_HOME": str(home),
                                  "HERMES_MANAGED_DIR": str(tmp_path / "managed"),
                                  "PATH": os.environ["PATH"], "TMPDIR": str(tmp_path), "LANG": "C.UTF-8"})
    assert process.returncode == 0
    assert process.stdout.strip() == "True"


@pytest.mark.parametrize("case", ["config", "missing", "permission", "env"])
def test_managed_layer(bound, monkeypatch, tmp_path, case):
    from hermes_cli.managed_scope import get_managed_dir

    home, provider, privacy = bound
    default = tmp_path / "default"
    default.mkdir()
    (default / "config.yaml").touch()
    monkeypatch.setattr(privacy, "_DEFAULT_MANAGED_DIR", default, raising=False)
    directory = tmp_path / "override"
    config = directory / "config.yaml"
    if case != "missing":
        directory.mkdir()
    if case == "env":
        (directory / ".env").write_text("TELEGRAM_BOT_TOKEN=synthetic")
    monkeypatch.setenv("HERMES_MANAGED_DIR", f"  {directory}  ")
    expected = get_managed_dir()
    assert expected == (None if case == "missing" else directory)
    operation = privacy.Operation(home, {}, provider._hosted, caller={"caller_gsk": KEY})
    operation.verify()
    if case == "config":
        config.touch()
    probes = []
    original = Path.stat

    def observe(path, *args, **kwargs):
        if path in (config, default / "config.yaml"):
            probes.append(path)
            if case == "permission":
                raise PermissionError
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", observe)
    for verify in (lambda: privacy.setup_operation(home), operation.verify):
        probes.clear()
        if case in ("config", "permission"):
            with pytest.raises(privacy.Refused) as refused:
                verify()
            assert set(refused.value.inspection.failed) == {"M11"}
        else:
            verify()
        assert set(probes) == {config}
        selected = probes[0].parent
        assert (selected if selected.is_dir() else None) == expected

    # Hermes skips its default under pytest. Exercise Cairn's default separately.
    monkeypatch.setenv("HERMES_MANAGED_DIR", "  ")
    assert "M11" in privacy.check(home).failed


def audit(home):
    import shutil

    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from gateway import host_rendezvous
    from hermes_cli import gateway, plugin_session, version_info
    from importlib import metadata
    from hermes_yaml import safe_load
    from packaging.version import Version
    from hermes_platform.resolver import known_dirs
    from plugins.memory import load_memory_provider
    import hermes_constants

    shutil.copytree(Path(__file__).parents[1] / "cairn", home / "plugins" / "cairn")
    (home / "config.yaml").write_text('memory: {provider: cairn}\nmodel: {api_key: "${CAIRN_AUDIT_CANARY}"}')
    managed = Path(os.environ["HERMES_MANAGED_DIR"]) / "config.yaml"
    managed.parent.mkdir()
    provider = load_memory_provider("cairn")
    provider.save_config({"mode": "hosted", "api_endpoint": "https://example.invalid"}, str(home))
    service = home.parent / "units"
    service.mkdir()
    unit = service / "hermes-gateway.service"
    host_rendezvous.host_state_dir = lambda: home
    hermes_constants.account_default_hermes_home = lambda: home
    known_dirs.gateway_service_definition_globs = lambda: (str(service / "hermes-gateway*.service"),)
    known_dirs.system_gateway_service_definition_globs = lambda: ()
    gateway.find_gateway_pids = lambda **kw: [os.getpid()]
    plugin_session.session_source = lambda: "cli"
    Version(version_info.get_version_info().base_version)
    provider.initialize("conversation", hermes_home=home, **CONTEXT)
    names = {".env", "auth.json", "gateway.json", "webhook_subscriptions.json", unit.name}
    for name in names - {unit.name}:
        (home / name).write_text("X=fixture" if name == ".env" else "{}")
    unit.write_text(f'Environment="HERMES_HOME={home}"')
    events = []
    violations = []

    def hook(event, args):
        if event in ("socket.connect", "socket.getaddrinfo"):
            raise AssertionError("unexpected network")
        if event in ("open", "os.listdir", "os.scandir"):
            events.append((event, args[0]))

    sys.addaudithook(hook)
    # Measure Python package discovery separately for the additional full check.
    metadata.entry_points(group="hermes_agent.plugins")
    safe_load("name: cairn")
    package_dirs = {raw for event, raw in events if event in ("os.listdir", "os.scandir")}
    privacy = sys.modules[provider.__class__.__module__].privacy
    operation = privacy.Operation(home, {}, provider._hosted, caller={"caller_gsk": KEY})
    environ = type(os.environ)
    getitem, get = environ.__getitem__, environ.get
    reads = set()
    calls = set()
    mappings = []

    def record(method):
        def wrapped(self, key, *args):
            reads.add(key)
            return method(self, key, *args)
        return wrapped

    def trace(frame, event, result):
        if event == "call" and frame.f_globals.get("__name__") == "agent.secret_scope":
            calls.add(frame.f_code.co_name)
        if event == "return" and frame.f_code is privacy._Profile.config.__code__:
            data = frame.f_locals.get("data", {})
            mappings.append((data.get("model", {}).get("api_key") == "${CAIRN_AUDIT_CANARY}",
                             "synthetic-audit-value" in repr(data)))

    for phase in ("setup", "tool", "loader", "setup_verify", "bound_verify", "managed"):
        if phase == "loader":
            unit.unlink()
            (home / "gateway.json").unlink()
        if phase == "managed":
            managed.write_text("{}")
        before = fingerprints()
        events.clear()
        reads.clear()
        calls.clear()
        mappings.clear()
        environ.__getitem__, environ.get = record(getitem), record(get)
        sys.setprofile(trace)
        try:
            if phase == "setup":
                provider.post_setup(home, {})
            elif phase == "tool":
                result = tool(provider)
            elif phase == "setup_verify":
                privacy.setup_operation(home)
            elif phase == "bound_verify":
                operation.verify()
            elif phase == "managed":
                layered = privacy.check(home)
            else:
                inspection = privacy.check(home)
        finally:
            sys.setprofile(None)
            environ.__getitem__, environ.get = getitem, get
        bad = calls & {"current_secret_scope", "get_secret"}
        bad.update(reads & {"CAIRN_AUDIT_CANARY"})
        if fingerprints() != before:
            bad.add("environment changed")
        if phase not in ("setup", "tool") and not mappings:
            bad.add("missing mapping")
        if any(not literal for literal, _ in mappings):
            bad.add("missing literal")
        if any(expanded for _, expanded in mappings):
            bad.add("expanded mapping")
        if phase == "managed" and set(layered.failed) != {"M11"}:
            bad.add("missing M11")
        configs = set()
        for event, raw in events:
            if isinstance(raw, int) and event == "open":
                continue
            path = Path(os.fsdecode(raw or ".")).absolute()
            if event == "open":
                if path.name == "config.yaml":
                    configs.add(path)
                if path == managed or path.name in names or path.match("/proc/*/environ"):
                    bad.add(path.name)
            elif not path.is_relative_to(home) and path != service:
                if phase in ("setup", "tool") or raw not in package_dirs:
                    bad.add(str(path))
        if configs != ({home / "config.yaml"} if mappings else set()):
            bad.add("unexpected config.yaml access")
        print(phase, len(events), sorted(bad), flush=True)
        if bad:
            violations.append(phase)
    assert not violations
    assert result["error"]["code"] == "cairn_agent_not_private"
    assert not inspection.failed


@pytest.mark.parametrize("mode", ["local", "hosted"])
def test_setup_warning(install, cloud, monkeypatch, capsys, mode):
    home, provider, _, hosted = install(configured=False)
    answers = iter([mode, cloud.endpoint] if mode == "hosted" else
                   [mode, sys.executable, __file__, "", "", "", ""])
    monkeypatch.setattr("builtins.input", lambda *_: next(answers))
    monkeypatch.setattr(hosted.getpass, "getpass", lambda *_: "synthetic" if mode == "hosted" else "")
    provider.post_setup(home, {})
    output = capsys.readouterr().out
    assert "Cairn activated." in output
    assert "another HERMES_HOME, a service or a container" in output
    assert "people on that channel can make it read this profile's Cairn token" in output
    assert "Don't use the plugin on such an account." in output
    assert "choose Revoke and confirm" in output


def test_audit(tmp_path):
    home = tmp_path / ".hermes"
    process = subprocess.run([sys.executable, __file__, str(home)], capture_output=True, text=True, stdin=subprocess.DEVNULL,
                             env={"HOME": str(tmp_path), "HERMES_HOME": str(home),
                                  "HERMES_MANAGED_DIR": str(tmp_path / "managed"),
                                  "CAIRN_AUDIT_CANARY": "synthetic-audit-value",
                                  "CAIRN_MEMORY_TOKEN": "synthetic-memory-token", "PATH": os.environ["PATH"],
                                  "TMPDIR": str(tmp_path), "LANG": "C.UTF-8"})
    assert process.returncode == 0, process.stdout + process.stderr
    assert "- M9:" in process.stdout and "Nothing saved." in process.stdout


if __name__ == "__main__":
    audit(Path(sys.argv[1]))
