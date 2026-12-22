"""Keep the plugin's Hermes imports narrow, including names exposed by other modules."""
import ast
from pathlib import Path
import sys

import pytest


# Approve fully qualified bindings. A new re-export of a reader is a new binding
# even when the exporting module gives it an unrelated name.
HOST_IMPORTS = {
    "agent.memory_provider": {"MemoryProvider", "RecallStatus", "spawn_context_thread"},
    "agent.secret_scope": {"UnscopedSecretError", "get_secret"},
    "gateway": {"host_rendezvous"},
    "gateway.config": {"GatewayConfig", "platform_value"},
    "gateway.platform_registry": {"platform_registry"},
    "gateway.status": {"live_gateway_pid_for_home", "read_runtime_status"},
    "hermes_cli.config": {"DEFAULT_CONFIG", "get_env_value", "remove_env_value", "save_config", "save_env_value"},
    "hermes_cli.config_backend": {"ConfigBackendUnavailable", "read_config_doc"},
    "hermes_cli.config_read_errors": {"get_active_config_parse_failure"},
    "hermes_cli.plugin_session": {"session_source"},
    "hermes_cli.version_info": {"get_version_info"},
    "hermes_constants": {
        "account_default_hermes_home", "get_default_hermes_root", "get_hermes_home",
        "get_process_hermes_home", "reset_hermes_home_override", "set_hermes_home_override",
    },
    "hermes_platform.resolver": {"known_dirs"},
    "hermes_yaml": {"safe_load"},
}
MODULE_MEMBERS = {
    "hr": {"ROLE_SERVE", "ROLE_DESKTOP_SERVE", "record_path", "HostRecord", "HOST_PROTOCOL_VERSION"},
    "known_dirs": {"gateway_service_definition_globs", "system_gateway_service_definition_globs"},
}
READER_NAMES = {
    "load_env", "load_env_file", "load_managed_env", "load_hermes_dotenv",
    "get_secret_str", "get_env_prefer_dotenv", "get_env_value_prefer_dotenv",
    "current_secret_scope", "build_profile_secret_scope", "override_home_secret",
    "get_secret_source_values", "hydrate_profile_secret_sources", "resolve_home_dotenv",
    "resolve_project_dotenv", "load_launch_home_dotenv", "import_module", "__import__",
}
OTHER_PACKAGES = {"anyio", "httpx", "mcp", "packaging", "psutil"}
SENSITIVE_IMPORTS = {
    ("__init__.py", ""): {"get_secret"},
    ("hosted.py", ""): {"get_secret"},
    ("hosted.py", "post_setup"): {"get_env_value", "remove_env_value", "save_env_value", "save_config"},
    ("privacy.py", "_Profile.config"): {"read_config_doc"},
}
READS = {
    ("__init__.py", "CairnMemoryProvider._request"): ("get_secret", "CAIRN_MEMORY_OPENAI_API_KEY"),
    ("hosted.py", "profile_token"): ("get_secret", "CAIRN_MEMORY_TOKEN"),
    ("hosted.py", "post_setup"): ("get_env_value", "key"),
    ("privacy.py", "_Profile.config"): ("read_config_doc", "path"),
}


def inspect_entries(sources):
    violations = []
    reads = {}
    sensitive = set().union(*SENSITIVE_IMPORTS.values())

    def allowed_import(node, alias, site):
        if alias.name in {"*", "modules", "sys.modules"} or alias.name in READER_NAMES:
            return False
        if alias.name in sensitive and alias.name not in SENSITIVE_IMPORTS.get(site, ()):
            return False
        if isinstance(node, ast.ImportFrom) and node.level:
            return True
        source = node.module if isinstance(node, ast.ImportFrom) else None
        package = (source or alias.name).split(".")[0]
        if package in sys.stdlib_module_names or package in OTHER_PACKAGES:
            return True
        expected_alias = "hr" if (source, alias.name) == ("gateway", "host_rendezvous") else None
        return alias.name in HOST_IMPORTS.get(source, ()) and alias.asname == expected_alias

    def visit(node, file, scope="", parent=None):
        site = (file, scope)
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            scope = f"{scope}.{node.name}".strip(".")
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                if not allowed_import(node, alias, site):
                    violations.append((file, node.lineno, ast.unparse(node)))
        if isinstance(node, (ast.Name, ast.Attribute)) and isinstance(node.ctx, ast.Load):
            name = node.id if isinstance(node, ast.Name) else node.attr
            if name in READER_NAMES or (name == "modules" and isinstance(node, ast.Attribute)):
                violations.append((file, node.lineno, name))
            if name in MODULE_MEMBERS:
                if not isinstance(parent, ast.Attribute) or parent.attr not in MODULE_MEMBERS[name]:
                    violations.append((file, node.lineno, name))
            if name in {"get_secret", "get_env_value", "read_config_doc"}:
                if (not isinstance(node, ast.Name) or not isinstance(parent, ast.Call)
                        or parent.func is not node or not parent.args or site in reads):
                    violations.append((file, node.lineno, name))
                else:
                    arg = parent.args[0]
                    reads[site] = (name, arg.value if isinstance(arg, ast.Constant) else ast.unparse(arg))
        for child in ast.iter_child_nodes(node):
            visit(child, file, scope, node)

    for file, source in sources.items():
        visit(ast.parse(source, filename=file), file)
    return violations, reads


@pytest.mark.parametrize("statement, name", [
    ("from sys import modules as loaded", "loaded"),
    ("from sys import modules", "modules"),
])
def test_module_table_import(statement, name):
    source = f'{statement}\ntoken_reader = {name}["gateway.host_rendezvous"].read_token'
    violations, _ = inspect_entries({"privacy.py": source})
    assert ("privacy.py", 1, statement) in violations


def test_secret_entry_points():
    root = Path(__file__).parents[1] / "cairn"
    violations, reads = inspect_entries({
        path.relative_to(root).as_posix(): path.read_text(encoding="utf-8")
        for path in root.rglob("*.py")
    })
    assert not violations
    assert reads == READS
