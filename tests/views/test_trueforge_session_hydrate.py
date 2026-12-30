"""External TrueForge sessions load their authoritative active-branch history.

A selected native session can have no local Django rows. The thread route
loads session events with both user inputs and assistant replies, preserving
local conversation rows when they exist. Older embedded-turn servers remain
supported. A failed remote read is an explicit load error; a genuinely empty
remote session remains a successful empty conversation.
"""

from __future__ import annotations

from unittest import mock

import pytest
from django.contrib.auth import get_user_model
from django.test import Client

# Must precede any remote_impls import: remotes' wiring installs the impl
# attribute shims at import time, and importing the impl first would
# re-enter the partially-initialized module (import-order cycle).
from swarm.core import remotes  # noqa: F401

TF_CID = "remote-trueforge-01abc"


@pytest.fixture
def user(db):
    return get_user_model().objects.create_user(username="tf-hydrate-user", password="pw")


@pytest.fixture
def client(user, monkeypatch, tmp_path):
    config = {"remotes": {"trueforge": {"base_url": "http://localhost"}}}
    monkeypatch.setattr(
        remotes, "load_raw_config",
        lambda *args, **kwargs: (config, tmp_path / "swarm_config.json"),
    )
    c = Client()
    c.login(username="tf-hydrate-user", password="pw")
    return c


def _turn(turn_id: str, user_text: str, reply_text: str) -> dict:
    return {
        "id": turn_id,
        "input": [{"type": "user.message", "content": user_text}],
        "events": [
            {"type": "model.message", "content": reply_text},
        ],
        "state": {"status": "completed"},
    }


@pytest.mark.django_db
def test_trueforge_session_hydrates_turns_from_harness(client, user):
    """Local miss + TrueForge reachable → harness turns become transcript rows."""
    fetched: dict = {}

    def fake_http_json(method, url, **kwargs):
        fetched["method"] = method
        fetched["url"] = url
        if url.endswith("/turns"):
            return mock.Mock(
                status=200,
                body={"data": [_turn("t1", "hi forge", "Forge says hi.")]},
            )
        return mock.Mock(status=404, body={})

    with mock.patch("swarm.core.remote_impls.trueforge.R.http_json", side_effect=fake_http_json):
        resp = client.get(f"/chat/thread/?agent=remote:trueforge&conversation_id={TF_CID}")
    assert resp.status_code == 200
    body = resp.json()
    contents = [row.get("content") for row in body["messages"]]
    assert "hi forge" in contents
    assert "Forge says hi." in contents
    assert fetched["method"] == "GET"
    assert TF_CID[len("remote-trueforge-"):] in fetched["url"]


@pytest.mark.django_db
def test_trueforge_hydrate_is_honest_when_harness_unreachable(client):
    """An unavailable harness is an explicit load failure, not an empty thread."""
    with mock.patch(
        "swarm.core.remote_impls.trueforge.R.http_json",
        side_effect=OSError("conn refused"),
    ):
        resp = client.get(f"/chat/thread/?agent=remote:trueforge&conversation_id={TF_CID}")
    assert resp.status_code == 502
    assert resp.json()["error"] == "trueforge_history_unavailable"


@pytest.mark.django_db
def test_local_rows_still_win_over_harness_backfill(client, user):
    """Persisted turns exist → the harness is not consulted for content."""
    from swarm.core import chat_store

    chat_store.save(
        chat_store.user_key_for(user),
        "remote_harness",
        [{"role": "user", "content": "local row"}],
        conversation_id=TF_CID,
        session_id=TF_CID,
    )
    with mock.patch(
        "swarm.core.remote_impls.trueforge.R.http_json",
        side_effect=AssertionError("harness must not be fetched when local rows exist"),
    ) as probe:
        resp = client.get(f"/chat/thread/?agent=remote:trueforge&conversation_id={TF_CID}")
    assert resp.status_code == 200
    contents = [row.get("content") for row in resp.json()["messages"]]
    assert "local row" in contents
    assert probe.call_count == 0


@pytest.mark.django_db
@pytest.mark.parametrize("remote_id", ["trueforge", "trueforge-secondary", "forge_archive"])
def test_named_trueforge_session_hydrates_its_selected_instance(client, remote_id):
    """The seat identity and native session id remain separate."""
    cid = f"remote-{remote_id}-session-a"
    with (
        mock.patch(
            "swarm.core.remotes.is_trueforge_remote",
            side_effect=lambda rid, *args, **kwargs: rid == remote_id,
        ),
        mock.patch(
            "swarm.core.remote_impls.trueforge.read_trueforge_recent_turns",
            return_value=[{"role": "assistant", "content": "selected instance reply"}],
        ) as read,
    ):
        response = client.get(
            "/chat/thread/",
            {"agent": f"remote:{remote_id}", "conversation_id": cid},
        )
    assert response.status_code == 200
    assert "selected instance reply" in [
        item.get("content") for item in response.json()["messages"]
    ]
    read.assert_called_once_with(remote_id, "session-a", timeout=12.0, strict=True)


@pytest.mark.django_db
def test_trueforge_seat_without_selected_session_does_not_fetch_a_fake_session(client):
    with mock.patch(
        "swarm.core.remote_impls.trueforge.read_trueforge_recent_turns",
        return_value=[],
    ) as read:
        response = client.get(
            "/chat/thread/",
            {"agent": "remote:trueforge", "conversation_id": "remote-trueforge"},
        )
    assert response.status_code == 200
    read.assert_not_called()


@pytest.mark.django_db
@pytest.mark.parametrize("upstream_status", [401, 403, 500])
def test_trueforge_hydrate_has_visible_error_on_refused_history(client, upstream_status):
    with mock.patch(
        "swarm.core.remote_impls.trueforge.R.http_json",
        return_value=mock.Mock(status=upstream_status, body={}),
    ):
        response = client.get(
            "/chat/thread/",
            {"agent": "remote:trueforge", "conversation_id": TF_CID},
        )
    assert response.status_code == 502
    assert response.json()["error"] == "trueforge_history_unavailable"
    assert "messages" not in response.json()


@pytest.mark.django_db
def test_trueforge_empty_remote_history_remains_a_success(client):
    with mock.patch(
        "swarm.core.remote_impls.trueforge.R.http_json",
        return_value=mock.Mock(status=200, body={"data": [], "pagination": {}}),
    ):
        response = client.get(
            "/chat/thread/",
            {"agent": "remote:trueforge", "conversation_id": TF_CID},
        )
    assert response.status_code == 200
    assert response.json()["messages"] == []


@pytest.mark.django_db
def test_retired_trueforge_instance_never_reads_the_primary_instance(client):
    with mock.patch(
        "swarm.core.remote_impls.trueforge.R.http_json",
        return_value=mock.Mock(status=200, body={"data": [], "pagination": {}}),
    ) as transport:
        response = client.get(
            "/chat/thread/",
            {
                "agent": "remote:trueforge-retired",
                "conversation_id": "remote-trueforge-retired-session-a",
            },
        )
    assert response.status_code == 502
    assert response.json()["error"] == "trueforge_history_unavailable"
    transport.assert_not_called()


@pytest.mark.django_db
def test_deliberately_cleared_native_expert_history_does_not_reappear(client, user):
    from swarm.core.chat_repository import clear_thread
    clear_thread(user, TF_CID, agent_id="remote_harness")
    with mock.patch("swarm.core.remote_impls.trueforge.read_trueforge_recent_turns",
                    side_effect=AssertionError("must not restore cleared native history")) as read:
        response = client.get("/chat/thread/", {"agent":"remote:trueforge","conversation_id":TF_CID})
    assert response.status_code == 200 and response.json()["messages"] == []
    read.assert_not_called()


@pytest.mark.django_db
def test_native_expert_root_reply_never_uses_subagent_message_as_primary(client):
    rows = [
        {"turn_id":"t1","event":{"type":"model.message","id":"child-end","thread_id":"child","content":"child private progress"}},
        {"turn_id":"t1","event":{"type":"model.message","id":"main-end","thread_id":"main","content":"Actual root reply","created_at":"2026-12-29T10:05:00Z"}},
        {"turn_id":"t1","event":{"type":"turn.created","id":"start","input":[{"type":"user.message","content":"Original"}],"created_at":"2026-12-29T10:00:00Z"}},
    ]
    with mock.patch("swarm.core.remote_impls.trueforge.R.http_json",
                    return_value=mock.Mock(status=200,body={"data":rows,"pagination":{}})):
        response = client.get("/chat/thread/",{"agent":"remote:trueforge","conversation_id":TF_CID})
    assert response.status_code == 200
    actual = response.json()["messages"]
    assert [item["content"] for item in actual] == ["Original","Actual root reply"]
    assert actual[-1]["ts"] == "2026-12-29T10:05:00Z"
