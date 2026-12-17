import atexit
import os
from pathlib import Path
import shutil
import tempfile

import pytest

# Both suites share one home. Register first so Hermes runs its exit handlers before removal.
if not hasattr(pytest, "_cairn_hermes_home"):
    _root = Path(tempfile.mkdtemp(prefix="cairn-hermes-"))
    atexit.register(shutil.rmtree, _root)
    _home = _root / "home"
    _home.mkdir()
    os.environ["HOME"] = str(_home)
    os.environ["HERMES_HOME"] = str(_home / ".hermes")
    os.environ["HERMES_MANAGED_DIR"] = str(_root / "managed")
    for _key in ("HERMES_GATEWAY_LOCK_DIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME"):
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
