"""A stored cull offset must be legal to dispatch on every later send.

A cull offset is written once and read on every subsequent send, and the
transcript it was written against keeps moving: rows are compacted away, a
tool round trip is left dangling, a build older than the boundary rule
persisted an offset that landed mid-answer. Repairing such an offset only
*forwards* — to the next legal boundary — is not enough, because a transcript
whose tail is a dangling ``tool`` result has no legal boundary after it at
all. Serving the offset un-healed then dispatches a payload that opens on an
``assistant`` turn or an orphaned ``tool`` result: a 400 from every provider,
on every send, for as long as the offset is stored.

So the read-side repair goes backwards when it has to. Giving back a little
context is the same trade refusing to cull makes: an over-full prompt fails,
but it fails the way it always failed.

The tests assert the provider contracts directly rather than the repair's own
return value: the payload must open with ``system``/``user``, and no ``tool``
message may appear without the ``assistant.tool_calls`` that produced it.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model

from swarm.core import chat_store
from swarm.core.context_cull_policy import (
    CONTEXT_LEADING_ROLES,
    auto_cull_before_send,
    clean_start_offset,
    heal_start_offset,
    set_context_start_offset,
)

AGENT = "jeeves"


@pytest.fixture
def user(db, tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    return get_user_model().objects.create_user(username="cull-heal", password="pw")


def _assert_dispatchable(payload: list[dict]) -> None:
    """Exactly what Anthropic and OpenAI enforce, and nothing else."""
    assert payload, "an empty prompt is not dispatchable either"
    first = payload[0]["role"]
    assert first in CONTEXT_LEADING_ROLES, (
        f"payload opens on {first!r}: 'first message must have role user'"
    )
    pending: set[str] = set()
    for row in payload:
        role = row.get("role")
        if role == "assistant":
            pending = {
                str(call.get("id"))
                for call in row.get("tool_calls") or []
                if call.get("id")
            }
        elif role == "tool":
            call_id = str(row.get("tool_call_id") or "")
            assert call_id in pending, (
                f"'tool' message {call_id!r} must follow an 'assistant' message "
                f"with 'tool_calls' (pending={sorted(pending)})"
            )
            pending.discard(call_id)
        elif role == "user":
            assert not pending, (
                "a user turn opened while a tool call was still unanswered"
            )


def _long(role: str, tag: str, n: int = 40) -> dict:
    return {"role": role, "content": f"{tag} " * n}


def _call(call_id: str, name: str) -> dict:
    return {
        "role": "assistant",
        "content": None,
        "tool_calls": [{"id": call_id, "function": {"name": name, "arguments": "{}"}}],
    }


def _result(call_id: str, text: str) -> dict:
    return {"role": "tool", "tool_call_id": call_id, "content": text}


def _store(user, cid, messages):
    chat_store.save(
        chat_store.user_key_for(user),
        AGENT,
        messages,
        conversation_id=cid,
        mirror_db=False,
    )


def _prepare(user, cid, messages):
    """One send against a window far too large to cull, so ``context`` is the
    payload that would be dispatched."""
    return auto_cull_before_send(
        user=user,
        conversation_id=cid,
        agent_id=AGENT,
        messages=messages,
        inference_entry={"context_length": 10_000_000},
        trigger_pct=99,
        fraction_pct=50,
        persist=False,
    )


def test_a_dangling_tool_tail_is_repaired_backwards():
    """Nothing legal follows the offset, so the repair has to go back."""
    messages = [
        {"role": "system", "content": "You have tools."},
        _long("user", "q1"),
        _call("t1", "ToolA"),
        _result("t1", "tool a output"),
    ]
    assert clean_start_offset(messages, 3) is None, "there is no boundary ahead"
    assert heal_start_offset(messages, 3) == 1


def test_an_offset_past_a_shrunk_transcript_is_repaired_backwards():
    """Nothing legal follows the offset, so the repair has to go back."""
    messages = [_long("user", "q1"), _long("assistant", "a1")]
    assert clean_start_offset(messages, 1) is None
    assert heal_start_offset(messages, 1) == 0


@pytest.mark.django_db
def test_a_send_never_dispatches_a_stored_offset_it_could_not_repair(user):
    """The stored offset, read on every send, is what made the thread dead."""
    cid = "conv-cull-heal-dangling"
    messages = [
        {"role": "system", "content": "You have tools."},
        _long("user", "q1"),
        _call("t1", "ToolA"),
        _result("t1", "tool a output"),
    ]
    _store(user, cid, messages)
    set_context_start_offset(cid, 3, user=user, agent_id=AGENT)

    result = _prepare(user, cid, messages)

    assert result.acted is False
    _assert_dispatchable(result.context)
    assert result.start_offset == 1


@pytest.mark.django_db
def test_a_send_never_dispatches_an_offset_past_the_end_of_a_shrunk_thread(user):
    """The stored offset is clamped to the last row, which may be an answer.

    Compaction removed the rows the offset was written against, so the clamp
    lands mid-conversation and the tail has no ``user`` turn to open on.
    """
    cid = "conv-cull-heal-shrunk"
    messages = [_long("user", "q1"), _long("assistant", "a1")]
    _store(user, cid, messages)
    set_context_start_offset(cid, 9, user=user, agent_id=AGENT)

    result = _prepare(user, cid, messages)

    _assert_dispatchable(result.context)
    assert result.start_offset == 0


def test_the_repair_prefers_the_boundary_the_offset_asked_for():
    """Non-regression guard: forward repair still wins, so the cull stands.

    A stored offset on an ``assistant`` turn moves forward to the next ``user``
    turn, exactly as it did before there was a backward repair. Backfilling
    instead would silently un-cull every thread.
    """
    messages = [
        {"role": "system", "content": "You have tools."},
        _long("user", "q1"),
        _long("assistant", "a1"),
        _long("user", "q2"),
    ]
    assert heal_start_offset(messages, 2) == 3


def test_clean_start_offset_still_refuses_rather_than_guessing():
    """Non-regression guard: a cull that cannot be made legal does not happen.

    ``clean_start_offset`` keeps its contract — ``None``, so the caller refuses
    the cull. Only the read side repairs backwards.
    """
    messages = [
        {"role": "system", "content": "You have tools."},
        _long("user", "q1"),
        _long("assistant", "a1"),
    ]
    assert clean_start_offset(messages, 2) is None
    assert clean_start_offset(messages, 0) == 0
    # …and a transcript with no legal opening anywhere falls back to no culling,
    # which is the only payload left to send.
    assert heal_start_offset([_long("assistant", "a1")], 2) == 0