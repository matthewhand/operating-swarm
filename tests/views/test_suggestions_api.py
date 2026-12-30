"""REQ-85: GET /v1/agents/<id>/suggestions/."""

import pytest
from rest_framework.test import APIClient

from swarm.core import agent_settings as store


@pytest.fixture
def api_client():
    return APIClient()


@pytest.fixture(autouse=True)
def _isolate_settings(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    monkeypatch.setenv("SWARM_TEST_MODE", "1")
    store.reset_agent_settings_cache()
    yield
    store.reset_agent_settings_cache()


def test_suggestions_off_returns_empty(api_client):
    response = api_client.get("/v1/agents/worker/suggestions/")
    assert response.status_code == 200
    body = response.json()
    assert body["object"] == "suggestions"
    assert body["suggestions"] == []


def test_suggestions_on_kickstart(api_client):
    api_client.patch(
        "/v1/agents/worker/settings/",
        {"use_suggestions": True},
        format="json",
    )
    response = api_client.get("/v1/agents/worker/suggestions/?mode=kickstart")
    assert response.status_code == 200
    chips = response.json()["suggestions"]
    # The contract is 3 or 4 chips; the API may not serve a shorter list.
    assert 3 <= len(chips) <= 4
    assert all(isinstance(item, str) and item for item in chips)


def test_prod_path_passes_suggestions_agent(authenticated_client, monkeypatch):
    """Outside SWARM_TEST_MODE the API must pass a suggestions-role agent."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    store.update_settings("cli_agent", {"use_suggestions": True})

    class Stub:
        role = "suggestions"
        name = "suggester"

        def suggest(self, _prompt):
            return ["From specialist", "Second chip", "Third chip"]

    seen: dict = {}

    def wrap(*, mode, messages=None, agents=None, suggest_fn=None, consumer_id=None, count=None):
        seen["mode"] = mode
        seen["messages"] = messages
        seen["agents"] = agents
        seen["consumer_id"] = consumer_id
        seen["count"] = count
        from swarm.core.suggestions import run_suggestions as real

        return real(
            mode=mode,
            messages=messages,
            agents=agents,
            suggest_fn=suggest_fn,
            consumer_id=consumer_id,
            count=count,
        )

    monkeypatch.setattr("swarm.views.suggestions_api.run_suggestions", wrap)
    monkeypatch.setattr(
        "swarm.views.suggestions_api.resolve_suggestions_agents",
        lambda *_args, **_kwargs: [Stub()],
    )

    response = authenticated_client.get("/v1/agents/cli_agent/suggestions/?mode=kickstart")
    assert response.status_code == 200
    assert response.json()["suggestions"] == ["From specialist", "Second chip", "Third chip"]
    from swarm.core.agent_roles import ROLE_SUGGESTIONS, find_role_agent

    assert seen.get("agents") is not None
    assert find_role_agent(seen["agents"], ROLE_SUGGESTIONS) is not None


def test_count_query_is_clamped_into_the_contract(authenticated_client, monkeypatch):
    """``?count=`` may ask for 3 or 4 only; anything else is clamped."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    store.update_settings("cli_agent", {"use_suggestions": True})
    prompts: list[str] = []

    class Stub:
        role = "suggestions"
        name = "suggester"

        def suggest(self, prompt):
            prompts.append(prompt)
            return ["One", "Two", "Three"]

    monkeypatch.setattr(
        "swarm.views.suggestions_api.resolve_suggestions_agents",
        lambda *_args, **_kwargs: [Stub()],
    )

    for asked, asked_for in (("9", "exactly 4"), ("1", "exactly 3"), ("4", "exactly 4")):
        before = len(prompts)
        response = authenticated_client.get(
            f"/v1/agents/cli_agent/suggestions/?mode=kickstart&count={asked}"
        )
        assert response.status_code == 200
        assert response.json()["suggestions"] == ["One", "Two", "Three"]
        # The clamp reaches the specialist as prompt text, so the count the
        # model is asked for is the assertion, not a returned echo.
        assert asked_for in prompts[before], (asked, prompts[before:])


def test_prod_continue_passes_turn_messages(authenticated_client, monkeypatch, test_user):
    """Continue mode must load the consumer transcript, not omit messages."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    store.update_settings("api_agent", {"use_suggestions": True})

    from swarm.core.chat_store import save, user_key_for

    turns = [
        {"role": "user", "content": "Hello there"},
        {"role": "assistant", "content": "Hi back"},
    ]
    save(user_key_for(test_user), "api_agent", turns, conversation_id="conv-1")

    class Stub:
        role = "suggestions"
        name = "suggester"

        def suggest(self, prompt):
            assert "Hello there" in prompt
            return [
                "Go deeper on: Hello there",
                "What are the main risks?",
                "What is the smallest next step?",
            ]

    seen: dict = {}

    def wrap(*, mode, messages=None, agents=None, suggest_fn=None, consumer_id=None, count=None):
        seen["mode"] = mode
        seen["messages"] = messages
        seen["agents"] = agents
        seen["consumer_id"] = consumer_id
        from swarm.core.suggestions import run_suggestion_result as real

        return real(
            mode=mode,
            messages=messages,
            agents=agents,
            suggest_fn=suggest_fn,
            consumer_id=consumer_id,
            count=count,
        )

    monkeypatch.setattr("swarm.views.suggestions_api.run_suggestion_result", wrap)
    monkeypatch.setattr(
        "swarm.views.suggestions_api.resolve_suggestions_agents",
        lambda *_args, **_kwargs: [Stub()],
    )

    response = authenticated_client.get(
        "/v1/agents/api_agent/suggestions/?mode=continue&conversation_id=conv-1"
    )
    assert response.status_code == 200
    assert seen.get("mode") == "continue"
    assert seen.get("messages")
    assert seen["messages"][0]["content"] == "Hello there"
    from swarm.core.agent_roles import ROLE_SUGGESTIONS, find_role_agent

    assert find_role_agent(seen["agents"], ROLE_SUGGESTIONS) is not None
    assert "Go deeper on: Hello there" in response.json()["suggestions"]


def test_support_kickstart_returns_journey_chips(api_client):
    api_client.patch(
        "/v1/agents/support/settings/",
        {"use_suggestions": True},
        format="json",
    )
    response = api_client.get("/v1/agents/support/suggestions/?mode=kickstart")
    assert response.status_code == 200
    suggestions = response.json()["suggestions"]
    # The served chips are the product surface, so assert the served strings:
    # the starters teach the taxonomy and the setup shortcuts are not starters.
    assert "How do I use rigs and roles?" in suggestions
    assert "How do I connect my various harnesses?" in suggestions
    assert "Add a remote" not in suggestions
    assert "Wire a CLI" not in suggestions


def test_settings_roundtrip_use_suggestions(api_client):
    first = api_client.get("/v1/agents/worker/settings/")
    assert first.json()["use_suggestions"] is False
    patched = api_client.patch(
        "/v1/agents/worker/settings/",
        {"use_suggestions": True},
        format="json",
    )
    assert patched.json()["use_suggestions"] is True
    again = api_client.get("/v1/agents/worker/settings/")
    assert again.json()["use_suggestions"] is True


def test_continue_does_not_suggest_from_unowned_or_mismatched_db_conversations(
    authenticated_client, test_user, django_user_model, monkeypatch,
):
    from swarm.models import ChatConversation, ChatMessage

    store.update_settings("api_agent", {"use_suggestions": True})
    other = django_user_model.objects.create(username="suggestions-foreign-owner")
    for cid, owner, agent in (
        ("foreign", other, "api_agent"),
        ("ownerless", None, "api_agent"),
        ("mismatched-seat", test_user, "other_agent"),
    ):
        conversation = ChatConversation.objects.create(conversation_id=cid, student=owner, agent_id=agent)
        ChatMessage.objects.create(conversation=conversation, sender="assistant", content="private reply")

    def _unexpected(*_args, **_kwargs):
        pytest.fail("no specialist should be resolved without owned conversation context")

    monkeypatch.setattr("swarm.views.suggestions_api.resolve_suggestions_agents", _unexpected)
    for cid in ("foreign", "ownerless", "mismatched-seat", ""):
        response = authenticated_client.get(
            "/v1/agents/api_agent/suggestions/", {"mode": "continue", "conversation_id": cid}
        )
        assert response.status_code == 200
        assert response.json()["suggestions"] == []


def test_kickstart_ignores_a_supplied_conversation_id(authenticated_client, monkeypatch):
    store.update_settings("api_agent", {"use_suggestions": True})

    def _unexpected(*_args, **_kwargs):
        pytest.fail("kickstart should not read an existing conversation")

    monkeypatch.setattr("swarm.views.suggestions_api.load_continue_messages", _unexpected)
    response = authenticated_client.get(
        "/v1/agents/api_agent/suggestions/", {"mode": "kickstart", "conversation_id": "conv-ignored"}
    )
    assert response.status_code == 200
    assert len(response.json()["suggestions"]) == 3
