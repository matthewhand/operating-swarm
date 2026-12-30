"""Fictional, isolated owner-only room CRUD and membership safety (#2370)."""
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from swarm.models import (
    ChatConversation,
    ChatJob,
    ChatMessage,
    ChatRoom,
    ChatRoomEvent,
    ChatRoomParticipant,
)

pytestmark = pytest.mark.django_db


@pytest.fixture
def clients():
    owner = get_user_model().objects.create_user(username="room-owner")
    intruder = get_user_model().objects.create_user(username="room-intruder")
    mine = APIClient()
    mine.force_authenticate(user=owner)
    theirs = APIClient()
    theirs.force_authenticate(user=intruder)
    return owner, intruder, mine, theirs


def create(mine, **kw):
    return mine.post("/v1/rooms/", {"agent_id": "builder", "title": "Research", **kw}, format="json")


def _conversation_ids():
    return set(ChatConversation.objects.values_list("pk", flat=True))


def test_room_list_loads_members_in_one_query(clients):
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    _, _, mine, _ = clients
    for title in ("One", "Two", "Three"):
        assert create(mine, title=title).status_code == 201
    with CaptureQueriesContext(connection) as captured:
        result = mine.get("/v1/rooms/")
    assert result.status_code == 200
    assert len(result.data["rooms"]) == 3
    member_sql = [
        row["sql"]
        for row in captured.captured_queries
        if "swarm_chatroomparticipant" in row["sql"]
    ]
    assert len(member_sql) == 1
    for room in result.data["rooms"]:
        stamps = [member["joined_at"] for member in room["members"]]
        assert stamps == sorted(stamps)


def test_room_create_creates_one_canonical_conversation_and_only_own_members(clients):
    owner, _, mine, _ = clients
    result = create(mine)
    assert result.status_code == 201, result.data
    room = ChatRoom.objects.get(pk=result.data["id"])
    assert room.owner == owner
    assert room.conversation.student == owner
    assert room.conversation.agent_id == "builder"
    assert room.conversation_id == result.data["conversation_id"]
    assert len(result.data["members"]) == 2
    assert {p["kind"] for p in result.data["members"]} == {"operator", "agent"}
    assert ChatMessage.objects.count() == 0
    assert ChatRoomEvent.objects.count() == 0
    assert room.anchor_agent_id == "builder"
    assert len(mine.get("/v1/rooms/").data["rooms"]) == 1


def test_room_can_bind_existing_owned_conversation_without_copying_messages(clients):
    owner, _, mine, _ = clients
    chat = ChatConversation.objects.create(conversation_id="original-thread", student=owner, agent_id="builder")
    ChatMessage.objects.create(conversation=chat, sender="user", content="already present")
    existing_conversations = _conversation_ids()
    result = create(mine, conversation_id=chat.pk)
    assert result.status_code == 201, result.data
    assert result.data["conversation_id"] == "original-thread"
    assert _conversation_ids() == existing_conversations
    assert ChatMessage.objects.get().content == "already present"
    rejected = create(mine, conversation_id=chat.pk)
    assert rejected.status_code == 400
    assert ChatRoom.objects.count() == 1


def test_ownership_confusion_is_denied_for_foreign_and_unowned_conversations(clients):
    owner, intruder, mine, theirs = clients
    foreign = ChatConversation.objects.create(conversation_id="secret", student=intruder, agent_id="builder")
    orphan = ChatConversation.objects.create(conversation_id="unowned", student=None, agent_id="builder")
    for cid in (foreign.pk, orphan.pk, "missing"):
        result = create(mine, conversation_id=cid)
        assert result.status_code == 404
    room_id = create(mine).data["id"]
    assert theirs.get("/v1/rooms/").data["rooms"] == []
    for response in (
        theirs.get(f"/v1/rooms/{room_id}/"),
        theirs.patch(f"/v1/rooms/{room_id}/", {"title": "Stolen"}, format="json"),
        theirs.get(f"/v1/rooms/{room_id}/members/"),
        theirs.post(f"/v1/rooms/{room_id}/members/", {"agent_id": "intruder"}, format="json"),
    ):
        assert response.status_code == 404
    assert ChatRoom.objects.get(pk=room_id).title == "Research"


def test_static_token_is_not_a_room_tenant(settings):
    settings.SWARM_API_KEY = "room-test-token"
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION="Bearer room-test-token")
    assert client.get("/v1/rooms/").status_code in (401, 403)
    posted = client.post("/v1/rooms/", {"agent_id": "builder"}, format="json")
    assert posted.status_code in (401, 403)
    assert ChatRoom.objects.count() == 0


def test_anonymous_is_denied_even_when_global_auth_is_permissive(settings):
    settings.ENABLE_API_AUTH = False
    anon = APIClient()
    assert anon.get("/v1/rooms/").status_code in (401, 403)
    assert anon.post("/v1/rooms/", {"agent_id": "builder"}, format="json").status_code in (401, 403)
    assert ChatRoom.objects.count() == 0


def test_room_title_patch_only_and_cannot_change_owner_or_conversation(clients):
    owner, intruder, mine, _ = clients
    room_id = create(mine).data["id"]
    updated = mine.patch(f"/v1/rooms/{room_id}/", {"title": "Stage Two"}, format="json")
    assert updated.status_code == 200, updated.data
    assert updated.data["title"] == "Stage Two"
    for data in ({"owner": intruder.pk}, {"conversation_id": "bad"}, {"anchor_agent_id": "new"}, {"title": 3}):
        assert mine.patch(f"/v1/rooms/{room_id}/", data, format="json").status_code == 400
    assert ChatRoom.objects.get(pk=room_id).owner == owner
    assert ChatRoom.objects.get(pk=room_id).anchor_agent_id == "builder"


def test_agent_can_join_multiple_rooms_and_agent_rejoin_retains_departure(clients):
    _, _, mine, _ = clients
    first = create(mine).data["id"]
    second = create(mine, title="Another").data["id"]
    path = f"/v1/rooms/{first}/members/"
    first_join = mine.post(path, {"agent_id": "reviewer"}, format="json")
    assert first_join.status_code == 201
    assert mine.post(path, {"agent_id": "reviewer"}, format="json").status_code == 200
    assert ChatRoomParticipant.objects.filter(room_id=first, kind="agent", agent_id="reviewer").count() == 1
    assert mine.post(f"/v1/rooms/{second}/members/", {"agent_id": "reviewer"}, format="json").status_code == 201
    removed = mine.delete(f"/v1/rooms/{first}/members/{first_join.data['id']}/")
    assert removed.status_code == 200
    assert removed.data["is_active"] is False
    assert mine.delete(f"/v1/rooms/{first}/members/{first_join.data['id']}/").status_code == 404
    joined_again = mine.post(path, {"agent_id": "reviewer"}, format="json")
    assert joined_again.status_code == 201
    assert joined_again.data["id"] != first_join.data["id"]
    assert ChatRoomParticipant.objects.filter(room_id=first, kind="agent", agent_id="reviewer").count() == 2
    assert ChatRoomParticipant.objects.filter(room_id=second, kind="agent", agent_id="reviewer", left_at=None).count() == 1


def test_anchor_and_operator_cannot_be_removed_and_cross_room_id_is_invisible(clients):
    _, _, mine, theirs = clients
    first = create(mine).data
    second = create(mine, title="Other").data
    agents = [x for x in first["members"] if x["kind"] == "agent"]
    ops = [x for x in first["members"] if x["kind"] == "operator"]
    for row in agents + ops:
        assert mine.delete(f"/v1/rooms/{first['id']}/members/{row['id']}/").status_code in (400, 404)
    second_member = next(x for x in second["members"] if x["kind"] == "agent")
    assert mine.delete(f"/v1/rooms/{first['id']}/members/{second_member['id']}/").status_code == 404
    assert theirs.delete(f"/v1/rooms/{first['id']}/members/{agents[0]['id']}/").status_code == 404
    assert ChatRoomParticipant.objects.filter(left_at=None).count() == 4


def test_active_chat_job_blocks_agent_removal(clients):
    owner, _, mine, _ = clients
    room = create(mine).data
    m = mine.post(f"/v1/rooms/{room['id']}/members/", {"agent_id": "reviewer"}, format="json").data
    chat = ChatConversation.objects.get(pk=room["conversation_id"])
    job = ChatJob.objects.create(
        owner=owner, conversation=chat, request_id=uuid4(), fingerprint="a" * 64,
        model="synthetic", lease_expires_at=timezone.now(), status="running",
    )
    route = f"/v1/rooms/{room['id']}/members/{m['id']}/"
    assert mine.delete(route).status_code == 400
    job.status = "completed"
    job.save(update_fields=["status"])
    assert mine.delete(route).status_code == 200


def test_invalid_agent_and_structured_unknown_fields_have_no_side_effects(clients):
    _, _, mine, _ = clients
    existing_conversations = _conversation_ids()
    for payload in ({"agent_id": ""}, {"agent_id": " ../secret "}, {"agent_id": ["builder"]}, {"agent_id": "x" * 256}, {"agent_id": "builder", "owner": 22}, {"agent_id": "builder", "title": "x" * 256}):
        assert mine.post("/v1/rooms/", payload, format="json").status_code == 400
    assert ChatRoom.objects.count() == 0
    assert _conversation_ids() == existing_conversations


def test_new_room_rejects_agent_id_longer_than_the_conversation_column(clients):
    _, _, mine, _ = clients
    existing_conversations = _conversation_ids()
    limit = ChatConversation._meta.get_field("agent_id").max_length
    over = mine.post(
        "/v1/rooms/", {"agent_id": "a" * (limit + 1)}, format="json",
    )
    assert over.status_code == 400, over.data
    assert ChatRoom.objects.count() == 0
    assert _conversation_ids() == existing_conversations
    fits = mine.post("/v1/rooms/", {"agent_id": "b" * limit}, format="json")
    assert fits.status_code == 201, fits.data
    room = ChatRoom.objects.get(pk=fits.data["id"])
    assert _conversation_ids() == existing_conversations | {room.conversation_id}
    assert len(room.conversation.agent_id) == limit


def test_omitted_agent_id_is_required_not_a_type_error(clients):
    _, _, mine, _ = clients
    missing = mine.post("/v1/rooms/", {"title": "no agent"}, format="json")
    assert missing.status_code == 400
    detail = missing.data["agent_id"]
    text = detail[0] if isinstance(detail, list) else str(detail)
    assert text == "Required."
    assert ChatRoom.objects.count() == 0


def test_retired_conversations_refused_and_no_transcript_mutation(clients):
    owner, _, mine, _ = clients
    for cid, flags in (("trashed", {"trashed_at": timezone.now()}), ("purged", {"purged_at": timezone.now()})):
        ChatConversation.objects.create(conversation_id=cid, student=owner, agent_id="builder", **flags)
        assert create(mine, conversation_id=cid).status_code == 404
    assert ChatRoom.objects.count() == 0
    assert ChatMessage.objects.count() == 0


def test_cannot_elevate_membership_into_operator_or_change_a_rooms_owner(clients):
    owner, intruder, mine, theirs = clients
    room_id = create(mine).data["id"]
    endpoint = f"/v1/rooms/{room_id}/members/"
    before = ChatRoomParticipant.objects.count()
    for payload in (
        {"kind": "operator", "operator": intruder.pk},
        {"agent_id": "builder", "kind": "operator"},
        {"agent_id": "reviewer", "owner": intruder.pk},
        {"agent_id": "reviewer", "permissions": ["tool:execute"]},
    ):
        assert mine.post(endpoint, payload, format="json").status_code == 400
    assert ChatRoomParticipant.objects.count() == before
    assert theirs.get(endpoint).status_code == 404
    assert ChatRoom.objects.get(pk=room_id).owner == owner


def test_drifted_conversation_owner_makes_the_room_invisible(clients):
    _, intruder, mine, theirs = clients
    room_id = create(mine).data["id"]
    chat_id = ChatRoom.objects.get(pk=room_id).conversation_id
    ChatConversation.objects.filter(pk=chat_id).update(student=intruder)
    assert mine.get(f"/v1/rooms/{room_id}/").status_code == 404
    assert mine.get("/v1/rooms/").data["rooms"] == []
    assert mine.post(f"/v1/rooms/{room_id}/members/", {"agent_id": "reviewer"}, format="json").status_code == 404
    assert theirs.get(f"/v1/rooms/{room_id}/").status_code == 404
    assert theirs.get("/v1/rooms/").data["rooms"] == []


def test_creation_is_atomic_if_membership_insert_fails(clients, monkeypatch):
    from swarm.core import room_repository

    _, _, mine, _ = clients
    existing_conversations = _conversation_ids()
    original = room_repository.ChatRoomParticipant.objects.create
    calls = []

    def fail_after_operator(*args, **kwargs):
        calls.append(kwargs["kind"])
        if kwargs["kind"] == "agent":
            raise RuntimeError("synthetic membership failure")
        return original(*args, **kwargs)

    monkeypatch.setattr(room_repository.ChatRoomParticipant.objects, "create", fail_after_operator)
    with pytest.raises(RuntimeError, match="synthetic membership failure"):
        create(mine)
    assert calls == ["operator", "agent"]
    assert ChatRoom.objects.count() == 0
    assert _conversation_ids() == existing_conversations
    assert ChatRoomParticipant.objects.count() == 0


def _assert_named_user_required(response):
    from swarm.views.rooms_api import HasNamedRoomOwner

    assert response.status_code == 403
    assert response.data["detail"] == HasNamedRoomOwner.message


def test_shared_preview_principal_is_denied_even_though_it_is_logged_in(clients, settings):
    from swarm.middleware import get_or_create_preview_user

    # The LAN bug was this account passing IsAuthenticated while global API
    # auth was off. Ownership filters do not stop it creating its own rooms.
    settings.ENABLE_API_AUTH = False
    _, _, mine, _ = clients
    room_id = create(mine).data["id"]
    member_id = ChatRoomParticipant.objects.filter(room_id=room_id).values_list("pk", flat=True).first()
    preview = get_or_create_preview_user()
    assert preview.is_authenticated
    pclient = APIClient()
    pclient.force_authenticate(user=preview)
    for response in (
        pclient.get("/v1/rooms/"),
        pclient.get(f"/v1/rooms/{room_id}/"),
        pclient.post("/v1/rooms/", {"agent_id": "builder"}, format="json"),
        pclient.patch(f"/v1/rooms/{room_id}/", {"title": "Hijack"}, format="json"),
        pclient.get(f"/v1/rooms/{room_id}/members/"),
        pclient.post(f"/v1/rooms/{room_id}/members/", {"agent_id": "reviewer"}, format="json"),
        pclient.delete(f"/v1/rooms/{room_id}/members/{member_id}/"),
    ):
        _assert_named_user_required(response)
    assert ChatRoom.objects.count() == 1
    assert ChatRoom.objects.get(pk=room_id).title == "Research"
    assert ChatRoomParticipant.objects.filter(pk=member_id, left_at=None).exists()


def test_live_style_preview_middleware_cannot_grant_room_access(monkeypatch):
    from swarm.middleware import get_or_create_preview_user

    monkeypatch.setenv("SWARM_ALLOW_ANONYMOUS", "1")
    # Status 403 is also what a logged-out caller gets (DRF coerces the 401
    # when no authenticator sends a challenge). The session has to be the
    # shared preview principal, or this test stays green when the middleware
    # never logs anyone in.
    client = APIClient()
    result = client.get("/v1/rooms/")
    preview = get_or_create_preview_user()
    assert client.session.get("_auth_user_id") == str(preview.pk)
    _assert_named_user_required(result)
    posted = client.post("/v1/rooms/", {"agent_id": "builder"}, format="json")
    _assert_named_user_required(posted)
    assert ChatRoom.objects.count() == 0


def test_malformed_uuid_room_and_member_ids_raise_not_found(clients):
    from rest_framework.exceptions import NotFound
    from swarm.core.room_repository import owned_room, remove_agent

    owner, _, mine, _ = clients
    room_id = create(mine).data["id"]
    with pytest.raises(NotFound):
        owned_room(owner, "not-a-valid-uuid")
    with pytest.raises(NotFound):
        remove_agent(owner, room_id, "not-a-valid-member-uuid")

