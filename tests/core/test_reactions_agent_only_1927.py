"""Reaction ownership, tool isolation and preservation of historical rows.

Operator feedback on assistant messages was restored by the user-reactions
feature. Agent tools remain add-only and cannot impersonate the operator.

1. **Separate writers.** The user toggle preserves agent-authored reactions;
   an operator cannot write a reaction onto a user-authored message.
2. **Retained agent path.** ``add_reaction``, ``respond_with_reaction`` and
   the ``agent:`` author still work, on API channels only, as before.
3. **History is not rewritten.** A reaction the operator could add before the
   write path was removed is still a row the store returns and the UI renders.
   Hiding it would retroactively change what the transcript says happened.
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from swarm.core import message_reactions
from swarm.core.chat_store import _normalize_messages
from swarm.core.message_reactions import (
    ACTOR_AGENT_PREFIX,
    ACTOR_USER,
    RESPOND_TOOL_NAME,
    TOOL_NAME,
    ReactionSession,
    actor_for_agent,
    add_reaction,
    as_function_tools,
    ensure_reaction,
    install_reaction_session,
    normalize_reactions,
    public_reactions,
    reaction_only_record,
    reaction_tool_schema,
    reset_reaction_session,
    respond_with_reaction,
)
from swarm.core.safety import CHANNEL_API, CHANNEL_CLI


# ---------------------------------------------------------------------------
# 1. The operator write path does not exist
# ---------------------------------------------------------------------------


def test_no_store_primitive_can_author_a_user_reaction():
    """A ``user`` author is refused at the primitive, not hidden at render."""
    message = {"role": "user", "content": "hi"}
    assert ensure_reaction(message, "👍", ACTOR_USER) is None
    assert "reactions" not in message


def test_the_user_toggle_preserves_the_agent_writer():
    message = {"role": "assistant", "content": "done"}
    agent = actor_for_agent("reviewer")
    ensure_reaction(message, "👍", agent)
    assert message_reactions.toggle_reaction(message, "👍") == [
        {"emoji": "👍", "actors": [agent, ACTOR_USER]}
    ]
    assert message_reactions.toggle_reaction(message, "👍") == [
        {"emoji": "👍", "actors": [agent]}
    ]
    assert "toggle_reaction" in message_reactions.__all__


def test_agent_write_path_is_the_only_one_that_lands():
    """The retained half: an agent row still writes through the same store."""
    message = {"role": "user", "content": "hi"}
    assert ensure_reaction(message, "👍", actor_for_agent("jeeves")) == [
        {"emoji": "👍", "actors": [ACTOR_AGENT_PREFIX + "jeeves"]}
    ]
    # A refused user write leaves an agent's row exactly as it was.
    before = json.dumps(message["reactions"], sort_keys=True)
    assert ensure_reaction(message, "👀", ACTOR_USER) is None
    assert json.dumps(message["reactions"], sort_keys=True) == before


@pytest.mark.asyncio
async def test_a_client_reaction_frame_cannot_reach_the_transcript():
    """The wire write path is refused, so a hand-built frame changes nothing."""
    from unittest.mock import AsyncMock, MagicMock, patch

    from swarm.consumers import DjangoChatConsumer

    user = MagicMock()
    user.is_authenticated = True
    user.pk = 1
    consumer = DjangoChatConsumer()
    consumer.scope = {
        "user": user,
        "url_route": {"kwargs": {"conversation_id": "conv-1927"}},
    }
    consumer.user = user
    consumer.messages = [{"role": "user", "content": "nice"}]
    consumer.conversation_id = "conv-1927"
    consumer.ui_events = []

    with patch.object(consumer, "save_conversation", new_callable=AsyncMock) as save:
        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                await consumer.receive(json.dumps({"reaction": {"index": 0, "emoji": "👍"}}))

    assert "reactions" not in consumer.messages[0]
    save.assert_not_awaited()


def test_the_user_reaction_body_is_owned_by_the_conversation_mixin():
    """The restored writer must have one owner rather than a kernel override."""
    from swarm.chat.conversations_mixin import ConversationsMixin
    from swarm.consumers import DjangoChatConsumer

    assert hasattr(ConversationsMixin, "apply_message_reaction")
    assert "_apply_message_reaction_body" in ConversationsMixin.__dict__
    assert "_apply_message_reaction_body" not in DjangoChatConsumer.__dict__


# ---------------------------------------------------------------------------
# 2. History is not rewritten
# ---------------------------------------------------------------------------


def test_a_stored_operator_reaction_still_renders():
    """Existing rows keep their own paint; only the ability to add one went."""
    stored = [{"emoji": "👍", "actors": [ACTOR_USER]}]
    assert normalize_reactions(stored) == stored
    [row] = public_reactions(stored)
    assert row == {
        "emoji": "👍",
        "count": 1,
        "userReacted": True,
        "agentReacted": False,
        "viewerReacted": True,
    }
    # Readable, not addable: the same actor is refused as a writer.
    assert ensure_reaction({"role": "user", "content": "x"}, "👍", ACTOR_USER) is None


def test_a_stored_operator_reaction_survives_a_transcript_round_trip():
    """The row is part of the record, so reload keeps it and the model still does not see it."""
    [row] = _normalize_messages(
        [{"role": "user", "content": "hi", "reactions": [{"emoji": "👍", "actors": [ACTOR_USER]}]}]
    )
    assert row["reactions"] == [{"emoji": "👍", "actors": [ACTOR_USER]}]

    from swarm.core.transcript_roles import messages_for_model

    assert messages_for_model([row]) == [{"role": "user", "content": "hi"}]
    assert ensure_reaction(row, "👎", ACTOR_USER) is None
    assert row["reactions"] == [{"emoji": "👍", "actors": [ACTOR_USER]}]


def test_a_reaction_only_turn_from_an_operator_still_renders():
    """The one shape a reaction-only turn can take is agent-authored today.

    ``reaction_only_record`` is called with an agent actor on the live path, but
    a turn stored before this change carries whichever actor wrote it, and it
    must still display.
    """
    row = reaction_only_record(emoji="👍", actor=ACTOR_USER)
    [stored] = _normalize_messages([row])
    assert stored["reaction_only"] is True
    assert stored["reactions"] == [{"emoji": "👍", "actors": [ACTOR_USER]}]
    # It renders, but nothing on the live path can author one any more.
    session = ReactionSession(messages=[row], agent_id="jeeves", channel=CHANNEL_API)
    assert session.reaction_only is None
    assert ensure_reaction(row, "👍", ACTOR_USER) is None


# ---------------------------------------------------------------------------
# 3. The agent tool, unchanged in reach and tightened in prompt
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_add_reaction_still_acknowledges_on_an_api_seat():
    messages = [{"role": "user", "content": "please look"}]
    emitted: list[dict] = []
    session = ReactionSession(
        messages=messages,
        agent_id="jeeves",
        channel=CHANNEL_API,
        emit_fn=emitted.append,
    )
    token = install_reaction_session(session)
    try:
        result = json.loads(await add_reaction("👀"))
    finally:
        reset_reaction_session(token)
    assert result == {"ok": True, "action": "added", "emoji": "👀", "index": 0}
    assert messages[0]["reactions"] == [{"emoji": "👀", "actors": ["agent:jeeves"]}]
    assert emitted[0]["type"] == "reaction"
    # The retained tool, on the agent's side only.
    assert ensure_reaction(messages[0], "🎉", ACTOR_USER) is None


@pytest.mark.asyncio
async def test_a_cli_seat_still_gets_no_reaction_tool():
    """Absence over disabled, the precedent this change follows."""
    agent = SimpleNamespace(tools=[], functions=[])
    blueprint = SimpleNamespace(agents={"a": agent}, starting_agent=agent)
    assert message_reactions.install_reaction_for_runtime(blueprint, channel=CHANNEL_CLI) == []
    # Same rule for the operator: absent, at the store as well as the seat.
    assert ensure_reaction({"role": "user", "content": "x"}, "👍", ACTOR_USER) is None


def _installed_descriptions(theme: str = "speech") -> dict[str, str]:
    """The description strings the model actually reads for each tool."""
    return {str(t.name): str(t.description) for t in as_function_tools(theme)}


def test_add_reaction_prompt_asks_for_one_emoji_and_no_opinion():
    """The prompt is the product here: it is what tells the model what a reaction is for."""
    [name] = [n for n in _installed_descriptions() if n == TOOL_NAME]
    text = _installed_descriptions()[name].lower()
    assert "acknowledge the operator" in text
    assert "own opinions" in text
    assert "one emoji, no prose" in text
    assert "never enter model context" in text


def test_respond_with_reaction_prompt_asks_for_one_emoji_and_no_opinion():
    text = _installed_descriptions()[RESPOND_TOOL_NAME].lower()
    assert "acknowledges the operator" in text
    assert "your own opinion" in text
    assert "no prose" in text
    # The schema the SDK gets for a reaction-only turn says the same thing.
    assert "your own opinion" in reaction_tool_schema("speech")["description"].lower()
