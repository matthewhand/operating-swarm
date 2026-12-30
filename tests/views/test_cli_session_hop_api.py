"""API tests for /v1/cli-sessions/hop/ (REQ-138 / #531)."""

from __future__ import annotations

import pytest
from rest_framework.test import APIClient

from swarm.core import agent_settings as store
from swarm.core import chat_store
from swarm.core.cli_sessions import get_cli_session


@pytest.fixture
def api_client():
    return APIClient()


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    yield
    store.reset_agent_settings_cache()


def test_get_capability_matrix(api_client):
    response = api_client.get("/v1/cli-sessions/hop/")
    assert response.status_code == 200
    body = response.json()
    assert body["object"] == "cli_session_hop_capabilities"
    assert body["automated_failover"] is False
    assert body["always_new_session"] is True
    assert "summary" in body["modes"]
    assert body["clis"]["grok"]["export"] == "summary"
    assert body["clis"]["agy"]["hop"] == "new_session_plus_inject"
    assert ":8001" not in str(body)


def test_post_hop_seeds_same_conversation(api_client, tmp_path):
    chat_store.save(
        "u0",
        "cli_agent",
        [
            {"role": "user", "content": "Design a rate limiter"},
            {"role": "assistant", "content": "Token bucket."},
        ],
        conversation_id="agt-guest-cli_agent",
        cli_sessions={"agy": "sid-old"},
        active_cli="grok",
        base_dir=tmp_path,
    )
    response = api_client.post(
        "/v1/cli-sessions/hop/",
        {
            "agent": "cli_agent",
            "from_cli": "grok",
            "to_cli": "agy",
            "conversation_id": "agt-guest-cli_agent",
            "mode": "summary",
        },
        format="json",
    )
    assert response.status_code == 200
    body = response.json()
    assert body["object"] == "cli_session_hop"
    assert body["conversation_id"] == "agt-guest-cli_agent"
    assert body["cli_session_id"] is None
    assert body["from_cli"] == "grok"
    assert body["to_cli"] == "agy"
    assert body["status"].startswith("Started a new agy session (grok → agy).")
    assert "Carried summary context" in body["status"]
    assert "sk-" not in body["injection"]["text"]
    assert "Token bucket" in body["injection"]["text"] or "rate limiter" in body["injection"]["text"].lower()
    assert get_cli_session("u0", "cli_agent", "agy") is None


def test_post_same_cli_is_400(api_client):
    response = api_client.post(
        "/v1/cli-sessions/hop/",
        {"agent": "cli_agent", "from_cli": "grok", "to_cli": "grok"},
        format="json",
    )
    assert response.status_code == 400
    assert "differ" in response.json()["error"]


@pytest.fixture
def user(django_user_model, api_client):
    user = django_user_model.objects.create_user(username="cli-project-owner")
    api_client.force_authenticate(user)
    return user


def _agy_hop(api_client, **overrides):
    return api_client.post(
        "/v1/cli-sessions/hop/",
        {
            "agent": "project-seat",
            "from_cli": "agy",
            "to_cli": "grok",
            "conversation_id": "selected-project-thread",
            **overrides,
        },
        format="json",
    )


@pytest.mark.django_db
def test_selected_agy_thread_seeds_next_cli_turn_once(
    api_client, user, tmp_path, settings, monkeypatch
):
    from swarm.core import cli_session_stores
    from swarm.core.cli_session_hop import prepare_cli_turn
    from swarm.core.cli_sessions import put_cli_session
    from swarm.models import ChatConversation

    settings.ENABLE_API_AUTH = True
    settings.SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = True
    user.is_staff = True
    calls = []

    def read_transcript(cli, sid, *args):
        calls.append((cli, sid))
        return {
            "turns": [
                {"role": "user", "content": "Plan the project migration."},
                {"role": "assistant", "content": "Keep the staging configuration."},
            ]
        }

    monkeypatch.setattr(cli_session_stores, "read_provider_transcript", read_transcript)
    select = api_client.post(
        "/v1/cli-sessions/select/",
        {"agent": "project-seat", "cli": "agy", "session_id": "native-agy"},
        format="json",
    )
    assert select.status_code == 200
    cid = select.json()["conversation_id"]
    chat = ChatConversation.objects.get(pk=cid, student=user, agent_id="project-seat")
    before = list(chat.chat_messages.values_list("id", "content"))

    hop = _agy_hop(api_client, conversation_id=cid)
    assert hop.status_code == 200
    body = hop.json()
    assert (body["agent_id"], body["conversation_id"], body["cli_session_id"]) == (
        "project-seat", cid, None,
    )
    assert calls == [("agy", "native-agy")]
    assert "staging configuration" in body["injection"]["text"]
    assert list(chat.chat_messages.values_list("id", "content")) == before

    uk = chat_store.user_key_for(user)
    prepared = prepare_cli_turn(
        uk, "project-seat", "grok", [], "full prompt", "Continue migration",
        conversation_id=cid, stored_session_id=None, can_resume=True, base_dir=tmp_path,
    )
    assert prepared["resume_id"] is None
    assert prepared["prompt"].count("staging configuration") == 1
    assert prepared["prompt"].endswith("USER: Continue migration")
    put_cli_session(uk, "project-seat", "grok", "new-native", conversation_id=cid, base_dir=tmp_path)
    followup = prepare_cli_turn(
        uk, "project-seat", "grok", [], "full prompt", "Summarize the result",
        conversation_id=cid, stored_session_id="new-native", can_resume=True, base_dir=tmp_path,
    )
    assert followup["hop"] is None
    assert followup["resume_id"] == "new-native"
    assert followup["prompt"] == "Summarize the result"


@pytest.mark.django_db
def test_owned_compaction_used_and_wrong_seat_refused(api_client, user, tmp_path):
    from swarm.models import ChatConversation, ChatMessage, ConversationSummary

    chat = ChatConversation.objects.create(
        conversation_id="selected-project-thread", student=user, agent_id="project-seat",
    )
    ChatMessage.objects.create(conversation=chat, sender="user", content="Raw compacted material")
    ChatMessage.objects.create(conversation=chat, sender="assistant", content="Current uncovered turn")
    ConversationSummary.objects.create(
        conversation=chat, span={"start": 0, "end": 0}, body="Saved migration decisions"
    )
    rejected = _agy_hop(api_client, agent="wrong-seat")
    assert rejected.status_code == 400
    assert chat_store.load(chat_store.user_key_for(user), "wrong-seat", base_dir=tmp_path) is None

    result = _agy_hop(api_client)
    assert result.status_code == 200
    assert result.json()["import"] == "db_mirror"
    seed = result.json()["injection"]["text"]
    assert "Saved migration decisions" in seed
    assert "Current uncovered turn" in seed
    assert "Raw compacted material" not in seed
    assert chat.chat_messages.count() == 2


@pytest.mark.django_db
def test_agy_import_requires_operator_and_uses_native_reader(
    api_client, user, settings, tmp_path, monkeypatch
):
    from swarm.core import cli_session_stores

    settings.ENABLE_API_AUTH = True
    settings.SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = True
    uk = chat_store.user_key_for(user)
    chat_store.save(
        uk, "project-seat",
        [{"role": "user", "content": "Local conversation must not substitute for native history."}],
        conversation_id="selected-project-thread", active_cli="agy",
        cli_sessions={"agy": "local-agy", "grok": "previous-destination"}, base_dir=tmp_path,
    )
    found = {
        "native-agy": [{"role": "user", "content": "Native AGY project context"}],
    }
    calls = []

    def read_transcript(cli, sid, *args):
        calls.append((cli, sid))
        return {"turns": found[sid]} if sid in found else None

    monkeypatch.setattr(cli_session_stores, "read_provider_transcript", read_transcript)
    select = api_client.post(
        "/v1/cli-sessions/select/",
        {"agent": "project-seat", "cli": "agy", "session_id": "native-agy"},
        format="json",
    )
    assert select.status_code == 403
    assert api_client.get("/v1/cli-sessions/", {"agent": "project-seat", "cli": "agy"}).status_code == 403
    denied = _agy_hop(api_client, import_session_id="native-agy")
    assert denied.status_code == 403
    assert calls == []

    user.is_staff = True
    wrong = _agy_hop(api_client, conversation_id="missing", import_session_id="native-agy")
    assert wrong.status_code == 400
    assert calls == []
    before = chat_store.load(uk, "project-seat", conversation_id="selected-project-thread", base_dir=tmp_path)
    missing = _agy_hop(api_client, import_session_id="missing-native")
    assert missing.status_code == 400
    assert "No usable AGY transcript" in missing.json()["error"]
    loaded = chat_store.load(
        uk, "project-seat", conversation_id="selected-project-thread", base_dir=tmp_path,
    )
    assert loaded == before
    ambiguous = _agy_hop(
        api_client, import_session_id="missing-native",
        imported_messages=[{"role": "user", "content": "Unverified replacement"}],
    )
    assert ambiguous.status_code == 400
    assert chat_store.load(
        uk, "project-seat", conversation_id="selected-project-thread", base_dir=tmp_path,
    ) == before

    result = _agy_hop(api_client, import_session_id="native-agy")
    assert result.status_code == 200
    assert result.json()["import"] == "transcript"
    assert "Native AGY project context" in result.json()["injection"]["text"]
    assert calls == [("agy", "missing-native"), ("agy", "native-agy")]


@pytest.mark.django_db
def test_failed_export_does_not_move_a_hop_to_another_provider(
    api_client, user, tmp_path, monkeypatch,
):
    from swarm.core import cli_session_hop

    uk = chat_store.user_key_for(user)
    cid = "selected-project-thread"
    chat_store.save(
        uk, "project-seat", [{"role": "user", "content": "Existing local conversation."}],
        conversation_id=cid, active_cli="grok", cli_sessions={"grok": "retained-source", "agy": "retained-target"},
        base_dir=tmp_path,
    )
    monkeypatch.setattr(cli_session_hop, "export_provider_transcript", lambda *args, **kwargs: (None, "Export failed."))
    before = chat_store.load(uk, "project-seat", conversation_id=cid, base_dir=tmp_path)
    result = _agy_hop(api_client, from_cli="grok", to_cli="agy", import_session_id="missing-native")
    assert result.status_code == 400
    assert "selected session" in result.json()["error"]
    assert chat_store.load(uk, "project-seat", conversation_id=cid, base_dir=tmp_path) == before


@pytest.mark.parametrize("source", [
    {"import_session_id": []},
    {"session_id": " "},
    {"import_session_id": "source-a", "session_id": "source-b"},
    {"imported_messages": {}},
    {"imported_messages": []},
    {"imported_messages": [{"role": "tool", "content": "Tool-only output"}]},
])
def test_malformed_explicit_source_preserves_current_route(api_client, tmp_path, source):
    cid = "agt-guest-cli_agent"
    chat_store.save(
        "u0", "cli_agent", [{"role": "user", "content": "Existing local conversation."}],
        conversation_id=cid, active_cli="grok", cli_sessions={"grok": "retained-source"},
        base_dir=tmp_path,
    )
    before = chat_store.load("u0", "cli_agent", conversation_id=cid, base_dir=tmp_path)
    response = api_client.post("/v1/cli-sessions/hop/", {
        "agent": "cli_agent", "conversation_id": cid, "from_cli": "grok", "to_cli": "agy", **source,
    }, format="json")
    assert response.status_code == 400
    assert chat_store.load("u0", "cli_agent", conversation_id=cid, base_dir=tmp_path) == before
