"""What the dormant room tables accept and refuse.

A room is storage beside the canonical transcript. It is not a seat kind,
not a grouping, and not a second message log. The assertions below are the
database rules in ``0030_chat_room_core``: membership identity, one active
membership per agent or operator, one event sequence per room, and one room
per conversation. Removing the membership check, or pointing two rooms at
one conversation, makes the matching assertion fail.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from django.db import IntegrityError, transaction
from django.db.models.deletion import ProtectedError

from swarm.core.grouping import grouping
from swarm.core.kind_bases import KindBase
from swarm.core.seat_kind import normalize_seat_kind
from swarm.models import (
    ChatConversation,
    ChatMessage,
    ChatRoom,
    ChatRoomEvent,
    ChatRoomParticipant,
)


def test_room_is_not_a_seat_kind_or_a_grouping():
    assert not issubclass(ChatRoom, KindBase)
    assert normalize_seat_kind("room") is None
    assert normalize_seat_kind("chatroom") is None
    with pytest.raises(KeyError):
        grouping("room")


def test_room_migration_creates_tables_and_does_not_rewrite_rows():
    import importlib

    migration_module = importlib.import_module("swarm.migrations.0030_chat_room_core")
    ops = migration_module.Migration.operations
    assert [type(op).__name__ for op in ops] == [
        "CreateModel",
        "CreateModel",
        "CreateModel",
    ]
    assert [op.name for op in ops] == [
        "ChatRoom",
        "ChatRoomParticipant",
        "ChatRoomEvent",
    ]
    # An event slot is not a transcript row. ChatMessage keeps the text.
    assert {field.name for field in ChatRoomEvent._meta.local_fields} == {
        "id",
        "room",
        "sequence",
        "event_type",
        "payload",
        "occurred_at",
    }
    assert "content" not in {field.name for field in ChatRoom._meta.local_fields}


def _conversation(user, conversation_id):
    return ChatConversation.objects.create(
        conversation_id=conversation_id,
        student=user,
        title=conversation_id,
    )


def _room(user, conversation, anchor="anchor-seat"):
    return ChatRoom.objects.create(
        owner=user,
        conversation=conversation,
        anchor_agent_id=anchor,
    )


@pytest.mark.django_db(transaction=True)
def test_membership_and_events_stay_inside_one_room():
    User = get_user_model()
    owner = User.objects.create_user(username="room-owner")
    other = User.objects.create_user(username="room-other")
    first = _conversation(owner, "room-conv-a")
    second = _conversation(owner, "room-conv-b")
    room_a = _room(owner, first, anchor="seat-a")
    room_b = _room(owner, second, anchor="seat-b")

    ChatMessage.objects.create(conversation=first, sender="user", content="only in a")
    agent = ChatRoomParticipant.objects.create(
        room=room_a, kind=ChatRoomParticipant.KIND_AGENT, agent_id="worker",
    )
    ChatRoomParticipant.objects.create(
        room=room_a, kind=ChatRoomParticipant.KIND_OPERATOR, operator=owner,
    )
    # The same agent may sit in another room. That is not a copy of this room.
    ChatRoomParticipant.objects.create(
        room=room_b, kind=ChatRoomParticipant.KIND_AGENT, agent_id="worker",
    )
    ChatRoomParticipant.objects.create(
        room=room_b, kind=ChatRoomParticipant.KIND_OPERATOR, operator=other,
    )
    ChatRoomEvent.objects.create(room=room_a, sequence=1, event_type="ROOM_CREATED")
    ChatRoomEvent.objects.create(
        room=room_a, sequence=2, event_type="PARTICIPANT_JOINED", payload={"agent_id": "worker"},
    )
    ChatRoomEvent.objects.create(room=room_b, sequence=1, event_type="ROOM_CREATED")

    assert list(room_a.events.values_list("sequence", flat=True)) == [1, 2]
    assert list(room_b.events.values_list("event_type", flat=True)) == ["ROOM_CREATED"]
    assert room_a.participants.filter(left_at__isnull=True).count() == 2
    assert set(room_b.participants.values_list("agent_id", flat=True)) == {"worker", ""}
    assert ChatMessage.objects.filter(conversation=room_b.conversation).count() == 0

    # Leaving keeps the old row and allows the same agent back as a new row.
    agent.left_at = agent.joined_at
    agent.save(update_fields=["left_at"])
    rejoined = ChatRoomParticipant.objects.create(
        room=room_a, kind=ChatRoomParticipant.KIND_AGENT, agent_id="worker",
    )
    assert room_a.participants.filter(
        kind=ChatRoomParticipant.KIND_AGENT, agent_id="worker", left_at__isnull=True,
    ).get().pk == rejoined.pk
    assert room_a.participants.filter(agent_id="worker").count() == 2

    # Two fresh payloads do not share one dict.
    untouched = ChatRoomEvent.objects.get(room=room_b, sequence=1)
    assert untouched.payload == {}
    edited = ChatRoomEvent.objects.get(room=room_a, sequence=2)
    edited.payload["agent_id"] = "changed"
    edited.save(update_fields=["payload"])
    assert ChatRoomEvent.objects.get(room=room_b, sequence=1).payload == {}


@pytest.mark.django_db(transaction=True)
def test_illegal_membership_sequence_and_delete_are_refused():
    User = get_user_model()
    owner = User.objects.create_user(username="room-guard-owner")
    stranger = User.objects.create_user(username="room-guard-stranger")
    conversation = _conversation(owner, "room-conv-guard")
    room = _room(owner, conversation)

    def refused(**fields):
        with pytest.raises(IntegrityError), transaction.atomic():
            ChatRoomParticipant.objects.create(room=room, **fields)

    # A kind outside the two branches matches neither arm of the check.
    refused(kind="spectator", agent_id="worker")
    refused(kind=ChatRoomParticipant.KIND_AGENT, agent_id="")
    refused(kind=ChatRoomParticipant.KIND_AGENT, agent_id="worker", operator=owner)
    refused(kind=ChatRoomParticipant.KIND_OPERATOR, operator=None, agent_id="")
    refused(kind=ChatRoomParticipant.KIND_OPERATOR, operator=owner, agent_id="worker")

    ChatRoomParticipant.objects.create(
        room=room, kind=ChatRoomParticipant.KIND_AGENT, agent_id="worker",
    )
    refused(kind=ChatRoomParticipant.KIND_AGENT, agent_id="worker")
    ChatRoomParticipant.objects.create(
        room=room, kind=ChatRoomParticipant.KIND_OPERATOR, operator=owner,
    )
    refused(kind=ChatRoomParticipant.KIND_OPERATOR, operator=owner)

    ChatRoomEvent.objects.create(room=room, sequence=1, event_type="ROOM_CREATED")
    with pytest.raises(IntegrityError), transaction.atomic():
        ChatRoomEvent.objects.create(room=room, sequence=1, event_type="AGAIN")

    other = _conversation(stranger, "room-conv-other")
    with pytest.raises(IntegrityError), transaction.atomic():
        _room(stranger, conversation, anchor="second-face")
    # A different conversation is a different room. The stranger's transcript
    # is not this room's transcript.
    separate = _room(stranger, other, anchor="other-face")
    assert separate.conversation_id != room.conversation_id

    with pytest.raises(ProtectedError):
        conversation.delete()
    with pytest.raises(ProtectedError):
        room.delete()
    with pytest.raises(ProtectedError):
        owner.delete()

    assert ChatRoom.objects.filter(pk=room.pk).exists()
    assert ChatConversation.objects.filter(pk=conversation.pk).exists()
    assert ChatMessage.objects.filter(conversation=conversation).count() == 0
