"""Focused verification tests for #2379 (Synchronized multi-screen cockpit) and #2381 (Physical mount/power)."""

from __future__ import annotations

import pytest

from swarm.core.capability_fabric import (
    CapabilityFabricRouter,
    FabricCapability,
    FabricPolicyMode,
    FabricRoutingPolicy,
    WorkerLocality,
)
from swarm.core.cockpit_sync import (
    CockpitScreenSynchronizer,
    CockpitStopKind,
    CockpitSyncError,
    MountPocketSpec,
    PhysicalCockpitValidator,
    PowerBudgetSpec,
)
from swarm.core.device_agent_broker import DeviceAgentBroker, DeviceCapability, DeviceLeaseMode
from swarm.core.robot_presence import RobotMcpAdapter
from swarm.core.voice_rooms import RoomTaskStatus, VoiceRoomState


def test_multi_screen_sync_convergence_and_three_distinct_stop_actions() -> None:
    room = VoiceRoomState(room_id="room-cockpit", conversation_id="conv-cockpit")
    room.join("operator", kind="user")
    room.join("agent-1", kind="agent", voice_id="v-1")

    fabric = CapabilityFabricRouter(
        policy=FabricRoutingPolicy(
            default_mode=FabricPolicyMode.HYBRID,
            capability_overrides={FabricCapability.LLM: FabricPolicyMode.PERFORMANCE},
        )
    )
    fabric.register_worker(
        "local-stt",
        locality=WorkerLocality.LOCAL,
        capabilities=[FabricCapability.STT, FabricCapability.TTS],
    )
    fabric.register_worker(
        "cloud-llm",
        locality=WorkerLocality.CLOUD,
        capabilities=[FabricCapability.LLM],
        secret_env_ref="CLOUD_LLM_KEY",
    )

    device_broker = DeviceAgentBroker()
    device_broker.register_device(
        "tablet-1",
        transport_kind="vnc",
        allowed_capabilities=[DeviceCapability.OBSERVE, DeviceCapability.OPEN_URL],
    )
    device_broker.acquire_lease(
        device_id="tablet-1",
        agent_id="agent-1",
        mode=DeviceLeaseMode.CONTROL,
    )
    robot = RobotMcpAdapter(robot_id="rover-1", fabric=fabric)

    cockpit = CockpitScreenSynchronizer(
        room=room,
        fabric=fabric,
        device_broker=device_broker,
        robots=[robot],
    )

    # Touch target below 44px is rejected
    with pytest.raises(CockpitSyncError, match="44px minimum"):
        cockpit.attach_screen("bad-screen", form_factor="tablet", min_touch_target_px=32)

    s_desktop = cockpit.attach_screen("screen-desktop", form_factor="desktop")
    s_tablet = cockpit.attach_screen("screen-tablet", form_factor="tablet")
    s_phone = cockpit.attach_screen("screen-phone", form_factor="phone")

    assert s_desktop["routing_badge"] == "HYBRID"
    assert s_tablet["routing_badge"] == "HYBRID"
    assert s_phone["routing_badge"] == "HYBRID"

    # Start task and grant speaking floor to agent-1
    room.start_task("task-run", title="Audit", owner_agent_id="agent-1")
    room.request_floor("agent-1")

    # 1. MUTE_AUDIO mutes audio and interrupts speech without cancelling background task or e-stop
    r_mute = cockpit.dispatch_stop_action(
        client_action_id="act-mute-1",
        stop_kind=CockpitStopKind.MUTE_AUDIO,
        actor_id="operator",
        target_participant_id="agent-1",
    )
    assert r_mute["audio_muted"] is True
    assert room.tasks["task-run"].status == RoomTaskStatus.ACTIVE
    assert robot.estop_active is False

    # Duplicate client_action_id from another screen is deduplicated
    r_mute_dup = cockpit.dispatch_stop_action(
        client_action_id="act-mute-1",
        stop_kind=CockpitStopKind.MUTE_AUDIO,
        actor_id="operator",
        target_participant_id="agent-1",
    )
    assert r_mute_dup["deduplicated"] is True

    # 2. STOP_AGENT_TASK cancels the agent's task without triggering hardware e-stop
    r_cancel = cockpit.dispatch_stop_action(
        client_action_id="act-cancel-1",
        stop_kind=CockpitStopKind.STOP_AGENT_TASK,
        actor_id="operator",
        target_participant_id="agent-1",
        task_id="task-run",
    )
    assert r_cancel["tasks_cancelled"] == 1
    assert room.tasks["task-run"].status == RoomTaskStatus.CANCELLED
    assert robot.estop_active is False

    # 3. HARDWARE_ESTOP halts robots and revokes device control leases
    r_estop = cockpit.dispatch_stop_action(
        client_action_id="act-estop-1",
        stop_kind=CockpitStopKind.HARDWARE_ESTOP,
        actor_id="operator",
    )
    assert r_estop["estop_triggered"] is True
    assert r_estop["device_leases_revoked"] == 1
    assert robot.estop_active is True


def test_parametric_mount_and_power_budget_validators() -> None:
    good_pocket = MountPocketSpec(
        device_label="tablet-10in",
        width_mm=245.0,
        thickness_mm=8.5,
        clearance_mm=0.8,
        wall_thickness_mm=3.0,
        ventilation_cutout_ratio=0.35,
        has_usb_strain_relief=True,
    )
    res_pocket = PhysicalCockpitValidator.validate_mount_pocket(good_pocket)
    assert res_pocket["valid"] is True

    bad_pocket = MountPocketSpec(
        device_label="tight-pocket",
        width_mm=150.0,
        thickness_mm=8.0,
        clearance_mm=0.2,
        wall_thickness_mm=1.2,
        ventilation_cutout_ratio=0.10,
        has_usb_strain_relief=False,
    )
    res_bad = PhysicalCockpitValidator.validate_mount_pocket(bad_pocket)
    assert res_bad["valid"] is False
    assert "INSUFFICIENT_POCKET_CLEARANCE_MM" in res_bad["problems"]
    assert "WALL_THICKNESS_TOO_THIN" in res_bad["problems"]
    assert "INSUFFICIENT_VENTILATION_CUTOUT" in res_bad["problems"]
    assert "MISSING_USB_STRAIN_RELIEF" in res_bad["problems"]

    # Unpowered host port overloaded by tablet draw fails closed
    unsafe_power = PowerBudgetSpec(
        host_port_max_watts=7.5,
        auxiliary_draw_watts=12.0,
        powered_hub_used=False,
        measured_sustained_temp_c=None,
    )
    p_unsafe = PhysicalCockpitValidator.validate_power_budget(unsafe_power)
    assert p_unsafe["safe"] is False
    assert "HOST_PORT_POWER_BUDGET_EXCEEDED_USE_POWERED_HUB" in p_unsafe["problems"]
    assert "UNVERIFIED_THERMAL_MEASUREMENT" in p_unsafe["problems"]

    safe_power = PowerBudgetSpec(
        host_port_max_watts=15.0,
        auxiliary_draw_watts=12.0,
        powered_hub_used=True,
        measured_sustained_temp_c=38.5,
    )
    p_safe = PhysicalCockpitValidator.validate_power_budget(safe_power)
    assert p_safe["safe"] is True
