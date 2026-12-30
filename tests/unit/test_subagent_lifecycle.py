"""#2559 — harness lifecycle wording and collapsed tool-call lines."""

from swarm.core.subagent_lifecycle import (
    collapse_tool_calls,
    finished_line,
    join_english,
    merge_finished_lifecycle,
    persist_subagent_lifecycle_message,
    started_working_line,
    tool_call_label,
)


def test_join_english_groups_two_and_three():
    assert join_english([]) == ""
    assert join_english(["Research"]) == "Research"
    assert join_english(["Research", "Critique"]) == "Research and Critique"
    assert join_english(["Research", "Critique", "Summary"]) == (
        "Research, Critique and Summary"
    )


def test_started_working_and_finished_wording():
    assert started_working_line(["Research", "Critique", "Summary"]) == (
        "Research, Critique and Summary started working"
    )
    assert finished_line(["Research"]) == "Research finished"
    assert finished_line(["Research", "Critique"]) == "Research and Critique finished"
    assert finished_line(["Summary"], failed=True) == "Summary failed"
    assert finished_line(["Research"], cancelled=True) == "Research cancelled"
    assert finished_line(["Research", "Critique"], cancelled=True) == (
        "Research and Critique cancelled"
    )


def test_collapse_consecutive_tool_calls():
    assert tool_call_label("write_file") == "Edited a file"
    assert tool_call_label("run_command") == "ran commands"
    assert collapse_tool_calls(["write_file", "run_command"]) == (
        "Edited a file, ran commands"
    )
    assert collapse_tool_calls(["write_file", "write_file", "run_command"]) == (
        "Edited a file, ran commands"
    )
    assert collapse_tool_calls([]) == ""


def test_merge_and_persist_group_finished_children():
    first = {
        "type": "subagent_lifecycle",
        "phase": "finished",
        "names": ["Critique"],
        "ids": ["c"],
        "text": "Critique finished",
        "parent_id": "support",
        "children": [{"id": "c", "name": "Critique", "started_at": 1.0, "finished_at": 2.0}],
    }
    second = {
        "type": "subagent_lifecycle",
        "phase": "finished",
        "names": ["Summary"],
        "ids": ["s"],
        "text": "Summary finished",
        "parent_id": "support",
        "children": [{"id": "s", "name": "Summary", "started_at": 1.1, "finished_at": 2.2}],
    }
    merged = merge_finished_lifecycle(first, second)
    assert merged is not None
    assert merged["text"] == "Critique and Summary finished"
    assert merged["ids"] == ["c", "s"]
    assert [child["id"] for child in merged["children"]] == ["c", "s"]

    messages: list[dict] = [{"role": "user", "content": "fan out"}]
    events: list[dict] = []
    persist_subagent_lifecycle_message(messages, first, events=events)
    persist_subagent_lifecycle_message(messages, second, events=events)
    persist_subagent_lifecycle_message(messages, second, events=events)
    assert messages == [{"role": "user", "content": "fan out"}]
    assert len(events) == 1
    assert events[0]["kind"] == "subagent_lifecycle"
    body = events[0]["content"]
    assert "Critique and Summary finished" in body
    persist_subagent_lifecycle_message(messages, first)
    assert messages == [{"role": "user", "content": "fan out"}]
