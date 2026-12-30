"""Harness wording for one-shot subagent fan-out (#2559).

The LLM never writes these lines. The harness groups names and collapses
consecutive tool calls. The frontend twin is ``lib/subagentLifecycle.ts``.
"""

from __future__ import annotations

import json
from typing import Any, Iterable

SUBAGENT_LIFECYCLE_TYPE = "subagent_lifecycle"

__all__ = [
    "SUBAGENT_LIFECYCLE_TYPE",
    "collapse_tool_calls",
    "finished_line",
    "join_english",
    "merge_finished_lifecycle",
    "persist_subagent_lifecycle_message",
    "started_working_line",
    "tool_call_label",
]


def join_english(names: Iterable[str]) -> str:
    """Oxford-less English join: A; A and B; A, B and C."""
    cleaned = [str(name).strip() for name in names if str(name or "").strip()]
    if not cleaned:
        return ""
    if len(cleaned) == 1:
        return cleaned[0]
    if len(cleaned) == 2:
        return f"{cleaned[0]} and {cleaned[1]}"
    return f"{', '.join(cleaned[:-1])} and {cleaned[-1]}"


def started_working_line(names: Iterable[str]) -> str:
    joined = join_english(names)
    return f"{joined} started working" if joined else "started working"


def finished_line(
    names: Iterable[str], *, failed: bool = False, cancelled: bool = False
) -> str:
    joined = join_english(names)
    if cancelled:
        tail = "cancelled"
    elif failed:
        tail = "failed"
    else:
        tail = "finished"
    return f"{joined} {tail}" if joined else tail


_TOOL_LABELS: dict[str, str] = {
    "write_file": "Edited a file",
    "edit_file": "Edited a file",
    "apply_patch": "Edited a file",
    "str_replace": "Edited a file",
    "create_file": "Edited a file",
    "run_command": "ran commands",
    "shell": "ran commands",
    "shell_command": "ran commands",
    "bash": "ran commands",
    "execute": "ran commands",
    "read_file": "Read a file",
    "read": "Read a file",
    "search": "Searched",
    "grep": "Searched",
    "web_search": "Searched the web",
}


def tool_call_label(name: str) -> str:
    raw = str(name or "").strip()
    if not raw:
        return ""
    key = raw.lower().replace("-", "_")
    if key in _TOOL_LABELS:
        return _TOOL_LABELS[key]
    pretty = raw.replace("_", " ").replace("-", " ").strip()
    return pretty[:1].upper() + pretty[1:] if pretty else ""


def collapse_tool_calls(names: Iterable[Any]) -> str:
    """Collapse consecutive tool names into one summary line.

    ``write_file`` then ``run_command`` becomes ``Edited a file, ran commands``.
    Duplicate consecutive labels are folded; order of first appearance is kept.
    """
    labels: list[str] = []
    seen: set[str] = set()
    for raw in names:
        label = tool_call_label(str(raw or ""))
        if not label or label in seen:
            continue
        seen.add(label)
        labels.append(label)
    if not labels:
        return ""
    if labels[0] and labels[0][0].islower():
        labels[0] = labels[0][:1].upper() + labels[0][1:]
    return ", ".join(labels)


def _as_str_list(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    return [str(item).strip() for item in raw if str(item or "").strip()]


def merge_finished_lifecycle(
    current: dict[str, Any], incoming: dict[str, Any]
) -> dict[str, Any] | None:
    """Collapse consecutive per-child finished/failed events into one row."""
    if not isinstance(current, dict) or not isinstance(incoming, dict):
        return None
    phase = str(incoming.get("phase") or "").strip()
    if phase not in {"finished", "failed", "cancelled"}:
        return None
    if str(current.get("phase") or "").strip() != phase:
        return None
    ids = _as_str_list(current.get("ids"))
    names = _as_str_list(current.get("names"))
    incoming_ids = _as_str_list(incoming.get("ids"))
    incoming_names = _as_str_list(incoming.get("names"))
    for index, child_id in enumerate(incoming_ids):
        if not child_id or child_id in ids:
            continue
        ids.append(child_id)
        names.append(incoming_names[index] if index < len(incoming_names) else child_id)
    children: list[Any] = []
    seen: set[str] = set()
    for raw in list(current.get("children") or []) + list(incoming.get("children") or []):
        if not isinstance(raw, dict):
            continue
        child_id = str(raw.get("id") or "").strip()
        if not child_id or child_id in seen:
            continue
        seen.add(child_id)
        children.append(raw)
    merged = dict(current)
    merged["type"] = SUBAGENT_LIFECYCLE_TYPE
    merged["phase"] = phase
    merged["ids"] = ids
    merged["names"] = names
    merged["text"] = finished_line(
        names, failed=phase == "failed", cancelled=phase == "cancelled"
    )
    if incoming.get("parent_id") and not merged.get("parent_id"):
        merged["parent_id"] = incoming.get("parent_id")
    if incoming.get("tool_summary") and not merged.get("tool_summary"):
        merged["tool_summary"] = incoming.get("tool_summary")
    if children:
        merged["children"] = children
    return merged


def persist_subagent_lifecycle_message(
    messages: list[dict[str, Any]],
    payload: dict[str, Any],
    *,
    events: list[dict[str, Any]] | None = None,
) -> None:
    """Record harness lifecycle chrome on the UI side channel (never model turns).

    Consecutive finished/failed payloads merge into one stored row so a reload
    reconstructs the grouped line the live client already paints.
    """
    if events is None:
        return
    if not isinstance(payload, dict) or payload.get("type") != SUBAGENT_LIFECYCLE_TYPE:
        return
    phase = str(payload.get("phase") or "").strip()
    if phase not in {"started", "finished", "failed", "cancelled"}:
        return
    if phase in {"finished", "failed", "cancelled"} and events:
        last = events[-1]
        if last.get("role") == "status" and last.get("kind") == SUBAGENT_LIFECYCLE_TYPE:
            try:
                existing = json.loads(str(last.get("content") or ""))
            except (TypeError, ValueError):
                existing = None
            if isinstance(existing, dict):
                merged = merge_finished_lifecycle(existing, payload)
                if merged is not None:
                    last["content"] = json.dumps(merged, separators=(",", ":"))
                    return
    content = json.dumps(payload, separators=(",", ":"))
    for row in events:
        if row.get("role") == "status" and row.get("content") == content:
            return
    from swarm.core.transcript_roles import append_event

    append_event(messages, events, "status", content, kind=SUBAGENT_LIFECYCLE_TYPE)
