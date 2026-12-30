"""Dormant room identity and membership schema for issue #2370.

A room is NOT an agent, provider, worker, or replacement transcript.
Runtime room creation, permissions, invitation, floor, job responsibility,
replay allocation and conversation-scope safety require separate approvals.
"""

import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q


class ChatRoom(models.Model):
    """Named group context with exactly one canonical ChatConversation.

    anchor_agent_id supplies the agent-face plus hash-sticker sidebar identity.
    It is NOT a membership, privilege, room host or runtime routing selection.
    owner establishes tenancy, NOT unrestricted participant capabilities.
    Nothing in the database ties owner to conversation.student, so a writer
    can point a room at another user's transcript until a later check refuses
    that pair. Deleting the owner or the conversation is refused while this
    row exists; a room is not cascaded away with either.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="swarm_chat_rooms",
    )
    conversation = models.OneToOneField(
        "swarm.ChatConversation",
        on_delete=models.PROTECT,
        related_name="room",
    )
    title = models.CharField(max_length=255, blank=True, default="")
    anchor_agent_id = models.CharField(max_length=255)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        app_label = "swarm"

    def __str__(self):
        return f"ChatRoom({self.id})"


class ChatRoomParticipant(models.Model):
    """Membership instance: leaving retains history and permits rejoining.

    An agent may be in many rooms. A room may contain many agents. Operator
    membership references a real user; agent membership stores the existing
    seat/agent identity, because no single authoritative agent ORM row exists.
    Clients/devices are NOT separate memberships.
    """

    KIND_AGENT = "agent"
    KIND_OPERATOR = "operator"
    KIND_CHOICES = [
        (KIND_AGENT, "Agent"),
        (KIND_OPERATOR, "Operator"),
    ]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    room = models.ForeignKey(
        "swarm.ChatRoom",
        on_delete=models.PROTECT,
        related_name="participants",
    )
    kind = models.CharField(max_length=16, choices=KIND_CHOICES)
    agent_id = models.CharField(max_length=255, blank=True, default="")
    operator = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        blank=True,
        null=True,
        related_name="+",
    )
    joined_at = models.DateTimeField(auto_now_add=True)
    left_at = models.DateTimeField(blank=True, null=True)

    class Meta:
        app_label = "swarm"
        constraints = [
            models.CheckConstraint(
                condition=(
                    (Q(kind="agent", operator__isnull=True) & ~Q(agent_id=""))
                    | Q(kind="operator", operator__isnull=False, agent_id="")
                ),
                name="swarm_room_member_ident",
            ),
            models.UniqueConstraint(
                fields=["room", "agent_id"],
                condition=Q(kind="agent", left_at__isnull=True),
                name="swarm_room_agent_active",
            ),
            models.UniqueConstraint(
                fields=["room", "operator"],
                condition=Q(kind="operator", left_at__isnull=True),
                name="swarm_room_user_active",
            ),
        ]

    def __str__(self):
        return f"ChatRoomParticipant({self.id})"


class ChatRoomEvent(models.Model):
    """Durable per-room event slot for future replay, not a second chat log.

    Sequence allocation, idempotency, retention, actor proof and snapshot/replay
    are NOT implemented here; the future runtime must allocate under a lock and
    authorise the caller. ChatMessage remains the only message transcript.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    room = models.ForeignKey(
        "swarm.ChatRoom",
        on_delete=models.PROTECT,
        related_name="events",
    )
    sequence = models.PositiveBigIntegerField()
    event_type = models.CharField(max_length=64)
    payload = models.JSONField(default=dict, blank=True)
    occurred_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        app_label = "swarm"
        constraints = [
            models.UniqueConstraint(
                fields=["room", "sequence"], name="swarm_room_event_seq",
            ),
        ]
        ordering = ["sequence"]

    def __str__(self):
        return f"ChatRoomEvent({self.room_id}, {self.sequence})"
