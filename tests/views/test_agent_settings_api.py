"""API tests for /v1/agents/<id>/settings/ (REQ-65)."""

import pytest
from rest_framework.test import APIClient

from swarm.core import agent_settings as store
from swarm.core import session_policy as policy


@pytest.fixture(autouse=True)
def _isolate_settings(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    policy.clear_active_sessions()
    yield
    store.reset_agent_settings_cache()
    policy.clear_active_sessions()


def test_get_defaults_off(api_client):
    response = api_client.get("/v1/agents/worker/settings/")
    assert response.status_code == 200
    body = response.json()
    assert body["object"] == "agent_settings"
    assert body["agent_id"] == "worker"
    assert body["new_chat_per_task"] is False
    assert body.get("folder") is None
    assert body["speech_mode"] == "inherit"
    assert body["auto_speak_replies"] is False


def test_patch_folder_roundtrip(api_client):
    response = api_client.patch(
        "/v1/agents/cli_agent/settings/",
        {"folder": " /tmp/ws "},
        format="json",
    )
    assert response.status_code == 200
    assert response.json()["folder"] == "/tmp/ws"
    again = api_client.get("/v1/agents/cli_agent/settings/")
    assert again.json()["folder"] == "/tmp/ws"


def test_patch_toggle_on(api_client):
    response = api_client.patch(
        "/v1/agents/worker/settings/",
        {"new_chat_per_task": True},
        format="json",
    )
    assert response.status_code == 200
    assert response.json()["new_chat_per_task"] is True
    again = api_client.get("/v1/agents/worker/settings/")
    assert again.json()["new_chat_per_task"] is True


def test_specialty_patch_roundtrip_and_defaults_empty(api_client):
    """#2096: the agent editor's first field, over the real HTTP surface.

    The unit half proves the store keeps the value; this proves the wire
    contract does. Either alone is the wrong half — a payload that omitted the
    key would make the editor's Save a no-op with a 200, and a store that kept
    it would not make that visible.
    """
    assert api_client.get("/v1/agents/worker/settings/").json()["specialty"] == ""

    saved = api_client.patch(
        "/v1/agents/worker/settings/",
        # The wire shape an operator's typed sentence actually takes: a pasted
        # line with a newline and a doubled space in it.
        {"specialty": "Reviews migrations\n  for data loss"},
        format="json",
    )
    assert saved.status_code == 200
    assert saved.json()["specialty"] == "Reviews migrations for data loss"

    # A second request, not the PATCH's own response body: the editor reloads
    # the row when it reopens, and that read has to agree with the write.
    assert api_client.get("/v1/agents/worker/settings/").json()["specialty"] == (
        "Reviews migrations for data loss"
    )
    assert store.get_settings("worker")["specialty"] == "Reviews migrations for data loss"


def test_specialty_patch_leaves_the_storefront_profile_alone(api_client):
    """#2096: one line of purpose is not the storefront blurb.

    The two are different fields with different shapes. The blurb is
    deliberately multi-line — `AgentEditor` gives it a textarea and says "Enter
    adds a line" — and the specialty is one line by construction. So the
    newline is the evidence: it survives in the profile and is gone from the
    specialty, in the same agent, after two different writes.
    """
    blurb = "A storefront blurb written\nacross two lines on purpose."
    api_client.patch("/v1/agents/worker/profile/", {"description": blurb}, format="json")
    api_client.patch(
        "/v1/agents/worker/settings/",
        {"specialty": "Answers questions about the ledger"},
        format="json",
    )

    body = api_client.get("/v1/agents/worker/settings/").json()
    assert body["specialty"] == "Answers questions about the ledger"
    assert body["description"] == blurb


def test_command_allowlist_default_and_roundtrip(api_client):
    default = api_client.get("/v1/agents/worker/settings/")
    assert default.status_code == 200
    assert default.json()["command_allowlist"] == {"allow": [], "deny": [], "ask": []}

    policy = {"allow": ["git status", "pytest"], "deny": ["rm", "curl"], "ask": ["git push"]}
    saved = api_client.patch(
        "/v1/agents/worker/settings/",
        {"command_allowlist": policy},
        format="json",
    )
    assert saved.status_code == 200
    assert saved.json()["command_allowlist"] == policy

    again = api_client.get("/v1/agents/worker/settings/")
    assert again.json()["command_allowlist"] == policy
    # Per-bot: another agent is unaffected.
    other = api_client.get("/v1/agents/other/settings/")
    assert other.json()["command_allowlist"] == {"allow": [], "deny": [], "ask": []}


def test_mcp_tool_grants_default_and_roundtrip(api_client):
    default = api_client.get("/v1/agents/worker/settings/")
    assert default.status_code == 200
    assert default.json()["mcp_tool_grants"] == []
    assert default.json()["mcp_tool_grants_set"] is False

    saved = api_client.patch(
        "/v1/agents/worker/settings/",
        {"mcp_tool_grants": ["web_search", "web_fetch", "web_search"]},
        format="json",
    )
    assert saved.status_code == 200
    assert saved.json()["mcp_tool_grants"] == ["web_search", "web_fetch"]
    assert saved.json()["mcp_tool_grants_set"] is True

    again = api_client.get("/v1/agents/worker/settings/")
    assert again.json()["mcp_tool_grants"] == ["web_search", "web_fetch"]
    other = api_client.get("/v1/agents/other/settings/")
    assert other.json()["mcp_tool_grants"] == []
    assert other.json()["mcp_tool_grants_set"] is False

    cleared = api_client.patch(
        "/v1/agents/worker/settings/",
        {"mcp_tool_grants": []},
        format="json",
    )
    assert cleared.status_code == 200
    assert cleared.json()["mcp_tool_grants"] == []
    assert cleared.json()["mcp_tool_grants_set"] is True

    undone = api_client.patch(
        "/v1/agents/worker/settings/",
        {"mcp_tool_grants_set": False},
        format="json",
    )
    assert undone.status_code == 200
    assert undone.json()["mcp_tool_grants"] == []
    assert undone.json()["mcp_tool_grants_set"] is True

    forced = api_client.patch(
        "/v1/agents/fresh/settings/",
        {"mcp_tool_grants_set": True, "use_suggestions": True},
        format="json",
    )
    assert forced.status_code == 200
    assert forced.json()["mcp_tool_grants"] == []
    assert forced.json()["mcp_tool_grants_set"] is False
    assert forced.json()["use_suggestions"] is True


def test_mcp_tool_grants_rejects_malformed(api_client):
    response = api_client.patch(
        "/v1/agents/worker/settings/",
        {"mcp_tool_grants": {"web_search": True}},
        format="json",
    )
    assert response.status_code == 400
    assert "mcp_tool_grants" in response.json()["error"]


def test_command_allowlist_rejects_malformed(api_client):
    response = api_client.patch(
        "/v1/agents/worker/settings/",
        {"command_allowlist": {"block": ["rm"]}},
        format="json",
    )
    assert response.status_code == 400
    assert "command_allowlist" in response.json()["error"]


@pytest.mark.django_db
def test_allocate_session_reuses_when_off(api_client):
    first = api_client.post("/v1/agents/worker/sessions/", {}, format="json")
    second = api_client.post("/v1/agents/worker/sessions/", {}, format="json")
    assert first.status_code == 200
    assert first.json()["new_chat_per_task"] is False
    assert first.json()["conversation_id"] == second.json()["conversation_id"]


def test_list_and_create_django_sessions(api_client, django_user_model, db, tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = django_user_model.objects.create_user(username="sess-api", password="pw")
    api_client.force_authenticate(user=user)
    created = [
        api_client.post("/v1/agents/codey/sessions/", {"new": True}, format="json")
        for _ in range(3)
    ]
    assert all(row.status_code == 200 for row in created)
    ids = {row.json()["conversation_id"] for row in created}
    assert len(ids) == 3
    from swarm.models import ChatConversation, ChatMessage

    blank, first_turn, imported = [row.json()["conversation_id"] for row in created]
    ChatMessage.objects.create(conversation_id=blank, sender="status", content="Started")
    ChatMessage.objects.create(conversation_id=blank, sender="assistant", content="Working", extra={"kind": "status"})
    ChatConversation.objects.filter(pk=imported).update(cli_session_id="native-thread")

    def listed():
        result = api_client.get("/v1/agents/codey/sessions/")
        assert result.status_code == 200
        assert result.json()["object"] == "agent_session_list"
        return {row["id"]: row for row in result.json()["sessions"]}

    assert ChatConversation.objects.filter(pk__in=ids).count() == 3
    assert ids & listed().keys() == {imported}
    assert ids & listed().keys() == {imported}

    ChatMessage.objects.create(conversation_id=first_turn, sender="user", content="A meaningful first turn")
    ChatMessage.objects.create(conversation_id=blank, sender="user", content="", extra={"attachments": ["fixture-file"]})
    rows = listed()
    assert ids <= rows.keys()
    assert rows[first_turn]["title"] == "A meaningful first turn"
    assert rows[blank]["title"] == "Untitled conversation"
    assert all(row["agent_id"] == "codey" for row in rows.values())


@pytest.mark.django_db
def test_allocate_session_mints_when_on(api_client):
    api_client.patch(
        "/v1/agents/worker/settings/",
        {"new_chat_per_task": True},
        format="json",
    )
    first = api_client.post(
        "/v1/agents/worker/sessions/",
        {"task_id": "alpha"},
        format="json",
    )
    second = api_client.post(
        "/v1/agents/worker/sessions/",
        {"task_id": "beta"},
        format="json",
    )
    assert first.json()["empty"] is True
    assert first.json()["conversation_id"] != second.json()["conversation_id"]
