"""Independent loopback harness; no local engine executable or model needed."""

import atexit
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import gzip
import importlib
import ipaddress
import json
import os
from pathlib import Path
import shutil
import socket
import tempfile
import threading
import time
import uuid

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

from agent.memory_manager import MemoryManager
from hermes_cli.config import save_env_value
from plugins.memory import load_memory_provider


@pytest.fixture(autouse=True)
def loopback_only(monkeypatch):
    """Refuse accidental external DNS or connections in this synthetic suite."""
    resolve = socket.getaddrinfo
    connect = socket.socket.connect
    connect_ex = socket.socket.connect_ex

    def allowed(host):
        if isinstance(host, bytes):
            host = host.decode("ascii")
        assert host == "localhost" or ipaddress.ip_address(host).is_loopback

    def local_resolve(host, *args, **kwargs):
        allowed(host)
        return resolve(host, *args, **kwargs)

    def local_connect(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            allowed(address[0])
        return connect(sock, address)

    def local_connect_ex(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            allowed(address[0])
        return connect_ex(sock, address)

    monkeypatch.setattr(socket, "getaddrinfo", local_resolve)
    monkeypatch.setattr(socket.socket, "connect", local_connect)
    monkeypatch.setattr(socket.socket, "connect_ex", local_connect_ex)


class FakeCloud:
    def __init__(self):
        self.credential_status = 200
        self.credential_value = {"valid": True, "token_id": "synthetic-token-id",
                                 "scopes": ["memory:capture", "memory:recall"], "expires_at": None}
        self.credential_delay = 0
        self.pause_status = 200
        self.pause_value = {"paused": False, "generation": 0, "enforced": True}
        self.pause_delay = 0
        self.recall_status = 200
        self.recall_delay = 0
        self.recall_release = threading.Event()
        self.recall_release.set()
        self.recall_value = {"memories": [{"id": str(uuid.uuid4()), "content": "Synthetic note: prefer small examples.",
                                            "kind": "preference"}]}
        self.partial = False
        self.invalid_json = False
        self.mcp_status = 200
        self.mcp_type = "application/json"
        self.protocol = "2025-06-18"
        self.missing_tool = False
        self.tool_error = None
        self.tool_result = None
        self.text_result = None
        self.memories = {}
        self.requests = []
        self.completed_recalls = 0
        self.connections = 0
        self.lock = threading.Lock()
        self.trickle_response = None
        self.oversize_response = None
        self.stop_streams = threading.Event()
        self.stall_response = None
        self.decoded_size = None

    def requests_for(self, path):
        with self.lock:
            return [r for r in self.requests if r[0] == path]

    def wait_recalls(self, count, timeout=2):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self.lock:
                if self.completed_recalls >= count:
                    return
            time.sleep(0.005)
        pytest.fail("fake recall did not finish")


@pytest.fixture
def cloud():
    state = FakeCloud()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self):
            super().setup()
            with state.lock:
                state.connections += 1

        def log_message(self, *args):
            pass

        def respond(self, status, value, content_type="application/json", partial=False, operation=None):
            data = value if isinstance(value, bytes) else json.dumps(value).encode()
            key = operation or self.path
            trickle = state.trickle_response == key
            if trickle:
                data = b" " * 40 + data
            if state.oversize_response == key:
                data += b" " * (1024 * 1024 + 1 - len(data))
            compressed = state.decoded_size is not None
            if compressed:
                data = gzip.compress(data + b" " * (state.decoded_size - len(data)))
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            if compressed:
                self.send_header("Content-Encoding", "gzip")
            if partial:
                self.send_header("X-Cairn-Memory-Partial", "true")
            if 300 <= status < 400:
                self.send_header("Location", state.endpoint + "/redirect-target")
            self.end_headers()
            try:
                if state.stall_response == key:
                    self.wfile.flush()
                    state.stop_streams.wait(2)
                if trickle:
                    for byte in data[:40]:
                        self.wfile.write(bytes([byte]))
                        self.wfile.flush()
                        if state.stop_streams.wait(0.05):
                            return
                    self.wfile.write(data[40:])
                else:
                    self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_GET(self):
            with state.lock:
                state.requests.append((self.path, None, dict(self.headers)))
            if self.path == "/api/cli-auth/v1/credential":
                time.sleep(state.credential_delay)
                self.respond(state.credential_status, state.credential_value)
            elif self.path == "/api/memory/pause-state":
                delay, status, value = state.pause_delay, state.pause_status, state.pause_value
                time.sleep(delay)
                self.respond(status, value)
            else:
                self.respond(404, {})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            with state.lock:
                state.requests.append((self.path, body, dict(self.headers)))
            if self.path == "/api/memory/recall":
                delay, status, value, partial, invalid = (state.recall_delay, state.recall_status,
                    state.recall_value, state.partial, state.invalid_json)
                state.recall_release.wait()
                time.sleep(delay)
                self.respond(status, b"invalid json" if invalid else value, partial=partial)
                with state.lock:
                    state.completed_recalls += 1
                return
            if self.path != "/api/mcp":
                self.respond(404, {})
                return
            result = {"jsonrpc": "2.0", "id": body["id"]}
            if body["method"] == "initialize":
                result["result"] = {"protocolVersion": state.protocol, "capabilities": {},
                                     "serverInfo": {"name": "synthetic-cloud", "version": "1"}}
            elif state.missing_tool:
                result["error"] = {"code": -32602, "message": "synthetic server diagnostic"}
            else:
                params = body["params"]
                name, args = params["name"], params["arguments"]
                if state.tool_error is not None:
                    result["result"] = {"isError": True, "structuredContent": state.tool_error,
                                         "content": [{"type": "text", "text": "synthetic server diagnostic"}]}
                elif state.text_result is not None:
                    result["result"] = {"isError": False, "content": [{"type": "text", "text": state.text_result}]}
                elif state.tool_result is not None:
                    result["result"] = state.tool_result
                elif name == "save_to_cairn":
                    memory = {"id": str(uuid.uuid4()), "content": args["text"], "kind": "fact"}
                    state.memories[memory["id"]] = memory
                    result["result"] = {"structuredContent": {"saved": True, "kind": "memory",
                        "memory": {"id": memory["id"]}, "duplicate": False, "redacted": False,
                        "id": memory["id"], "content": memory["content"]}}
                elif name == "remember_memory":
                    memory = {"id": str(uuid.uuid4()), "content": args["content"], "kind": args.get("kind", "fact")}
                    state.memories[memory["id"]] = memory
                    result["result"] = {"isError": False, "structuredContent": memory}
                elif name == "recall_memory":
                    result["result"] = {"isError": False, "structuredContent": {"memories": list(state.memories.values())}}
                elif name == "forget_memory":
                    forgotten = state.memories.pop(args["memory_id"], None) is not None
                    result["result"] = {"isError": not forgotten,
                                         "structuredContent": {"memory_id": args["memory_id"], "forgotten": forgotten}}
                else:
                    result["error"] = {"code": -32602, "message": "synthetic server diagnostic"}
            self.respond(state.mcp_status, result, state.mcp_type, operation=body["method"])

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    state.endpoint = f"http://127.0.0.1:{server.server_port}"
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    yield state
    state.recall_release.set()
    state.stop_streams.set()
    server.shutdown()
    server.server_close()
    thread.join(2)
    assert not thread.is_alive()


@pytest.fixture
def install(tmp_path, monkeypatch, cloud):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr("hermes_constants.account_default_hermes_home", lambda: tmp_path / ".hermes")
    monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", lambda *, all_profiles: [])
    managers = []
    providers = []
    monkeypatch.setenv("CAIRN_MEMORY_TOKEN", "")
    monkeypatch.setenv("CAIRN_MEMORY_OPENAI_API_KEY", "")

    def make(name="profile", *, configured=True, initialize=True, cap="250", session_id="conversation"):
        home = tmp_path / name
        shutil.copytree(Path(__file__).parents[1] / "cairn", home / "plugins" / "cairn",
                        ignore=shutil.ignore_patterns("__pycache__"))
        monkeypatch.setenv("HERMES_HOME", str(home))
        provider = load_memory_provider("cairn")
        assert provider is not None
        providers.append(provider)
        module = importlib.import_module(provider.__class__.__module__)
        hosted = module.hosted
        if not configured:
            return home, provider, None, hosted
        provider.save_config({"mode": "hosted", "api_endpoint": cloud.endpoint,
                              "prefetch_timeout_ms": cap}, str(home))
        save_env_value("CAIRN_MEMORY_TOKEN", "synthetic-memory-token")
        (home / "config.yaml").write_text("memory:\n  provider: cairn\n")
        assert provider.is_available()
        manager = MemoryManager()
        managers.append(manager)
        manager.add_provider(provider)
        if initialize:
            manager.initialize_all(session_id=session_id, hermes_home=str(home),
                                   platform="cli", agent_context="primary", gateway_session_key="agent:test:local:dm:1")
        return home, provider, manager, hosted

    yield make
    for manager in managers:
        manager.shutdown_all()
    for provider in providers:
        provider.shutdown()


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
