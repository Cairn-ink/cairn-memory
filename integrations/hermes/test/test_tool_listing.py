"""The installed Cairn program may list more tools than the plugin uses."""
from pathlib import Path
import shutil

import pytest

from agent.memory_manager import MemoryManager
from plugins.memory import load_memory_provider

OURS = ["remember_memory", "recall_memory", "inspect_memory", "correct_memory", "forget_memory"]
EXTRA = ["find_memory_candidates", "fetch_memory_candidate_evidence", "read_memory_context"]


def listing(names):
    return [{"name": name, "description": "Synthetic " + name,
             "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}} for name in names]


@pytest.fixture
def provider(tmp_path, monkeypatch, request):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr("hermes_constants.account_default_hermes_home", lambda: tmp_path / ".hermes")
    monkeypatch.setattr("hermes_cli.gateway.find_gateway_pids", lambda *, all_profiles: [])
    home = tmp_path / "home"
    shutil.copytree(Path(__file__).parents[1] / "cairn", home / "plugins" / "cairn")
    monkeypatch.setenv("HERMES_HOME", str(home))
    (home / "config.yaml").write_text("memory:\n  provider: cairn\n")
    loaded = load_memory_provider("cairn")
    assert loaded is not None
    loaded.save_config({"node_path": request.config.getoption("--cairn-node"),
                        "executable_path": request.config.getoption("--cairn-executable")}, str(home))
    return loaded


def answer_with(monkeypatch, provider, names):
    requests = []

    def fake_request(operation, database, owner, **fields):
        requests.append(operation)
        return listing(names)

    monkeypatch.setattr(provider, "_request", fake_request)
    return requests


def test_eight_listed_tools_give_hermes_exactly_the_five(provider, monkeypatch):
    # Interleaved on purpose: the plugin must select by name, not by position.
    names = [EXTRA[0], OURS[0], OURS[1], EXTRA[1], OURS[2], OURS[3], EXTRA[2], OURS[4]]
    requests = answer_with(monkeypatch, provider, names)
    schemas = provider.get_tool_schemas()
    assert [schema["name"] for schema in schemas] == ["cairn_" + name for name in OURS]
    assert requests == ["list"]
    manager = MemoryManager()
    manager.add_provider(provider)
    offered = {schema["name"] for schema in manager.get_all_tool_schemas()}
    assert {"cairn_" + name for name in OURS} <= offered
    assert not {"cairn_" + name for name in EXTRA} & offered


def test_exactly_the_five_is_still_accepted(provider, monkeypatch):
    answer_with(monkeypatch, provider, OURS)
    assert {schema["name"] for schema in provider.get_tool_schemas()} == {"cairn_" + name for name in OURS}


@pytest.mark.parametrize("names", [OURS[:4] + EXTRA, OURS + [OURS[0]]], ids=["one-of-ours-missing", "duplicate-name"])
def test_missing_or_duplicate_tool_is_refused(provider, monkeypatch, names):
    answer_with(monkeypatch, provider, names)
    with pytest.raises(ValueError, match="cairn_invalid_tool_listing"):
        provider.get_tool_schemas()


@pytest.mark.parametrize("extra", [{"description": "Synthetic entry without a name"}, {"name": 7}, "not-an-entry"],
                         ids=["no-name", "name-not-text", "not-an-object"])
def test_a_malformed_entry_is_refused(provider, monkeypatch, extra):
    entries = listing(OURS) + [extra]
    monkeypatch.setattr(provider, "_request", lambda *args, **fields: entries)
    with pytest.raises(ValueError, match="cairn_invalid_tool_listing"):
        provider.get_tool_schemas()


def test_a_listing_that_is_not_a_list_is_refused(provider, monkeypatch):
    monkeypatch.setattr(provider, "_request", lambda *args, **fields: {"tools": listing(OURS)})
    with pytest.raises(ValueError, match="cairn_invalid_tool_listing"):
        provider.get_tool_schemas()
