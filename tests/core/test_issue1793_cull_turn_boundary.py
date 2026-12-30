"""#1793 — a cull offset must land on a turn a provider will accept.

``choose_cull_start`` computes ``start + (window * fraction) // 100``. That is
arithmetic, so the offset lands wherever the arithmetic lands: on an
``assistant`` turn, on a ``tool`` result, or on a ``user`` turn that sits
between an assistant's tool call and its results. ``apply_context_start``
sliced there and dispatched the result, and the provider rejected the request:

* Anthropic — ``first message must have role 'user'``;
* OpenAI — ``'tool' message must follow an 'assistant' message with
  'tool_calls'``.

The failure is total and permanent: once the offset is stored, every later send
in that thread is malformed, so the thread is dead until an operator clears the
context start by hand.

Every test below asserts the two provider contracts directly — the payload's
first message may not be ``assistant``, and no ``tool`` message may appear
without the ``assistant.tool_calls`` that produced it — rather than asserting
against the fix's own output.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model

from swarm.core import chat_store
from swarm.core.context_cull_policy import (
    CONTEXT_LEADING_ROLES,
    NO_CLEAN_BOUNDARY,
    apply_context_start,
    auto_cull_before_send,
    choose_cull_start,
    clean_start_offset,
    preview_start_from_here,
)

AGENT = "jeeves"


@pytest.fixture
def user(db, tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    return get_user_model().objects.create_user(username="cull-1793", password="pw")


def _system() -> dict:
    return {"role": "system", "content": "You are a helpful assistant with tools."}


def _call(call_id: str, name: str) -> dict:
    return {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {"id": call_id, "function": {"name": name, "arguments": "{}"}}
        ],
    }


def _result(call_id: str, text: str) -> dict:
    return {"role": "tool", "tool_call_id": call_id, "content": text}


def _long(role: str, tag: str, n: int = 80) -> dict:
    return {"role": role, "content": f"{tag} " * n}


# --------------------------------------------------------------------------- #
# The two provider contracts, stated once
# --------------------------------------------------------------------------- #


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


# --------------------------------------------------------------------------- #
# Unit level: the boundary itself
# --------------------------------------------------------------------------- #


def test_offset_landing_on_an_assistant_turn_advances_to_the_next_user_turn():
    messages = [_system(), _long("user", "a"), _long("assistant", "b"), _long("user", "c")]
    assert choose_cull_start(len(messages), current_start=0, fraction_pct=50) == 2

    # 2 is an assistant turn — exactly the reported failure.
    assert apply_context_start(messages, 2)[0]["role"] == "assistant"
    assert clean_start_offset(messages, 2) == 3
    _assert_dispatchable(apply_context_start(messages, clean_start_offset(messages, 2)))


def test_offset_landing_on_a_tool_result_advances_past_the_whole_round_trip():
    messages = [
        _system(),
        _long("user", "a"),
        _call("t1", "ToolA"),
        _result("t1", "tool a output"),
        _long("assistant", "b"),
        _long("user", "c"),
    ]
    for offset in (2, 3):
        assert clean_start_offset(messages, offset) == 5, offset
        _assert_dispatchable(apply_context_start(messages, clean_start_offset(messages, offset)))


def test_offset_landing_on_a_user_turn_that_orphans_a_tool_is_refused():
    """A follow-up typed while a tool was still running.

    ``[system, user, assistant(call), user, tool, assistant]``. Opening on the
    inner ``user`` looks legal by role and still produces an orphan ``tool``.
    """
    messages = [
        _system(),
        _long("user", "a"),
        _call("t1", "ToolA"),
        _long("user", "interject"),
        _result("t1", "tool a output"),
        _long("assistant", "b"),
        _long("user", "c"),
    ]
    assert clean_start_offset(messages, 3) == 6
    _assert_dispatchable(apply_context_start(messages, clean_start_offset(messages, 3)))


def test_offset_landing_on_chrome_does_not_promote_a_tool_to_first():
    """``messages_for_model`` drops status rows, so a raw offset moves.

    The raw offset lands on chrome, the projector removes it, and the row that
    becomes first is a ``tool``. The boundary has to be decided on the payload.
    """
    messages = [
        _system(),
        _long("user", "a"),
        _long("assistant", "b"),
        {"role": "status", "content": "CLI: switched to grok"},
        _call("t1", "ToolA"),
        _result("t1", "tool a output"),
        _long("assistant", "c"),
        _long("user", "d"),
    ]
    assert clean_start_offset(messages, 3) == 7
    _assert_dispatchable(apply_context_start(messages, clean_start_offset(messages, 3)))


def test_a_clean_offset_is_left_alone():
    messages = [_system(), _long("user", "a"), _long("assistant", "b"), _long("user", "c")]
    assert clean_start_offset(messages, 2) == 3
    assert clean_start_offset(messages, 3) == 3


def test_no_clean_boundary_reports_none_rather_than_a_guess():
    messages = [_system(), _long("user", "a"), _long("assistant", "b")]
    assert clean_start_offset(messages, 2) is None
    # …and offset 0 is left alone: nothing was dropped, so there is nothing to fix.
    assert clean_start_offset(messages, 0) == 0


# --------------------------------------------------------------------------- #
# End to end: the cull that used to produce a 400
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_auto_cull_never_dispatches_an_invalid_payload(user):
    """Walk the whole percentage space so no offset shape is missed."""
    cid = "conv-cull-1793-walk"
    messages = [
        _system(),
        _long("user", "q1"),
        _call("c1", "ToolA"),
        _result("c1", "tool a"),
        _long("assistant", "a1"),
        _long("user", "q2"),
        _call("c2", "ToolB"),
        _result("c2", "tool b"),
        _long("assistant", "a2"),
        _long("user", "q3"),
    ]
    chat_store.save(
        chat_store.user_key_for(user),
        AGENT,
        messages,
        conversation_id=cid,
        mirror_db=False,
    )
    from swarm.core.context_compress_policy import estimate_context_tokens

    # ``trigger_pct=1`` against a context window sized to the whole transcript,
    # so the cull actually fires on every percentage instead of short-circuiting
    # on "below_threshold" and testing nothing.
    window = max(20, int(estimate_context_tokens(messages)))
    fired = 0
    for pct in range(1, 100):
        result = auto_cull_before_send(
            user=user,
            conversation_id=cid,
            agent_id=AGENT,
            messages=messages,
            inference_entry={"context_length": window},
            trigger_pct=1,
            fraction_pct=pct,
            persist=False,
        )
        if result.acted:
            assert result.reason == "culled", result.reason
            fired += 1
        else:
            assert result.reason == NO_CLEAN_BOUNDARY, result.reason
            _assert_dispatchable(result.context), pct
        _assert_dispatchable(result.context), pct
    assert fired > 50, f"the cull only fired {fired} of 99 percentages"


@pytest.mark.django_db
def test_a_cull_that_fires_produces_a_dispatchable_prompt(user):
    cid = "conv-cull-1793-fire"
    messages = [
        _system(),
        _long("user", "q1"),
        _call("c1", "ToolA"),
        _result("c1", "tool a"),
        _long("assistant", "a1"),
        _long("user", "q2"),
        _call("c2", "ToolB"),
        _result("c2", "tool b"),
        _long("assistant", "a2"),
    ]
    chat_store.save(
        chat_store.user_key_for(user),
        AGENT,
        messages,
        conversation_id=cid,
        mirror_db=False,
    )
    from swarm.core.context_compress_policy import estimate_context_tokens

    result = auto_cull_before_send(
        user=user,
        conversation_id=cid,
        agent_id=AGENT,
        messages=messages,
        inference_entry={
            "context_length": max(50, int(estimate_context_tokens(messages) * 0.55))
        },
        trigger_pct=50,
        fraction_pct=50,
    )
    assert result.acted is True
    _assert_dispatchable(result.context)
    assert result.context[0]["role"] in CONTEXT_LEADING_ROLES

    # And the offset that got persisted is the one a later send will use, and it
    # still opens cleanly on the next turn.
    from swarm.core.context_cull_policy import load_context_meta

    stored = load_context_meta(cid)["start_offset"]
    assert stored == result.start_offset
    again = auto_cull_before_send(
        user=user,
        conversation_id=cid,
        agent_id=AGENT,
        messages=messages,
        inference_entry={
            "context_length": max(50, int(estimate_context_tokens(messages) * 0.55))
        },
        trigger_pct=50,
        fraction_pct=50,
        persist=False,
    )
    _assert_dispatchable(again.context)


@pytest.mark.django_db
def test_an_offset_persisted_by_an_older_build_is_healed_on_read(user):
    """The stored offset is the thing that made the thread permanently dead."""
    from swarm.core.context_cull_policy import load_context_meta, set_context_start_offset

    cid = "conv-cull-1793-heal"
    messages = [
        _system(),
        _long("user", "q1"),
        _long("assistant", "a1"),
        _long("user", "q2"),
        _long("assistant", "a2"),
        _long("user", "q3"),
    ]
    chat_store.save(
        chat_store.user_key_for(user),
        AGENT,
        messages,
        conversation_id=cid,
        mirror_db=False,
    )
    # An unclean offset, as an older build (or a hand-edit) would leave it.
    set_context_start_offset(cid, 2, user=user, agent_id=AGENT)
    assert load_context_meta(cid)["start_offset"] == 2

    result = auto_cull_before_send(
        user=user,
        conversation_id=cid,
        agent_id=AGENT,
        messages=messages,
        inference_entry={"context_length": 10_000_000},
        trigger_pct=99,
        fraction_pct=50,
        persist=False,
    )
    assert result.acted is False
    _assert_dispatchable(result.context)
    assert result.start_offset == 3


# --------------------------------------------------------------------------- #
# "Start the chat context from here" is the same dispatch path
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_start_from_here_on_an_assistant_turn_advances(user):
    cid = "conv-cull-1793-here"
    messages = [
        _system(),
        _long("user", "q1"),
        _long("assistant", "a1"),
        _long("user", "q2"),
        _long("assistant", "a2"),
    ]
    chat_store.save(
        chat_store.user_key_for(user),
        AGENT,
        messages,
        conversation_id=cid,
        mirror_db=False,
    )
    result = preview_start_from_here(
        user=user,
        conversation_id=cid,
        agent_id=AGENT,
        messages=messages,
        start_offset=2,
        confirm=True,
        inference_entry={"context_length": 10_000_000},
    )
    assert result.acted is True
    assert result.start_offset == 3
    _assert_dispatchable(result.context)
    from swarm.core.context_cull_policy import load_context_meta

    assert load_context_meta(cid)["start_offset"] == 3


@pytest.mark.django_db
def test_start_from_here_with_nothing_legal_refuses_rather_than_persisting(user):
    """An offset nothing can be sent from must not be stored."""
    from swarm.core.context_cull_policy import load_context_meta

    cid = "conv-cull-1793-nowhere"
    messages = [_system(), _long("user", "q1"), _long("assistant", "a1")]
    chat_store.save(
        chat_store.user_key_for(user),
        AGENT,
        messages,
        conversation_id=cid,
        mirror_db=False,
    )
    result = preview_start_from_here(
        user=user,
        conversation_id=cid,
        agent_id=AGENT,
        messages=messages,
        start_offset=2,
        confirm=True,
        inference_entry={"context_length": 10_000_000},
    )
    assert result.acted is False
    assert result.reason == NO_CLEAN_BOUNDARY
    assert result.info
    assert load_context_meta(cid)["start_offset"] == 0, (
        "a dead offset was persisted; every later send would be a 400"
    )
