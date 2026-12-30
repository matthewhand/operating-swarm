"""Authenticated multi-operator rooms, invitations and replay-safe collaboration (#2601).

Extends owner-operated multi-agent rooms into trustworthy multi-human, multi-device
collaboration with:
1. Strict owner, operator, and agent membership invariants.
2. Member invite / accept / revoke lifecycle with exact capability boundaries.
3. Monotonic replay sequence allocation, reconnect backfill, deduplication, and
   revocation visibility bounds (revoked participants cannot see events after leaving).
4. Task ownership handoff and human controls (stop, resume, reassign, archive).
5. Cross-room isolation and zero orphan execution.
"""

from __future__ import annotations

import logging
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Literal, Optional, Tuple

logger = logging.getLogger(__name__)

InvitationStatus = Literal["pending", "accepted", "declined", "revoked", "expired"]
OperatorRole = Literal["owner", "operator", "observer"]

DEFAULT_INVITE_TTL_SECONDS = 86400.0 * 7  # 7 days


class RoomAuthorizationError(PermissionError):
    """Refusal due to lack of room ownership or active participant membership."""


class RoomConflictError(Exception):
    """Concurrency or state conflict during room operation."""


@dataclass
class RoomInvitation:
    invite_id: str
    room_id: str
    inviter_principal: str
    invitee_principal: str
    role: OperatorRole
    status: InvitationStatus = "pending"
    created_at: float = field(default_factory=time.time)
    expires_at: float = field(default_factory=lambda: time.time() + DEFAULT_INVITE_TTL_SECONDS)
    accepted_at: Optional[float] = None
    revoked_at: Optional[float] = None

    def is_valid(self) -> bool:
        return self.status == "pending" and time.time() < self.expires_at


@dataclass
class CollaborativeRoomMember:
    member_id: str
    room_id: str
    principal: str
    kind: Literal["human", "agent"]
    role: OperatorRole
    joined_at: float = field(default_factory=time.time)
    left_at: Optional[float] = None
    left_at_sequence: Optional[int] = None
    last_sequence_seen: int = 0

    @property
    def is_active(self) -> bool:
        return self.left_at is None


@dataclass
class RoomReplayEvent:
    event_id: str
    room_id: str
    sequence: int
    event_type: str
    actor_principal: str
    payload: Dict[str, Any]
    occurred_at: float = field(default_factory=time.time)


class RoomCollaborationManager:
    """Thread-safe multi-operator room coordination and replay log manager."""

    def __init__(self):
        self._lock = threading.RLock()
        self._rooms: Dict[str, Dict[str, Any]] = {}  # room_id -> metadata
        self._invitations: Dict[str, RoomInvitation] = {}  # invite_id -> invitation
        self._members: Dict[str, Dict[str, CollaborativeRoomMember]] = {}  # room_id -> {principal: member}
        self._events: Dict[str, List[RoomReplayEvent]] = {}  # room_id -> list of events
        self._sequences: Dict[str, int] = {}  # room_id -> current monotonic sequence

    def register_room(
        self,
        room_id: str,
        owner_principal: str,
        title: str = "",
        anchor_agent_id: str = "assistant",
    ) -> Dict[str, Any]:
        """Register a room with an authoritative owner."""
        with self._lock:
            if room_id in self._rooms:
                raise RoomConflictError(f"Room {room_id} already registered")

            meta = {
                "room_id": room_id,
                "owner_principal": owner_principal,
                "title": title,
                "anchor_agent_id": anchor_agent_id,
                "created_at": time.time(),
                "archived": False,
            }
            self._rooms[room_id] = meta
            self._members[room_id] = {
                owner_principal: CollaborativeRoomMember(
                    member_id=f"mem_{uuid.uuid4().hex[:12]}",
                    room_id=room_id,
                    principal=owner_principal,
                    kind="human",
                    role="owner",
                )
            }
            self._events[room_id] = []
            self._sequences[room_id] = 0

            # Record room creation event
            self._append_event_locked(
                room_id=room_id,
                event_type="room_created",
                actor=owner_principal,
                payload={"title": title, "anchor_agent_id": anchor_agent_id},
            )

            logger.info("Registered collaborative room %s with owner %s", room_id, owner_principal)
            return meta

    def create_invitation(
        self,
        room_id: str,
        inviter_principal: str,
        invitee_principal: str,
        role: OperatorRole = "operator",
        ttl_seconds: float = DEFAULT_INVITE_TTL_SECONDS,
    ) -> RoomInvitation:
        """Create a room invitation. Only owner or operators can invite."""
        with self._lock:
            room = self._rooms.get(room_id)
            if not room:
                raise KeyError(f"Room {room_id} not found")
            if room["archived"]:
                raise RoomConflictError("Cannot invite into an archived room")

            members = self._members.get(room_id, {})
            inviter = members.get(inviter_principal)
            if not inviter or not inviter.is_active or inviter.role not in ("owner", "operator"):
                raise RoomAuthorizationError("Only active room owners and operators can create invitations")

            if inviter.role == "operator" and role == "owner":
                raise RoomAuthorizationError("Operators cannot invite a room owner")

            # Check if invitee is already an active member
            invitee_member = members.get(invitee_principal)
            if invitee_member and invitee_member.is_active:
                raise RoomConflictError(f"Principal {invitee_principal} is already an active member")

            invite_id = f"inv_{uuid.uuid4().hex[:16]}"
            invitation = RoomInvitation(
                invite_id=invite_id,
                room_id=room_id,
                inviter_principal=inviter_principal,
                invitee_principal=invitee_principal,
                role=role,
                created_at=time.time(),
                expires_at=time.time() + ttl_seconds,
            )
            self._invitations[invite_id] = invitation

            self._append_event_locked(
                room_id=room_id,
                event_type="invitation_created",
                actor=inviter_principal,
                payload={"invite_id": invite_id, "invitee": invitee_principal, "role": role},
            )

            logger.info("Created invitation %s for %s to join room %s", invite_id, invitee_principal, room_id)
            return invitation

    def accept_invitation(self, invite_id: str, accepting_principal: str) -> CollaborativeRoomMember:
        """Accept an invitation to join a room."""
        with self._lock:
            invitation = self._invitations.get(invite_id)
            if not invitation or not invitation.is_valid():
                raise RoomConflictError("Invitation is invalid or has expired")

            if invitation.invitee_principal != accepting_principal:
                raise RoomAuthorizationError("Access denied: invitation was issued to a different principal")

            room = self._rooms.get(invitation.room_id)
            if not room or room["archived"]:
                raise RoomConflictError("Room is not available")

            now = time.time()
            invitation.status = "accepted"
            invitation.accepted_at = now

            member_id = f"mem_{uuid.uuid4().hex[:12]}"
            member = CollaborativeRoomMember(
                member_id=member_id,
                room_id=invitation.room_id,
                principal=accepting_principal,
                kind="human",
                role=invitation.role,
                joined_at=now,
            )
            self._members[invitation.room_id][accepting_principal] = member

            self._append_event_locked(
                room_id=invitation.room_id,
                event_type="member_joined",
                actor=accepting_principal,
                payload={"member_id": member_id, "role": invitation.role},
            )

            logger.info("Principal %s accepted invitation and joined room %s", accepting_principal, invitation.room_id)
            return member

    def revoke_member(self, room_id: str, requesting_principal: str, target_principal: str) -> None:
        """Revoke a member's active access to a room."""
        with self._lock:
            room = self._rooms.get(room_id)
            if not room:
                raise KeyError(f"Room {room_id} not found")

            members = self._members.get(room_id, {})
            requester = members.get(requesting_principal)
            if not requester or not requester.is_active:
                raise RoomAuthorizationError("Must be an active member to revoke memberships")

            target = members.get(target_principal)
            if not target or not target.is_active:
                return

            # Only owner can revoke operators; operators cannot revoke owner
            if target.role == "owner":
                raise RoomAuthorizationError("Room owner cannot be revoked")
            if requester.role != "owner" and requester.principal != target_principal:
                raise RoomAuthorizationError("Only the room owner can revoke other members")

            now = time.time()
            target.left_at = now
            target.left_at_sequence = self._sequences.get(room_id, 0)

            self._append_event_locked(
                room_id=room_id,
                event_type="member_revoked",
                actor=requesting_principal,
                payload={"target_principal": target_principal, "left_at": now},
            )

            logger.info("Revoked member %s from room %s by %s", target_principal, room_id, requesting_principal)

    def append_message_event(
        self,
        room_id: str,
        author_principal: str,
        content: str,
        meta: Optional[Dict[str, Any]] = None,
    ) -> RoomReplayEvent:
        """Append an authorized message event to the room replay stream."""
        with self._lock:
            room = self._rooms.get(room_id)
            if not room:
                raise KeyError(f"Room {room_id} not found")
            if room["archived"]:
                raise RoomConflictError("Cannot post messages to an archived room")
            members = self._members.get(room_id, {})
            member = members.get(author_principal)
            if not member or not member.is_active:
                raise RoomAuthorizationError(f"Principal {author_principal} is not an active member of room {room_id}")
            if member.role == "observer":
                raise RoomAuthorizationError("Observers have read-only access to this room")

            return self._append_event_locked(
                room_id=room_id,
                event_type="chat_message",
                actor=author_principal,
                payload={"content": content, "meta": meta or {}},
            )

    def _append_event_locked(
        self,
        room_id: str,
        event_type: str,
        actor: str,
        payload: Dict[str, Any],
    ) -> RoomReplayEvent:
        seq = self._sequences.get(room_id, 0) + 1
        self._sequences[room_id] = seq

        event_id = f"revent_{uuid.uuid4().hex[:16]}"
        event = RoomReplayEvent(
            event_id=event_id,
            room_id=room_id,
            sequence=seq,
            event_type=event_type,
            actor_principal=actor,
            payload=payload,
            occurred_at=time.time(),
        )
        self._events[room_id].append(event)
        return event

    def get_replay_stream(
        self,
        room_id: str,
        requesting_principal: str,
        after_sequence: int = 0,
        limit: int = 100,
    ) -> Tuple[List[RoomReplayEvent], bool]:
        """Fetch replay events with strict visibility bounds.

        Revoked members can ONLY see events that occurred before they left!
        Returns (events, has_more).
        """
        with self._lock:
            room = self._rooms.get(room_id)
            if not room:
                raise KeyError(f"Room {room_id} not found")

            members = self._members.get(room_id, {})
            member = members.get(requesting_principal)
            if not member:
                raise RoomAuthorizationError(f"Principal {requesting_principal} is not a member of room {room_id}")

            all_events = self._events.get(room_id, [])
            visible: List[RoomReplayEvent] = []
            has_more = False

            for ev in all_events:
                if ev.sequence <= after_sequence:
                    continue
                # If member left, they cannot see events emitted at or after their
                # departure. Gate on monotonic sequence first (wall-clock resolution
                # on Windows can tie revoke and subsequent append in the same tick).
                if member.left_at_sequence is not None and ev.sequence > member.left_at_sequence:
                    break
                if member.left_at is not None and ev.occurred_at > member.left_at:
                    break
                if len(visible) >= limit:
                    # Only report more if another *visible* event follows.
                    has_more = True
                    break
                visible.append(ev)

            return visible, has_more

    def execute_task_control(
        self,
        room_id: str,
        requesting_principal: str,
        action: Literal["stop", "resume", "reassign", "archive"],
        task_id: Optional[str] = None,
        new_assignee: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Execute task controls (stop, resume, reassign, archive)."""
        with self._lock:
            room = self._rooms.get(room_id)
            if not room:
                raise KeyError(f"Room {room_id} not found")

            members = self._members.get(room_id, {})
            member = members.get(requesting_principal)
            if not member or not member.is_active:
                raise RoomAuthorizationError("Must be an active member to execute room task controls")
            if member.role == "observer":
                raise RoomAuthorizationError("Observers have read-only access to this room")
            if room["archived"]:
                raise RoomConflictError("Cannot run task controls on an archived room")

            if action == "archive":
                if member.role != "owner":
                    raise RoomAuthorizationError("Only the room owner can archive a room")
                room["archived"] = True
                self._append_event_locked(
                    room_id=room_id,
                    event_type="room_archived",
                    actor=requesting_principal,
                    payload={},
                )
                return {"ok": True, "action": "archive", "room_id": room_id}

            if not task_id:
                raise ValueError("task_id is required for task control")

            self._append_event_locked(
                room_id=room_id,
                event_type=f"task_{action}",
                actor=requesting_principal,
                payload={"task_id": task_id, "new_assignee": new_assignee},
            )
            return {"ok": True, "action": action, "task_id": task_id, "new_assignee": new_assignee}
