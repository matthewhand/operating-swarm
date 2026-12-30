"""Persistent multi-agent voice room state, floor arbitration, and task handoff (#2370).

Complements ``room_repository.py`` and ``room_routing.py`` by providing the
in-room coordination state machine required by Wave 1:
- Explicit 12-state participant lifecycle (separating speaking floor from
  background execution).
- Single-speaker floor arbitration with ``RESULT_READY`` queuing so completed
  background work never barges into an active speaker unless urgent/operator-forced.
- Distinct audio mute vs. background task cancellation semantics.
- Atomic task responsibility handoff (propose -> accept/reject/expire) and
  deterministic ``ORPHANED`` recovery if an owner disconnects or leaves.
- Monotonic event sequence ledger and snapshot/delta replay for multi-screen
  and companion reconnect convergence.
"""

from __future__ import annotations

import enum
import time
import uuid
from dataclasses import dataclass, field
from typing import Any


class RoomParticipantState(str, enum.Enum):
    """Explicit 12-state lifecycle for room participants (#2370)."""

    AVAILABLE = "AVAILABLE"
    LISTENING = "LISTENING"
    SPEAKING = "SPEAKING"
    THINKING = "THINKING"
    WORKING = "WORKING"
    WAITING_TOOL = "WAITING_TOOL"
    WAITING_USER = "WAITING_USER"
    PAUSED = "PAUSED"
    HANDING_OFF = "HANDING_OFF"
    DISCONNECTED = "DISCONNECTED"
    FAILED = "FAILED"
    LEAVING = "LEAVING"


class FloorPriority(int, enum.Enum):
    """Priority tiers for speaking floor requests."""

    LOW = 10
    RESULT_READY = 20
    NORMAL = 30
    DIRECT_ADDRESS = 40
    HOST_OVERRIDE = 50
    EMERGENCY = 100


class RoomTaskStatus(str, enum.Enum):
    """Lifecycle of a room-tracked task with single-agent responsibility."""

    ACTIVE = "ACTIVE"
    HANDOFF_PENDING = "HANDOFF_PENDING"
    COMPLETED = "COMPLETED"
    CANCELLED = "CANCELLED"
    ORPHANED = "ORPHANED"


class HandoffStatus(str, enum.Enum):
    """Status of a task responsibility handoff proposal."""

    PENDING = "PENDING"
    ACCEPTED = "ACCEPTED"
    REJECTED = "REJECTED"
    EXPIRED = "EXPIRED"


class RoomRoutingMode(str, enum.Enum):
    """Utterance dispatch mode within a voice room."""

    DIRECT = "DIRECT"
    DECISION_ROUTED = "DECISION_ROUTED"
    ROUND_TABLE = "ROUND_TABLE"
    CONSENSUS = "CONSENSUS"


class VoiceRoomError(ValueError):
    """Raised when a voice room invariant or permission check fails."""


@dataclass(frozen=True)
class RoomEventEnvelope:
    """Monotonically sequenced room event for deterministic client replay."""

    seq: int
    room_id: str
    conversation_id: str
    event_type: str
    actor_id: str
    payload: dict[str, Any]
    timestamp: float


@dataclass
class VoiceRoomParticipant:
    """Participant seat or human operator in a persistent voice room."""

    participant_id: str
    kind: str  # "user" | "agent" | "device"
    state: RoomParticipantState = RoomParticipantState.AVAILABLE
    voice_id: str | None = None
    is_host: bool = False
    audio_muted: bool = False
    joined_seq: int = 0
    left_seq: int | None = None
    capabilities: tuple[str, ...] = ()

    @property
    def is_present(self) -> bool:
        return self.left_seq is None and self.state not in (
            RoomParticipantState.DISCONNECTED,
            RoomParticipantState.FAILED,
            RoomParticipantState.LEAVING,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "participant_id": self.participant_id,
            "kind": self.kind,
            "state": self.state.value,
            "voice_id": self.voice_id,
            "is_host": self.is_host,
            "audio_muted": self.audio_muted,
            "is_present": self.is_present,
            "joined_seq": self.joined_seq,
            "left_seq": self.left_seq,
            "capabilities": list(self.capabilities),
        }


@dataclass
class FloorRequest:
    """Queued request to acquire the room speaking floor."""

    request_id: str
    participant_id: str
    priority: FloorPriority
    reason: str
    created_seq: int
    task_id: str | None = None
    summary: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "request_id": self.request_id,
            "participant_id": self.participant_id,
            "priority": int(self.priority),
            "priority_label": self.priority.name,
            "reason": self.reason,
            "created_seq": self.created_seq,
            "task_id": self.task_id,
            "summary": self.summary,
        }


@dataclass
class RoomTaskResponsibility:
    """Single-owner task record tracked inside a voice room."""

    task_id: str
    title: str
    owner_agent_id: str | None
    status: RoomTaskStatus = RoomTaskStatus.ACTIVE
    created_seq: int = 0
    updated_seq: int = 0
    pending_handoff_id: str | None = None
    result_summary: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "task_id": self.task_id,
            "title": self.title,
            "owner_agent_id": self.owner_agent_id,
            "status": self.status.value,
            "created_seq": self.created_seq,
            "updated_seq": self.updated_seq,
            "pending_handoff_id": self.pending_handoff_id,
            "result_summary": self.result_summary,
        }


@dataclass
class HandoffProposal:
    """Explicit responsibility transfer proposal between two room agents."""

    handoff_id: str
    task_id: str
    from_agent_id: str
    to_agent_id: str
    reason: str
    status: HandoffStatus = HandoffStatus.PENDING
    created_seq: int = 0
    resolved_seq: int | None = None
    expires_at: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "handoff_id": self.handoff_id,
            "task_id": self.task_id,
            "from_agent_id": self.from_agent_id,
            "to_agent_id": self.to_agent_id,
            "reason": self.reason,
            "status": self.status.value,
            "created_seq": self.created_seq,
            "resolved_seq": self.resolved_seq,
            "expires_at": self.expires_at,
        }


@dataclass
class VoiceRoomState:
    """Authoritative in-room state machine for multi-agent voice, floor, and tasks."""

    room_id: str
    conversation_id: str
    title: str = "Voice Room"
    routing_mode: RoomRoutingMode = RoomRoutingMode.DECISION_ROUTED
    seq: int = 0
    active_speaker_id: str | None = None
    floor_turn_id: str | None = None
    participants: dict[str, VoiceRoomParticipant] = field(default_factory=dict)
    floor_queue: list[FloorRequest] = field(default_factory=list)
    tasks: dict[str, RoomTaskResponsibility] = field(default_factory=dict)
    handoffs: dict[str, HandoffProposal] = field(default_factory=dict)
    events: list[RoomEventEnvelope] = field(default_factory=list)
    _clock: Any = field(default=time.time, repr=False)

    def _emit(self, event_type: str, actor_id: str, payload: dict[str, Any]) -> RoomEventEnvelope:
        self.seq += 1
        envelope = RoomEventEnvelope(
            seq=self.seq,
            room_id=self.room_id,
            conversation_id=self.conversation_id,
            event_type=event_type,
            actor_id=actor_id,
            payload=dict(payload),
            timestamp=float(self._clock()),
        )
        self.events.append(envelope)
        return envelope

    def _require_participant(self, participant_id: str) -> VoiceRoomParticipant:
        participant = self.participants.get(participant_id)
        if participant is None:
            raise VoiceRoomError(f"Unknown room participant: {participant_id}")
        return participant

    def _require_host(self, actor_id: str) -> VoiceRoomParticipant:
        actor = self._require_participant(actor_id)
        if not actor.is_host:
            raise VoiceRoomError(f"Participant '{actor_id}' does not hold room host authority.")
        return actor

    # ------------------------------------------------------------------
    # Membership & Host Governance
    # ------------------------------------------------------------------

    def join(
        self,
        participant_id: str,
        *,
        kind: str = "agent",
        voice_id: str | None = None,
        capabilities: tuple[str, ...] | list[str] = (),
        actor_id: str | None = None,
    ) -> VoiceRoomParticipant:
        if not participant_id or not isinstance(participant_id, str):
            raise VoiceRoomError("participant_id must be a non-empty string.")
        if kind not in ("user", "agent", "device"):
            raise VoiceRoomError(f"Unsupported participant kind: {kind}")

        has_active_host = any(
            p.is_host and p.left_seq is None for p in self.participants.values()
        )
        is_host = (kind == "user") and not has_active_host

        existing = self.participants.get(participant_id)
        if existing is not None:
            existing.state = RoomParticipantState.AVAILABLE
            existing.left_seq = None
            if voice_id is not None:
                existing.voice_id = voice_id
            if capabilities:
                existing.capabilities = tuple(capabilities)
            if is_host:
                existing.is_host = True
            participant = existing
        else:
            participant = VoiceRoomParticipant(
                participant_id=participant_id,
                kind=kind,
                state=RoomParticipantState.AVAILABLE,
                voice_id=voice_id,
                is_host=is_host,
                joined_seq=self.seq + 1,
                capabilities=tuple(capabilities),
            )
            self.participants[participant_id] = participant

        self._emit(
            "PARTICIPANT_JOINED",
            actor_id or participant_id,
            participant.to_dict(),
        )
        return participant

    def transfer_host(self, *, actor_id: str, new_host_id: str) -> VoiceRoomParticipant:
        current_host = self._require_host(actor_id)
        target = self._require_participant(new_host_id)
        if not target.is_present:
            raise VoiceRoomError(f"Cannot transfer host to non-present participant '{new_host_id}'.")
        current_host.is_host = False
        target.is_host = True
        self._emit(
            "HOST_TRANSFERRED",
            actor_id,
            {"from_participant_id": actor_id, "to_participant_id": new_host_id},
        )
        return target

    def set_participant_state(
        self,
        participant_id: str,
        new_state: RoomParticipantState,
        *,
        actor_id: str | None = None,
        reason: str = "",
    ) -> VoiceRoomParticipant:
        participant = self._require_participant(participant_id)
        if new_state == RoomParticipantState.SPEAKING:
            raise VoiceRoomError("Use grant_floor() or acquire_floor() to enter SPEAKING state.")

        was_speaking = self.active_speaker_id == participant_id
        participant.state = new_state
        if was_speaking:
            self.active_speaker_id = None
            self.floor_turn_id = None

        self._emit(
            "PARTICIPANT_STATE_CHANGED",
            actor_id or participant_id,
            {
                "participant_id": participant_id,
                "state": new_state.value,
                "reason": reason,
            },
        )

        if new_state in (
            RoomParticipantState.DISCONNECTED,
            RoomParticipantState.FAILED,
            RoomParticipantState.LEAVING,
        ):
            self._orphan_owned_tasks(participant_id, reason=f"owner_state:{new_state.value}")
            self.floor_queue = [
                req for req in self.floor_queue if req.participant_id != participant_id
            ]

        if was_speaking:
            self._advance_floor_if_idle()

        return participant

    def leave(
        self,
        participant_id: str,
        *,
        actor_id: str | None = None,
        force: bool = False,
    ) -> VoiceRoomParticipant:
        participant = self._require_participant(participant_id)
        caller = actor_id or participant_id
        if caller != participant_id:
            self._require_host(caller)

        active_owned = [
            t
            for t in self.tasks.values()
            if t.owner_agent_id == participant_id
            and t.status in (RoomTaskStatus.ACTIVE, RoomTaskStatus.HANDOFF_PENDING)
        ]
        if active_owned and not force:
            raise VoiceRoomError(
                f"Participant '{participant_id}' owns active tasks "
                f"({[t.task_id for t in active_owned]}); complete handoff or pass force=True to orphan."
            )

        participant.state = RoomParticipantState.LEAVING
        participant.left_seq = self.seq + 1
        was_host = participant.is_host
        participant.is_host = False

        if self.active_speaker_id == participant_id:
            self.active_speaker_id = None
            self.floor_turn_id = None

        self.floor_queue = [
            req for req in self.floor_queue if req.participant_id != participant_id
        ]

        if active_owned:
            self._orphan_owned_tasks(participant_id, reason="participant_left_forced")

        self._emit(
            "PARTICIPANT_LEFT",
            caller,
            {"participant_id": participant_id, "forced": force},
        )

        if was_host:
            for candidate in self.participants.values():
                if candidate.kind == "user" and candidate.is_present:
                    candidate.is_host = True
                    self._emit(
                        "HOST_TRANSFERRED",
                        caller,
                        {
                            "from_participant_id": participant_id,
                            "to_participant_id": candidate.participant_id,
                        },
                    )
                    break

        self._advance_floor_if_idle()
        return participant

    # ------------------------------------------------------------------
    # Floor Arbitration & Barge-In / Scoped Interruption
    # ------------------------------------------------------------------

    def request_floor(
        self,
        participant_id: str,
        *,
        priority: FloorPriority = FloorPriority.NORMAL,
        reason: str = "speak",
        task_id: str | None = None,
        summary: str = "",
    ) -> FloorRequest | str:
        participant = self._require_participant(participant_id)
        if not participant.is_present:
            raise VoiceRoomError(f"Non-present participant '{participant_id}' cannot request floor.")
        if participant.audio_muted and priority < FloorPriority.EMERGENCY:
            raise VoiceRoomError(f"Muted participant '{participant_id}' cannot acquire speaking floor.")

        # Immediate grant if floor is idle or priority preempts current speaker
        if self.active_speaker_id is None:
            return self._grant_floor_now(participant, reason=reason, task_id=task_id)

        if priority >= FloorPriority.HOST_OVERRIDE and self.active_speaker_id != participant_id:
            self.interrupt_speaker(
                actor_id=participant_id,
                reason=f"preempted_by:{priority.name}",
            )
            return self._grant_floor_now(participant, reason=reason, task_id=task_id)

        req = FloorRequest(
            request_id=f"flreq-{uuid.uuid4().hex[:10]}",
            participant_id=participant_id,
            priority=priority,
            reason=reason,
            created_seq=self.seq + 1,
            task_id=task_id,
            summary=summary,
        )
        self.floor_queue.append(req)
        self.floor_queue.sort(key=lambda r: (-int(r.priority), r.created_seq))
        self._emit("FLOOR_REQUESTED", participant_id, req.to_dict())
        return req

    def queue_result_ready(
        self,
        agent_id: str,
        *,
        task_id: str,
        summary: str,
    ) -> FloorRequest | str:
        """Queue a speaking turn for an agent whose background task finished."""
        task = self.tasks.get(task_id)
        if task is not None and task.owner_agent_id == agent_id:
            task.status = RoomTaskStatus.COMPLETED
            task.result_summary = summary
            task.updated_seq = self.seq + 1
            self._emit("TASK_COMPLETED", agent_id, task.to_dict())

        participant = self._require_participant(agent_id)
        if participant.state == RoomParticipantState.WORKING:
            participant.state = RoomParticipantState.AVAILABLE

        return self.request_floor(
            agent_id,
            priority=FloorPriority.RESULT_READY,
            reason="RESULT_READY",
            task_id=task_id,
            summary=summary,
        )

    def _grant_floor_now(
        self,
        participant: VoiceRoomParticipant,
        *,
        reason: str,
        task_id: str | None = None,
    ) -> str:
        turn_id = f"turn-{uuid.uuid4().hex[:10]}"
        self.active_speaker_id = participant.participant_id
        self.floor_turn_id = turn_id
        participant.state = RoomParticipantState.SPEAKING
        self._emit(
            "FLOOR_GRANTED",
            participant.participant_id,
            {
                "participant_id": participant.participant_id,
                "turn_id": turn_id,
                "voice_id": participant.voice_id,
                "reason": reason,
                "task_id": task_id,
            },
        )
        return turn_id

    def release_floor(
        self,
        participant_id: str,
        *,
        next_state: RoomParticipantState = RoomParticipantState.AVAILABLE,
    ) -> None:
        participant = self._require_participant(participant_id)
        if self.active_speaker_id != participant_id:
            return
        if next_state == RoomParticipantState.SPEAKING:
            raise VoiceRoomError("next_state on release_floor cannot be SPEAKING.")
        self.active_speaker_id = None
        self.floor_turn_id = None
        participant.state = next_state
        self._emit(
            "FLOOR_RELEASED",
            participant_id,
            {"participant_id": participant_id, "next_state": next_state.value},
        )
        self._advance_floor_if_idle()

    def interrupt_speaker(self, *, actor_id: str, reason: str = "barge_in") -> str | None:
        """Stop current speaker's audio output without cancelling background tasks."""
        if self.active_speaker_id is None:
            return None
        interrupted_id = self.active_speaker_id
        speaker = self.participants.get(interrupted_id)
        if speaker is not None and speaker.state == RoomParticipantState.SPEAKING:
            speaker.state = RoomParticipantState.AVAILABLE
        self.active_speaker_id = None
        self.floor_turn_id = None
        self._emit(
            "SPEAKER_INTERRUPTED",
            actor_id,
            {"interrupted_participant_id": interrupted_id, "reason": reason},
        )
        return interrupted_id

    def mute_participant_audio(
        self,
        participant_id: str,
        *,
        muted: bool,
        actor_id: str,
    ) -> VoiceRoomParticipant:
        """Mute or unmute a participant's voice output without stopping background work."""
        if actor_id != participant_id:
            self._require_host(actor_id)
        participant = self._require_participant(participant_id)
        participant.audio_muted = bool(muted)
        if muted and self.active_speaker_id == participant_id:
            self.interrupt_speaker(actor_id=actor_id, reason="audio_muted")
            self._advance_floor_if_idle()
        self._emit(
            "PARTICIPANT_AUDIO_MUTE_CHANGED",
            actor_id,
            {
                "participant_id": participant_id,
                "audio_muted": participant.audio_muted,
                "state": participant.state.value,
            },
        )
        return participant

    def _advance_floor_if_idle(self) -> None:
        if self.active_speaker_id is not None:
            return
        while self.floor_queue:
            req = self.floor_queue.pop(0)
            participant = self.participants.get(req.participant_id)
            if participant is None or not participant.is_present or participant.audio_muted:
                continue
            self._grant_floor_now(participant, reason=req.reason, task_id=req.task_id)
            return

    # ------------------------------------------------------------------
    # Task Responsibility, Scoped Cancellation & Atomic Handoff
    # ------------------------------------------------------------------

    def start_task(
        self,
        task_id: str,
        *,
        title: str,
        owner_agent_id: str,
        actor_id: str | None = None,
        background: bool = True,
    ) -> RoomTaskResponsibility:
        if task_id in self.tasks:
            raise VoiceRoomError(f"Task '{task_id}' already exists in room.")
        owner = self._require_participant(owner_agent_id)
        if not owner.is_present:
            raise VoiceRoomError(f"Task owner '{owner_agent_id}' is not present in room.")

        if background and owner.state != RoomParticipantState.SPEAKING:
            owner.state = RoomParticipantState.WORKING

        task = RoomTaskResponsibility(
            task_id=task_id,
            title=title,
            owner_agent_id=owner_agent_id,
            status=RoomTaskStatus.ACTIVE,
            created_seq=self.seq + 1,
            updated_seq=self.seq + 1,
        )
        self.tasks[task_id] = task
        self._emit("TASK_STARTED", actor_id or owner_agent_id, task.to_dict())
        return task

    def cancel_agent_work(
        self,
        agent_id: str,
        *,
        actor_id: str,
        task_id: str | None = None,
    ) -> list[RoomTaskResponsibility]:
        """Cancel one or all active tasks owned by an agent without muting their voice."""
        participant = self._require_participant(agent_id)
        cancelled: list[RoomTaskResponsibility] = []
        for task in self.tasks.values():
            if task.owner_agent_id != agent_id:
                continue
            if task_id is not None and task.task_id != task_id:
                continue
            if task.status in (RoomTaskStatus.ACTIVE, RoomTaskStatus.HANDOFF_PENDING):
                task.status = RoomTaskStatus.CANCELLED
                task.updated_seq = self.seq + 1
                cancelled.append(task)
                self._emit("TASK_CANCELLED", actor_id, task.to_dict())

        still_working = any(
            t.owner_agent_id == agent_id
            and t.status in (RoomTaskStatus.ACTIVE, RoomTaskStatus.HANDOFF_PENDING)
            for t in self.tasks.values()
        )
        if not still_working and participant.state in (
            RoomParticipantState.WORKING,
            RoomParticipantState.THINKING,
            RoomParticipantState.WAITING_TOOL,
            RoomParticipantState.HANDING_OFF,
        ):
            participant.state = RoomParticipantState.AVAILABLE

        return cancelled

    def propose_handoff(
        self,
        *,
        task_id: str,
        from_agent_id: str,
        to_agent_id: str,
        reason: str,
        ttl_seconds: float = 60.0,
    ) -> HandoffProposal:
        task = self.tasks.get(task_id)
        if task is None:
            raise VoiceRoomError(f"Unknown task_id: {task_id}")
        if task.owner_agent_id != from_agent_id:
            raise VoiceRoomError(
                f"Agent '{from_agent_id}' does not own task '{task_id}' (owner={task.owner_agent_id})."
            )
        if task.status != RoomTaskStatus.ACTIVE:
            raise VoiceRoomError(f"Task '{task_id}' is not ACTIVE (status={task.status.value}).")

        target = self._require_participant(to_agent_id)
        if not target.is_present:
            raise VoiceRoomError(f"Target agent '{to_agent_id}' is not present to accept handoff.")

        sender = self._require_participant(from_agent_id)
        sender.state = RoomParticipantState.HANDING_OFF

        handoff_id = f"hoff-{uuid.uuid4().hex[:10]}"
        proposal = HandoffProposal(
            handoff_id=handoff_id,
            task_id=task_id,
            from_agent_id=from_agent_id,
            to_agent_id=to_agent_id,
            reason=reason,
            status=HandoffStatus.PENDING,
            created_seq=self.seq + 1,
            expires_at=float(self._clock()) + max(1.0, float(ttl_seconds)),
        )
        self.handoffs[handoff_id] = proposal
        task.status = RoomTaskStatus.HANDOFF_PENDING
        task.pending_handoff_id = handoff_id
        task.updated_seq = self.seq + 1

        self._emit("HANDOFF_PROPOSED", from_agent_id, proposal.to_dict())
        return proposal

    def accept_handoff(self, handoff_id: str, *, actor_id: str) -> RoomTaskResponsibility:
        proposal = self.handoffs.get(handoff_id)
        if proposal is None:
            raise VoiceRoomError(f"Unknown handoff_id: {handoff_id}")
        if proposal.status != HandoffStatus.PENDING:
            raise VoiceRoomError(f"Handoff '{handoff_id}' is no longer PENDING.")
        if actor_id != proposal.to_agent_id:
            raise VoiceRoomError(
                f"Only target agent '{proposal.to_agent_id}' may accept handoff '{handoff_id}'."
            )
        if proposal.expires_at is not None and float(self._clock()) > proposal.expires_at:
            self.expire_handoff(handoff_id)
            raise VoiceRoomError(f"Handoff '{handoff_id}' has expired.")

        target = self._require_participant(proposal.to_agent_id)
        if not target.is_present:
            raise VoiceRoomError(f"Target agent '{proposal.to_agent_id}' is no longer present.")

        task = self.tasks[proposal.task_id]
        prev_owner = self.participants.get(proposal.from_agent_id)

        proposal.status = HandoffStatus.ACCEPTED
        proposal.resolved_seq = self.seq + 1
        task.owner_agent_id = proposal.to_agent_id
        task.status = RoomTaskStatus.ACTIVE
        task.pending_handoff_id = None
        task.updated_seq = self.seq + 1

        if target.state == RoomParticipantState.AVAILABLE:
            target.state = RoomParticipantState.WORKING
        if prev_owner is not None and prev_owner.state == RoomParticipantState.HANDING_OFF:
            prev_owner.state = RoomParticipantState.AVAILABLE

        self._emit(
            "HANDOFF_ACCEPTED",
            actor_id,
            {
                "handoff": proposal.to_dict(),
                "task": task.to_dict(),
            },
        )
        return task

    def reject_handoff(
        self,
        handoff_id: str,
        *,
        actor_id: str,
        reason: str = "declined",
    ) -> RoomTaskResponsibility:
        proposal = self.handoffs.get(handoff_id)
        if proposal is None:
            raise VoiceRoomError(f"Unknown handoff_id: {handoff_id}")
        if proposal.status != HandoffStatus.PENDING:
            raise VoiceRoomError(f"Handoff '{handoff_id}' is not PENDING.")

        task = self.tasks[proposal.task_id]
        proposal.status = HandoffStatus.REJECTED
        proposal.resolved_seq = self.seq + 1
        task.status = RoomTaskStatus.ACTIVE
        task.pending_handoff_id = None
        task.updated_seq = self.seq + 1

        prev_owner = self.participants.get(proposal.from_agent_id)
        if prev_owner is not None and prev_owner.state == RoomParticipantState.HANDING_OFF:
            prev_owner.state = RoomParticipantState.WORKING

        self._emit(
            "HANDOFF_REJECTED",
            actor_id,
            {"handoff": proposal.to_dict(), "reason": reason, "task": task.to_dict()},
        )
        return task

    def expire_handoff(self, handoff_id: str) -> RoomTaskResponsibility:
        proposal = self.handoffs.get(handoff_id)
        if proposal is None:
            raise VoiceRoomError(f"Unknown handoff_id: {handoff_id}")
        if proposal.status != HandoffStatus.PENDING:
            return self.tasks[proposal.task_id]

        task = self.tasks[proposal.task_id]
        proposal.status = HandoffStatus.EXPIRED
        proposal.resolved_seq = self.seq + 1
        task.status = RoomTaskStatus.ACTIVE
        task.pending_handoff_id = None
        task.updated_seq = self.seq + 1

        prev_owner = self.participants.get(proposal.from_agent_id)
        if prev_owner is not None and prev_owner.state == RoomParticipantState.HANDING_OFF:
            prev_owner.state = RoomParticipantState.WORKING

        self._emit(
            "HANDOFF_EXPIRED",
            proposal.from_agent_id,
            {"handoff": proposal.to_dict(), "task": task.to_dict()},
        )
        return task

    def _orphan_owned_tasks(self, owner_agent_id: str, *, reason: str) -> list[RoomTaskResponsibility]:
        orphaned: list[RoomTaskResponsibility] = []
        for task in self.tasks.values():
            if task.owner_agent_id != owner_agent_id:
                continue
            if task.status in (RoomTaskStatus.ACTIVE, RoomTaskStatus.HANDOFF_PENDING):
                if task.pending_handoff_id and task.pending_handoff_id in self.handoffs:
                    hoff = self.handoffs[task.pending_handoff_id]
                    if hoff.status == HandoffStatus.PENDING:
                        hoff.status = HandoffStatus.EXPIRED
                        hoff.resolved_seq = self.seq + 1
                task.status = RoomTaskStatus.ORPHANED
                task.owner_agent_id = None
                task.pending_handoff_id = None
                task.updated_seq = self.seq + 1
                orphaned.append(task)
                self._emit(
                    "TASK_ORPHANED",
                    owner_agent_id,
                    {"task": task.to_dict(), "previous_owner": owner_agent_id, "reason": reason},
                )
        return orphaned

    def claim_orphaned_task(
        self,
        task_id: str,
        *,
        new_owner_agent_id: str,
        actor_id: str,
    ) -> RoomTaskResponsibility:
        task = self.tasks.get(task_id)
        if task is None:
            raise VoiceRoomError(f"Unknown task_id: {task_id}")
        if task.status != RoomTaskStatus.ORPHANED:
            raise VoiceRoomError(f"Task '{task_id}' is not ORPHANED (status={task.status.value}).")
        new_owner = self._require_participant(new_owner_agent_id)
        if not new_owner.is_present:
            raise VoiceRoomError(f"New owner '{new_owner_agent_id}' is not present in room.")

        task.owner_agent_id = new_owner_agent_id
        task.status = RoomTaskStatus.ACTIVE
        task.updated_seq = self.seq + 1
        if new_owner.state == RoomParticipantState.AVAILABLE:
            new_owner.state = RoomParticipantState.WORKING
        self._emit("TASK_CLAIMED", actor_id, task.to_dict())
        return task

    # ------------------------------------------------------------------
    # Reconnect Snapshot & Event Replay
    # ------------------------------------------------------------------

    def events_since(self, after_seq: int = 0) -> list[dict[str, Any]]:
        return [
            {
                "seq": ev.seq,
                "room_id": ev.room_id,
                "conversation_id": ev.conversation_id,
                "event_type": ev.event_type,
                "actor_id": ev.actor_id,
                "payload": ev.payload,
                "timestamp": ev.timestamp,
            }
            for ev in self.events
            if ev.seq > after_seq
        ]

    def snapshot(self, *, after_seq: int | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "room_id": self.room_id,
            "conversation_id": self.conversation_id,
            "title": self.title,
            "routing_mode": self.routing_mode.value,
            "seq": self.seq,
            "active_speaker_id": self.active_speaker_id,
            "floor_turn_id": self.floor_turn_id,
            "participants": [p.to_dict() for p in self.participants.values()],
            "floor_queue": [r.to_dict() for r in self.floor_queue],
            "tasks": [t.to_dict() for t in self.tasks.values()],
            "handoffs": [h.to_dict() for h in self.handoffs.values()],
        }
        if after_seq is not None:
            payload["replay_events"] = self.events_since(after_seq)
        return payload


_ROOM_STATES: dict[str, VoiceRoomState] = {}


def get_or_create_voice_room(
    room_id: str,
    *,
    conversation_id: str = "",
    title: str = "Voice Room",
) -> VoiceRoomState:
    """Return the active VoiceRoomState instance for the given room_id (#2370)."""
    room = _ROOM_STATES.get(room_id)
    if room is None:
        room = VoiceRoomState(
            room_id=room_id,
            conversation_id=conversation_id,
            title=title,
        )
        _ROOM_STATES[room_id] = room
    return room

