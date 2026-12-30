"""#2689 — punk reaction emoji are writable and render under Speech.

The Speech palette is the default bubble theme's set and the write allow-list
for an API-owned chat. Before this, only ⚡ was punk-adjacent and it was
reachable exclusively under Trajectory. These tests pin the four additions
(🤘 ⚡ 🔥 💀) to Speech, to the stored transcript, and to the client projection,
while an emoji outside every theme stays rejected.
"""

from __future__ import annotations

import json

import pytest
from asgiref.sync import async_to_sync, sync_to_async
from django.contrib.auth import get_user_model

from swarm.core.chat_db import load_db_thread
from swarm.core.chat_repository import replace_thread
from swarm.core.chat_store import _normalize_messages
from swarm.core.message_reactions import (
    ERROR_EMOJI,
    REACTION_EMOJIS,
    RESPOND_TOOL_NAME,
    ReactionSession,
    add_reaction,
    emoji_error,
    install_reaction_session,
    normalize_emoji,
    public_reactions,
    reaction_tool_schema,
    reactions_for_theme,
    reset_reaction_session,
    respond_with_reaction,
)
from swarm.core.safety import CHANNEL_API
from swarm.core.thread_load import public_messages

PUNK = ("🤘", "⚡", "🔥", "💀")
# Not in any theme's set: the negative control must stay off-palette.
OFF_PALETTE = "🦄"


def test_speech_palette_gains_the_punk_reactions_without_losing_the_old_eight():
    speech = reactions_for_theme("speech")
    for emoji in PUNK:
        assert emoji in speech
    assert speech == REACTION_EMOJIS
    assert speech[:8] == ("👍", "👎", "❤️", "😂", "🎉", "👀", "🚀", "✅")
    # Existing theme sets are preserved rather than rewritten.
    assert reactions_for_theme("simple") == ("👍", "👎", "❤️", "😂", "✅")
    assert reactions_for_theme("irc") == ("👍", "👎", "👀", "🎉")


def test_tool_schema_offers_the_punk_reactions_under_speech():
    enum = reaction_tool_schema("speech")["parameters"]["properties"]["emoji"]["enum"]
    for emoji in PUNK:
        assert emoji in enum
    schema = reaction_tool_schema("speech")
    assert schema["name"] == RESPOND_TOOL_NAME
    assert emoji_error("speech") == ERROR_EMOJI


def test_normalize_emoji_accepts_each_punk_reaction():
    for emoji in PUNK:
        assert normalize_emoji(emoji) == emoji
    assert normalize_emoji(OFF_PALETTE) is None


@pytest.mark.django_db
@pytest.mark.parametrize("emoji", PUNK)
def test_add_reaction_writes_a_punk_emoji_on_an_explicit_older_index(emoji):
    user = get_user_model().objects.create_user(username="operator-2689")
    conversation_id = "agt-punk-reactions-2689"
    messages = [
        {"role": "user", "content": "Older operator message"},
        {"role": "user", "content": "Newer operator message"},
    ]
    emitted: list[dict] = []

    def persist():
        return replace_thread(
            user,
            conversation_id,
            _normalize_messages(messages),
            agent_id="pixie",
            cache=False,
        )

    assert persist() is not None
    session = ReactionSession(
        messages=messages,
        agent_id="pixie",
        channel=CHANNEL_API,
        bubble_theme="speech",
        persist_fn=sync_to_async(persist),
        emit_fn=emitted.append,
    )
    token = install_reaction_session(session)
    try:
        result = json.loads(async_to_sync(add_reaction)(emoji, 0))
    finally:
        reset_reaction_session(token)

    assert result == {"ok": True, "action": "added", "emoji": emoji, "index": 0}
    assert messages[0]["reactions"] == [{"emoji": emoji, "actors": ["agent:pixie"]}]
    assert len(messages) == 2
    assert messages[1] == {"role": "user", "content": "Newer operator message"}
    assert session.reaction_only is None
    [event] = emitted
    assert event["index"] == 0
    assert event["emoji"] == emoji
    assert event["reactions"][0]["agentReacted"] is True

    restored = load_db_thread(user, conversation_id, agent_id="pixie")
    assert restored is not None
    turns, events = restored
    assert not events
    older, newer = public_messages(turns)
    assert (older["role"], older["content"]) == ("user", "Older operator message")
    assert (newer["role"], newer["content"]) == ("user", "Newer operator message")
    assert "reactions" not in newer
    assert older["reactions"] == [
        {
            "emoji": emoji,
            "count": 1,
            "userReacted": False,
            "agentReacted": True,
            "viewerReacted": False,
        }
    ]
    assert public_reactions(turns[0]["reactions"])[0]["emoji"] == emoji


@pytest.mark.asyncio
async def test_punk_emoji_is_rejected_under_a_theme_that_does_not_offer_it():
    messages = [{"role": "user", "content": "hi"}]
    session = ReactionSession(
        messages=messages,
        agent_id="pixie",
        channel=CHANNEL_API,
        bubble_theme="irc",
    )
    token = install_reaction_session(session)
    try:
        assert await add_reaction("🤘") == emoji_error("irc")
        assert await respond_with_reaction("💀") == emoji_error(
            "irc", RESPOND_TOOL_NAME
        )
    finally:
        reset_reaction_session(token)
    assert "reactions" not in messages[0]
    assert session.reaction_only is None


@pytest.mark.asyncio
async def test_unknown_emoji_is_still_rejected_under_speech():
    messages = [{"role": "user", "content": "hi"}]
    session = ReactionSession(
        messages=messages, agent_id="pixie", channel=CHANNEL_API, bubble_theme="speech"
    )
    token = install_reaction_session(session)
    try:
        assert await add_reaction(OFF_PALETTE) == ERROR_EMOJI
        assert await respond_with_reaction(OFF_PALETTE) == emoji_error(
            "speech", RESPOND_TOOL_NAME
        )
    finally:
        reset_reaction_session(token)
    assert "reactions" not in messages[0]
    assert session.reaction_only is None


@pytest.mark.asyncio
async def test_respond_with_reaction_accepts_a_punk_emoji_under_speech():
    messages = [{"role": "user", "content": "ship it"}]
    session = ReactionSession(
        messages=messages, agent_id="pixie", channel=CHANNEL_API, bubble_theme="speech"
    )
    token = install_reaction_session(session)
    try:
        result = json.loads(await respond_with_reaction("🤘"))
    finally:
        reset_reaction_session(token)
    assert result == {"ok": True, "reaction_only": True, "emoji": "🤘", "text": ""}
    assert session.reaction_only == {"emoji": "🤘", "actor": "agent:pixie"}
    # A reaction-only reply does not write a turn into the transcript.
    assert messages == [{"role": "user", "content": "ship it"}]
