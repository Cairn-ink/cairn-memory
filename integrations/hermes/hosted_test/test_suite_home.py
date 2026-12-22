"""Resolve session paths before the per-test home and gateway fixtures take over."""
import os
from pathlib import Path
import tempfile

import pytest


def resolve_suite_paths():
    root = pytest._cairn_hermes_home.parent
    assert root == root.resolve()

    def inside(path):
        assert path is not None
        candidate = Path(path)
        assert candidate.is_relative_to(root) and ".." not in candidate.parts
        assert candidate.resolve().is_relative_to(root)

    for key in (
        "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HERMES_REAL_HOME", "HERMES_HOME",
        "HERMES_MANAGED_DIR", "HERMES_RUNTIME_DIR", "HERMES_SHARED_AUTH_DIR", "XDG_RUNTIME_DIR",
        "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_DIRS",
        "XDG_DATA_DIRS", "TMPDIR", "TMP", "TEMP",
    ):
        inside(os.environ[key])
    # Agent bootstrap can publish a fresh scratch marker under its temporary profile.
    if "HERMES_SCRATCH_DIR" in os.environ:
        inside(os.environ["HERMES_SCRATCH_DIR"])
    assert not {"HERMES_DATA_DIR_SUFFIX", "HERMES_GATEWAY_LOCK_DIR",
                "HERMES_INSTALL_STATE_DIR", "HOMEDRIVE", "HOMEPATH", "SUDO_USER"} & os.environ.keys()

    import hermes_constants as homes
    from agent import acp_client, skill_bundles
    from agent.secret_sources import _cache
    from gateway import control_socket, host_rendezvous, status, systemd_scope
    from hermes_cli import (
        _startup_fast, auth_nous, config, env_loader, gateway, gateway_migrate, gateway_multiplex_mode,
        gateway_windows, gui_uninstall, kanban_db, linux_desktop_entry, managed_scope, profiles,
        update_restart_recovery, update_stage, webapp_access,
    )
    from hermes_platform.resolver import known_dirs
    from persistence.sqlite._state import guard
    from pm import environments, paths
    from tools import browser_harness_dirs

    for resolve in (
        Path.home, tempfile.gettempdir, homes.get_real_home, homes._get_platform_default_hermes_home,
        homes.get_process_hermes_home, homes.get_routing_process_hermes_home, homes.get_hermes_home,
        homes.hermes_home_key, homes.get_default_hermes_root, homes.get_config_path, homes.get_env_path,
        homes.get_skills_dir, _startup_fast._default_home, _startup_fast._resolved_home,
        acp_client._resolve_home_dir, config.get_config_path, config.get_env_path, env_loader._process_hermes_home,
        managed_scope.get_managed_dir, profiles._get_profiles_root, profiles._get_default_hermes_home,
        profiles._get_active_profile_path, profiles._get_wrapper_dir, guard._real_platform_state_root,
        status._get_process_hermes_home, status._get_pid_path, status._get_runtime_status_path,
        status._get_gateway_lock_path, status._get_lock_dir, host_rendezvous.host_state_dir,
        update_restart_recovery._host_state_dir, update_stage._process_home, gateway.user_systemd_unit_dir,
        gateway._user_runtime_dir, gateway_migrate._default_home, gateway_multiplex_mode._default_profile_home,
        gateway_windows._hermes_home, gateway_windows._startup_dir, webapp_access.gateway_home,
        gui_uninstall.desktop_userdata_dir, linux_desktop_entry._xdg_data_home, linux_desktop_entry.desktop_entry_path,
        _cache.resolve_cache_home, auth_nous._nous_shared_auth_dir, auth_nous._nous_shared_store_path,
        environments.dependency_home_root, environments.installs_root, paths.store_root, paths.writable_store_root,
        paths.partials_root, paths.facts_path, skill_bundles._bundles_dir, kanban_db.kanban_home,
        kanban_db.boards_root, kanban_db.current_board_path, kanban_db.kanban_db_path,
        kanban_db.workspaces_root, kanban_db.attachments_root,
    ):
        inside(resolve())

    profile = homes.get_hermes_home()
    inside(homes.hermes_root_for_environment(os.environ))
    inside(homes.get_subprocess_home() or Path.home())
    inside(homes.get_scratch_dir(prune=False))
    inside(homes.get_hermes_dir("platforms/pairing", "pairing"))
    inside(profiles.get_profile_dir("default"))
    inside(profiles.resolve_profile_env("default"))
    inside(profiles.profile_root_for_env_home(str(profile), profile))
    inside(environments.install_state_dir(root))
    inside(environments.own_install_state_dir(root))
    inside(environments.runtime_facts_path(root))
    inside(browser_harness_dirs._harness_home(os.environ))
    for path in homes.iter_hermes_node_dirs():
        inside(path)
    for pattern in (*known_dirs.machine_marker_files(), *known_dirs.hermes_home_globs(),
                    *known_dirs.gateway_service_definition_globs()):
        inside(os.path.expanduser(os.path.expandvars(pattern)))
    if os.name == "posix":
        inside(control_socket._private_runtime_dir())
        if len(tempfile.gettempdir()) <= homes.SOCKET_TMPDIR_MAX_LEN and os.uname().sysname == "Linux":
            inside(homes.socket_safe_tmpdir())
        inside(browser_harness_dirs.private_user_runtime_dir())
        inside(systemd_scope.systemd_user_bus_env()["XDG_RUNTIME_DIR"])


@pytest.fixture(scope="module")
def session_paths():
    resolve_suite_paths()


def test_hosted_paths(session_paths):
    assert Path.home() == pytest._cairn_hermes_home
