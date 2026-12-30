"""The session list must not lie, and a read must not write.

Two properties of ``GET /v1/agents/<agent_id>/sessions/``, both measured
RED against ``30531c5dc`` on2026-10-03 before this file existed:

1. ``status`` said ``"running"`` for **every** conversation. Owner:
   ``core/session_policy.list_active_task_sessions`` unioned the in-process
   ``_ACTIVE`` registry with *every* stored chat record on disk, and
   ``core/agent_sessions.session_to_dict`` calls any match "running".
2. Reading the list rewrote ``updated_at`` on **every** row. Owner:
   ``core/agent_sessions.touch_session`` puts ``updated_at`` in
   ``update_fields`` unconditionally and saves, and it is reached from
   ``list_agent_sessions -> import_disk_sessions`` on every read. All stamps
   then collapse to one value, so ``order_by("-updated_at", "-created_at")``
   degenerates and the picker's recency order is rewritten each time the
   operator opens it.

A stored record is not a live turn, and a read is not activity.
"""

import os

import pytest
from django.contrib.auth import get_user_model
from django.utils.timezone import now

from swarm.core import chat_store, cli_run_registry, session_policy as policy
from swarm.core.agent_sessions import (
    create_empty_session,
    ensure_default_session,
    list_agent_sessions,
    touch_session,
)
from swarm.core.chat_store import user_key_for
from swarm.core.cli_session_hop import hop_backend


def _user(db, name="truth-op"):
    return get_user_model().objects.create_user(username=name, password="pw")


def _seed(user, agent, count=3):
    """Create ``count`` sessions, each with a stored chat record on disk."""
    uk = user_key_for(user)
    made = []
    for index in range(count):
        row = create_empty_session(user, agent, title=f"Thread {index}")
        chat_store.save(
            uk,
            agent,
            [
                {"role": "user", "content": f"question {index}"},
                {"role": "assistant", "content": f"answer {index}"},
            ],
            conversation_id=row.conversation_id,
            session_id=row.conversation_id,
        )
        made.append(row.conversation_id)
    return made


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    policy.clear_active_sessions()
    cli_run_registry.reset_cli_run_registry()
    yield
    policy.clear_active_sessions()
    cli_run_registry.reset_cli_run_registry()


def test_reading_the_list_never_rewrites_recency(db):
    """A second read must not move ``updated_at`` or reorder the rows."""
    user = _user(db)
    ensure_default_session(user, "codey")
    _seed(user, "codey", count=3)

    first = [(row.conversation_id, row.updated_at) for row in list_agent_sessions(user, "codey")]
    second = [(row.conversation_id, row.updated_at) for row in list_agent_sessions(user, "codey")]

    assert len(first) >= 4
    assert second == first


def test_a_real_change_still_bumps_updated_at(db):
    """The recency stamp must still move when something actually changed."""
    user = _user(db)
    row = create_empty_session(user, "codey", title="Thread 0")
    chat_store.save(
        user_key_for(user),
        "codey",
        [{"role": "user", "content": "q"}, {"role": "assistant", "content": "a1"}],
        conversation_id=row.conversation_id,
        session_id=row.conversation_id,
    )
    before = list_agent_sessions(user, "codey")[0].updated_at

    chat_store.save(
        user_key_for(user),
        "codey",
        [
            {"role": "user", "content": "q"},
            {"role": "assistant", "content": "a1"},
            {"role": "user", "content": "q2"},
            {"role": "assistant", "content": "a2"},
        ],
        conversation_id=row.conversation_id,
        session_id=row.conversation_id,
    )
    fresh = [
        item for item in list_agent_sessions(user, "codey") if item.conversation_id == row.conversation_id
    ][0]
    assert fresh.updated_at > before


def test_touch_session_saves_nothing_when_nothing_changed(db):
    """``touch_session`` must not issue a write for a no-op refresh."""
    user = _user(db)
    row = create_empty_session(user, "codey", title="Steady")
    before = row.updated_at
    touch_session(row, None, agent_id="codey", cli_session_id=None, labels=None)
    row.refresh_from_db()
    assert row.updated_at == before


def test_stored_records_are_not_active_task_sessions(db, tmp_path):
    """A record on disk is not evidence that a turn is running now."""
    user = _user(db)
    ids = _seed(user, "worker", count=2)
    uk = user_key_for(user)

    assert policy.list_active_task_sessions(uk, "worker") == []

    policy.register_active_session(uk, "worker", ids[0])
    assert policy.list_active_task_sessions(uk, "worker") == [ids[0]]


def test_api_reports_finished_when_no_turn_is_running(api_client, db):
    """The list endpoint must not claim every stored thread is running."""
    user = _user(db, "truth-api")
    api_client.force_authenticate(user=user)
    _seed(user, "codey", count=3)

    body = api_client.get("/v1/agents/codey/sessions/").json()
    assert body["object"] == "agent_session_list"
    assert len(body["sessions"]) >= 3
    assert {row["status"] for row in body["sessions"]} == {"finished"}


def test_api_marks_exactly_the_conversation_with_a_live_run(api_client, db):
    """A registered live subprocess is the evidence that marks a turn running."""
    user = _user(db, "truth-run")
    api_client.force_authenticate(user=user)
    ids = _seed(user, "codey", count=2)

    from swarm.core.proc import group_id

    token = cli_run_registry.register_cli_run(
        user_key=user_key_for(user),
        agent_id="codey",
        conversation_id=ids[1],
        pid=os.getpid(),
        pgid=group_id(os.getpid()),
    )
    assert token, "the test process is a safe live run to register"

    body = api_client.get("/v1/agents/codey/sessions/").json()
    running = {row["id"] for row in body["sessions"] if row["status"] == "running"}
    assert running == {ids[1]}

    cli_run_registry.unregister_cli_run(token)
    body = api_client.get("/v1/agents/codey/sessions/").json()
    assert {row["status"] for row in body["sessions"]} == {"finished"}


def test_a_dead_run_does_not_mark_a_conversation_running(api_client, db):
    """Liveness is re-checked per read, so an exited child stops claiming."""
    user = _user(db, "truth-dead")
    api_client.force_authenticate(user=user)
    ids = _seed(user, "codey", count=1)

    cli_run_registry.register_cli_run(
        user_key=user_key_for(user),
        agent_id="codey",
        conversation_id=ids[0],
        pid=999_999_999,
        pgid=999_999_999,
    )
    body = api_client.get("/v1/agents/codey/sessions/").json()
    assert {row["status"] for row in body["sessions"]} == {"finished"}


def test_api_opens_the_last_selected_agy_project_conversation(api_client, db, monkeypatch, settings):
    settings.ENABLE_API_AUTH = True
    user = _user(db, "project-op")
    user.is_staff = True
    user.save(update_fields=["is_staff"])
    api_client.force_authenticate(user=user)
    seat = "project-agy"

    monkeypatch.setattr(
        "swarm.core.cli_session_stores.read_provider_transcript",
        lambda cli, sid: {"turns": [{"role": "user", "content": f"Imported {sid}"}]},
    )

    def select(sid):
        response = api_client.post(
            "/v1/cli-sessions/select/", {"agent": seat, "cli": "agy", "session_id": sid}, format="json",
        )
        assert response.status_code == 200, response.json()
        return response.json()["conversation_id"]

    initial = select("project-prior")
    assert api_client.get(f"/v1/agents/{seat}/sessions/").json()["default_conversation_id"] == initial

    selected = select("project-current")
    user_key = user_key_for(user)
    hop_backend(user_key, seat, from_cli="agy", to_cli="kilocode", conversation_id=selected, user=user)
    # A run dispatched before the hop can finish and stamp the old CLI.
    chat_store.save(user_key, seat, None, conversation_id=selected, session_id=selected, active_cli="agy")
    chat_store.save(user_key, seat, None, conversation_id=initial, session_id=initial, active_cli="opencode")
    other = create_empty_session(user, seat, title="Newer ordinary conversation")
    endpoint = f"/v1/agents/{seat}/sessions/"
    body = api_client.get(endpoint).json()

    assert selected != initial
    assert body["default_conversation_id"] == selected
    assert body["default_cli"] == "kilocode"
    listed_ids = {row["conversation_id"] for row in body["sessions"]}
    assert {initial, selected} <= listed_ids
    assert other.conversation_id not in listed_ids

    linked = api_client.get(endpoint, {"conversation_id": initial}).json()
    assert linked["default_conversation_id"] == selected
    assert linked["conversation_id"] == initial
    assert linked["conversation_cli"] == "opencode"


def test_api_refuses_project_conversation_outside_the_owned_seat(api_client, db):
    user = _user(db, "project-exact")
    foreign_user = _user(db, "project-foreign")
    api_client.force_authenticate(user=user)
    seat = "project-agy"
    wrong_owner = create_empty_session(foreign_user, seat)
    wrong_seat = create_empty_session(user, "different-agy")
    trashed = create_empty_session(user, seat)
    trashed.trashed_at = now()
    trashed.save(update_fields=["trashed_at"])

    for row in (wrong_owner, wrong_seat, trashed):
        response = api_client.get(f"/v1/agents/{seat}/sessions/", {"conversation_id": row.conversation_id})
        assert response.status_code == 404


def test_api_reports_cli_for_a_new_project_conversation(api_client, db, settings):
    settings.ENABLE_API_AUTH = True
    user = _user(db, "project-new-cli")
    user.is_staff = True
    user.save(update_fields=["is_staff"])
    api_client.force_authenticate(user=user)
    seat = "project-agy"

    response = api_client.post(
        "/v1/cli-sessions/select/", {"agent": seat, "cli": "kilocode", "start_new": True}, format="json",
    )
    assert response.status_code == 200, response.json()
    cid = response.json()["conversation_id"]
    assert cid, response.json()

    linked = api_client.get(f"/v1/agents/{seat}/sessions/", {"conversation_id": cid})
    assert linked.status_code == 200, linked.json()
    assert linked.json()["conversation_id"] == cid
    assert linked.json()["conversation_cli"] == "kilocode"
