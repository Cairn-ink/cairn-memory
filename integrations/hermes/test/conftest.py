import pytest


def pytest_addoption(parser):
    parser.addoption("--cairn-executable", required=True)
    parser.addoption("--cairn-node", required=True)


@pytest.fixture(autouse=True)
def isolated_host(tmp_path, monkeypatch):
    monkeypatch.delenv("HERMES_MANAGED_DIR", raising=False)
    from gateway import host_rendezvous
    from hermes_platform.resolver import known_dirs

    monkeypatch.setattr(host_rendezvous, "host_state_dir", lambda: tmp_path)
    monkeypatch.setattr(known_dirs, "gateway_service_definition_globs",
                        lambda: (str(tmp_path / "user" / "*.service"),))
    monkeypatch.setattr(known_dirs, "system_gateway_service_definition_globs",
                        lambda: (str(tmp_path / "system" / "*.service"),))
