"""Owner-scoped room metadata. Does not authorize chat turns, tools or robot control.

P1-A: one existing canonical conversation per room, additive membership rows.
Do not turn room membership into an executor or capability privilege.
"""

from __future__ import annotations

import re
import uuid

from django.db import transaction
from django.utils import timezone
from rest_framework.exceptions import NotFound, ValidationError

from swarm.models import ChatConversation, ChatJob, ChatRoom, ChatRoomParticipant

_AGENT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$")
ACTIVE_JOB_STATUSES = ("queued", "running")


def _text(raw, field, *, limit=255, required=True):
    if not isinstance(raw, str):
        raise ValidationError({field: "Must be a string."})
    value = raw.strip()
    if len(value) > limit or (required and not value):
        raise ValidationError({field: f"Must be 1 to {limit} characters."})
    return value


def _agent(raw, *, limit=255):
    if raw is None:
        raise ValidationError({"agent_id": "Required."})
    value = _text(raw, "agent_id", limit=limit)
    if not _AGENT_ID.fullmatch(value):
        raise ValidationError({"agent_id": "Invalid agent identifier."})
    return value


def _keys(data, allowed):
    if not isinstance(data, dict):
        raise ValidationError("Expected a JSON object.")
    extra = set(data) - set(allowed)
    if extra:
        raise ValidationError({"fields": "Unsupported fields: " + ", ".join(sorted(extra))})


def owned_rooms(user):
    return ChatRoom.objects.filter(
        owner=user, conversation__student=user,
        conversation__trashed_at__isnull=True, conversation__purged_at__isnull=True,
    )


def owned_room(user, room_id, *, lock=False):
    try:
        parsed_room_id = uuid.UUID(str(room_id))
    except (TypeError, ValueError, AttributeError):
        raise NotFound("Room not found.") from None
    query = owned_rooms(user).select_related("conversation")
    if lock:
        query = query.select_for_update()
    room = query.filter(pk=parsed_room_id).first()
    if room is None:
        raise NotFound("Room not found.")
    return room


def room_payload(room):
    # .all() keeps a prefetch cache. order_by() discards it and queries once per room.
    members = sorted(
        room.participants.all(),
        key=lambda member: (member.joined_at, member.pk),
    )
    return {
        "id": str(room.pk),
        "conversation_id": room.conversation_id,
        "title": room.title,
        "anchor_agent_id": room.anchor_agent_id,
        "members": [member_payload(m) for m in members],
    }


def member_payload(member):
    return {
        "id": str(member.pk),
        "kind": member.kind,
        "agent_id": member.agent_id if member.kind == "agent" else None,
        "is_active": member.left_at is None,
        "joined_at": member.joined_at.isoformat(),
        "left_at": member.left_at.isoformat() if member.left_at else None,
    }


@transaction.atomic
def create_room(user, data):
    _keys(data, {"title", "agent_id", "conversation_id"})
    # ChatConversation.agent_id is shorter than the membership column. A
    # longer anchor becomes a database error on Postgres and an over-long
    # row on SQLite, so reject it before either insert.
    agent = _agent(
        data.get("agent_id"),
        limit=ChatConversation._meta.get_field("agent_id").max_length,
    )
    title = _text(data.get("title", ""), "title", required=False)
    existing_id = data.get("conversation_id")
    if existing_id is not None:
        cid = _text(existing_id, "conversation_id")
        # Lock before attaching to avoid racing with an owner-side retirement.
        chat = ChatConversation.objects.select_for_update().filter(
            conversation_id=cid, student=user, trashed_at__isnull=True,
            purged_at__isnull=True, agent_id=agent,
        ).first()
        if chat is None:
            raise NotFound("Conversation not found.")
        if ChatRoom.objects.filter(conversation=chat).exists():
            raise ValidationError({"conversation_id": "Conversation already belongs to a room."})
    else:
        cid = "room-" + uuid.uuid4().hex
        chat = ChatConversation.objects.create(
            conversation_id=cid, student=user, agent_id=agent, title=title,
        )
    room = ChatRoom.objects.create(owner=user, conversation=chat, title=title, anchor_agent_id=agent)
    ChatRoomParticipant.objects.create(room=room, kind="operator", operator=user)
    ChatRoomParticipant.objects.create(room=room, kind="agent", agent_id=agent)
    return room


@transaction.atomic
def rename_room(user, room_id, data):
    _keys(data, {"title"})
    if "title" not in data:
        raise ValidationError({"title": "Required."})
    room = owned_room(user, room_id, lock=True)
    room.title = _text(data["title"], "title", required=False)
    room.save(update_fields=["title", "updated_at"])
    return room


@transaction.atomic
def add_agent(user, room_id, data):
    _keys(data, {"agent_id"})
    room = owned_room(user, room_id, lock=True)
    agent = _agent(data.get("agent_id"))
    current = room.participants.filter(kind="agent", agent_id=agent, left_at__isnull=True).first()
    if current:
        return current, False
    member = ChatRoomParticipant.objects.create(room=room, kind="agent", agent_id=agent)
    return member, True


@transaction.atomic
def remove_agent(user, room_id, member_id):
    room = owned_room(user, room_id, lock=True)
    try:
        parsed_member_id = uuid.UUID(str(member_id))
    except (TypeError, ValueError, AttributeError):
        raise NotFound("Member not found.") from None
    member = room.participants.select_for_update().filter(pk=parsed_member_id, kind="agent", left_at__isnull=True).first()
    if member is None:
        raise NotFound("Member not found.")
    if member.agent_id == room.anchor_agent_id:
        raise ValidationError({"member": "The anchor agent cannot be removed without a handoff."})
    if ChatJob.objects.filter(conversation=room.conversation, status__in=ACTIVE_JOB_STATUSES).exists():
        raise ValidationError({"member": "Active work prevents removal until responsibility is resolved."})
    member.left_at = timezone.now()
    member.save(update_fields=["left_at"])
    return member
