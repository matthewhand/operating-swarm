"""Native transcript imports preserve visible replies and exclude private channels."""
from __future__ import annotations

import json
import sqlite3

import pytest

from swarm.core.codex_native import _jsonl_turns, read_codex_transcript


@pytest.mark.parametrize("field", ["channel", "phase"])
@pytest.mark.parametrize("value", ["analysis", "reasoning", "unknown", 7, {"name": "final"}])
def test_jsonl_excludes_nonvisible_assistant_channels(tmp_path, field, value):
    path = tmp_path / "transcript.jsonl"
    rows = [
        {"type": "response_item", "payload": {"role": "assistant", field: value,
            "content": [{"type": "output_text", "text": "PRIVATE_MARKER"}]}},
        {"type": "response_item", "payload": {"role": "assistant", "channel": "final",
            "content": [{"type": "output_text", "text": "VISIBLE_FINAL"}]}},
        {"type": "response_item", "payload": {"role": "assistant", "channel": "commentary",
            "content": [{"type": "output_text", "text": "VISIBLE_PROGRESS"}]}},
        {"type": "response_item", "payload": {"role": "assistant",
            "content": [{"type": "output_text", "text": "VISIBLE_LEGACY"}]}},
    ]
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    assert _jsonl_turns(path) == [
        {"role": "assistant", "content": "VISIBLE_FINAL"},
        {"role": "assistant", "content": "VISIBLE_PROGRESS"},
        {"role": "assistant", "content": "VISIBLE_LEGACY"},
    ]


@pytest.mark.parametrize("field", ["channel", "phase"])
def test_paginated_import_excludes_private_phase_and_keeps_visible_history(tmp_path, field):
    sid = "native-visibility-proof"
    with sqlite3.connect(tmp_path / "thread_history_1.sqlite") as connection:
        connection.execute("CREATE TABLE thread_items (thread_id TEXT, item_type TEXT, item_json TEXT)")
        for payload in [
            {field: "analysis", "text": "PRIVATE_MARKER"},
            {field: "final_answer", "text": "VISIBLE_FINAL"},
            {field: "commentary", "text": "VISIBLE_PROGRESS"},
            {"text": "VISIBLE_LEGACY"},
        ]:
            connection.execute("INSERT INTO thread_items VALUES (?, ?, ?)",
                (sid, "agentMessage", json.dumps(payload)))
    result = read_codex_transcript(tmp_path, sid)
    assert result is not None
    assert result["turns"] == [
        {"role": "assistant", "content": "VISIBLE_FINAL"},
        {"role": "assistant", "content": "VISIBLE_PROGRESS"},
        {"role": "assistant", "content": "VISIBLE_LEGACY"},
    ]
