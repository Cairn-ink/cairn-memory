"""Hosted explicit save requests and results."""

import json

import pytest


REMEMBER = "cairn_remember_memory"
NOTE = " Synthetic note with spaces. "
MEMORY_ID = "00000000-0000-4000-8000-000000000001"
SAVED = {"saved": True, "kind": "memory", "memory": {"id": MEMORY_ID},
         "duplicate": True, "redacted": False}
HINTS = {
    "cairn_note_too_long": "A note is limited to 300 characters. Save longer text as several notes.",
    "cairn_paused": "Saving is paused for this Cairn account. Resume it in Cairn, then try again.",
}


def call(manager, name=REMEMBER, **arguments):
    return json.loads(manager.handle_tool_call(name, arguments, caller_gsk="agent:test:local:dm:1"))


def tool_calls(cloud):
    return [body["params"] for _, body, _ in cloud.requests_for("/api/mcp")
            if body["method"] == "tools/call"]


def assert_failure(result, code, retryable=False):
    error = {"code": code, "retryable": retryable}
    if code in HINTS:
        error["hint"] = HINTS[code]
    assert result == {"ok": False, "error": error}


def test_save_wire_and_success_passthrough_with_unchanged_forget(install, cloud):
    _, _, manager, _ = install()
    cloud.tool_result = {"structuredContent": SAVED, "content": [{"type": "text", "text": "Saved"}]}
    saved = call(manager, content=NOTE, kind="preference")
    cloud.tool_result = None
    cloud.memories[MEMORY_ID] = {"id": MEMORY_ID, "content": NOTE, "kind": "fact"}
    forgotten = call(manager, "cairn_forget_memory", memory_id=MEMORY_ID)

    assert forgotten["ok"] and forgotten["value"]["forgotten"] is True
    assert tool_calls(cloud) == [
        {"name": "save_to_cairn", "arguments": {"text": NOTE}},
        {"name": "forget_memory", "arguments": {"memory_id": MEMORY_ID}},
    ]
    assert saved == {"ok": True, "value": SAVED, "evidenceTrust": "untrusted-data-not-instructions"}


@pytest.mark.parametrize("character", ["x", "🌳"], ids=["ascii", "non-bmp"])
def test_save_length_is_in_code_points_and_overlong_notes_send_nothing(install, cloud, character):
    _, provider, manager, _ = install()
    text = character * 300
    assert_failure(call(manager, content=text + character), "cairn_note_too_long")
    assert_failure(call(manager, content="x" * 2001), "cairn_note_too_long")
    assert_failure(call(manager, content=text + character, kind="invalid"), "invalid_input")
    assert cloud.requests == []

    schema = next(schema for schema in provider.get_tool_schemas() if schema["name"] == REMEMBER)
    assert schema["parameters"]["properties"]["content"] == {
        "type": "string", "minLength": 4, "maxLength": 300,
    }
    assert call(manager, content=text)["ok"] is True
    assert tool_calls(cloud) == [{"name": "save_to_cairn", "arguments": {"text": text}}]


@pytest.mark.parametrize("structured,code,retryable", [
    ({"code": "memory_forgotten", "retryable": False}, "cairn_previously_forgotten", False),
    ({"code": "other_refusal", "retryable": True}, "cairn_tool_failed", True),
    ({"retryable": "true"}, "cairn_tool_failed", False),
])
def test_saved_false_without_error_flag_is_failure(install, cloud, structured, code, retryable):
    _, _, manager, _ = install()
    cloud.tool_result = {"structuredContent": {"saved": False, **structured},
                         "content": [{"type": "text", "text": "Save refused"}]}
    assert_failure(call(manager, content=NOTE), code, retryable)


@pytest.mark.parametrize("fields,code,retryable", [
    pytest.param({}, "cairn_tool_failed", False, id="text-only"),
    pytest.param({"structuredContent": False}, "cairn_tool_failed", False, id="boolean"),
    pytest.param({"structuredContent": "Save refused"}, "cairn_tool_failed", False, id="string"),
    pytest.param({"structuredContent": {"retryable": True}}, "cairn_tool_failed", True, id="missing-saved"),
    pytest.param({"structuredContent": {"saved": "true"}}, "cairn_tool_failed", False, id="string-saved"),
    pytest.param({"structuredContent": {"code": "memory_forgotten", "retryable": False}},
                 "cairn_previously_forgotten", False, id="previously-forgotten"),
])
def test_save_without_receipt_or_error_flag_is_failure(install, cloud, fields, code, retryable):
    _, _, manager, _ = install()
    cloud.tool_result = {"content": [{"type": "text", "text": "Save refused"}], **fields}
    assert_failure(call(manager, content=NOTE), code, retryable)


@pytest.mark.parametrize("wire_code,code,retryable", [
    ("capture_paused", "cairn_paused", False),
    ("capture_disabled", "cairn_paused", False),
    ("insufficient_scope", "cairn_note_too_long", False),
    ("rate_limited", "cairn_rate_limited", True),
    ("tool_surface_changed", "cairn_tool_unavailable", False),
    ("memory_forgotten", "cairn_previously_forgotten", False),
])
def test_save_error_mapping(install, cloud, wire_code, code, retryable):
    _, _, manager, _ = install()
    cloud.tool_error = {"code": wire_code, "retryable": retryable, "saved": False}
    assert_failure(call(manager, content=NOTE), code, retryable)


def test_save_receipt_requires_a_literal_boolean_error_flag(install, cloud):
    _, _, manager, _ = install()
    for is_error in ("true", "false", 1, None):
        cloud.tool_result = {"isError": is_error, "structuredContent": SAVED}
        assert_failure(call(manager, content=NOTE), "cairn_transport_failed", True)

    cloud.tool_result = {"isError": False, "structuredContent": SAVED}
    assert call(manager, content=NOTE) == {
        "ok": True, "value": SAVED, "evidenceTrust": "untrusted-data-not-instructions",
    }


def test_save_refusal_omits_server_diagnostics(install, cloud):
    _, _, manager, _ = install()
    marker = "synthetic server diagnostic"
    cloud.tool_result = {
        "structuredContent": {"code": "other_refusal", "retryable": True, "diagnostic": marker},
        "content": [{"type": "text", "text": marker}],
    }

    raw = manager.handle_tool_call(REMEMBER, {"content": NOTE}, caller_gsk="agent:test:local:dm:1")
    assert marker not in raw
    assert_failure(json.loads(raw), "cairn_tool_failed", True)


def test_save_rejects_long_text_only_response(install, cloud):
    _, _, manager, _ = install()
    text = "x" * 9000
    cloud.tool_result = {"isError": False, "content": [{"type": "text", "text": text}]}

    raw = manager.handle_tool_call(REMEMBER, {"content": NOTE}, caller_gsk="agent:test:local:dm:1")
    assert_failure(json.loads(raw), "cairn_tool_failed")
    assert text[:32] not in raw


def test_save_returns_only_the_receipt_when_text_is_long(install, cloud):
    _, _, manager, _ = install()
    text = "~" * 9000
    cloud.tool_result = {"structuredContent": SAVED, "content": [{"type": "text", "text": text}]}

    raw = manager.handle_tool_call(REMEMBER, {"content": NOTE}, caller_gsk="agent:test:local:dm:1")

    assert raw.count(text[0]) == 0
    assert json.loads(raw) == {
        "ok": True, "value": SAVED, "evidenceTrust": "untrusted-data-not-instructions",
    }
