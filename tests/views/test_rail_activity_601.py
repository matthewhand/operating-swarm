"""#601 — /v1/remotes/ and /v1/team-rosters/ carry the rail activity instant.

The rail's time slot can never fill for remote/team rows unless the payloads
that feed them carry a timestamp. Both views stamp ``last_message_at`` from
``chat_store.rail_activity_index`` when the store knows the seat; honest
absence (no thread) stays absent — no fabricated "now" (issue #601).
"""

from unittest.mock import patch

import pytest
from rest_framework.test import APIClient

from swarm.core.remotes import RemoteSpec


@pytest.fixture
def api_client(db, django_user_model):
    client = APIClient()
    client.force_login(django_user_model.objects.create_user(username="rail-reader"))
    return client


def _spec(rid: str) -> RemoteSpec:
    return RemoteSpec(
        id=rid,
        title="TrueForge box",
        host_label="box",
        base_url="http://198.51.100.36:8791",
        source="config",
    )


def _remotes_ctx(specs, activity):
    """``activity`` maps store stems (``remote-<id>``, ``team-<id>``) to ISO stamps."""
    p1 = patch("swarm.views.remotes_api.remotes_core.load_all_remotes", lambda: dict(specs))
    p2 = patch(
        "swarm.views.remotes_api.remotes_core.list_configured_remotes",
        lambda: list(specs.values()),
    )
    p3 = patch("swarm.views.remotes_api.remotes_core.list_team_members", lambda: [])
    p4 = patch(
        "swarm.core.chat_store.rail_activity_summaries",
        lambda **_activity: {k: {"at": v, "event_at": v, "text": "Reply"} for k, v in activity.items()},
    )
    return p1, p2, p3, p4


def test_remotes_list_stamps_last_message_at(api_client):
    activity = {"remote-trueforge": "2026-09-18T10:00:00+00:00"}
    p1, p2, p3, p4 = _remotes_ctx({"trueforge": _spec("trueforge")}, activity)
    with p1, p2, p3, p4:
        resp = api_client.get("/v1/remotes/")
    assert resp.status_code == 200
    rows = {row["id"]: row for row in resp.json()["data"]}
    assert rows["trueforge"]["last_message_at"] == "2026-09-18T10:00:00+00:00"


def test_remotes_list_omits_instant_when_store_has_none(api_client):
    p1, p2, p3, p4 = _remotes_ctx({"trueforge": _spec("trueforge")}, {})
    with p1, p2, p3, p4:
        resp = api_client.get("/v1/remotes/")
    row = resp.json()["data"][0]
    assert not row.get("last_message_at")


def test_team_rosters_list_stamps_last_message_at(api_client, monkeypatch):
    # The view imports load_team_rosters into its own namespace — patch there.
    monkeypatch.setattr(
        "swarm.views.team_rosters_api.load_team_rosters",
        lambda: {"demo-team": {"id": "demo-team", "name": "Demo Team", "members": []}},
    )
    monkeypatch.setattr(
        "swarm.core.chat_store.rail_activity_summaries",
        lambda **_activity: {"team-demo-team": {"at": "2026-09-18T11:00:00+00:00", "event_at": "2026-09-18T11:00:00+00:00", "text": "Reply"}},
    )
    resp = api_client.get("/v1/team-rosters/")
    assert resp.status_code == 200
    row = resp.json()["data"][0]
    assert row["id"] == "demo-team"
    assert row["last_message_at"] == "2026-09-18T11:00:00+00:00"


def test_team_rosters_list_omits_instant_when_store_has_none(api_client, monkeypatch):
    monkeypatch.setattr(
        "swarm.views.team_rosters_api.load_team_rosters",
        lambda: {"demo-team": {"id": "demo-team", "name": "Demo Team", "members": []}},
    )
    monkeypatch.setattr("swarm.core.chat_store.rail_activity_summaries", lambda **_activity: {})
    resp = api_client.get("/v1/team-rosters/")
    row = resp.json()["data"][0]
    assert not row.get("last_message_at")


def test_private_catalog_and_thread_stamps_belong_to_the_actual_session(db, django_user_model, tmp_path, monkeypatch):
    from swarm.core import chat_store
    from swarm.models import ChatConversation, ChatMessage

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    alice = django_user_model.objects.create_user(username="rail-alice")
    bob = django_user_model.objects.create_user(username="rail-bob")
    remote = _spec("trueforge")
    refs = {}
    http = APIClient()
    for account in (alice, bob):
        key = chat_store.user_key_for(account)
        cid = "rail-" + account.username
        conversation = ChatConversation.objects.create(conversation_id=cid, student=account, agent_id="support")
        ChatMessage.objects.create(conversation=conversation, sender="assistant", content=account.username)
        http.force_login(account)
        scope = http.get("/v1/preferences/").json()["rail_cache_scope"]
        refs[key] = scope
        thread = http.get("/chat/thread/", {"agent": "support", "conversation_id": cid})
        assert thread.status_code == 200
        assert thread.json()["rail_cache_scope"] == scope
        assert thread.json()["messages"][0]["content"] == account.username

    assert len(set(refs.values())) == 2
    def activity(user_key):
        return {"remote-trueforge": {"event_at": "2026-12-28T21:00:00Z",
                                     "text": "Alice preview" if user_key == chat_store.user_key_for(alice)
                                     else "Bob preview"}}
    with patch("swarm.core.chat_store.rail_activity_summaries", side_effect=activity), patch(
        "swarm.views.remotes_api.remotes_core.load_all_remotes", return_value={"trueforge": remote},
    ), patch("swarm.views.remotes_api.remotes_core.list_configured_remotes", return_value=[remote]):
        for account, text in ((alice, "Alice preview"), (bob, "Bob preview")):
            http.force_login(account)
            response = http.get("/v1/remotes/")
            assert response.json()["rail_cache_scope"] == refs[chat_store.user_key_for(account)]
            row = response.json()["configured"][0]
            assert row["rail_cache_scope"] == refs[chat_store.user_key_for(account)]
            assert row["last_message"] == text
            assert response["Cache-Control"] == "private, no-store"
        http.logout()
        response = http.get("/v1/remotes/")
        if response.status_code == 200:
            assert "rail_cache_scope" not in response.json()
            row = response.json()["configured"][0]
            assert "rail_cache_scope" not in row
            assert "last_message" not in row
