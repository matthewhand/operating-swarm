"""Room-only canonical turn persistence and active agent membership.

This module never resolves a capability, invokes an agent, or writes a chat cache.
ChatMessage is the only transcript. The room and conversation are locked in
room -> conversation order; old single-seat writers are intentionally refused.
"""
from __future__ import annotations

from uuid import UUID

from django.db import transaction
from rest_framework.exceptions import NotFound, ValidationError

from swarm.models import ChatConversation, ChatMessage, ChatRoom, ChatRoomParticipant


def conversation_has_room(conversation_id: str) -> bool:
    return ChatRoom.objects.filter(conversation_id=conversation_id).exists()


def require_member(room: ChatRoom, agent_id: str) -> None:
    if not ChatRoomParticipant.objects.filter(
        room=room, kind="agent", agent_id=agent_id, left_at__isnull=True,
    ).exists():
        raise NotFound("Room agent not found.")


def require_room_route(user, room_id, conversation_id: str, agent_id: str, *, lock=False):
    from swarm.core.room_repository import owned_room

    try:
        parsed_room_id = UUID(str(room_id))
    except (TypeError, ValueError, AttributeError):
        raise NotFound("Room not found.") from None
    room = owned_room(user, parsed_room_id, lock=lock)
    if room.conversation_id != conversation_id:
        raise NotFound("Room not found.")
    require_member(room, agent_id)
    return room


def validate_job_room(job):
    """No tools/model or answer commits for revoked or drifted room ownership."""
    from swarm.core.chat_jobs import DURABLE_ROOM_AGENT_PARAM, DURABLE_ROOM_PARAM

    params = job.params or {}
    room_id = params.get(DURABLE_ROOM_PARAM)
    if not room_id:
        return None
    agent_id = params.get(DURABLE_ROOM_AGENT_PARAM)
    # A persisted receipt without a valid server-stamped selected seat is not
    # executable and must not crash a later completion into an endless lease.
    if not isinstance(agent_id, str) or not agent_id.strip():
        raise NotFound("Room route is missing its selected agent.")
    if agent_id != getattr(job, "model", None):
        raise NotFound("Room route no longer matches its selected agent.")
    return require_room_route(job.owner, room_id, job.conversation_id, agent_id)


@transaction.atomic
def append_room_turn(*, owner, room_id, conversation_id, agent_id, role, content):
    """Store a single trusted room turn, without the old JSON/cache path.

    The assistant role may only be called by a completed, validated server job;
    the API never accepts role or attributed speaker fields from a client.
    """
    if role not in ("user", "assistant"):
        raise ValidationError("Unsupported room role.")
    # Lock room first, so joins/leaves serialize with completion/acceptance.
    room = require_room_route(owner, room_id, conversation_id, agent_id, lock=True)
    chat = ChatConversation.objects.select_for_update().filter(
        pk=room.conversation_id, student=owner, trashed_at__isnull=True,
        purged_at__isnull=True,
    ).first()
    if chat is None:
        raise NotFound("Room not found.")
    row = ChatMessage.objects.create(
        conversation=chat, sender=role, content=content,
        # A selected room seat is who the operator addresses, but model/harness
        # subagents may actually produce output. Never guess the producer.
        produced_by="",
        speaker_agent_id=agent_id if role == "assistant" else "",
        extra={"room_target_agent_id": agent_id} if role == "user" else {},
    )
    chat.save(update_fields=["updated_at"])
    return row


def room_message_payload(row):
    return {
        "id": row.pk,
        "role": row.sender,
        "content": row.content,
        "timestamp": row.timestamp.isoformat(),
        "speaker_agent_id": row.speaker_agent_id or None,
        "produced_by": row.produced_by or None,
        "target_agent_id": (row.extra if isinstance(row.extra, dict) else {}).get("room_target_agent_id")
            if row.sender == "user" else None,
    }
