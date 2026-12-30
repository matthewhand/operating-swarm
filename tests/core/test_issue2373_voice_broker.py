"""Focused verification tests for #2373: Realtime Swarm voice broker, STT/TTS, floor, and barge-in."""

from __future__ import annotations

import pytest

from swarm.core.capability_fabric import (
    CapabilityFabricRouter,
    FabricCapability,
    WorkerLocality,
)
from swarm.core.voice_broker import RealtimeVoiceBroker, VoiceBrokerError
from swarm.core.voice_rooms import RoomParticipantState, VoiceRoomState


def _make_broker() -> RealtimeVoiceBroker:
    room = VoiceRoomState(room_id="room-voice", conversation_id="conv-voice")
    room.join("operator", kind="user")
    room.join("agent-alpha", kind="agent", voice_id="voice-alpha")
    room.join("agent-beta", kind="agent", voice_id="voice-beta")

    fabric = CapabilityFabricRouter()
    fabric.register_worker(
        "local-stt",
        locality=WorkerLocality.LOCAL,
        capabilities=[FabricCapability.STT],
    )
    fabric.register_worker(
        "local-tts",
        locality=WorkerLocality.LOCAL,
        capabilities=[FabricCapability.TTS],
        voice_ids=("voice-alpha", "voice-beta"),
    )
    return RealtimeVoiceBroker(room=room, fabric=fabric)


def test_utterance_to_stt_to_agent_tts_and_barge_in_cancels_tts_stream() -> None:
    broker = _make_broker()

    # User speaks to agent-alpha
    utt1 = broker.begin_user_utterance(speaker_id="operator", target_agent_id="agent-alpha")
    assert utt1.stt_worker_id == "local-stt"
    tr1 = broker.finalize_user_utterance(utt1.utterance_id, transcript_text="Check the build logs.")
    assert tr1.role == "user"
    assert tr1.target_agent_id == "agent-alpha"

    # agent-alpha begins speaking via TTS with its bound voice_id (#116)
    stream1 = broker.synthesize_agent_turn(agent_id="agent-alpha", text="Checking the logs now.")
    assert stream1.voice_id == "voice-alpha"
    assert stream1.turn_id is not None
    assert broker.room.active_speaker_id == "agent-alpha"

    # User barges in while agent-alpha is still speaking -> active TTS stream is cancelled
    utt2 = broker.begin_user_utterance(speaker_id="operator", target_agent_id="agent-beta")
    assert utt2.barge_in_interrupted_speaker == "agent-alpha"
    assert stream1.cancelled is True
    assert stream1.cancel_reason == "user_barge_in"
    assert broker.room.active_speaker_id is None


def test_background_result_ready_queues_behind_active_speaker_and_promotes_on_release() -> None:
    broker = _make_broker()
    broker.room.start_task("task-bg", title="Deep audit", owner_agent_id="agent-beta")

    # agent-alpha holds the floor speaking
    stream_alpha = broker.synthesize_agent_turn(
        agent_id="agent-alpha",
        text="Here is the quick summary.",
    )
    assert stream_alpha.turn_id is not None
    assert broker.room.active_speaker_id == "agent-alpha"

    # agent-beta finishes background task and requests to speak -> queued, does NOT interrupt alpha
    stream_beta = broker.synthesize_agent_turn(
        agent_id="agent-beta",
        text="Deep audit completed with zero critical findings.",
        task_id="task-bg",
        is_background_result=True,
    )
    assert stream_beta.turn_id is None
    assert stream_beta.queued_request_id is not None
    assert broker.room.active_speaker_id == "agent-alpha"

    # When alpha's TTS stream completes, beta is automatically granted the floor and promoted
    broker.complete_tts_stream(stream_alpha.stream_id)
    assert broker.room.active_speaker_id == "agent-beta"
    assert stream_beta.turn_id is not None
    assert broker.room.participants["agent-beta"].state == RoomParticipantState.SPEAKING


def test_raw_audio_retention_disabled_by_default() -> None:
    room = VoiceRoomState(room_id="r", conversation_id="c")
    fabric = CapabilityFabricRouter()
    with pytest.raises(VoiceBrokerError, match="Raw audio retention is disabled"):
        RealtimeVoiceBroker(room=room, fabric=fabric, retain_raw_audio=True)
