"""Focused verification tests for #2376 (Robot MCP), #2377 (Reachy Subconscious), and #2378 (Embodied presence)."""

from __future__ import annotations

import pytest

from swarm.core.capability_fabric import (
    CapabilityFabricRouter,
    FabricCapability,
    WorkerLocality,
)
from swarm.core.robot_presence import (
    ALLOWED_ROBOT_MCP_TOOLS,
    AffectSourcePriority,
    EmbodiedPresenceRegistry,
    ReachySubconsciousBridge,
    RobotMcpAdapter,
    RobotSafetyError,
)


def test_robot_mcp_adapter_allowlist_motion_bounds_lease_estop_and_direct_vision() -> None:
    expected_tools = {
        "capture_frame",
        "observe_state",
        "head_gaze",
        "pan_tilt",
        "arm_primitive",
        "drive_bounded",
        "cancel_motion",
        "stop_motion",
    }
    assert ALLOWED_ROBOT_MCP_TOOLS == expected_tools

    fabric = CapabilityFabricRouter()
    fabric.register_worker(
        "local-vision",
        locality=WorkerLocality.LOCAL,
        capabilities=[FabricCapability.VISION],
    )
    adapter = RobotMcpAdapter(robot_id="rover-1", fabric=fabric)

    # Uncurated tool / raw ROS 2 pub is rejected
    with pytest.raises(RobotSafetyError, match="not in the curated robot MCP allowlist"):
        adapter.invoke_tool(tool_name="ros2_topic_pub_raw", agent_id="nav-agent")

    # Direct camera capture routes to vision worker without Home Assistant
    frame = adapter.invoke_tool(tool_name="capture_frame", agent_id="nav-agent")
    assert frame["ok"] is True
    assert frame["home_assistant_used"] is False
    assert frame["vision_worker_id"] == "local-vision"

    # Motion without lease fails closed
    with pytest.raises(RobotSafetyError, match="does not hold an active control lease"):
        adapter.invoke_tool(
            tool_name="drive_bounded",
            agent_id="nav-agent",
            params={"linear_mps": 0.2, "angular_rps": 0.1, "duration_s": 1.0},
        )

    adapter.grant_control_lease("nav-agent", ttl_seconds=10.0)

    # Out-of-bounds velocity rejected
    with pytest.raises(RobotSafetyError, match="exceeds max_linear_mps"):
        adapter.invoke_tool(
            tool_name="drive_bounded",
            agent_id="nav-agent",
            params={"linear_mps": 2.5, "angular_rps": 0.0, "duration_s": 1.0},
        )

    # Bounded motion succeeds
    ok = adapter.invoke_tool(
        tool_name="drive_bounded",
        agent_id="nav-agent",
        params={"linear_mps": 0.2, "angular_rps": 0.1, "duration_s": 1.5},
    )
    assert ok["ok"] is True
    assert adapter.motion_active is True

    # Hardware e-stop revokes lease and blocks further motion
    adapter.trigger_estop(actor_id="operator")
    assert adapter.estop_active is True
    assert adapter.motion_active is False
    with pytest.raises(RobotSafetyError, match="hardware e-stop is active"):
        adapter.invoke_tool(
            tool_name="pan_tilt",
            agent_id="nav-agent",
            params={"pan_deg": 10.0, "tilt_deg": 5.0},
        )


def test_reachy_subconscious_bridge_precedence_and_ttl_fallback() -> None:
    now = [100.0]
    bridge = ReachySubconsciousBridge(clock=lambda: now[0])

    # Rejects raw servo frame arrays
    with pytest.raises(RobotSafetyError, match="raw servo keyframe arrays"):
        bridge.set_affect(emotion="happy", raw_servo_frames=[[0.1, 0.2]])

    # LLM sets thinking affect
    s1 = bridge.set_affect(
        emotion="thinking",
        attention_target="operator",
        engagement_level=0.8,
        source_priority=AffectSourcePriority.SWARM_LLM,
        ttl_seconds=10.0,
    )
    assert s1.emotion == "thinking"

    # Local reflex overrides LLM affect
    s2 = bridge.set_affect(
        emotion="alert_safe",
        attention_target="obstacle",
        engagement_level=1.0,
        source_priority=AffectSourcePriority.LOCAL_REFLEX,
        ttl_seconds=5.0,
    )
    assert s2.emotion == "alert_safe"

    # Lower-priority LLM cannot preempt active LOCAL_REFLEX
    with pytest.raises(RobotSafetyError, match="cannot preempt active higher-priority state"):
        bridge.set_affect(
            emotion="happy",
            source_priority=AffectSourcePriority.SWARM_LLM,
        )

    # After LOCAL_REFLEX TTL expires, bridge falls back to neutral IDLE_DEFAULT
    now[0] = 120.0
    fallback = bridge.current_state()
    assert fallback.emotion == "neutral"
    assert fallback.source_priority == AffectSourcePriority.IDLE_DEFAULT


def test_embodied_presence_endpoints_echo_guard_and_reflex_spare_compute_preemption() -> None:
    now = [500.0]
    fabric = CapabilityFabricRouter(clock=lambda: now[0])
    fabric.register_worker(
        "reachy-pi-compute",
        locality=WorkerLocality.LAN,
        capabilities=[FabricCapability.SYSTEM1],
        spare_compute_only=True,
    )

    registry = EmbodiedPresenceRegistry(fabric=fabric, reflex_preempt_threshold=0.5, clock=lambda: now[0])
    registry.register_endpoint(
        "reachy-mini",
        zone_id="desk",
        spare_compute_worker_id="reachy-pi-compute",
    )

    # Route TTS to robot speaker -> active_tts_playing becomes True
    tts = registry.route_tts_to_endpoint(
        endpoint_id="reachy-mini",
        agent_id="architect",
        voice_id="v-arch",
        text="Hello from the desk robot.",
    )
    assert tts["ok"] is True

    # Unverified mic utterance during active TTS playback is suppressed (echo guard)
    echo = registry.ingest_endpoint_utterance(
        endpoint_id="reachy-mini",
        transcript_text="Hello from the desk robot.",
        barge_in_verified=False,
    )
    assert echo is None

    # Verified human barge-in succeeds and clears active_tts_playing
    barge = registry.ingest_endpoint_utterance(
        endpoint_id="reachy-mini",
        transcript_text="Stop and check the sensor.",
        barge_in_verified=True,
    )
    assert barge is not None
    assert barge["source_endpoint_id"] == "reachy-mini"

    # When local reflex load rises >= 0.5, spare compute worker is preempted in fabric
    registry.update_reflex_telemetry("reachy-mini", reflex_load=0.75)
    verdict = fabric.resolve(FabricCapability.SYSTEM1)
    assert verdict.ok is False
    assert verdict.rejected_reasons["reachy-pi-compute"] == "spare_compute_preempted_by_local_reflex"
