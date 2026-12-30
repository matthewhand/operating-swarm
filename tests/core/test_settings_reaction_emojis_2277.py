"""#2277 — Settings: customise chat reaction emoji allow-list (add / remove)."""

from __future__ import annotations

import json
import pytest

from swarm.core.message_reactions import (
    ACTOR_USER,
    DEFAULT_USER_REACTION_EMOJIS,
    toggle_reaction,
    user_reaction_for_message,
)
from swarm.core.transcript_roles import messages_for_model
from swarm.core.user_preferences import (
    DEFAULT_USER_REACTION_EMOJIS_PREF,
    USER_REACTION_EMOJIS_KEY,
    get_user_reaction_emojis,
    normalize_user_reaction_emojis,
)


def test_normalize_user_reaction_emojis():
    """Deduplicates, strips whitespace, and falls back to defaults when non-list."""
    assert normalize_user_reaction_emojis(None) == ["👍", "👎"]
    assert normalize_user_reaction_emojis("not a list") == ["👍", "👎"]
    assert normalize_user_reaction_emojis([" 👍 ", "👍", "❤️", "🚀", "❤️"]) == ["👍", "❤️", "🚀"]
    # Empty list preserves empty list representation
    assert normalize_user_reaction_emojis([]) == []


def test_custom_allowed_emojis_toggle_lifecycle():
    """Custom allow-list enables reacting with added emojis and refuses removed ones."""
    msg = {"role": "assistant", "content": "Hello", "id": "msg-1"}
    custom_allowed = ["❤️", "🚀", "🎉"]

    # 1. Custom emoji in allow-list is accepted
    res = toggle_reaction(msg, "❤️", ACTOR_USER, allowed_emojis=custom_allowed)
    assert res == [{"emoji": "❤️", "actors": [ACTOR_USER]}]
    assert user_reaction_for_message(msg) == "❤️"

    # 2. Switching to another custom emoji in allow-list works
    res2 = toggle_reaction(msg, "🚀", ACTOR_USER, allowed_emojis=custom_allowed)
    assert res2 == [{"emoji": "🚀", "actors": [ACTOR_USER]}]
    assert user_reaction_for_message(msg) == "🚀"

    # 3. Emoji NOT in custom allow-list is rejected (even default thumbs up if excluded)
    res3 = toggle_reaction(msg, "👍", ACTOR_USER, allowed_emojis=custom_allowed)
    assert res3 is None
    # Message remains unchanged with previous reaction
    assert user_reaction_for_message(msg) == "🚀"

    # 4. Repeat click clears reaction
    res4 = toggle_reaction(msg, "🚀", ACTOR_USER, allowed_emojis=custom_allowed)
    assert res4 == []
    assert user_reaction_for_message(msg) is None


def test_custom_reaction_feeds_llm_payload():
    """Custom emoji reaction still feeds the LLM with message reference + chosen emoji."""
    raw_messages = [
        {"role": "user", "content": "Deploy the changes", "id": "msg-turn-1"},
        {
            "role": "assistant",
            "content": "Deployment initiated.",
            "id": "msg-turn-2",
            "reactions": [{"emoji": "🚀", "actors": [ACTOR_USER]}],
        },
        {"role": "user", "content": "What is status?", "id": "msg-turn-3"},
    ]

    model_msgs = messages_for_model(raw_messages)
    assistant_turns = [m for m in model_msgs if m.get("role") == "assistant"]
    assert len(assistant_turns) == 1
    assert assistant_turns[0]["user_reaction"] == "🚀"
    assert assistant_turns[0]["reacted_message_id"] == "msg-turn-2"

    system_turns = [
        m for m in model_msgs
        if m.get("role") == "system" and "[User reaction:" in m.get("content", "")
    ]
    assert len(system_turns) == 1
    assert system_turns[0]["content"] == "[User reaction: 🚀 on message msg-turn-2]"


@pytest.mark.django_db(transaction=True)
def test_user_preference_get_user_reaction_emojis_fallback():
    """When user has empty or unset preference, get_user_reaction_emojis falls back to defaults."""
    from django.contrib.auth import get_user_model
    from swarm.models import UserPreference

    User = get_user_model()
    user = User.objects.create_user(username="reaction_pref_user")
    try:
        # 1. Unset preference -> default pair
        assert get_user_reaction_emojis(user) == ["👍", "👎"]

        # 2. Configured custom allow-list
        pref, _ = UserPreference.objects.get_or_create(user=user)
        pref.values = {USER_REACTION_EMOJIS_KEY: ["🔥", "✨", "🎉"]}
        pref.save()
        assert get_user_reaction_emojis(user) == ["🔥", "✨", "🎉"]

        # 3. Explicitly empty allow-list falls back to default pair
        pref.values = {USER_REACTION_EMOJIS_KEY: []}
        pref.save()
        assert get_user_reaction_emojis(user) == ["👍", "👎"]
    finally:
        user.delete()
