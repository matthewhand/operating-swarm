"""The chat notice for an openai-agents **handoff** — the announced channel.

A seat graph wires two peer channels with opposite doctrine, so they are kept
apart rather than folded into one "agent talked to agent" concept:

* **handoff** — control transfers. The callee becomes the user-facing speaker,
  so the transfer has to be **announced in chat**. This module is that line.
* **as_tool** — the callee is invoked for a subtask and hands its answer back.
  It never speaks in chat, so it emits ``tool_status`` frames only
  (:func:`swarm.tool_executor.emit_tool_status`) and produces no notice here.

Announcing both would make a silent subtask look like a speaker change, which
is the failure the split exists to prevent. The producer for the announced
channel is :func:`swarm.core.turn_phase.emit_handoff`, driven by
:class:`swarm.core.turn_phase.ToolPhaseHooks`' ``on_handoff``.

The notice is chrome, never a model turn, and never a claim on the assistant
slot: which agent the chat treats as *answering* is the single-active-speaker
question, and it is answered by the turn registry rather than by an
announcement. A handoff without a callee is not a notice, so
:func:`handoff_notice_text` returns ``""`` for one and the emit is skipped
rather than printing a line that says nothing.
"""

from __future__ import annotations

import json
from typing import Any

__all__ = [
    "HANDOFF_ARROW",
    "HANDOFF_NOTICE_PREFIX",
    "group_handoff_provenance",
    "handoff_notice_text",
    "persist_handoff_message",
]

#: Matches the chat's existing chrome grammar — ``{kind}: {from} → {to}`` —
#: the same shape ``formatDropdownStatus`` in ``webui/frontend/src/lib/chatStatus.ts``
#: writes for a routing change, so one presentation path covers both.
HANDOFF_ARROW = " → "
HANDOFF_NOTICE_PREFIX = "handoff: "


def handoff_notice_text(source_name: Any, target_name: Any) -> str:
    """``"handoff: CoS → Engineer"``, or ``""`` when the callee is unnamed."""
    target = str(target_name or "").strip()
    if not target:
        return ""
    source = str(source_name or "").strip()
    if not source:
        return f"handoff{HANDOFF_ARROW}{target}"
    return f"{HANDOFF_NOTICE_PREFIX}{source}{HANDOFF_ARROW}{target}"


def group_handoff_provenance(
    payload: dict[str, Any], group_origin: str, conversation_id: str
) -> str:
    """Resolve both participants inside the concurrent group that ran the turn."""
    if not group_origin or conversation_id != f"team-{group_origin}":
        return ""
    from swarm.core.team_rosters import get_roster, normalize_sequential

    roster = get_roster(group_origin)
    if not roster or normalize_sequential(roster.get("sequential")):
        return ""
    members = [
        row for row in roster.get("members") or []
        if isinstance(row, dict) and isinstance(row.get("id"), str)
    ]

    def member_id(value: Any) -> str | None:
        if not isinstance(value, str) or not value:
            return None
        # The SDK carries Agent.name. A label and a stable id can collide,
        # so require exactly one matching roster member across both spellings.
        matches = {row["id"] for row in members if value in (row["id"], row.get("name"))}
        return next(iter(matches)) if len(matches) == 1 else None

    sender = member_id(payload.get("from_agent"))
    receiver = member_id(payload.get("to_agent"))
    return group_origin if sender and receiver and sender != receiver else ""


def persist_handoff_message(
    messages: list[dict[str, Any]],
    payload: dict[str, Any],
    *,
    events: list[dict[str, Any]] | None = None,
) -> None:
    """Record the notice on the UI side channel (never the model-turn list).

    ``role=status`` is what makes the row chrome:
    :func:`swarm.core.transcript_roles.is_chrome_message` accepts any
    ``UI_ONLY_ROLES`` row, so the notice stays out of model context without
    introducing a new ``kind`` for it.

    Deliberately *not* ``kind="handoff"``. That kind already means the
    opposite thing in :func:`swarm.core.conversation_directory.move_topic` — a
    conversation moved here, with its body carried across as real context — so
    reusing it for a row that must never reach the model would make one string
    mean both.

    Omitting ``events`` is a no-op, matching the sibling chrome persisters
    (:func:`swarm.core.pr_opened.persist_pr_opened_message`,
    :func:`swarm.core.teammate_task.persist_teammate_task_message`), so a
    leftover mixed-store write cannot come back through this helper.
    """
    if events is None:
        return
    text = handoff_notice_text(payload.get("from_agent"), payload.get("to_agent"))
    if not text:
        return
    team_id = payload.get("team_id")
    if team_id:
        text = json.dumps(
            {"type": "group_handoff", "team_id": team_id, "text": text},
            separators=(",", ":"),
        )
    for row in events:
        if row.get("role") == "status" and row.get("content") == text:
            return
    from swarm.core.transcript_roles import append_event

    append_event(messages, events, "status", text)
