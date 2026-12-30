"""Room dispatch is owner- and active-member scoped, zero model calls in tests."""
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

from datetime import timedelta

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.exceptions import NotFound
from rest_framework.test import APIClient

from swarm.core import chat_jobs, room_routing
from swarm.core.kind_bases import ApiKindBase
from swarm.models import (
    ChatConversation,
    ChatJob,
    ChatMessage,
    ChatRoom,
    ChatRoomParticipant,
)

pytestmark = pytest.mark.django_db


@pytest.fixture
def state(monkeypatch):
    owner = get_user_model().objects.create_user(username="routing-owner")
    foreign = get_user_model().objects.create_user(username="routing-foreign")
    client = APIClient()
    client.force_authenticate(user=owner)
    stranger = APIClient()
    stranger.force_authenticate(user=foreign)
    bp = MagicMock(spec=ApiKindBase)
    bp.approval_required = False
    resolved = AsyncMock(return_value=bp)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", resolved)
    monkeypatch.setattr("swarm.views.utils.validate_model_access", lambda *_args: True)
    spawn = MagicMock()
    monkeypatch.setattr(chat_jobs, "spawn_job", spawn)
    created = client.post("/v1/rooms/", {"agent_id": "builder", "title": "Shared task"}, format="json")
    assert created.status_code == 201, created.data
    room = ChatRoom.objects.get(pk=created.data["id"])
    return owner, foreign, client, stranger, room, spawn, resolved


def post_turn(state, agent="builder", **extras):
    _, _, client, _, room, *_ = state
    payload = {"agent_id": agent, "request_id": str(uuid4()), "input": "Synthetic question", "params": {}, **extras}
    return client.post(f"/v1/rooms/{room.pk}/turns/", payload, format="json")


def test_send_persists_one_canonical_user_row_and_stamped_receipt(state, django_capture_on_commit_callbacks):
    owner, _, client, _, room, spawn, resolved = state
    existing_conversations = set(ChatConversation.objects.values_list("pk", flat=True))
    with django_capture_on_commit_callbacks(execute=True):
        result = post_turn(state)
    assert result.status_code == 202, result.data
    job = ChatJob.objects.get(pk=result.data["id"])
    assert job.owner == owner
    assert job.conversation_id == room.conversation_id
    assert job.params[chat_jobs.DURABLE_ROOM_PARAM] == str(room.pk)
    assert job.params[chat_jobs.DURABLE_ROOM_AGENT_PARAM] == "builder"
    assert spawn.call_count == 1
    assert resolved.await_count == 1
    msg = ChatMessage.objects.get()
    assert msg.conversation_id == room.conversation_id
    assert msg.sender == "user"
    assert msg.produced_by == "" and msg.speaker_agent_id == ""
    assert msg.extra["room_target_agent_id"] == "builder"
    snapshot = client.get(f"/v1/rooms/{room.pk}/turns/")
    assert snapshot.status_code == 200
    assert [x["id"] for x in snapshot.data["messages"]] == [msg.pk]
    assert snapshot.data["messages"][0]["target_agent_id"] == "builder"
    assert set(ChatConversation.objects.values_list("pk", flat=True)) == existing_conversations


def test_extra_agent_dispatch_and_assistant_attribution(state):
    _, _, client, _, room, *_ = state
    joined = client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json")
    assert joined.status_code == 201
    response = post_turn(state, agent="reviewer")
    assert response.status_code == 202, response.data
    job = ChatJob.objects.get()
    assert job.model == "reviewer"
    assert job.params[chat_jobs.DURABLE_ROOM_AGENT_PARAM] == "reviewer"
    assert len(ChatMessage.objects.filter(conversation=room.conversation)) == 1
    chat_jobs.finish_job(job.id, "completed", answer="Review completed")
    msgs = list(ChatMessage.objects.filter(conversation=room.conversation).order_by("timestamp", "id"))
    assert len(msgs) == 2
    assert [m.sender for m in msgs] == ["user", "assistant"]
    assert msgs[1].speaker_agent_id == "reviewer"
    assert msgs[1].produced_by == ""  # A delegate's actual producer was not proven.
    assert client.get(f"/v1/rooms/{room.pk}/turns/").data["messages"][1]["speaker_agent_id"] == "reviewer"
    assert ChatMessage.objects.count() == 2


def test_rejected_agent_and_cross_tenant_never_call_model(state):
    _, _, client, stranger, room, _, resolved = state
    bad = post_turn(state, agent="uninvited")
    assert bad.status_code == 404
    foreign = stranger.post(f"/v1/rooms/{room.pk}/turns/", {"agent_id": "builder", "request_id": str(uuid4()), "input": "steal"}, format="json")
    assert foreign.status_code == 404
    assert stranger.get(f"/v1/rooms/{room.pk}/turns/").status_code == 404
    assert resolved.await_count == 0
    assert ChatMessage.objects.count() == 0
    assert ChatJob.objects.count() == 0


def test_room_member_picker_filters_owner_catalog_without_dispatch(state, monkeypatch):
    from swarm.core.kind_bases import RemoteKindBase

    _, _, client, stranger, room, spawn, resolved = state
    rows = {
        "builder": (ApiKindBase, "Fixture Builder"),
        "reviewer": (ApiKindBase, "Fixture Reviewer"),
        "denied": (ApiKindBase, "Unavailable Seat"),
        "elsewhere": (RemoteKindBase, "Remote Harness"),
    }
    monkeypatch.setattr("swarm.views.blueprint_library_views.get_user_blueprint_library",
                        lambda: {"custom": []})
    monkeypatch.setattr("swarm.views.utils.get_available_blueprints_sync", lambda: {
        key: {"class_type": kind, "metadata": {"rail": True, "name": name}}
        for key, (kind, name) in rows.items()
    })
    monkeypatch.setattr("swarm.views.utils.validate_model_access", lambda _, agent: agent != "denied")
    path = f"/v1/rooms/{room.pk}/members/?candidates=1"
    assert stranger.get(path).status_code == 404
    response = client.get(path)
    assert response.status_code == 200
    assert response.data == {"agents": [{"id": "reviewer", "name": "Fixture Reviewer"}]}
    assert resolved.await_count == 0
    assert spawn.call_count == 0
    assert room.participants.filter(kind="agent").count() == 1


def test_room_receipt_remains_target_bound_after_another_member_sends(state):
    owner, _, client, stranger, room, *_ = state
    base = f"/v1/rooms/{room.pk}"
    assert client.post(f"{base}/members/", {"agent_id": "reviewer"}, format="json").status_code == 201
    expected = client.get(f"{base}/").data["receipt_owner"]
    request_id = str(uuid4())
    start = {"agent_id": "builder", "request_id": request_id, "input": "Original", "params": {}}
    refused = client.post(f"{base}/turns/", start, format="json", HTTP_X_CHAT_DRAFT_OWNER="stale")
    assert refused.status_code == 403
    first = client.post(f"{base}/turns/", start, format="json", HTTP_X_CHAT_DRAFT_OWNER=expected)
    assert first.status_code == 202, first.data
    chat_jobs.finish_job(first.data["id"], "completed", answer="Original result")
    wrong_target = client.post(f"{base}/turns/", {**start, "agent_id": "reviewer"}, format="json")
    assert wrong_target.status_code == 409
    wrong_text = client.post(f"{base}/turns/", {**start, "input": "Revised"}, format="json")
    assert wrong_text.status_code == 409
    valid = client.post(f"{base}/turns/", {**start, "agent_id": "reviewer",
                                          "request_id": str(uuid4()), "input": "New draft"}, format="json")
    assert valid.status_code == 202
    replay = client.post(f"{base}/turns/", start, format="json", HTTP_X_CHAT_DRAFT_OWNER=expected)
    assert replay.status_code == 202 and replay.data["id"] == first.data["id"]
    query = {"conversation_id": room.conversation_id, "request_id": request_id}
    found = client.get("/v1/chat/jobs/", query, HTTP_X_CHAT_DRAFT_OWNER=expected)
    assert [row["agent_id"] for row in found.data["jobs"]] == ["builder"]
    assert stranger.get("/v1/chat/jobs/", query).status_code == 404
    assert ChatJob.objects.filter(owner=owner, conversation_id=room.conversation_id).count() == 2
    assert list(ChatMessage.objects.filter(conversation_id=room.conversation_id, sender="user")
                .order_by("pk").values_list("content", flat=True)) == ["Original", "New draft"]


def test_room_route_replay_does_not_double_prompt_and_mismatched_key_conflicts(state, django_capture_on_commit_callbacks):
    _, _, _, _, room, spawn, _ = state
    key = str(uuid4())
    with django_capture_on_commit_callbacks(execute=True):
        first = post_turn(state, request_id=key)
        second = post_turn(state, request_id=key)
    assert first.status_code == second.status_code == 202
    assert first.data["id"] == second.data["id"]
    assert spawn.call_count == 1
    assert ChatMessage.objects.count() == 1
    conflict = post_turn(state, request_id=key, input="Different input")
    assert conflict.status_code == 409
    assert ChatMessage.objects.count() == 1
    assert ChatJob.objects.count() == 1


def test_legacy_durable_job_and_handoff_cannot_write_a_room(state):
    _, _, client, _, room, *_ = state
    result = client.post("/v1/chat/jobs/", {
        "request_id": str(uuid4()), "conversation_id": room.conversation_id,
        "agent_id": "builder", "model": "builder", "input": "Legacy bypass",
    }, format="json")
    assert result.status_code == 404
    handoff = client.post(f"/v1/conversations/{room.conversation_id}/handoff/", {"message": "legacy"}, format="json")
    assert handoff.status_code == 404
    assert ChatMessage.objects.count() == 0
    assert ChatJob.objects.count() == 0


def test_legacy_persistence_paths_cannot_clobber_room(state):
    owner, _, _, _, room, *_ = state
    from swarm.core import chat_db, chat_repository

    initial = room_routing.append_room_turn(
        owner=owner, room_id=room.pk, conversation_id=room.conversation_id,
        agent_id="builder", role="user", content="canonical stays",
    )
    assert chat_repository.append_message(owner, "builder", room.conversation_id, {"role": "user", "content": "legacy"}) is None
    assert chat_repository.replace_thread(owner, room.conversation_id, [], agent_id="builder") is None
    with pytest.raises(PermissionError):
        chat_repository.sync_transcript(owner, room.conversation_id, [], agent_id="builder", truncate=True)
    with pytest.raises(PermissionError):
        chat_db.replace_db_thread(owner, room.conversation_id, [], agent_id="builder")
    assert ChatMessage.objects.count() == 1
    assert ChatMessage.objects.get().pk == initial.pk


def test_agent_removal_is_refused_while_inflight(state):
    _, _, client, _, room, _, _ = state
    member = client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json").data
    assert post_turn(state, agent="reviewer").status_code == 202
    assert client.delete(f"/v1/rooms/{room.pk}/members/{member['id']}/").status_code == 400
    assert ChatRoomParticipant.objects.get(pk=member["id"]).left_at is None
    assert ChatJob.objects.count() == 1


def test_finished_job_after_retirement_does_not_append(state):
    _, _, _, _, room, *_ = state
    assert post_turn(state).status_code == 202
    job = ChatJob.objects.get()
    from django.utils import timezone
    ChatConversation.objects.filter(pk=room.conversation_id).update(trashed_at=timezone.now())
    chat_jobs.finish_job(job.pk, "completed", answer="late unauthorized answer")
    job.refresh_from_db()
    assert job.status == "failed"
    assert ChatMessage.objects.count() == 1


def test_api_rejects_client_role_spoofing_and_server_job_params(state):
    _, _, _, _, room, _, resolved = state
    for injected in ({"role": "assistant"}, {"conversation_id": "other"},
                     {"speaker_agent_id": "attacker"}, {"model": "different"},
                     {"params": {chat_jobs.DURABLE_ROOM_AGENT_PARAM: "hijack"}},
                     {"params": {chat_jobs.DURABLE_ROOM_PARAM: str(room.pk)}},
                     {"params": {chat_jobs.DURABLE_KIND_PARAM: "cli"}}):
        assert post_turn(state, **injected).status_code == 400
    assert resolved.await_count == 0
    assert ChatMessage.objects.count() == 0


def test_idempotent_room_job_cannot_be_reused_by_different_room(state):
    _, _, client, _, room, _, _ = state
    first = post_turn(state)
    assert first.status_code == 202
    second = client.post("/v1/rooms/", {"title": "Other", "agent_id": "builder"}, format="json").data
    job = ChatJob.objects.get()
    reused = client.post(f"/v1/rooms/{second['id']}/turns/", {
        "agent_id": "builder", "request_id": str(job.request_id), "input": "Synthetic question",
    }, format="json")
    assert reused.status_code == 409
    assert ChatMessage.objects.count() == 1


def test_anonymous_preview_denied_even_for_empty_room_turn_list(state):
    from swarm.middleware import get_or_create_preview_user

    _, _, _, _, room, _, _ = state
    preview = APIClient()
    preview.force_authenticate(user=get_or_create_preview_user())
    assert preview.get(f"/v1/rooms/{room.pk}/turns/").status_code == 403
    assert preview.post(f"/v1/rooms/{room.pk}/turns/", {"agent_id": "builder"}, format="json").status_code == 403
    assert ChatJob.objects.count() == 0


def test_bounded_history_and_invalid_limit(state):
    owner, _, client, _, room, *_ = state
    for idx in range(5):
        room_routing.append_room_turn(owner=owner, room_id=room.pk, conversation_id=room.conversation_id,
                                      agent_id="builder", role="user", content=str(idx))
    assert [x["content"] for x in client.get(f"/v1/rooms/{room.pk}/turns/?limit=3").data["messages"]] == ["2", "3", "4"]
    for raw in ("0", "101", "NaN"):
        assert client.get(f"/v1/rooms/{room.pk}/turns/?limit={raw}").status_code == 400


def test_member_revocation_rechecked_before_model_and_answer(state):
    owner, _, client, _, room, _, _ = state
    member = client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json").data
    assert post_turn(state, agent="reviewer").status_code == 202
    job = ChatJob.objects.get()
    # Simulate a governance action outside this endpoint revoking membership.
    ChatRoomParticipant.objects.filter(pk=member["id"]).update(left_at=__import__("django.utils.timezone", fromlist=["now"]).now())
    with pytest.raises(NotFound):
        room_routing.validate_job_room(job)
    chat_jobs.finish_job(job.pk, "completed", answer="must not land")
    job.refresh_from_db()
    assert job.status == "failed"
    assert ChatMessage.objects.count() == 1


def test_room_directory_uses_actual_members_not_legacy_roster_shape(state):
    _, _, client, _, room, *_ = state
    client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json")
    rows = client.get("/v1/conversations/").data["conversations"]
    selected = next(c for c in rows if c["conversation_id"] == room.conversation_id)
    assert selected["room_id"] == str(room.pk)
    assert selected["type"] == "room"
    assert selected["members"] == ["builder", "reviewer"]
    assert selected["title"] == "Shared task"
    # Original direct chat stays one seat and has no fabricated room_id.
    other = ChatConversation.objects.create(conversation_id="single-seat", student=state[0], agent_id="solitary")
    selected_legacy = next(c for c in client.get("/v1/conversations/").data["conversations"]
                           if c["conversation_id"] == other.pk)
    assert "room_id" not in selected_legacy
    assert selected_legacy["agent_id"] == "solitary"


def test_legacy_clear_and_retention_do_not_delete_room_history(state):
    from datetime import timedelta

    from django.utils import timezone

    from swarm.core import chat_repository

    owner, _, _, _, room, *_ = state
    room_routing.append_room_turn(owner=owner, room_id=room.pk,
        conversation_id=room.conversation_id, agent_id="builder", role="user", content="retain")
    with pytest.raises(PermissionError):
        chat_repository.clear_thread(owner, room.conversation_id, agent_id="builder")
    old = timezone.now() - timedelta(days=200)
    ChatConversation.objects.filter(pk=room.conversation_id).update(updated_at=old)
    assert chat_repository.prune_expired(owner, max_age_days=30) == []
    assert ChatConversation.objects.get(pk=room.conversation_id).trashed_at is None
    # The old trash menu must not remove a room's messages, even if a DB row
    # had been retired before separate room lifecycle support was implemented.
    ChatConversation.objects.filter(pk=room.conversation_id).update(trashed_at=timezone.now())
    assert chat_repository.empty_trash(owner) == 0
    assert ChatMessage.objects.count() == 1
    assert ChatConversation.objects.get(pk=room.conversation_id).purged_at is None


def test_room_background_cli_identity_uses_selected_member_not_anchor(state):
    from swarm.core.chat_jobs import _cli_job_identity

    _, _, client, _, room, *_ = state
    client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json")
    assert post_turn(state, agent="reviewer").status_code == 202
    job = ChatJob.objects.get()
    identity = _cli_job_identity(job.conversation, "u1", selected_agent=job.params[chat_jobs.DURABLE_ROOM_AGENT_PARAM])
    assert identity == {"agent": "reviewer", "agent_id": "reviewer", "conversation_id": room.conversation_id, "user_key": "u1"}
    assert chat_jobs._job_turn_owner(job)[1] == "reviewer"


def test_old_background_job_cannot_complete_after_conversation_becomes_room(state):
    owner, _, client, _, room, *_ = state
    legacy = ChatConversation.objects.create(conversation_id="old-chat-then-room", student=owner, agent_id="builder")
    job = ChatJob.objects.create(
        owner=owner, conversation=legacy, request_id=uuid4(), model="builder",
        fingerprint="0" * 64, params={}, messages=[], lease_expires_at=timezone.now() + timedelta(seconds=60),
        status="running",
    )
    binding = client.post("/v1/rooms/", {"agent_id": "builder", "conversation_id": legacy.pk}, format="json")
    assert binding.status_code == 201
    chat_jobs.finish_job(job.pk, "completed", answer="legacy worker result")
    job.refresh_from_db()
    assert job.status == "failed" and not job.output_text
    assert ChatMessage.objects.count() == 0


def test_legacy_chat_http_returns_explicit_conflict_not_a_server_error(state):
    owner, _, client, _, room, *_ = state
    # Django login_required needs a real cookie session (DRF force_authenticate
    # is solely a DRF mechanism and does not populate request.user beforehand).
    client.force_login(owner)
    response = client.get("/chat/thread/", {"agent": "builder", "conversation_id": room.conversation_id})
    assert response.status_code == 409
    assert response.json()["error"] == "room_route_required"
    assert ChatMessage.objects.count() == 0


def test_multi_room_directory_avoids_per_room_query_fanout(state):
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    from swarm.core.conversation_directory import list_conversations

    owner, _, client, _, room, *_ = state
    client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json")
    for n in range(5):
        made = client.post("/v1/rooms/", {"agent_id": "builder", "title": f"Room {n}"}, format="json")
        assert made.status_code == 201
        member = client.post(f"/v1/rooms/{made.data['id']}/members/", {"agent_id": "reviewer"}, format="json")
        assert member.status_code == 201
    with CaptureQueriesContext(connection) as logged:
        result = list_conversations(owner, limit=50)
    relevant = [r for r in result if r.get("room_id")]
    assert len(relevant) == 6
    assert all(r["members"] == ["builder", "reviewer"] for r in relevant)
    # One directory query, one membership prefetch. Large N must not cause
    # an extra SELECT for each room or each member.
    assert len(logged) <= 4, [item["sql"][:220] for item in logged]


def test_corrupt_room_receipts_fail_without_answer_or_uncaught_crash(state):
    _, _, _, _, room, *_ = state
    assert post_turn(state).status_code == 202
    job = ChatJob.objects.get()
    params = dict(job.params)
    params.pop(chat_jobs.DURABLE_ROOM_AGENT_PARAM)
    job.params = params
    job.save(update_fields=["params"])
    with pytest.raises(NotFound):
        room_routing.validate_job_room(job)
    chat_jobs.finish_job(job.pk, "completed", answer="unattributed")
    job.refresh_from_db()
    assert job.status == "failed"
    assert ChatMessage.objects.count() == 1

    job.status = "running"
    job.params = {**params, chat_jobs.DURABLE_ROOM_PARAM: "not-a-uuid"}
    job.save(update_fields=["status", "params"])
    chat_jobs.finish_job(job.pk, "completed", answer="corrupt room ref")
    job.refresh_from_db()
    assert job.status == "failed"
    assert ChatMessage.objects.count() == 1


def test_drifted_room_receipt_selected_agent_cannot_impersonate_other_member(state):
    _, _, client, _, room, *_ = state
    assert client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json").status_code == 201
    assert post_turn(state).status_code == 202
    job = ChatJob.objects.get()
    params = dict(job.params)
    params[chat_jobs.DURABLE_ROOM_AGENT_PARAM] = "reviewer"
    job.params = params
    job.save(update_fields=["params"])
    with pytest.raises(NotFound):
        room_routing.validate_job_room(job)
    chat_jobs.finish_job(job.pk, "completed", answer="false presenter")
    job.refresh_from_db()
    assert job.status == "failed"
    assert ChatMessage.objects.count() == 1


def test_receipt_names_the_selected_member_not_the_anchor(state):
    _, _, client, _, room, *_ = state
    client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json")
    response = post_turn(state, agent="reviewer")
    assert response.status_code == 202, response.data
    assert response.data["agent_id"] == "reviewer"
    assert room.conversation.agent_id == "builder"


def test_shared_history_labels_other_members_in_the_prompt_only(state):
    _, _, client, _, room, *_ = state
    client.post(f"/v1/rooms/{room.pk}/members/", {"agent_id": "reviewer"}, format="json")
    assert post_turn(state, agent="builder").status_code == 202
    builder = ChatJob.objects.get()
    chat_jobs.finish_job(builder.id, "completed", answer="Builder answer")
    assert post_turn(state, agent="reviewer").status_code == 202
    reviewer = ChatJob.objects.exclude(pk=builder.pk).get()
    assert reviewer.messages[0]["content"] == "[to builder] Synthetic question"
    assert reviewer.messages[1]["content"] == "[builder] Builder answer"
    assert reviewer.messages[-1] == {"role": "user", "content": "Synthetic question"}
    stored = ChatMessage.objects.get(sender="assistant")
    assert stored.content == "Builder answer"
    assert stored.speaker_agent_id == "builder"
    chat_jobs.finish_job(reviewer.id, "completed", answer="Reviewer answer")
    follow = post_turn(state, agent="builder")
    assert follow.status_code == 202, follow.data
    again = ChatJob.objects.get(pk=follow.data["id"])
    assert again.messages[1]["content"] == "Builder answer"
    assert "[reviewer] Reviewer answer" in [item["content"] for item in again.messages]


def test_foreign_thread_read_does_not_announce_a_room(state):
    owner, foreign, _, _, room, *_ = state
    room_routing.append_room_turn(
        owner=owner, room_id=room.pk, conversation_id=room.conversation_id,
        agent_id="builder", role="user", content="canonical stays",
    )
    stranger = APIClient()
    stranger.force_login(foreign)
    response = stranger.get("/chat/thread/", {"agent": "builder", "conversation_id": room.conversation_id})
    body = response.content.decode()
    assert response.status_code != 409
    assert "room_route_required" not in body
    assert "canonical stays" not in body
    assert ChatMessage.objects.count() == 1


def test_foreign_session_refusal_does_not_name_the_room(state):
    owner, foreign, _, _, room, *_ = state
    from swarm.core.agent_sessions import RoomRouteRequired, get_or_create_session

    with pytest.raises(PermissionError, match="another user") as foreign_refusal:
        get_or_create_session(foreign, room.conversation_id, agent_id="builder")
    assert not isinstance(foreign_refusal.value, RoomRouteRequired)
    with pytest.raises(RoomRouteRequired, match="room route"):
        get_or_create_session(owner, room.conversation_id, agent_id="builder")


def test_foreign_legacy_append_on_a_room_propagates(state):
    """The room check runs after the ownership check, and must not hide it.

    A stranger writing the room's conversation id is "another user", so
    both legacy appends raise. Returning ``None`` is what made
    ``POST /chat/thread/`` claim the chat was in the trash.
    """
    _, foreign, _, _, room, *_ = state
    from swarm.core import chat_repository

    before = ChatMessage.objects.count()
    events_before = list(room.conversation.ui_events or [])
    with pytest.raises(PermissionError, match="another user"):
        chat_repository.append_message(
            foreign, "builder", room.conversation_id,
            {"role": "user", "content": "must not land"},
        )
    with pytest.raises(PermissionError, match="another user"):
        chat_repository.append_ui_event(
            foreign, "builder", room.conversation_id,
            {"role": "status", "content": "must not land"},
        )
    assert ChatMessage.objects.count() == before
    room.conversation.refresh_from_db()
    assert list(room.conversation.ui_events or []) == events_before


def test_a_permission_error_that_mentions_a_room_is_not_silenced(state, monkeypatch):
    """Legacy append silences the room-route refusal only.

    A cross-account ``PermissionError`` whose text happens to contain
    "room" is still a permission error. Swallowing it makes
    ``POST /chat/thread/`` answer 409 "This chat is in the trash."
    """
    owner, _, _, _, room, *_ = state
    from swarm.core import chat_repository

    def refuse(*_args, **_kwargs):
        raise PermissionError("conversation belongs to another user in this room")

    monkeypatch.setattr("swarm.core.agent_sessions.get_or_create_session", refuse)
    before = ChatMessage.objects.count()
    events_before = list(room.conversation.ui_events or [])
    with pytest.raises(PermissionError, match="another user"):
        chat_repository.append_message(
            owner, "builder", room.conversation_id,
            {"role": "user", "content": "must not land"},
        )
    with pytest.raises(PermissionError, match="another user"):
        chat_repository.append_ui_event(
            owner, "builder", room.conversation_id,
            {"role": "status", "content": "must not land"},
        )
    assert ChatMessage.objects.count() == before
    room.conversation.refresh_from_db()
    assert list(room.conversation.ui_events or []) == events_before


def test_room_bound_default_session_stays_listable(state):
    from swarm.core.agent_sessions import list_agent_sessions
    from swarm.core.chat_store import conversation_id_for

    owner, _, client, _, _, *_ = state
    default_id = conversation_id_for(owner, "builder")
    ChatConversation.objects.create(
        conversation_id=default_id, student=owner, agent_id="builder", title="Seat default",
    )
    bound = client.post(
        "/v1/rooms/",
        {"agent_id": "builder", "conversation_id": default_id, "title": "Bound"},
        format="json",
    )
    assert bound.status_code == 201, bound.data
    client.force_login(owner)
    before = ChatConversation.objects.count()
    reads = [client.get("/chat/thread/", {"agent": "builder"}) for _ in range(2)]
    assert all(response.status_code == 200 for response in reads)
    provisional = reads[0].json()["conversation_id"]
    assert provisional and provisional != default_id
    assert reads[1].json()["conversation_id"] == provisional
    assert ChatConversation.objects.count() == before
    listed = [row.conversation_id for row in list_agent_sessions(owner, "builder")]
    assert provisional in listed
    again = [row.conversation_id for row in list_agent_sessions(owner, "builder")]
    assert default_id not in listed
    assert listed
    assert listed == again
    assert all(not room_routing.conversation_has_room(cid) for cid in listed)
    client.force_login(owner)
    opened = client.get("/chat/thread/", {"agent": "builder"})
    assert opened.status_code == 200, opened.content
    assert opened.json()["conversation_id"] == listed[0]
    assert opened.json()["conversation_id"] != default_id
