import atexit
import os
from pathlib import Path
import shutil
import tempfile

import pytest

# Both suites share one home. Register first so Hermes runs its exit handlers before removal.
if not hasattr(pytest, "_cairn_hermes_home"):
    _root = Path(tempfile.mkdtemp(prefix="cairn-hermes-")).resolve()
    atexit.register(shutil.rmtree, _root, ignore_errors=True)
    _home = _root / "home"
    _home.mkdir()
    _runtime = _root / "run"
    _runtime.mkdir(mode=0o700)
    (_root / "managed").mkdir()
    os.environ["HOME"] = str(_home)
    os.environ["HERMES_HOME"] = str(_home / ".hermes")
    os.environ["HERMES_MANAGED_DIR"] = str(_root / "managed")
    os.environ["HERMES_REAL_HOME"] = os.environ["USERPROFILE"] = str(_home)
    os.environ["XDG_RUNTIME_DIR"] = str(_runtime)
    os.environ["XDG_STATE_HOME"] = str(_root / "state")
    os.environ["XDG_CONFIG_HOME"] = os.environ["XDG_CONFIG_DIRS"] = str(_root / "config")
    os.environ["XDG_DATA_HOME"] = os.environ["XDG_DATA_DIRS"] = str(_root / "data")
    os.environ["XDG_CACHE_HOME"] = str(_root / "cache")
    os.environ["APPDATA"] = str(_root / "roaming")
    os.environ["LOCALAPPDATA"] = str(_root / "local")
    os.environ["HERMES_RUNTIME_DIR"] = str(_root / "tools")
    os.environ["HERMES_SHARED_AUTH_DIR"] = str(_root / "shared")
    os.environ["TMPDIR"] = os.environ["TEMP"] = os.environ["TMP"] = str(_root)
    tempfile.tempdir = None
    for _key in (
        "HERMES_GATEWAY_LOCK_DIR", "HERMES_DATA_DIR_SUFFIX", "HERMES_SCRATCH_DIR",
        "HERMES_INSTALL_STATE_DIR", "HERMES_KANBAN_HOME", "HERMES_KANBAN_DB",
        "HERMES_KANBAN_WORKSPACES_ROOT", "HERMES_KANBAN_ATTACHMENTS_ROOT", "HERMES_BUNDLES_DIR",
        "HERMES_UPDATE_STATUS_FILE", "HERMES_DASHBOARD_FILES_ROOT", "HERMES_TUI_ACTIVE_SESSION_FILE",
        "HERMES_DESKTOP_READY_FILE", "HERMES_KERNEL_SPILL_DIR", "HERMES_RPC_DIR",
        "SUDO_USER", "HOMEDRIVE", "HOMEPATH", "DBUS_SESSION_BUS_ADDRESS", "CODEX_HOME",
        "BH_HOME", "BROWSER_HARNESS_HOME", "BH_RUNTIME_DIR", "BH_TMP_DIR",
        "OP_CONFIG_DIR", "BITWARDENCLI_APPDATA_DIR",
    ):
        os.environ.pop(_key, None)
    pytest._cairn_hermes_home = _home


def pytest_addoption(parser):
    parser.addoption("--cairn-executable", required=True)
    parser.addoption("--cairn-node", required=True)


@pytest.fixture(autouse=True)
def isolated_host(tmp_path, monkeypatch):
    monkeypatch.setattr("hermes_cli.plugin_session.session_source", lambda: "cli")
    monkeypatch.setenv("HERMES_MANAGED_DIR", str(tmp_path / "managed-scope"))
    from gateway import host_rendezvous
    from hermes_platform.resolver import known_dirs

    monkeypatch.setattr(host_rendezvous, "host_state_dir", lambda: tmp_path)
    monkeypatch.setattr(known_dirs, "gateway_service_definition_globs",
                        lambda: (str(tmp_path / "user" / "*.service"),))
    monkeypatch.setattr(known_dirs, "system_gateway_service_definition_globs",
                        lambda: (str(tmp_path / "system" / "*.service"),))
