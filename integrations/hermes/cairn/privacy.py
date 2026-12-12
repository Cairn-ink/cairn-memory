"""Read-only installation and session checks for Cairn."""
from collections import defaultdict
from collections.abc import Mapping
from contextlib import contextmanager
import io
import json
import os
from pathlib import Path
import stat
import threading

# Hermes 1.0.0 gateway_env declarations and plugin env_enablement functions.
KNOWN = {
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
}
OTHER = {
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
    "a2a": ("A2A_PORT",),
}
PLATFORMS = KNOWN | OTHER | ENTRANCES
ALLOW_ALL = (KNOWN.keys() | OTHER.keys() | {"a2a", "gateway"}) - {"raft"}
GROUP = ("TELEGRAM_GROUP_ALLOWED_USERS", "TELEGRAM_GROUP_ALLOWED_CHATS", "SIGNAL_GROUP_ALLOWED_USERS",
         "DISCORD_ALLOWED_ROLES", "WHATSAPP_GROUP_ALLOWED_USERS", "WHATSAPP_GROUP_ALLOW_FROM",
         "WHATSAPP_CLOUD_GROUP_ALLOW_FROM")
OFF = {"", "0", "false", "no", "off"}
POLICIES = {"pairing", "allowlist", "disabled"}


def _accepted_flag(key, value, accepted):
    allowed_types = (str,) if key.isupper() else (str, bool, int)
    return type(value) in allowed_types and str(value).strip().lower() in accepted


def owner_ids(config):
    ids = config.get("owner_ids", {})
    if not isinstance(ids, dict) or any(
        not isinstance(p, str) or not p.strip() or not isinstance(items, list) or not items
        or any(not isinstance(item, str) or not item.strip() for item in items)
        for p, items in ids.items()
    ):
        raise ValueError("cairn_invalid_configuration")
    return {p: {item.strip().casefold() for item in items} for p, items in ids.items()}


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


def _allow_set(value):
    if isinstance(value, str):
        if value.strip().startswith("["):
            value = json.loads(value)
        else:
            value = value.split(",")
    if type(value) is int:
        value = [value]
    if not isinstance(value, list) or any(type(v) not in (str, int) or "${" in str(v) for v in value):
        raise ValueError
    return {str(v).strip().casefold() for v in value if str(v).strip()}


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
    if parsed != {b.key: b.value for b in bindings if b.key}:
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


class Inspection:
    def __init__(self):
        self.failed = defaultdict(set)
        self.enabled = set()

    def fail(self, rule, profile, setting):
        self.failed[rule].add(f"{profile} ({setting})")

    def refuse(self):
        print("Cairn was not set up: someone other than you could reach this agent, or a setting does not show that nobody can.")
        actions = {"H1": "Disable unsupported platforms or repair unreadable settings",
                   "H2": "List only your own account IDs in owner_ids and the allowlists",
                   "H3": "Turn off allow-all settings", "H4": "Remove group, role and bot grants and close open policies",
                   "H5": "Repair pairing files and remove approvals for other accounts",
                   "H6": "Disable other access and remove routes and subscriptions"}
        for rule in sorted(self.failed):
            print(f"- {rule}: {actions[rule]} in " + ", ".join(sorted(self.failed[rule])))
        print("These checks cannot stop someone you add later from reading the token before the next check. Revoke the token before you let anyone else use this agent.")
        print("If someone else can already reach this agent, revoke the token at cairn.ink → Settings → Tokens.")
        print("Nothing saved.")


class _Profile:
    def __init__(self, report, name, owners):
        self.report, self.name, self.owners = report, name, owners
        self.enabled = set()
        self.lists = defaultdict(list)

    def fail(self, rule, key):
        self.report.fail(rule, self.name, key)

    def enable(self, p, key):
        if p in KNOWN:
            self.enabled.add(p)
            self.report.enabled.add(p)
        else:
            if p not in ENTRANCES or p in ("a2a", "relay"):
                self.fail("H1", key)
            if p in ENTRANCES:
                self.fail("H6", key)

    def flag(self, source, key, rule, accepted, prefix=""):
        if key in source and not _accepted_flag(key, source[key], accepted):
            self.fail(rule, prefix + key)

    def environment(self, source):
        source = _mapping(source)
        for p, keys in PLATFORMS.items():
            for key in keys:
                if key in source and source[key] != "":
                    if p in ENTRANCES and key.endswith("_ENABLED") and _accepted_flag(key, source[key], OFF):
                        continue
                    self.enable(p, key)
                    if not isinstance(source[key], str) or "${" in source[key]:
                        self.fail("H1", key)
        self.flag(source, "WHATSAPP_ENABLED", "H1", OFF | {"1", "true", "yes", "on"})
        for p in ALLOW_ALL:
            self.flag(source, p.upper() + "_ALLOW_ALL_USERS", "H3", OFF)
        for p in KNOWN:
            keys = [p.upper() + "_ALLOWED_USERS", "GATEWAY_ALLOWED_USERS"]
            if p in ("whatsapp", "whatsapp_cloud"):
                keys.append(p.upper() + "_ALLOW_FROM")
                for policy in ("_DM_POLICY", "_GROUP_POLICY"):
                    self.flag(source, p.upper() + policy, "H4", POLICIES)
            for key in keys:
                if key in source:
                    if not isinstance(source[key], str):
                        self.fail("H2", key)
                    self.lists[p].append((key, source[key]))
        for p in ("telegram", "discord", "slack", "mattermost"):
            self.flag(source, p.upper() + "_ALLOW_BOTS", "H4", OFF | {"none"})
        for key in GROUP:
            if key in source and source[key] != "":
                self.fail("H4", key)

    def platform(self, p, block, prefix, explicit):
        if not isinstance(p, str) or not p.strip() or "${" in p:
            raise ValueError
        block = _mapping(block)
        # Plugin adapters can auto-enable from shorthand YAML extras. Hermes ships
        # empty WhatsApp and tuning-only gateway.api_server defaults.
        implicit = explicit or (bool(block) and p in (*OTHER, "whatsapp", "email", "whatsapp_cloud",
                                                      "bluebubbles", "signal", "a2a", "relay"))
        enabled = block.get("enabled", implicit)
        if p in ENTRANCES and _accepted_flag("enabled", enabled, OFF):
            enabled = False
        if enabled is not False:
            self.enable(p, prefix + ".enabled")
            if enabled is not True:
                self.fail("H1", prefix + ".enabled")
        extra = _mapping(block.get("extra", {}))
        if p == "a2a":
            self.flag(extra, "enabled", "H6", OFF, prefix + ".extra.")
        for path, data in ((prefix + ".", block), (prefix + ".extra.", extra)):
            for key in ("allow_from", "allowFrom", "allowed_users"):
                if key in data:
                    self.lists[p].append((path + key, data[key]))
            self.flag(data, "allow_all_users", "H3", OFF, path)
            self.flag(data, "allow_bots", "H4", OFF | {"none"}, path)
            for key in ("group_allow_from", "groupAllowFrom", "group_allowed_chats", "group_allowed_users",
                        "allowed_roles", "group_allow_admin_from", "groups"):
                if key in data and data[key] not in (("", {}) if key == "groups" else ("", [])):
                    self.fail("H4", path + key)
            if p in ("whatsapp", "whatsapp_cloud"):
                for key in ("dm_policy", "group_policy"):
                    self.flag(data, key, "H4", POLICIES, path)
            if p == "relay" and any(data.get(k, "") != "" for k in ("url", "relay_url")):
                self.fail("H6", path + "relay_url")
            if p == "api_server" and data.get("key", "") != "":
                self.fail("H6", path + "key")

    def config(self, data):
        from hermes_cli.config import FailedConfigRead
        if isinstance(data, FailedConfigRead) or not isinstance(data, dict):
            raise ValueError
        for name, settings in _mapping(data.get("secrets", {})).items():
            if name != "sources" and _mapping(settings).get("enabled", False) is not False:
                self.fail("H1", "secrets." + name + ".enabled")
        for prefix, section in (("", data), ("gateway.", _mapping(data.get("gateway", {})))):
            self.flag(section, "allow_all_users", "H3", OFF, prefix)
            for key, empty in (("profile_routes", []), ("bot_peers", {}), ("relay_url", "")):
                if key in section and section[key] != empty:
                    self.fail("H6", prefix + key)
            self.flag(_mapping(section.get("webapp", {})), "enabled", "H6", OFF, prefix + "webapp.")
            for p, block in _mapping(section.get("platforms", {})).items():
                self.platform(p, block, prefix + "platforms." + p, True)
            for p in PLATFORMS.keys() & section.keys():
                self.platform(p, section[p], prefix + p, False)

    def approvals(self, directory):
        try:
            directory.lstat()
        except FileNotFoundError:
            return
        if not directory.stat().st_mode & 0o444:
            raise PermissionError
        for path in directory.iterdir():
            if path.name.endswith("-approved.json"):
                p = path.name.removesuffix("-approved.json")
                if not _file(path) or any(uid.strip().casefold() not in self.owners.get(p, ())
                                         or uid.strip() == "*" for uid in _object(path)):
                    self.fail("H5", path.name)

    def check_lists(self):
        for p in self.enabled | self.lists.keys():
            found = False
            for key, value in self.lists[p]:
                try:
                    ids = _allow_set(value)
                    found |= bool(ids)
                    if p in self.enabled and ("*" in ids or not ids <= self.owners.get(p, set())):
                        self.fail("H2", key)
                except (ValueError, TypeError):
                    self.fail("H2", key)
            if p in self.enabled and (not found or not self.owners.get(p)):
                self.fail("H2", p.upper() + "_ALLOWED_USERS")

    def read(self, home, current):
        from agent import secret_scope
        from hermes_cli import config, env_loader, managed_scope

        def inspect(rule, setting, operation):
            try:
                operation()
            except Exception:
                self.fail(rule, setting)

        inspect("H1", ".env", lambda: self.environment(_dotenv(home / ".env")))
        inspect("H1", "config.yaml", lambda: self.config(_raw(home / "config.yaml")))
        inspect("H1", "external secrets", lambda: self.environment(env_loader.get_secret_source_values(home)))
        inspect("H1", "managed config.yaml", lambda: self.config(managed_scope.load_managed_config(strict=True)))
        managed = managed_scope.get_managed_dir()
        if managed is not None:
            inspect("H1", "managed .env", lambda: self.environment(_dotenv(managed / ".env")))
        legacy = home / "gateway.json"
        inspect("H1", legacy.name, lambda: self.config(_object(legacy)) if _file(legacy) else None)

        def photon():
            path = home / "auth.json"
            if _file(path) and _mapping(_object(path).get("credential_pool", {})).get("photon_project", []) != []:
                self.fail("H1", "auth.json credential_pool.photon_project")

        inspect("H1", "auth.json", photon)
        if current:
            inspect("H1", "effective config.yaml", lambda: self.config(config.load_config_readonly()))
            inspect("H1", "process environment", lambda: self.environment(os.environ))

            def scoped():
                scope = secret_scope.current_secret_scope()
                if scope is not None:
                    self.environment(scope)

            inspect("H1", "secret scope", scoped)
        subscriptions = home / "webhook_subscriptions.json"

        def webhooks():
            if _file(subscriptions) and _object(subscriptions):
                self.fail("H6", subscriptions.name)

        inspect("H6", subscriptions.name, webhooks)
        if self.owners is not None:
            for pairing in (home / "platforms" / "pairing", home / "pairing"):
                inspect("H5", str(pairing.relative_to(home)), lambda: self.approvals(pairing))
            self.check_lists()


def check(home, config):
    """Collect failures by rule ID. A None config requests platform discovery before setup."""
    result = Inspection()
    try:
        from hermes_cli.profiles import profiles_to_serve
        from hermes_constants import get_default_hermes_root

        owners = owner_ids(config) if config is not None else None
        current = Path(home).resolve()
        profiles = profiles_to_serve(True, include_standalone=True, include_parked=True, include_run_elsewhere=True)
        if not isinstance(profiles, list) or not profiles:
            raise ValueError
        root = get_default_hermes_root().resolve()
        homes = {root: "default"}
        # Hermes can return only the current backend when directory listing fails.
        try:
            (root / "profiles").lstat()
        except FileNotFoundError:
            pass
        else:
            list((root / "profiles").iterdir())
        for pair in profiles:
            if not isinstance(pair, tuple) or len(pair) != 2:
                raise ValueError
            name, path = pair
            if not isinstance(name, str) or not name.strip() or not isinstance(path, Path) or not path.is_absolute():
                raise ValueError
            homes[path.resolve()] = name
        homes.setdefault(current, current.name)
        for path, name in homes.items():
            _Profile(result, name, owners).read(path, current == path)
    except Exception:
        result.fail("H1", "default", "profiles / config.yaml")
    return result


def setup_operation(home):
    discovery = check(home, None)
    ids = {}
    for platform in sorted(discovery.enabled):
        answer = input(f"Your own {platform} account ID (comma-separated if several): ")
        entries = [item.strip() for item in answer.split(",") if item.strip()]
        if entries:
            ids[platform] = entries
    operation = Operation(home, {"owner_ids": ids} if ids else {}, setup=True)
    result = check(home, operation.config)
    for rule, failures in discovery.failed.items():
        result.failed[rule].update(failures)
    if result.failed:
        raise Refused("cairn_agent_not_private", result)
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
    if (provider._ready and kwargs.get("reason") == "compression" and "parent_session_id" in kwargs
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
                path = self.home / "cairn.json"
                if not _file(path) or owner_ids(_object(path)) != owner_ids(self.config):
                    raise ValueError
            except Exception:
                raise Refused("cairn_agent_not_private") from None
        result = check(self.home, self.config)
        if result.failed:
            raise Refused("cairn_agent_not_private", result)

    @contextmanager
    def permit(self):
        self.verify()
        token = object()
        with _lock:
            _active[token] = self
        try:
            yield token
        finally:
            with _lock:
                _active.pop(token, None)
        self.verify()


_active = {}
_lock = threading.Lock()


def consume(token):
    with _lock:
        op = _active.pop(token, None) if type(token) is object else None
    if op is None:
        raise Refused("cairn_agent_not_private")
    return op
