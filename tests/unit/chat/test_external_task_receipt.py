"""The canonical ``external_task`` receipt: one normalizer, three hops, no fiction.

``ChatMessage.extra`` is Django's source of truth for a turn's restore metadata,
and a key only survives a restart if all three owners carry it:
``chat_store._normalize_messages`` (cache rebuild), ``chat_db.extra_from_turn``
(write) and ``chat_db._TURN_EXTRA_KEYS`` (read). These tests hold all three to
that, and hold the receipt to what it may contain.

The negative half matters as much as the round trip. A receipt is an acceptance
record for an external task; it is not a reply. Nothing here may grow a text, a
response or a result, because a task with an id and a lifecycle has no
transcript to copy — and a card that reads like an answer is how a delegation
gets reported as a conversation.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from swarm.core.chat_db import _TURN_EXTRA_KEYS, extra_from_turn, turn_from_row
from swarm.core.chat_store import _normalize_messages
from swarm.core.external_task import (
    EXTERNAL_TASK_KEY,
    external_task_receipt,
    external_task_status,
    receipt_from_operate_data,
)
from swarm.core.thread_load import public_message

RECEIPT = {
    "source": "paperclip",
    "task_ref": "paperclip:issue:37f9a1c2-0000-4000-8000-000000000001",
    "task_id": "37f9a1c2-0000-4000-8000-000000000001",
    "task_identifier": "OSI-4",
    "task_status": "backlog",
    "state": "submitted",
    "idempotency_key": "swarm:0123456789abcdef0123456789abcdef0123456789ab",
    "assignee_agent_id": "",
    "task_created": True,
    "replayed": False,
    "deduplication_reason": "",
    "cancellation_state": "",
    "error": "",
}


def _row(turn: dict) -> SimpleNamespace:
    return SimpleNamespace(
        sender=turn.get("role", "user"),
        content=turn.get("content", ""),
        extra=extra_from_turn(turn),
        timestamp=None,
    )


def test_a_receipt_survives_the_store_the_django_row_and_the_public_projection():
    turn = {"role": "assistant", "content": "Task submitted.", "external_task": dict(RECEIPT)}
    [stored] = _normalize_messages([turn])
    assert stored[EXTERNAL_TASK_KEY]["task_ref"] == RECEIPT["task_ref"]
    extra = extra_from_turn(stored)
    assert set(extra) == set(_TURN_EXTRA_KEYS) & set(stored)
    restored = turn_from_row(_row(stored))
    assert restored == stored
    # Asserted on the *presence* of the key, not on two projections agreeing
    # with each other: ``public_message(restored) == public_message(stored)``
    # holds just as well when both drop it, which is how this key stayed
    # invisible to the browser while every other hop was already green.
    assert public_message(restored)[EXTERNAL_TASK_KEY]["task_ref"] == RECEIPT["task_ref"]
    assert restored[EXTERNAL_TASK_KEY]["idempotency_key"] == RECEIPT["idempotency_key"]


def test_the_key_is_registered_on_the_read_allowlist_too():
    """A write-side key with no read-side entry would survive the cache and then
    be dropped on reload — the exact failure ``attachments`` had."""
    assert EXTERNAL_TASK_KEY in _TURN_EXTRA_KEYS


def test_the_receipt_carries_no_reply_text_no_result_and_no_session():
    projected = external_task_receipt(RECEIPT)
    assert projected is not None
    for forbidden in ("text", "response", "content", "result", "session_id"):
        assert forbidden not in projected


def test_a_receipt_without_a_reference_is_none_not_a_half_card():
    assert external_task_receipt({}) is None
    assert external_task_receipt({"task_id": "abc"}) is None
    assert external_task_receipt(None) is None
    assert external_task_receipt("paperclip:issue:x") is None
    # and the write side drops it rather than persisting an unusable blob
    assert EXTERNAL_TASK_KEY not in extra_from_turn(
        {"role": "assistant", "content": "x", "external_task": {"state": "submitted"}}
    )


@pytest.mark.parametrize(
    ("raw", "terminal", "expected"),
    [
        ("submitted", False, "submitted"),
        ("running", False, "running"),
        ("backlog", False, "submitted"),  # an upstream word OS does not render
        ("unknown", False, "unknown"),
        ("cancel_requested", False, "cancel_requested"),
        ("done", False, "terminal"),
        ("completed", False, "terminal"),
        # failed and cancelled stay DISTINCT: an error and an operator
        # cancellation are different outcomes with different next actions, so
        # collapsing both into "terminal" would throw away the reason.
        ("failed", False, "failed"),
        ("cancelled", False, "cancelled"),
        ("canceled", False, "cancelled"),
        ("submitted", True, "terminal"),  # the caller's own terminal flag wins
    ],
)
def test_states_are_mapped_onto_words_the_reader_can_render(raw, terminal, expected):
    assert external_task_status(raw, terminal=terminal) == expected


def test_only_real_booleans_are_flags():
    """``"false"`` is not ``False``: a stringly-typed flag would read back as a
    claim nobody made."""
    projected = external_task_receipt({**RECEIPT, "task_created": "false", "replayed": "true"})
    assert projected is not None
    assert projected["task_created"] is False
    assert projected["replayed"] is False


def test_a_replay_is_preserved_as_a_replay():
    projected = external_task_receipt(
        {
            **RECEIPT,
            "task_created": False,
            "replayed": True,
            "deduplication_reason": "idempotency_key",
        }
    )
    assert projected is not None
    assert projected["task_created"] is False
    assert projected["replayed"] is True
    assert projected["deduplication_reason"] == "idempotency_key"


def test_cancellation_and_error_survive_the_round_trip():
    turn = {
        "role": "assistant",
        "content": "Cancellation requested.",
        "external_task": {
            **RECEIPT,
            "state": "terminal",
            "task_terminal": True,
            "task_status": "cancelled",
            "cancellation_state": "requested_unconfirmed",
            "error": "Paperclip accepted the cancel but has not confirmed it.",
        },
    }
    [stored] = _normalize_messages([turn])
    restored = turn_from_row(_row(stored))
    receipt = restored[EXTERNAL_TASK_KEY]
    assert receipt["state"] == "terminal"
    assert receipt["cancellation_state"] == "requested_unconfirmed"
    assert "has not confirmed" in receipt["error"]


def test_a_live_cancelled_read_reaches_the_card_as_cancelled():
    """The reader's own vocabulary has to be reachable from a real read.

    Live 2026-10-04: `--op task --target paperclip:issue:de45b4d1-…` answered
    ``status=in_progress, terminal=false, state=cancelled`` for a task whose run
    had been cancelled, with the issue row still saying `in_progress`. The card
    renders `cancelled` (externalTaskReceipt.ts), so the stored receipt must
    carry that word through the Django row and the cache rebuild rather than
    collapsing to `submitted`.
    """
    # The keys are the ones the READ op actually emits: `status`, not
    # `task_status` (that spelling belongs to the send op's receipt). Copying the
    # send payload here would have made the case pass before and after the fix.
    payload = {
        "task_id": "de45b4d1-9848-40b7-996c-0556e099f6c1",
        "task_ref": "paperclip:issue:de45b4d1-9848-40b7-996c-0556e099f6c1",
        "identifier": "OSI-20",
        "status": "in_progress",
        "terminal": False,
        "state": "cancelled",
        "assignee_agent_id": "ecab93f1-8611-4082-8ab8-0f84bcfb8fc6",
        "company_id": "not-stored",
        "runs": [{"run_id": "cc091261-474f-4c2c-95cf-93e971a590f8", "status": "cancelled"}],
    }
    receipt = receipt_from_operate_data(payload)
    assert receipt is not None
    assert receipt["state"] == "cancelled"
    # The read op spells the upstream word `status`; a receipt that dropped it
    # would show OS's state alone and hide the disagreement the card exists for.
    assert receipt["task_status"] == "in_progress"
    assert "company_id" not in receipt

    turn = {"role": "assistant", "content": "Task cancelled.", EXTERNAL_TASK_KEY: receipt}
    [stored] = _normalize_messages([turn])
    restored = turn_from_row(_row(stored))[EXTERNAL_TASK_KEY]
    assert restored["state"] == "cancelled"
    assert restored["task_ref"] == payload["task_ref"]


def test_the_send_spelling_of_the_upstream_word_wins_when_both_are_present() -> None:
    """`task_status` first, `status` as the read op's alias — never the reverse."""
    both = {
        "task_ref": "paperclip:issue:de45b4d1-9848-40b7-996c-0556e099f6c1",
        "task_status": "cancelled",
        "status": "in_progress",
    }
    assert receipt_from_operate_data(both)["task_status"] == "cancelled"


def test_the_operate_payload_adapter_refuses_a_chat_shaped_result():
    """A harness reply names no task, so it is never labelled a receipt."""
    assert receipt_from_operate_data({"text": "hello", "session_id": "s-1"}) is None
    assert receipt_from_operate_data(None) is None
    built = receipt_from_operate_data(RECEIPT)
    assert built is not None
    assert built["task_ref"] == RECEIPT["task_ref"]


def test_a_real_paperclip_receipt_builds_without_hand_editing():
    """The payload shape ``_paperclip_send`` actually returns."""
    payload = {
        "text": "",
        "response": "",
        "task_id": "37f9a1c2-0000-4000-8000-000000000001",
        "task_ref": "paperclip:issue:37f9a1c2-0000-4000-8000-000000000001",
        "task_identifier": "OSI-4",
        "issue_number": 4,
        "task_status": "backlog",
        "task_terminal": False,
        "assignee_agent_id": "",
        "company_id": "co-1",
        "source": "paperclip",
        "awaiting_input": False,
        "receipt_only": True,
        "next_op": "task paperclip:issue:37f9a1c2-0000-4000-8000-000000000001",
        "idempotency_key": "swarm:0123456789abcdef0123456789abcdef0123456789ab",
        "task_created": True,
        "replayed": False,
        "deduplication_reason": "",
    }
    receipt = receipt_from_operate_data(payload)
    assert receipt is not None
    assert receipt["source"] == "paperclip"
    assert receipt["state"] == "submitted"
    assert receipt["task_created"] is True
    assert "next_op" not in receipt  # a verb for a CLI, not stored history
    assert "company_id" not in receipt  # operator topology, not conversation state