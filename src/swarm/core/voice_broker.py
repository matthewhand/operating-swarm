"""Realtime Swarm room voice broker: STT/TTS routing, floor arbitration, and barge-in (#2373).

Connects :class:`~swarm.core.voice_rooms.VoiceRoomState` (#2370) and
:class:`~swarm.core.capability_fabric.CapabilityFabricRouter` (#2371) to manage
live utterance capture, per-agent TTS synthesis (#116 voice bindings),
barge-in cancellation, and background ``RESULT_READY`` speech queuing without
retaining raw audio buffers by default (#1322 / #2235).
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import Any

from swarm.core.capability_fabric import (
    CapabilityFabricRouter,
    FabricCapability,
    FabricRouteVerdict,
)
from swarm.core.voice_rooms import (
    FloorPriority,
    FloorRequest,
    RoomParticipantState,
    VoiceRoomError,
    VoiceRoomState,
)


class VoiceBrokerError(ValueError):
    """Raised when STT/TTS routing or voice session invariants fail."""


@dataclass
class UtteranceSession:
    """In-flight user or endpoint speech-to-text utterance."""

    utterance_id: str
    room_id: str
    speaker_id: str
    source_endpoint_id: str
    stt_worker_id: str
    target_agent_id: str | None = None
    partial_text: str = ""
    final_text: str | None = None
    barge_in_interrupted_speaker: str | None = None
    completed: bool = False


@dataclass
class ActiveTtsStream:
    """Active or queued agent text-to-speech synthesis stream."""

    stream_id: str
    room_id: str
    agent_id: str
    voice_id: str
    tts_worker_id: str
    text: str
    turn_id: str | None = None
    queued_request_id: str | None = None
    cancelled: bool = False
    cancel_reason: str | None = None
    completed: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "stream_id": self.stream_id,
            "room_id": self.room_id,
            "agent_id": self.agent_id,
            "voice_id": self.voice_id,
            "tts_worker_id": self.tts_worker_id,
            "text": self.text,
            "turn_id": self.turn_id,
            "queued_request_id": self.queued_request_id,
            "cancelled": self.cancelled,
            "cancel_reason": self.cancel_reason,
            "completed": self.completed,
        }


@dataclass
class CanonicalTranscriptEntry:
    """Readable transcript entry committed without persisting raw PCM audio (#2235)."""

    entry_id: str
    room_id: str
    conversation_id: str
    role: str  # "user" | "assistant"
    speaker_id: str
    target_agent_id: str | None
    content: str
    voice_id: str | None = None


class RealtimeVoiceBroker:
    """Coordinates room audio sessions, STT/TTS worker selection, and barge-in."""

    def __init__(
        self,
        *,
        room: VoiceRoomState,
        fabric: CapabilityFabricRouter,
        retain_raw_audio: bool = False,
    ) -> None:
        if retain_raw_audio:
            raise VoiceBrokerError(
                "Raw audio retention is disabled by default; canonical text transcripts only."
            )
        self.room = room
        self.fabric = fabric
        self.utterances: dict[str, UtteranceSession] = {}
        self.tts_streams: dict[str, ActiveTtsStream] = {}
        self.transcript_ledger: list[CanonicalTranscriptEntry] = []

    def begin_user_utterance(
        self,
        *,
        speaker_id: str,
        source_endpoint_id: str = "default-mic",
        target_agent_id: str | None = None,
    ) -> UtteranceSession:
        """Start VAD/push-to-talk capture, barging in on active agent TTS if speaking."""
        participant = self.room.participants.get(speaker_id)
        if participant is None or not participant.is_present:
            raise VoiceBrokerError(f"Speaker '{speaker_id}' is not present in room.")

        stt_verdict: FabricRouteVerdict = self.fabric.resolve(FabricCapability.STT)
        if not stt_verdict.ok or stt_verdict.selected_worker_id is None:
            raise VoiceBrokerError(
                f"No eligible STT worker available under {stt_verdict.effective_mode.value} policy: "
                f"{stt_verdict.rejected_reasons}"
            )

        interrupted: str | None = None
        if (
            self.room.active_speaker_id is not None
            and self.room.active_speaker_id != speaker_id
        ):
            interrupted = self.room.interrupt_speaker(
                actor_id=speaker_id,
                reason="user_barge_in",
            )
            if interrupted:
                self._cancel_active_tts_for_agent(interrupted, reason="user_barge_in")

        participant.state = RoomParticipantState.LISTENING
        utterance = UtteranceSession(
            utterance_id=f"utt-{uuid.uuid4().hex[:10]}",
            room_id=self.room.room_id,
            speaker_id=speaker_id,
            source_endpoint_id=source_endpoint_id,
            stt_worker_id=stt_verdict.selected_worker_id,
            target_agent_id=target_agent_id,
            barge_in_interrupted_speaker=interrupted,
        )
        self.utterances[utterance.utterance_id] = utterance
        return utterance

    def finalize_user_utterance(
        self,
        utterance_id: str,
        *,
        transcript_text: str,
        fallback_agent_id: str | None = None,
    ) -> CanonicalTranscriptEntry:
        """Commit final STT transcript and route turn to target or available agent."""
        utterance = self.utterances.get(utterance_id)
        if utterance is None:
            raise VoiceBrokerError(f"Unknown utterance_id: {utterance_id}")
        if utterance.completed:
            raise VoiceBrokerError(f"Utterance '{utterance_id}' is already finalized.")
        clean_text = transcript_text.strip()
        if not clean_text:
            raise VoiceBrokerError("Cannot finalize empty transcript_text.")

        utterance.final_text = clean_text
        utterance.completed = True

        speaker = self.room.participants.get(utterance.speaker_id)
        if speaker is not None and speaker.state == RoomParticipantState.LISTENING:
            speaker.state = RoomParticipantState.AVAILABLE

        recipient = utterance.target_agent_id or fallback_agent_id
        if recipient is None:
            # Choose first present, non-working agent if available, else any present agent
            for candidate in self.room.participants.values():
                if candidate.kind == "agent" and candidate.is_present:
                    if candidate.state == RoomParticipantState.AVAILABLE:
                        recipient = candidate.participant_id
                        break
                    if recipient is None:
                        recipient = candidate.participant_id

        entry = CanonicalTranscriptEntry(
            entry_id=f"tr-{uuid.uuid4().hex[:10]}",
            room_id=self.room.room_id,
            conversation_id=self.room.conversation_id,
            role="user",
            speaker_id=utterance.speaker_id,
            target_agent_id=recipient,
            content=clean_text,
        )
        self.transcript_ledger.append(entry)
        return entry

    def synthesize_agent_turn(
        self,
        *,
        agent_id: str,
        text: str,
        task_id: str | None = None,
        is_background_result: bool = False,
    ) -> ActiveTtsStream:
        """Synthesize agent speech using per-agent voice binding (#116) and floor arbitration."""
        agent = self.room.participants.get(agent_id)
        if agent is None or not agent.is_present:
            raise VoiceBrokerError(f"Agent '{agent_id}' is not present in room.")
        if agent.audio_muted:
            raise VoiceBrokerError(f"Agent '{agent_id}' is audio-muted and cannot synthesize speech.")

        clean_text = text.strip()
        if not clean_text:
            raise VoiceBrokerError("Cannot synthesize empty text.")

        voice_id = agent.voice_id or f"default-{agent_id}"
        tts_verdict = self.fabric.resolve(
            FabricCapability.TTS,
            agent_id=agent_id,
            required_voice_id=agent.voice_id,
        )
        if not tts_verdict.ok or tts_verdict.selected_worker_id is None:
            raise VoiceBrokerError(
                f"No eligible TTS worker available under {tts_verdict.effective_mode.value} policy: "
                f"{tts_verdict.rejected_reasons}"
            )

        if is_background_result and task_id is not None:
            grant = self.room.queue_result_ready(
                agent_id,
                task_id=task_id,
                summary=clean_text,
            )
        else:
            grant = self.room.request_floor(
                agent_id,
                priority=FloorPriority.NORMAL,
                reason="agent_reply",
                task_id=task_id,
                summary=clean_text,
            )

        stream = ActiveTtsStream(
            stream_id=f"tts-{uuid.uuid4().hex[:10]}",
            room_id=self.room.room_id,
            agent_id=agent_id,
            voice_id=voice_id,
            tts_worker_id=tts_verdict.selected_worker_id,
            text=clean_text,
            turn_id=grant if isinstance(grant, str) else None,
            queued_request_id=grant.request_id if isinstance(grant, FloorRequest) else None,
        )
        self.tts_streams[stream.stream_id] = stream

        if stream.turn_id is not None:
            self._commit_assistant_transcript(agent_id=agent_id, content=clean_text, voice_id=voice_id)

        return stream

    def complete_tts_stream(self, stream_id: str) -> ActiveTtsStream:
        """Finish an active TTS stream, release the floor, and activate any queued RESULT_READY stream."""
        stream = self.tts_streams.get(stream_id)
        if stream is None:
            raise VoiceBrokerError(f"Unknown stream_id: {stream_id}")
        if stream.cancelled:
            return stream

        stream.completed = True
        self.room.release_floor(stream.agent_id)

        # If advancing the floor granted speaking to a queued stream, promote it now
        if self.room.active_speaker_id is not None:
            for candidate in self.tts_streams.values():
                if (
                    not candidate.completed
                    and not candidate.cancelled
                    and candidate.turn_id is None
                    and candidate.agent_id == self.room.active_speaker_id
                ):
                    candidate.turn_id = self.room.floor_turn_id
                    candidate.queued_request_id = None
                    self._commit_assistant_transcript(
                        agent_id=candidate.agent_id,
                        content=candidate.text,
                        voice_id=candidate.voice_id,
                    )
                    break

        return stream

    def _cancel_active_tts_for_agent(self, agent_id: str, *, reason: str) -> None:
        for stream in self.tts_streams.values():
            if stream.agent_id == agent_id and not stream.completed and not stream.cancelled:
                stream.cancelled = True
                stream.cancel_reason = reason

    def _commit_assistant_transcript(
        self,
        *,
        agent_id: str,
        content: str,
        voice_id: str,
    ) -> CanonicalTranscriptEntry:
        entry = CanonicalTranscriptEntry(
            entry_id=f"tr-{uuid.uuid4().hex[:10]}",
            room_id=self.room.room_id,
            conversation_id=self.room.conversation_id,
            role="assistant",
            speaker_id=agent_id,
            target_agent_id=None,
            content=content,
            voice_id=voice_id,
        )
        self.transcript_ledger.append(entry)
        return entry
