"""Read-only installation and session checks for Cairn."""
from collections import defaultdict
from collections.abc import Mapping
from contextlib import contextmanager
from importlib import metadata
from ipaddress import ip_address
import io
import json
import os
from pathlib import Path
import re
import stat
import threading

# Hermes 1.0.0 gateway_env declarations and plugin env_enablement functions.
BUNDLED = {
    "a2a": ("A2A_PORT",),
    "telegram": ("TELEGRAM_BOT_TOKEN",),
    "discord": ("DISCORD_BOT_TOKEN",),
    "slack": ("SLACK_BOT_TOKEN",),
    "mattermost": ("MATTERMOST_TOKEN",),
    "matrix": ("MATRIX_ACCESS_TOKEN", "MATRIX_PASSWORD"),
    "signal": ("SIGNAL_HTTP_URL",),
    "whatsapp": ("WHATSAPP_ENABLED",),
    "whatsapp_cloud": ("WHATSAPP_CLOUD_PHONE_NUMBER_ID", "WHATSAPP_CLOUD_ACCESS_TOKEN"),
    "email": ("EMAIL_ADDRESS", "EMAIL_PASSWORD", "EMAIL_IMAP_HOST", "EMAIL_SMTP_HOST"),
    "sms": ("TWILIO_ACCOUNT_SID",),
    "bluebubbles": ("BLUEBUBBLES_SERVER_URL", "BLUEBUBBLES_PASSWORD"),
    "buzz": ("BUZZ_RELAY_URL", "BUZZ_PRIVATE_KEY"),
    "google_chat": ("GOOGLE_CHAT_PROJECT_ID", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CHAT_SUBSCRIPTION_NAME",
                    "GOOGLE_CHAT_SUBSCRIPTION", "GOOGLE_CHAT_HTTP_EVENTS_URL", "GOOGLE_CHAT_SERVICE_ACCOUNT_JSON"),
    "irc": ("IRC_SERVER", "IRC_CHANNEL", "IRC_NICKNAME"),
    "line": ("LINE_CHANNEL_ACCESS_TOKEN", "LINE_CHANNEL_SECRET"),
    "ntfy": ("NTFY_TOPIC",),
    "photon": ("PHOTON_PROJECT_ID", "PHOTON_PROJECT_SECRET"),
    "raft": ("RAFT_PROFILE",),
    "simplex": ("SIMPLEX_WS_URL",),
    "teams": ("TEAMS_CLIENT_ID", "TEAMS_CLIENT_SECRET", "TEAMS_TENANT_ID"),
}
ENTRANCES = {
    "api_server": ("API_SERVER_KEY", "API_SERVER_ENABLED"),
    "webhook": ("WEBHOOK_ENABLED",),
    "msgraph_webhook": ("MSGRAPH_WEBHOOK_ENABLED",),
    "relay": ("GATEWAY_RELAY_URL",),
}
MOVED = {
    "homeassistant": ("HASS_TOKEN",),
    "yuanbao": ("YUANBAO_APP_ID", "YUANBAO_APP_SECRET"),
    "dingtalk": ("DINGTALK_CLIENT_ID", "DINGTALK_CLIENT_SECRET"),
    "wecom": ("WECOM_BOT_ID", "WECOM_SECRET"),
    "wecom_callback": ("WECOM_CALLBACK_CORP_ID", "WECOM_CALLBACK_CORP_SECRET"),
    "weixin": ("WEIXIN_ACCOUNT_ID", "WEIXIN_TOKEN"),
    "qqbot": ("QQ_APP_ID", "QQ_CLIENT_SECRET"),
    "feishu": ("FEISHU_APP_ID", "FEISHU_APP_SECRET"),
}
PLATFORMS = BUNDLED | MOVED | ENTRANCES
ENABLE = {key for keys in (BUNDLED | MOVED).values() for key in keys}
ACCESS = {key for keys in ENTRANCES.values() for key in keys} | {
    "HERMES_ROOM_LINK_URL", "HERMES_TUI_GATEWAY_URL", "A2A_PORT",
    "HERMES_DASHBOARD_PUBLIC_URL",
}
FLAGS = {"WHATSAPP_ENABLED", "API_SERVER_ENABLED", "WEBHOOK_ENABLED", "MSGRAPH_WEBHOOK_ENABLED"}
OFF = {"", "0", "false", "no", "off"}

# Hermes 1.0 gateway defaults and the gateway loader's top-level bridge.
GATEWAY_KEYS = frozenset("""
    unmanaged_idle_exit_seconds signal_interrupt_grace_timeout service_install_choice
    delivery_ledger platform_connect_timeout loop_watchdog loop_watchdog_probe_interval_s
    loop_watchdog_probe_timeout_s loop_watchdog_max_strikes sessiondb_loop_guard
    allow_all_users bot_loop_guard startup_watchdog startup_watchdog_timeout_seconds
    write_sessions_json multiplex_profiles auto_multiplex_migration profile_routes
    scale_to_zero restart_loop_guard respawn_storm message_timestamps max_inbound_media_bytes
    trust_env strict media_delivery_allow_dirs trust_recent_files trust_recent_files_seconds
    quick_commands stt stt_echo_transcripts group_sessions_per_user thread_sessions_per_user
    room_link_url max_concurrent_sessions systemd_watchdog_seconds streaming reset_triggers
    always_log_local filter_silence_narration session_store_max_age_days unauthorized_dm_behavior
    unauthorized_dm_decline_message platforms standalone bot_peers relay_url
""".split())


def _mapping(value):
    if not isinstance(value, Mapping):
        raise ValueError
    return value


def _file(path):
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return False
    if stat.S_ISLNK(mode):
        mode = path.stat().st_mode
    if not stat.S_ISREG(mode) or not mode & 0o444:
        raise ValueError
    return True


def _object(path):
    return _mapping(json.loads(path.read_text(encoding="utf-8")))


def _dotenv(path):
    from agent.secret_scope import load_env_file
    from dotenv.parser import parse_stream

    if not _file(path):
        return {}
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.removeprefix(b"\xef\xbb\xbf").decode("latin-1")
    # Hermes silently drops malformed bindings and returns {} on an I/O error.
    bindings = list(parse_stream(io.StringIO(text)))
    if any(b.error or (b.key and b.value is None) for b in bindings):
        raise ValueError
    parsed = load_env_file(path, for_overwrite_check=True)
    values = {b.key: b.value for b in bindings if b.key}
    if parsed != values or len(values) != sum(b.key is not None for b in bindings):
        raise ValueError
    return parsed


def _raw(path):
    from hermes_cli.config import read_user_config_raw, read_config_doc
    if not _file(path):
        return {}
    result = read_user_config_raw(path)
    # The diagnostic reader collapses a non-mapping root to {}.
    if not result:
        doc = read_config_doc(path)
        if doc is not None and (not isinstance(doc, dict) or doc):
            raise ValueError
    return result


def _children(directory):
    try:
        directory.lstat()
    except FileNotFoundError:
        return ()
    mode = directory.stat().st_mode
    if not stat.S_ISDIR(mode) or not mode & 0o444 or not mode & 0o111:
        raise ValueError
    return sorted(directory.iterdir())


class _DiscoveryError(Exception):
    """Only a fixed setting name may reach the refusal."""


@contextmanager
def _discover(setting):
    try:
        yield
    except _DiscoveryError:
        raise
    except (Exception, SystemExit):
        raise _DiscoveryError(setting) from None


def _services(account):
    from hermes_cli.gateway_service_owner import service_definition_homes
    from hermes_platform.resolver import known_dirs

    patterns = (*known_dirs.gateway_service_definition_globs(),
                *known_dirs.system_gateway_service_definition_globs())
    for pattern in patterns:
        if pattern.startswith("$XDG_CONFIG_HOME/") and not os.getenv("XDG_CONFIG_HOME"):
            continue  # ~/.config is the other user glob.
        paths = {Path(os.path.expandvars(pattern)).expanduser()}
        if pattern.startswith("~/"):
            paths.add(account / pattern[2:])
        for glob in paths:
            if not glob.is_absolute():
                raise ValueError
            for path in _children(glob.parent):
                if not path.match(glob.name):
                    continue
                if not _file(path):
                    raise ValueError
                names = service_definition_homes(path.read_text(encoding="utf-8-sig"))
                if not isinstance(names, list) or not names:
                    raise _DiscoveryError("service definition without HERMES_HOME")
                for name in names:
                    yield Path(name.strip().strip('"'))


def _gateway_homes():
    import psutil
    from hermes_cli.gateway import find_gateway_pids

    pids = find_gateway_pids(all_profiles=True)
    if not isinstance(pids, list):
        raise ValueError
    for pid in pids:
        if type(pid) is not int or pid <= 0:
            raise ValueError
        process = psutil.Process(pid)
        if hasattr(os, "getuid") and process.uids().real != os.getuid():
            continue
        name = process.environ().get("HERMES_HOME")
        if not name:
            raise _DiscoveryError("running gateway without HERMES_HOME")
        yield Path(name)


def _homes(current):
    from gateway import host_rendezvous, host_topology
    from hermes_cli.profiles import profiles_to_serve
    from hermes_constants import account_default_hermes_home, get_default_hermes_root

    homes = {}

    def add(path, label, profile=None):
        with _discover("unreadable home"):
            if not isinstance(path, Path) or not path.is_absolute():
                raise ValueError
            try:
                path.lstat()
            except FileNotFoundError:
                pass
            else:
                mode = path.stat().st_mode
                if not stat.S_ISDIR(mode) or not mode & 0o444 or not mode & 0o111:
                    raise ValueError
            resolved = path.resolve()
            if profile is not None:
                under_default = path == resolved and resolved.parent == default_profiles and resolved.name == profile
                profile = (profile, under_default)
            existing = homes.get(resolved)
            if existing is None or (profile and existing[0] != "default" and existing[1] is None):
                homes[resolved] = (label, profile)

    with _discover("default home reader"):
        root = get_default_hermes_root()
        default_profiles = root.resolve() / "profiles"
        add(root, "default")
    add(current, "current")
    with _discover("native home reader"):
        native = account_default_hermes_home()
        add(native, "native")
    with _discover("service definition reader"):
        for i, path in enumerate(_services(native.parent), 1):
            add(path, f"service {i}")
    with _discover("running gateway reader"):
        for i, path in enumerate(_gateway_homes(), 1):
            add(path, f"gateway {i}")
    with _discover("gateway topology"):
        topology = host_topology.host_gateway_topology()
        if topology is not None and topology.home is not None:
            add(topology.home, "host gateway")
    # Topology deliberately ignores stale and other-tenant records.
    with _discover("host record reader"):
        record = host_rendezvous.record_path(host_rendezvous.ROLE_GATEWAY)
        if _file(record):
            name = _object(record).get("home")
            if not isinstance(name, str) or not name:
                raise _DiscoveryError("host record without home")
            add(Path(name), "host record")
    with _discover("unreadable profile entry"):
        for root, (label, _) in list(homes.items()):
            for entry in _children(root / "profiles"):
                if stat.S_ISDIR(entry.stat().st_mode):
                    add(entry, f"{label}/{entry.name}", entry.name)
    with _discover("profile list"):
        profiles = profiles_to_serve(True, include_standalone=True, include_parked=True, include_run_elsewhere=True)
        if not isinstance(profiles, list) or not profiles:
            raise ValueError
        for pair in profiles:
            if not isinstance(pair, tuple) or len(pair) != 2 or not isinstance(pair[0], str) or not pair[0].strip():
                raise ValueError
            name, path = pair
            add(path, name, None if name == "default" else name)
    return homes


def _dashboard_running():
    from gateway import host_rendezvous as hr
    import psutil

    for role in (hr.ROLE_SERVE, hr.ROLE_DESKTOP_SERVE):
        path = hr.record_path(role)
        if not _file(path):
            continue
        data = _object(path)
        record = hr.HostRecord.from_json(data)
        # Hermes normalizes missing and mistyped fields for legacy attach clients.
        # Require the complete published shape before accepting even a dead PID.
        if (record is None or record.role != role or record.protocol_version != hr.HOST_PROTOCOL_VERSION
                or type(data["pid"]) is not int or type(data["protocolVersion"]) is not int
                or type(data["port"]) is not int or record.port is None or not record.host
                or not record.updated_at or not record.token_fingerprint or record.to_json() != data
                or type(data["createTime"]) not in (int, float, type(None))
                or type(data["startTime"]) not in (int, type(None))):
            raise ValueError
        try:
            psutil.Process(record.pid)
        except psutil.ZombieProcess:
            raise
        except psutil.NoSuchProcess:
            continue
        return True
    return False


ACTIONS = {
    "M1": ("Check HERMES_HOME for gateways and services, repair unreadable homes and settings, "
           "and use the local file backend"),
    "M2": "Remove platform blocks and unknown gateway keys or repair configuration",
    "M3": "Remove platform credentials and enable settings or repair unreadable files",
    "M4": "Remove other plugins and project discovery or repair the Cairn manifest",
    "M5": "Remove pairing approvals or repair pairing files",
    "M6": ("Disable other access, stop hermes dashboard or hermes serve, quit Hermes Desktop "
           "and remove routes, public URLs and subscriptions. If none is running and Cairn still "
           "reports a dashboard, a stale record may remain. On a private computer, start "
           "hermes dashboard and stop it cleanly, or reopen and quit Desktop for its separate "
           "record. This can clear the old record if the new backend publishes successfully"),
    "M7": "Stop the gateway and remove stale entries from gateway_state.json or remove unknown platforms",
}


def _printable(value):
    return "".join(c if c.isprintable() else f"\\x{ord(c):02x}" if ord(c) < 256
                   else c.encode("unicode_escape").decode("ascii") for c in value)


def _plugin_removal_help(failures, profiles):
    try:
        from hermes_cli.profiles import _RESERVED_NAMES
        from hermes_constants import PROFILE_ID_RE
    except ImportError:
        _RESERVED_NAMES = PROFILE_ID_RE = None

    safe = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
    folders = []
    connector = False
    for label, settings in failures.items():
        profile, under_default = profiles.get(label, (None, False))
        valid = profile is None or (
            _RESERVED_NAMES is not None and PROFILE_ID_RE is not None
            and profile not in _RESERVED_NAMES and PROFILE_ID_RE.fullmatch(profile)
        )
        for setting in settings:
            if not setting.startswith("plugins/"):
                continue
            name = setting.removeprefix("plugins/")
            connector |= name == "hermes-mobile-app-connector"
            if safe.fullmatch(name) and valid:
                folders.append((name, label, profile if under_default else None))
    for name, label, profile in sorted(folders)[:5]:
        flag = f" --profile {profile}" if profile else ""
        suffix = "" if profile or label == "default" else f" ({_printable(label)})"
        print(f"  Remove it with: hermes{flag} plugins remove {name}{suffix}")
    if len(folders) > 5:
        print("  …and other plugin folders.")
    if connector:
        print("Hermes installs hermes-mobile-app-connector by default. This version of the Cairn plugin "
              "cannot be used together with the Hermes mobile app. Disabling the connector is not enough; "
              "it has to be removed.")


class Inspection:
    def __init__(self):
        self.profiles = {}
        self.failed = defaultdict(lambda: defaultdict(set))

    def fail(self, rule, label, setting):
        self.failed[rule][label].add(setting)

    def refuse(self):
        print("Cairn was not set up: this Hermes installation has a messaging platform or another way in, "
              "or a setting does not show that it has none.")
        for rule, failures in sorted(self.failed.items()):
            details = "; ".join(f"{label}: {', '.join(sorted(settings))}" for label, settings in failures.items())
            print(f"- {rule}: {_printable(details)} — {ACTIONS[rule]}")
            if rule == "M4":
                _plugin_removal_help(failures, self.profiles)
        print("This version of the Cairn plugin works only where no messaging platform is connected. "
              "Use alongside platforms will be supported in a later version.")
        print("If someone else can already reach this agent, revoke the token at cairn.ink → Settings → Tokens.")
        print("Nothing saved.")


def _off(value):
    return type(value) in (str, bool, int) and str(value).strip().lower() in OFF


class _Profile:
    def __init__(self, report, name):
        self.report, self.name = report, name

    def fail(self, rule, setting):
        self.report.fail(rule, self.name, setting)

    def inspect(self, rule, setting, operation, *args):
        from hermes_cli.config_backend import ConfigBackendUnavailable
        try:
            operation(*args)
        except ConfigBackendUnavailable:
            self.fail("M1", "config backend reader")
        except (Exception, SystemExit):
            self.fail(rule, setting)

    def environment(self, source):
        for key, value in _mapping(source).items():
            if not isinstance(key, str) or not isinstance(value, str):
                raise ValueError
            if key == "HERMES_CONFIG_BACKEND" and value != "file":
                self.fail("M1", key)
            if key == "HERMES_ENABLE_PROJECT_PLUGINS":
                self.fail("M4", key)
            if key.endswith("_ALLOW_ALL_USERS"):
                self.fail("M6", key)
            if key in FLAGS and _off(value):
                continue
            if key in ENABLE and value:
                self.fail("M3", key)
            if key.startswith("MSGRAPH_WEBHOOK_") or (key in ACCESS and value):
                self.fail("M6", key)

    def entrances(self, section, prefix):
        if not _off(section.get("allow_all_users", False)):
            self.fail("M6", prefix + "allow_all_users")
        for key, empty in (("profile_routes", []), ("bot_peers", {}), ("relay_url", ""), ("room_link_url", "")):
            if section.get(key, empty) != empty:
                self.fail("M6", prefix + key)
        for name in ("webapp", "dashboard"):
            block = _mapping(section.get(name, {}))
            if block.get("public_url", "") != "":
                self.fail("M6", prefix + name + ".public_url")
        app = section.get("webapp", {})
        if not _off(app.get("enabled", False)):
            self.fail("M6", prefix + "webapp.enabled")
        host = app.get("host", "127.0.0.1")
        try:
            local = isinstance(host, str) and (host == "localhost" or ip_address(host).is_loopback)
        except ValueError:
            local = False
        if not local:
            self.fail("M6", prefix + "webapp.host")

    def raw(self, path):
        self.config(_raw(path))

    def config(self, data, effective=False):
        from gateway.config import platform_value
        from hermes_cli.config import DEFAULT_CONFIG, FailedConfigRead

        if isinstance(data, FailedConfigRead) or not isinstance(data, dict):
            raise ValueError
        for name, settings in _mapping(data.get("secrets", {})).items():
            if name != "sources" and _mapping(settings).get("enabled", False) is not False:
                self.fail("M3", "secrets.enabled")
        self.inspect("M4", "plugins.enabled", self.enabled, data.get("plugins", {}))
        for key, block in data.items():
            if not isinstance(key, str) or not key.strip():
                raise ValueError
            platform = platform_value(key)
            if platform in PLATFORMS or platform == "local":
                # Only the merged reader injects platform tuning sections on a clean install.
                if effective and key in BUNDLED and key in DEFAULT_CONFIG and block == DEFAULT_CONFIG[key]:
                    continue
                self.fail("M2", platform)
                if platform in ENTRANCES or platform == "a2a":
                    self.fail("M6", platform)
        gateway = data.get("gateway")
        # The shipped template contains a bare gateway: followed entirely by comments.
        gateway = {} if gateway is None else _mapping(gateway)
        for key, block in gateway.items():
            if effective and key == "api_server" and block == DEFAULT_CONFIG["gateway"][key]:
                continue
            if key not in GATEWAY_KEYS:
                self.fail("M2", "gateway." + key)
                if platform_value(key) in ENTRANCES or platform_value(key) == "a2a":
                    self.fail("M6", "gateway." + key)
        for prefix, section in (("", data), ("gateway.", gateway)):
            if _mapping(section.get("platforms", {})):
                self.fail("M2", prefix + "platforms")
                if any(platform_value(k) in ENTRANCES or platform_value(k) == "a2a" for k in section["platforms"]):
                    self.fail("M6", prefix + "platforms")
            self.inspect("M6", prefix + "webapp / dashboard", self.entrances, section, prefix)

    def enabled(self, plugins):
        names = _mapping(plugins).get("enabled", [])
        if not isinstance(names, list) or any(name != "cairn" for name in names):
            self.fail("M4", "plugins.enabled")

    def entry_points(self):
        if any(ep.name != "cairn" for ep in metadata.entry_points(group="hermes_agent.plugins")):
            self.fail("M4", "hermes_agent.plugins")

    def plugins(self, directory):
        from hermes_yaml import safe_load

        for path in _children(directory):
            mode = path.stat().st_mode
            if not stat.S_ISDIR(mode):
                continue
            if not mode & 0o444 or not mode & 0o111:
                raise ValueError
            if path.name == "platforms" and not _children(path):
                continue
            if path.name != "cairn":
                self.fail("M4", "plugins/" + path.name)
                continue
            manifests = [p for p in (path / "plugin.yaml", path / "plugin.yml") if _file(p)]
            if len(manifests) != 1:
                raise ValueError
            manifest = _mapping(safe_load(manifests[0].read_text(encoding="utf-8-sig")))
            if manifest.get("name") != "cairn" or manifest.get("kind", "memory") not in ("memory", "plugin"):
                self.fail("M4", "plugins/cairn/plugin.yaml")

    def approvals(self, directory):
        for path in _children(directory):
            if path.name.endswith("-approved.json") and (not _file(path) or _object(path)):
                self.fail("M5", path.name)

    def photon(self, path):
        if _file(path):
            auth = _object(path)
            pool = _mapping(auth.get("credential_pool", {}))
            for key in ("photon_project", "photon", "photon_user"):
                if pool.get(key, []) != []:
                    self.fail("M3", "auth.json credential_pool." + key)
            if _mapping(auth.get("providers", {})).get("photon", {}) != {}:
                self.fail("M3", "auth.json providers.photon")

    def registry(self, home):
        from gateway.platform_registry import platform_registry
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override

        token = set_hermes_home_override(home)
        try:
            names = platform_registry.registered_names()
            if not isinstance(names, set) or names - BUNDLED.keys():
                self.fail("M7", "platform_registry")
        finally:
            reset_hermes_home_override(token)

    def runtime(self, path):
        from gateway.status import read_runtime_status
        exists = _file(path)
        status = read_runtime_status(path)
        if status is None and not exists:
            return
        if _mapping(_mapping(status).get("platforms", {})):
            self.fail("M7", "gateway_state.json platforms")

    def read(self, home):
        from hermes_cli import env_loader

        self.inspect("M3", ".env", lambda: self.environment(_dotenv(home / ".env")))
        self.inspect("M3", "external secrets", lambda: self.environment(env_loader.get_secret_source_values(home)))
        self.inspect("M3", "auth.json", self.photon, home / "auth.json")
        self.inspect("M4", "plugins/", self.plugins, home / "plugins")
        for pairing in ("platforms/pairing", "pairing"):
            self.inspect("M5", pairing, self.approvals, home / pairing)
        self.inspect("M7", "platform_registry", self.registry, home)
        self.inspect("M7", "gateway_state.json", self.runtime, home / "gateway_state.json")

        def legacy():
            path = home / "gateway.json"
            if _file(path) and path.read_bytes():
                self.fail("M2", path.name)

        def webhooks():
            path = home / "webhook_subscriptions.json"
            if _file(path) and _object(path):
                self.fail("M6", path.name)

        self.inspect("M2", "gateway.json", legacy)
        self.inspect("M6", "webhook_subscriptions.json", webhooks)


def check(home):
    result = Inspection()
    current = _Profile(result, "current")
    try:
        if _dashboard_running():
            result.fail("M6", "installation", "dashboard (running)")
    except (Exception, SystemExit):
        result.fail("M6", "installation", "dashboard record or process")
    try:
        current.environment(os.environ)
        if "M1" in result.failed:
            return result
        from agent import secret_scope
        from hermes_cli import managed_scope
        with _discover("secret scope reader"):
            scope = secret_scope.current_secret_scope()
            if scope is not None:
                current.environment(scope)
        managed = _Profile(result, "managed")
        with _discover("managed directory reader"):
            directory = managed_scope.get_managed_dir()
        if directory is not None:
            managed.inspect("M3", ".env", lambda: managed.environment(_dotenv(directory / ".env")))
        homes = _homes(Path(home))
        for path, (label, profile_info) in homes.items():
            if profile_info is not None:
                result.profiles[label] = profile_info
            _Profile(result, label).read(path)
        if "M1" in result.failed:
            return result
        from hermes_cli import config

        for path, (label, _) in homes.items():
            profile = _Profile(result, label)
            profile.inspect("M2", "config.yaml", profile.raw, path / "config.yaml")
        if directory is not None:
            managed.inspect("M2", "config.yaml", _file, directory / "config.yaml")
        managed.inspect("M2", "config.yaml", lambda: managed.config(managed_scope.load_managed_config(strict=True)))
        if "M2" not in result.failed and "M1" not in result.failed:
            current.inspect("M2", "effective config.yaml", lambda: current.config(config.load_config_readonly(), True))
        current.inspect("M4", "hermes_agent.plugins", current.entry_points)
    except _DiscoveryError as error:
        result.fail("M1", "installation", str(error))
    except (Exception, SystemExit):
        result.fail("M1", "installation", "installation reader")
    return result


def setup_operation(home):
    operation = Operation(home, {}, setup=True)
    operation.verify()
    return operation


class Refused(ValueError):
    def __init__(self, code, inspection=None):
        super().__init__(code)
        self.inspection = inspection


def _local(platform, context, key):
    parts = key.split(":") if isinstance(key, str) else []
    return (platform == "cli" and context == "primary" and len(parts) >= 4
            and parts[0] == "agent" and parts[2] == "local")


def reset_session(provider):
    provider._ready = False
    provider._privacy_failed = False
    provider._generation = object()
    provider._platform = provider._context = provider._gsk = None
    provider._session_id = ""


def initialize(provider, session_id, kwargs):
    reset_session(provider)
    provider._platform = kwargs.get("platform")
    provider._context = kwargs.get("agent_context")
    provider._gsk = kwargs.get("gateway_session_key")
    provider._session_id = session_id
    if provider._closed or not _local(provider._platform, provider._context, provider._gsk):
        raise Refused("cairn_unsupported_context")


def verify_initial(provider, home, config):
    try:
        Operation(home, config).verify()
    except Refused:
        provider._privacy_failed = True
        raise


def switch(provider, session_id, kwargs):
    if (provider._ready and not kwargs.get("rewound") and kwargs.get("reason") == "compression" and "parent_session_id" in kwargs
            and kwargs["parent_session_id"] == provider._session_id):
        provider._session_id = session_id
    else:
        provider._ready = False
    provider._generation = object()


class Operation:
    """Snapshot the conversation binding, never the installation verdict."""
    def __init__(self, home, config, provider=None, *, caller=None, session_id=None, setup=False):
        self.home, self.config, self.provider = home, config, provider
        self.caller, self.session_id, self.setup = caller, session_id, setup
        self.generation = getattr(provider, "_generation", None)

    def verify(self):
        p = self.provider
        if p is not None:
            if p._closed or self.generation is not p._generation:
                raise Refused("cairn_not_initialized")
            if not p._ready:
                if getattr(p, "_privacy_failed", False):
                    raise Refused("cairn_agent_not_private")
                raise Refused("cairn_not_initialized")
            if not _local(getattr(p, "_platform", None), getattr(p, "_context", None), getattr(p, "_gsk", None)):
                raise Refused("cairn_unsupported_context")
            if self.caller is None:
                if self.session_id != p._session_id:
                    raise Refused("cairn_unsupported_context")
            elif (self.caller.get("platform", "cli") != "cli" or self.caller.get("agent_context", "primary") != "primary"
                  or self.caller.get("caller_gsk") != p._gsk):
                raise Refused("cairn_unsupported_context")
        if not self.setup:
            try:
                from . import configuration
                if not _file(self.home / "cairn.json"):
                    raise ValueError
                configuration(self.home)
            except Exception:
                raise Refused("cairn_agent_not_private") from None
        result = check(self.home)
        if result.failed:
            raise Refused("cairn_agent_not_private", result)

    @contextmanager
    def permit(self):
        """Issue a single-use token. The transport verifies at each I/O boundary."""
        token = object()
        with _lock:
            _active[token] = self
        try:
            yield token
        finally:
            with _lock:
                _active.pop(token, None)


_active = {}
_lock = threading.Lock()


def consume(token):
    with _lock:
        op = _active.pop(token, None) if type(token) is object else None
    if op is None:
        raise Refused("cairn_agent_not_private")
    return op
