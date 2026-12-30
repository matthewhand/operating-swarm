"""Focused verification tests for #2370: Persistent multi-agent voice room, floor, and task handoff."""

from __future__ import annotations

import pytest

from swarm.core.voice_rooms import (
    FloorPriority,
    FloorRequest,
    HandoffStatus,
    RoomParticipantState,
    RoomTaskStatus,
    VoiceRoomError,
    VoiceRoomState,
)


def test_12_explicit_participant_lifecycle_states_present() -> None:
    expected = {
        "AVAILABLE",
        "LISTENING",
        "SPEAKING",
        "THINKING",
        "WORKING",
        "WAITING_TOOL",
        "WAITING_USER",
        "PAUSED",
        "HANDING_OFF",
        "DISCONNECTED",
        "FAILED",
        "LEAVING",
    }
    assert {s.value for s in RoomParticipantState} == expected


def test_host_governance_and_distinct_agent_voices() -> None:
    room = VoiceRoomState(room_id="room-1", conversation_id="conv-1")
    user_a = room.join("operator-1", kind="user")
    user_b = room.join("operator-2", kind="user")
    agent_a = room.join("architect", kind="agent", voice_id="voice-breeze-1")
    agent_b = room.join("builder", kind="agent", voice_id="voice-kokoro-2")

    assert user_a.is_host is True
    assert user_b.is_host is False
    assert agent_a.voice_id == "voice-breeze-1"
    assert agent_b.voice_id == "voice-kokoro-2"

    # Non-host cannot transfer host or mute another participant
    with pytest.raises(VoiceRoomError, match="host authority"):
        room.transfer_host(actor_id="operator-2", new_host_id="operator-2")
    with pytest.raises(VoiceRoomError, match="host authority"):
        room.mute_participant_audio("architect", muted=True, actor_id="operator-2")

    # Host can transfer host authority
    room.transfer_host(actor_id="operator-1", new_host_id="operator-2")
    assert user_a.is_host is False
    assert user_b.is_host is True


def test_floor_arbitration_background_work_and_result_ready_queue() -> None:
    room = VoiceRoomState(room_id="room-1", conversation_id="conv-1")
    room.join("operator", kind="user")
    room.join("agent-long", kind="agent", voice_id="v-long")
    room.join("agent-chat", kind="agent", voice_id="v-chat")

    # agent-long starts background work; floor remains free for agent-chat
    task = room.start_task("task-compile", title="Run analysis", owner_agent_id="agent-long")
    assert task.status == RoomTaskStatus.ACTIVE
    assert room.participants["agent-long"].state == RoomParticipantState.WORKING
    assert room.active_speaker_id is None

    # User speaks with agent-chat while agent-long works
    turn_id = room.request_floor("agent-chat", priority=FloorPriority.DIRECT_ADDRESS)
    assert isinstance(turn_id, str)
    assert room.active_speaker_id == "agent-chat"
    assert room.participants["agent-chat"].state == RoomParticipantState.SPEAKING

    # agent-long finishes its task while agent-chat is still speaking -> queued as RESULT_READY
    queued = room.queue_result_ready(
        "agent-long",
        task_id="task-compile",
        summary="Analysis finished with 0 warnings.",
    )
    assert isinstance(queued, FloorRequest)
    assert queued.priority == FloorPriority.RESULT_READY
    assert room.active_speaker_id == "agent-chat"
    assert room.tasks["task-compile"].status == RoomTaskStatus.COMPLETED

    # When agent-chat releases the floor, agent-long automatically gets the floor
    room.release_floor("agent-chat")
    assert room.active_speaker_id == "agent-long"
    assert room.participants["agent-long"].state == RoomParticipantState.SPEAKING


def test_scoped_interruption_mute_audio_vs_cancel_work() -> None:
    room = VoiceRoomState(room_id="room-1", conversation_id="conv-1")
    room.join("operator", kind="user")
    room.join("worker-agent", kind="agent", voice_id="v-worker")

    room.start_task("task-1", title="Long index build", owner_agent_id="worker-agent")
    room.request_floor("worker-agent")
    assert room.active_speaker_id == "worker-agent"

    # Muting audio interrupts speaking floor but keeps background task ACTIVE
    room.mute_participant_audio("worker-agent", muted=True, actor_id="operator")
    assert room.active_speaker_id is None
    assert room.participants["worker-agent"].audio_muted is True
    assert room.tasks["task-1"].status == RoomTaskStatus.ACTIVE

    # Unmuting and cancelling work cancels the task without muting audio
    room.mute_participant_audio("worker-agent", muted=False, actor_id="operator")
    cancelled = room.cancel_agent_work("worker-agent", actor_id="operator", task_id="task-1")
    assert len(cancelled) == 1
    assert room.tasks["task-1"].status == RoomTaskStatus.CANCELLED
    assert room.participants["worker-agent"].audio_muted is False
    assert room.participants["worker-agent"].state == RoomParticipantState.AVAILABLE


def test_atomic_handoff_accept_reject_expire_and_orphan_recovery() -> None:
    now = [1000.0]
    room = VoiceRoomState(room_id="room-1", conversation_id="conv-1", _clock=lambda: now[0])
    room.join("operator", kind="user")
    room.join("agent-a", kind="agent")
    room.join("agent-b", kind="agent")
    room.join("agent-c", kind="agent")

    room.start_task("task-alpha", title="Audit schema", owner_agent_id="agent-a")

    # Cannot leave while owning an active task unless force=True or handed off
    with pytest.raises(VoiceRoomError, match="owns active tasks"):
        room.leave("agent-a")

    # Propose handoff to agent-b, then reject -> ownership stays with agent-a
    h1 = room.propose_handoff(
        task_id="task-alpha",
        from_agent_id="agent-a",
        to_agent_id="agent-b",
        reason="Need DB specialist",
    )
    assert room.tasks["task-alpha"].status == RoomTaskStatus.HANDOFF_PENDING
    room.reject_handoff(h1.handoff_id, actor_id="agent-b", reason="Busy")
    assert room.tasks["task-alpha"].owner_agent_id == "agent-a"
    assert room.tasks["task-alpha"].status == RoomTaskStatus.ACTIVE

    # Propose handoff to agent-b, accept -> ownership transfers atomically to agent-b
    h2 = room.propose_handoff(
        task_id="task-alpha",
        from_agent_id="agent-a",
        to_agent_id="agent-b",
        reason="Retry transfer",
    )
    room.accept_handoff(h2.handoff_id, actor_id="agent-b")
    assert h2.status == HandoffStatus.ACCEPTED
    assert room.tasks["task-alpha"].owner_agent_id == "agent-b"
    assert room.tasks["task-alpha"].status == RoomTaskStatus.ACTIVE

    # Now agent-a can leave cleanly
    room.leave("agent-a")
    assert room.participants["agent-a"].is_present is False

    # If agent-b disconnects unexpectedly, task-alpha becomes ORPHANED and can be claimed by agent-c
    room.set_participant_state("agent-b", RoomParticipantState.DISCONNECTED, reason="socket_lost")
    assert room.tasks["task-alpha"].status == RoomTaskStatus.ORPHANED
    assert room.tasks["task-alpha"].owner_agent_id is None

    claimed = room.claim_orphaned_task(
        "task-alpha",
        new_owner_agent_id="agent-c",
        actor_id="operator",
    )
    assert claimed.owner_agent_id == "agent-c"
    assert claimed.status == RoomTaskStatus.ACTIVE


def test_reconnect_snapshot_and_delta_event_replay() -> None:
    room = VoiceRoomState(room_id="room-1", conversation_id="conv-1")
    room.join("operator", kind="user")
    checkpoint_seq = room.seq
    room.join("agent-a", kind="agent", voice_id="voice-1")
    room.start_task("t-1", title="Check logs", owner_agent_id="agent-a")

    snap = room.snapshot(after_seq=checkpoint_seq)
    assert snap["seq"] > checkpoint_seq
    replay_types = [ev["event_type"] for ev in snap["replay_events"]]
    assert replay_types == ["PARTICIPANT_JOINED", "TASK_STARTED"]
