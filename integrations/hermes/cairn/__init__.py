"""Third-party Hermes MemoryProvider; the installed MCP owns every memory operation."""

import copy
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import uuid

from agent.memory_provider import MemoryProvider
from agent.secret_scope import get_secret
from hermes_constants import get_hermes_home

from . import hosted, privacy

TOOLS = frozenset({"remember_memory", "recall_memory", "inspect_memory", "correct_memory", "forget_memory"})
TIMEOUT_SECONDS = 45
CAPTURE_TIMEOUT_SECONDS = 135


def configured_tools(config):
    tools = TOOLS
    if config and config.get("capture_qualification") == "source-bound-v2":
        tools = tools | {"capture_memory"}
    if config and config.get("classification_recovery") == "guarded-v1":
        tools = tools | {"inspect_capture_admission", "classify_unfiled_memories"}
    return tools


def stop_process(process):
    import psutil

    # The SDK creates a separate session for Node; killing only our group leaks it.
    try:
        parent = psutil.Process(process.pid)
        parent.suspend()
        children = parent.children(recursive=True)
        for child in children:
            try:
                child.kill()
            except psutil.NoSuchProcess:
                continue
        parent.kill()
        psutil.wait_procs(children, timeout=2)
    except psutil.NoSuchProcess:
        pass
    process.wait(timeout=5)


def error(code):
    return json.dumps({"ok": False, "error": {"code": code, "retryable": False}})


def configuration(home):
    try:
        value = json.loads((home / "cairn.json").read_text(encoding="utf-8"))
        return validate_config(value)
    except (OSError, ValueError, TypeError):
        raise ValueError("cairn_invalid_configuration") from None


def validate_config(value):
    if isinstance(value, dict) and value.get("mode") == "hosted":
        return hosted.validate_config(value)
    required = {"node_path", "executable_path"}
    optional = {"capture_qualification", "capture_deadline_ms", "classification_recovery", "recall_context", "mode"}
    if not isinstance(value, dict) or not required <= set(value) or not set(value) <= required | optional:
        raise ValueError("cairn_invalid_configuration")
    if "mode" in value and value["mode"] != "local":
        raise ValueError("cairn_invalid_configuration")
    if "capture_qualification" in value and value["capture_qualification"] != "source-bound-v2":
        raise ValueError("cairn_invalid_configuration")
    if "capture_deadline_ms" in value:
        deadline = value["capture_deadline_ms"]
        if (value.get("capture_qualification") != "source-bound-v2" or not isinstance(deadline, str)
                or not re.fullmatch(r"[1-9][0-9]*", deadline) or len(deadline) > 6
                or int(deadline) > 110000):
            raise ValueError("cairn_invalid_configuration")
    if "classification_recovery" in value and value["classification_recovery"] != "guarded-v1":
        raise ValueError("cairn_invalid_configuration")
    if "recall_context" in value and value["recall_context"] != "source-evidence":
        raise ValueError("cairn_invalid_configuration")
    for key in ("node_path", "executable_path"):
        raw = value[key]
        if not isinstance(raw, str) or not Path(raw).is_absolute() or "\0" in raw:
            raise ValueError("cairn_invalid_configuration")
        path = Path(raw)
        if not path.is_file() or (key == "node_path" and not os.access(path, os.X_OK)):
            raise ValueError("cairn_invalid_configuration")
    return dict(value)


def profile_owner(directory):
    target = directory / "owner-id"
    if target.is_symlink():
        raise ValueError("cairn_invalid_identity")
    if not target.exists():
        if (directory / "memory.sqlite").exists():
            raise ValueError("cairn_missing_identity")
        # Publish a complete identity without overwriting a concurrent creator.
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as file:
            temporary = Path(file.name)
            file.write(str(uuid.uuid4()))
        try:
            try:
                os.link(temporary, target)
            except FileExistsError:
                pass
        finally:
            temporary.unlink()
    try:
        if target.is_symlink():
            raise ValueError("cairn_invalid_identity")
        identity = target.read_text(encoding="utf-8")
        if str(uuid.UUID(identity)) != identity:
            raise ValueError("cairn_invalid_identity")
        return "hermes-" + identity
    except (ValueError, OSError):
        raise ValueError("cairn_invalid_identity") from None


class CairnMemoryProvider(MemoryProvider):
    def __init__(self):
        self._home = None
        self._config = None
        self._schemas = None
        privacy.reset_session(self)
        self._closed = False
        self._lock = threading.Lock()
        self._process = None
        self._hosted = None

    @property
    def name(self):
        return "cairn"

    def is_available(self):
        if self._closed:
            return False
        try:
            home = get_hermes_home().resolve()
            config = configuration(home)
            if config.get("mode") == "hosted":
                if self._hosted is None and self._home is None:
                    self._hosted = hosted.HostedMemoryProvider()
                hosted.profile_token()
                return True
            if sys.platform != "linux" or importlib.util.find_spec("mcp") is None:
                return False
            return True
        except (OSError, ValueError, TypeError):
            return False

    def unavailable_reason(self):
        return "Run hermes memory setup: hosted needs CAIRN_MEMORY_TOKEN (profiles set up with 0.2.0 must re-run setup); local needs Linux, the host MCP SDK and installed Node/Cairn paths."

    def post_setup(self, hermes_home, config):
        if self._closed:
            print("Cairn provider is shut down; restart Hermes and run memory setup.")
            return
        hosted.post_setup(self, hermes_home, config)

    def get_config_schema(self):
        try:
            existing = configuration(get_hermes_home().resolve())
        except ValueError:
            existing = {}
        paths = [{"key": key, "description": description, "required": True}
                for key, description in [("node_path", "Absolute Node >=22.16 executable path"),
                                         ("executable_path", "Absolute installed cairn-memory JavaScript executable path")]]
        for field in paths:
            if field["key"] in existing:
                field["default"] = existing[field["key"]]
        optional = [{"key": "capture_qualification",
                         "description": "Optional source-bound-v2 for explicitly submitted capture (paid). Omit on fresh setup for five tools; existing setting is retained. No passive capture.",
                         "required": False},
                        {"key": "capture_deadline_ms",
                         "description": "Optional capture-only deadline, canonical decimal string 1–110000 milliseconds. No hard response-time or spend guarantee; blank retains an existing value.",
                         "when": {"capture_qualification": "source-bound-v2"}, "required": False},
                        {"key": "classification_recovery",
                         "description": "Optional guarded-v1 for keyless batch admission inspection and explicit paid classification recovery. No automatic retry.",
                         "required": False},
                        {"key": "recall_context",
                         "description": "Optional source-evidence default for recall calls that omit both contextMode and includeQualification. Explicit tool arguments take precedence.",
                         "required": False}]
        for field in optional:
            if field["key"] in existing:
                field["default"] = existing[field["key"]]
        return paths + optional + [{"key": "api_key", "description": "Optional Cairn capture/recall/classification OpenAI key (paid; selected source evidence leaves this device)",
                                    "secret": True, "required": False, "env_var": "CAIRN_MEMORY_OPENAI_API_KEY"},
                                   {"key": "memory_token", "description": "Memory-only Cairn token; validated by hosted setup",
                                    "secret": True, "required": True, "env_var": "CAIRN_MEMORY_TOKEN",
                                    "when": {"mode": "hosted"}}]

    def save_config(self, values, hermes_home):
        if self._closed:
            raise ValueError("cairn_unsupported_context")
        validated = validate_config(values)
        home = Path(hermes_home).resolve()
        home.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=home, delete=False) as file:
            temporary = Path(file.name)
            json.dump(validated, file)
        temporary.replace(home / "cairn.json")
        if validated.get("mode") == "hosted" and self._hosted is None and self._home is None:
            self._hosted = hosted.HostedMemoryProvider()

    def get_tool_schemas(self):
        if self._closed:
            return []
        if self._hosted is not None:
            return self._hosted.get_tool_schemas()
        if self._schemas is None and configuration(get_hermes_home().resolve()).get("mode") == "hosted":
            self._hosted = hosted.HostedMemoryProvider()
            return self._hosted.get_tool_schemas()
        if self._schemas is None:
            # Hermes registers routing before initialize: discovery must never open real memory.
            self._home = get_hermes_home().resolve()
            self._config = configuration(self._home)
            with tempfile.TemporaryDirectory(prefix="cairn-hermes-schema-") as directory:
                result = self._listing(Path(directory) / "memory.sqlite")
            tools = configured_tools(self._config)
            names = ([item.get("name") if isinstance(item, dict) else None for item in result]
                     if isinstance(result, list) else None)
            if (names is None or not all(isinstance(name, str) for name in names)
                    or len(names) != len(set(names)) or not tools <= set(names)):
                raise ValueError("cairn_invalid_tool_listing")
            # The installed program may list tools this plugin does not use. Hermes gets only ours.
            result = [item for item in result if item["name"] in tools]
            self._schemas = [{"name": "cairn_" + item["name"],
                              "description": item.get("description", ""),
                              "parameters": item["inputSchema"]} for item in result]
        return copy.deepcopy(self._schemas)

    def _listing(self, database):
        with privacy.Operation(self._home, self._config).permit() as permit:
            return self._request("list", database, "synthetic-schema-owner", permit=permit)

    def initialize(self, session_id, **kwargs):
        self._ready = False
        if self._closed:
            raise ValueError("cairn_unsupported_context")
        if self._hosted is not None:
            return self._hosted.initialize(session_id, **kwargs)
        privacy.initialize(self, session_id, kwargs)
        home = Path(kwargs["hermes_home"]).resolve()
        if self._home is None and configuration(home).get("mode") == "hosted":
            self._hosted = hosted.HostedMemoryProvider()
            return self._hosted.initialize(session_id, **kwargs)
        if self._home is None or home != self._home or configuration(home) != self._config:
            raise ValueError("cairn_profile_binding_changed")
        privacy.verify_initial(self, home, self._config)
        self._ready = True

    def handle_tool_call(self, tool_name, args, **kwargs):
        if self._closed:
            return error("cairn_not_initialized")
        if self._hosted is not None:
            return self._hosted.handle_tool_call(tool_name, args, **kwargs)
        operation = privacy.Operation(self._home, self._config, self, caller=kwargs)
        try:
            operation.verify()
            return self._tool(operation, tool_name, args)
        except privacy.Refused as exc:
            return error(str(exc))

    def _tool(self, operation, tool_name, args):
        name = tool_name.removeprefix("cairn_")
        if tool_name != "cairn_" + name or name not in configured_tools(self._config) or not isinstance(args, dict):
            return error("invalid_input")
        try:
            if len(json.dumps(args)) > 60000:
                return error("invalid_input")
            arguments = args
            if (name == "recall_memory" and self._config.get("recall_context") == "source-evidence"
                    and "contextMode" not in args and "includeQualification" not in args):
                arguments = {**args, "contextMode": "source-evidence"}
            directory = self._home / "cairn"
            directory.mkdir(mode=0o700, exist_ok=True)
            if directory.is_symlink() or (directory / "memory.sqlite").is_symlink():
                return error("cairn_invalid_configuration")
            owner = profile_owner(directory)
            with operation.permit() as permit:
                return json.dumps(self._request("call", directory / "memory.sqlite", owner,
                                                permit=permit, name=name, arguments=arguments))
        except privacy.Refused:
            raise
        except (ValueError, OSError, TypeError):
            return error("cairn_transport_failed")

    def _request(self, operation, database, owner, *, permit=None, **fields):
        import subprocess

        # Isolate SDK diagnostics and its inherited environment from the Hermes process.
        with self._lock:
            if self._closed or self._process is not None:
                raise ValueError("cairn_unavailable")
            request = {"operation": operation, "database": str(database), "owner": owner,
                       **self._config, **fields}
            environment = {"LANG": "C.UTF-8", "PATH": "/usr/bin:/bin"}
            uses_extended_timeout = operation == "call" and fields.get("name") in {"capture_memory", "classify_unfiled_memories"}
            if operation == "call" and fields.get("name") in {"recall_memory", "capture_memory", "classify_unfiled_memories"}:
                environment["OPENAI_API_KEY"] = get_secret("CAIRN_MEMORY_OPENAI_API_KEY", "")
            guard = privacy.consume(permit)
            guard.verify()
            process = subprocess.Popen([sys.executable, "-I", str(Path(__file__).with_name("bridge.py"))],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                       env=environment, start_new_session=True)
            self._process = process
        try:
            payload = json.dumps(request).encode()
            guard.verify()
            output, _ = process.communicate(payload,
                                            timeout=CAPTURE_TIMEOUT_SECONDS if uses_extended_timeout else TIMEOUT_SECONDS)
            guard.verify()
            if process.returncode or len(output) > 262144:
                raise ValueError("cairn_transport_failed")
            return json.loads(output)
        except privacy.Refused:
            raise
        except (subprocess.TimeoutExpired, ValueError, OSError):
            raise ValueError("cairn_transport_failed") from None
        finally:
            with self._lock:
                if process.poll() is None:
                    stop_process(process)
                self._process = None

    def shutdown(self):
        if self._closed:
            return
        if self._hosted is not None:
            self._closed = True
            self._ready = False
            return self._hosted.shutdown()
        with self._lock:
            self._closed = True
            self._ready = False
            if self._process is not None and self._process.poll() is None:
                stop_process(self._process)

    def system_prompt_block(self):
        if self._closed:
            return ""
        return self._hosted.system_prompt_block() if self._hosted is not None else ""

    def prefetch(self, query, *, session_id=""):
        if self._closed:
            return ""
        return self._hosted.prefetch(query, session_id=session_id) if self._hosted is not None else ""

    def on_session_switch(self, new_session_id, **kwargs):
        if not self._closed and self._hosted is not None:
            self._hosted.on_session_switch(new_session_id, **kwargs)
        elif not self._closed:
            privacy.switch(self, new_session_id, kwargs)

    def recall_status(self):
        if self._closed:
            return None
        return self._hosted.recall_status() if self._hosted is not None else None

    def queue_prefetch(self, query, *, session_id=""):
        # One recall per turn against the hosted daily quota; no post-turn duplicate.
        pass


def register(ctx):
    ctx.register_memory_provider(CairnMemoryProvider())
