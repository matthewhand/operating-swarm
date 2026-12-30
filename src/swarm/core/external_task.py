"""Canonical projection of an **external task receipt**.

A harness whose delegated unit is a task (Paperclip today, anything declaring
``RemoteCapabilities.tasks`` tomorrow) hands OS an *acceptance receipt*, not a
reply: an upstream id, a status, and whether upstream created the task or
replayed one it already had. That receipt is the only durable record OS has of
the delegation, so it needs one home and one normalizer, the way
``agent_question.question_payload_from_row`` owns the question card.

Three places carry a turn's restore metadata and all three must agree or the
value silently vanishes:

* :func:`swarm.core.chat_db.extra_from_turn` — the **write** side, into
  ``ChatMessage.extra`` (Django is the source of truth).
* ``chat_db._TURN_EXTRA_KEYS`` — the **read** allowlist.
* ``chat_store._normalize_messages`` — the **cache** rebuild, which is a
  whitelist: a key not copied there does not exist in the file.

What this projection deliberately does **not** do:

* it does not hold assistant text. A task has an id and a lifecycle, not a
  transcript, so there is no reply to copy — a receipt that grew a ``text``
  key would be a synthesised conversation;
* it does not hold a result. The result is read from upstream's own recorded
  field at read time and belongs to the task reference, not to the moment of
  submission;
* it does not resolve the reference. Nothing here calls upstream, so this is
  not an authorisation surface and cannot be used to prove a task exists.

``None`` is the honest answer for anything it cannot vouch for, matching the
question-card precedent: an absent receipt must read back as absent rather than
as a half-populated card.
"""

from __future__ import annotations

from typing import Any

__all__ = [
    "EXTERNAL_TASK_KEY",
    "EXTERNAL_TASK_STATES",
    "external_task_receipt",
    "external_task_status",
    "receipt_from_operate_data",
]

#: The one key this block is stored under on a turn and in ``ChatMessage.extra``.
EXTERNAL_TASK_KEY = "external_task"

#: OS-side states a receipt may report. ``submitted`` is the state of an
#: accepted-but-unstarted task; ``terminal`` covers every upstream terminal
#: status without pretending the upstream vocabulary is OS's.
EXTERNAL_TASK_STATES = frozenset({"submitted", "running", "terminal", "failed", "cancelled", "cancel_requested", "unknown"})

#: Words a task harness's **read** op emits for "it finished", which the OS
#: vocabulary deliberately does not carry. ``remote_impls.paperclip`` reports
#: execution states. Two of them -- ``result`` and ``terminal_no_result`` --
#: say the run reached the end without ever saying *terminal*. Both mean the
#: task is over, and the receipt holds no result of its own (see the module
#: docstring), so both resolve to ``terminal``.
#:
#: Without this, the fail-closed default below mapped a task a worker had already
#: finished to ``submitted`` -- "accepted and not executing yet", the exact
#: opposite of what the read had observed. Measured live 2026-10-05: an issue
#: with upstream status ``done`` and a recorded result projected to
#: ``state == "submitted"``.
_FINISHED_STATES = frozenset({"result", "terminal_no_result"})

_STATUS_MAX = 32
_REF_MAX = 128
_SOURCE_MAX = 32
_IDEMPOTENCY_MAX = 128
_IDENTIFIER_MAX = 64
_ASSIGNEE_MAX = 128


def _text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


def _flag(value: Any) -> bool:
    """Only a real boolean is a flag. ``"false"`` is not ``False``."""
    return value is True


def external_task_status(raw: Any, *, terminal: Any = None) -> str:
    """Map a receipt's own fields onto one OS state word.

    ``terminal`` is read first when present, because upstream's terminal set is
    broader than this function's vocabulary and the caller already had to
    decide it. Otherwise the OS state stands. An unrecognised value is
    ``"submitted"`` rather than a new word: a receipt must never invent a state
    the reader does not know how to render.
    """
    if _flag(terminal):
        return "terminal"
    state = _text(raw, _STATUS_MAX).lower()
    # Checked before the OS vocabulary, and not merged into it: these are a
    # harness's words, and the OS set is what the browser mirrors.
    if state in _FINISHED_STATES:
        return "terminal"
    if state in EXTERNAL_TASK_STATES:
        return state
    # Upstream spells cancellation both ways; OS states it one way.
    if state in ("cancelled", "canceled"):
        return "cancelled"
    if state in ("done", "completed"):
        return "terminal"
    if state in ("in_progress", "running"):
        return "running"
    return "submitted"


def external_task_receipt(raw: Any) -> dict[str, Any] | None:
    """Project one stored ``external_task`` receipt, or ``None``.

    A receipt with no reference is ``None``: a card without the upstream id
    cannot be re-read, so showing it would be a status line about nothing.
    """
    if not isinstance(raw, dict):
        return None
    task_ref = _text(raw.get("task_ref"), _REF_MAX)
    if not task_ref:
        return None
    replayed = _flag(raw.get("replayed"))
    return {
        "source": _text(raw.get("source"), _SOURCE_MAX),
        "task_ref": task_ref,
        "task_id": _text(raw.get("task_id"), _REF_MAX),
        "task_identifier": _text(raw.get("task_identifier"), _IDENTIFIER_MAX),
        # `status` is the same field under the name the *read* op uses; without
        # it a receipt built from `--op task` loses upstream's own word and the
        # card can only show OS's. `task_status` still wins when both are there.
        "task_status": _text(raw.get("task_status") or raw.get("status"), _STATUS_MAX),
        "state": external_task_status(raw.get("state"), terminal=raw.get("task_terminal")),
        "idempotency_key": _text(raw.get("idempotency_key"), _IDEMPOTENCY_MAX),
        "assignee_agent_id": _text(raw.get("assignee_agent_id"), _ASSIGNEE_MAX),
        # Whether upstream created the task or replayed an existing one. Both
        # are honest outcomes of a submission; conflating them is how a second
        # delegation ends up presented as a first.
        "task_created": raw.get("task_created") is True,
        "replayed": replayed,
        "deduplication_reason": _text(raw.get("deduplication_reason"), _STATUS_MAX),
        "cancellation_state": _text(raw.get("cancellation_state"), _STATUS_MAX),
        "error": _text(raw.get("error"), 400),
    }


def receipt_from_operate_data(data: Any) -> dict[str, Any] | None:
    """Build the receipt from a harness ``OperateResult.data`` payload.

    Adapts the remote seam's vocabulary to the stored one instead of having the
    writer know both. Returns ``None`` when the payload names no task, so a
    chat-shaped harness's reply is never labelled a task receipt.
    """
    if not isinstance(data, dict):
        return None
    if not _text(data.get("task_ref"), _REF_MAX):
        return None
    return external_task_receipt(data)