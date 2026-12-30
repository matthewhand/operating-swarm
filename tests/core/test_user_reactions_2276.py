"""#2276 — User message reactions: default 👍 / 👎 on assistant messages feed the LLM."""

from __future__ import annotations

import json
import pytest

from swarm.core.message_reactions import (
    ACTOR_USER,
    DEFAULT_USER_REACTION_EMOJIS,
    format_user_reaction_context,
    reactions_enabled,
    toggle_reaction,
    user_reaction_for_message,
)
from swarm.core.transcript_roles import messages_for_model


def test_default_user_reaction_emojis():
    """Requirement: The defaults are exactly 👍 and 👎."""
    assert DEFAULT_USER_REACTION_EMOJIS == ("👍", "👎")


def test_toggle_user_reaction_lifecycle():
    """Toggle sets, clears on repeat click, and switches between emojis."""
    msg = {"role": "assistant", "content": "Hello there", "id": "msg-1"}

    # 1. First click: adds 👍
    res1 = toggle_reaction(msg, "👍", ACTOR_USER)
    assert res1 == [{"emoji": "👍", "actors": [ACTOR_USER]}]
    assert msg.get("reactions") == [{"emoji": "👍", "actors": [ACTOR_USER]}]
    assert user_reaction_for_message(msg) == "👍"

    # 2. Second click on different emoji: switches to 👎 (single user reaction per message)
    res2 = toggle_reaction(msg, "👎", ACTOR_USER)
    assert res2 == [{"emoji": "👎", "actors": [ACTOR_USER]}]
    assert msg.get("reactions") == [{"emoji": "👎", "actors": [ACTOR_USER]}]
    assert user_reaction_for_message(msg) == "👎"

    # 3. Repeat click on same emoji: clears reaction
    res3 = toggle_reaction(msg, "👎", ACTOR_USER)
    assert res3 == []
    assert "reactions" not in msg
    assert user_reaction_for_message(msg) is None


def test_toggle_user_reaction_refuses_unallowed_emojis():
    """For #2276, only default pair 👍 and 👎 are permitted for users by default."""
    msg = {"role": "assistant", "content": "Check this", "id": "msg-2"}
    assert toggle_reaction(msg, "🎉", ACTOR_USER) is None
    assert "reactions" not in msg
    assert user_reaction_for_message(msg) is None


def test_messages_for_model_injects_structured_reaction_context():
    """The next model turn receives the reaction as structured context naming the message and emoji."""
    raw_messages = [
        {"role": "user", "content": "What is 2+2?", "id": "msg-1"},
        {
            "role": "assistant",
            "content": "It is 4.",
            "id": "msg-2",
            "reactions": [{"emoji": "👍", "actors": [ACTOR_USER]}],
        },
        {"role": "user", "content": "Thanks!", "id": "msg-3"},
    ]

    model_msgs = messages_for_model(raw_messages)
    # Check that assistant turn has user_reaction metadata and structured system injection follows
    assistant_turns = [m for m in model_msgs if m.get("role") == "assistant"]
    assert len(assistant_turns) == 1
    assert assistant_turns[0].get("user_reaction") == "👍"
    assert assistant_turns[0].get("reacted_message_id") == "msg-2"

    system_turns = [
        m for m in model_msgs
        if m.get("role") == "system" and "[User reaction:" in m.get("content", "")
    ]
    assert len(system_turns) == 1
    assert system_turns[0]["content"] == "[User reaction: 👍 on message msg-2]"


def test_messages_for_model_cleared_reaction_does_not_inject():
    """When reaction is cleared or absent, no structured context is injected."""
    raw_messages = [
        {"role": "user", "content": "Hello", "id": "msg-1"},
        {"role": "assistant", "content": "Hi there", "id": "msg-2"},
    ]
    model_msgs = messages_for_model(raw_messages)
    system_turns = [
        m for m in model_msgs
        if m.get("role") == "system" and "[User reaction:" in m.get("content", "")
    ]
    assert len(system_turns) == 0


def test_reactions_disabled_via_flag(monkeypatch):
    """When reactions are disabled, toggle returns None and messages_for_model injects nothing."""
    monkeypatch.setenv("SWARM_DISABLE_REACTIONS", "true")
    assert not reactions_enabled()

    msg = {"role": "assistant", "content": "Test", "id": "msg-1"}
    assert toggle_reaction(msg, "👍", ACTOR_USER) is None
    assert "reactions" not in msg

    # Even if pre-existing reaction is present, disabled flag prevents injection to model
    msg_with_reaction = {
        "role": "assistant",
        "content": "Test",
        "id": "msg-1",
        "reactions": [{"emoji": "👍", "actors": [ACTOR_USER]}],
    }
    model_msgs = messages_for_model([msg_with_reaction])
    system_turns = [
        m for m in model_msgs
        if m.get("role") == "system" and "[User reaction:" in m.get("content", "")
    ]
    assert len(system_turns) == 0


@pytest.mark.django_db(transaction=True)
def test_chat_message_db_roundtrip_reactions():
    """Verify ChatMessage model persistence/reload round-trip for reactions in extra field."""
    from swarm.models import ChatConversation, ChatMessage
    from django.contrib.auth import get_user_model

    User = get_user_model()
    user = User.objects.create_user(username="test_reactions_user")
    try:
        conv = ChatConversation.objects.create(
            conversation_id="test-conv-2276",
            student=user,
            title="Reaction Test",
        )
        msg = ChatMessage.objects.create(
            conversation=conv,
            sender="assistant",
            content="Hello world",
            extra={"reactions": [{"emoji": "👍", "actors": [ACTOR_USER]}]},
        )
        # Reload from DB
        reloaded = ChatMessage.objects.get(id=msg.id)
        assert reloaded.extra.get("reactions") == [{"emoji": "👍", "actors": [ACTOR_USER]}]
        assert user_reaction_for_message(reloaded.extra) == "👍"
    finally:
        user.delete()
