"""Focused verification tests for #2375: Scoped ADB/VNC/desktop MCP device broker and leases."""

from __future__ import annotations

import pytest

from swarm.core.device_agent_broker import (
    DeviceAgentBroker,
    DeviceBrokerError,
    DeviceCapability,
    DeviceLeaseMode,
)


def test_10_device_capabilities_and_lease_concurrency_rules() -> None:
    expected = {
        "OBSERVE",
        "SCREENSHOT",
        "TYPE",
        "KEY",
        "POINTER",
        "OPEN_URL",
        "CLIPBOARD",
        "NOTIFY",
        "MEDIA_CONTROL",
        "COMMAND",
    }
    assert {c.value for c in DeviceCapability} == expected

    now = [100.0]
    broker = DeviceAgentBroker(clock=lambda: now[0])
    broker.register_device(
        "tablet-vnc",
        transport_kind="vnc",
        allowed_capabilities=[
            DeviceCapability.OBSERVE,
            DeviceCapability.SCREENSHOT,
            DeviceCapability.OPEN_URL,
            DeviceCapability.POINTER,
        ],
    )

    # Two agents can hold OBSERVE leases concurrently
    broker.acquire_lease(device_id="tablet-vnc", agent_id="agent-1", mode=DeviceLeaseMode.OBSERVE)
    broker.acquire_lease(device_id="tablet-vnc", agent_id="agent-2", mode=DeviceLeaseMode.OBSERVE)

    # OBSERVE lease allows SCREENSHOT but rejects mutating POINTER action
    res = broker.execute_action(
        device_id="tablet-vnc",
        agent_id="agent-1",
        capability=DeviceCapability.SCREENSHOT,
    )
    assert res["ok"] is True

    with pytest.raises(DeviceBrokerError, match="requires a CONTROL or EXCLUSIVE lease"):
        broker.execute_action(
            device_id="tablet-vnc",
            agent_id="agent-1",
            capability=DeviceCapability.POINTER,
            payload={"x": 10, "y": 20},
        )

    # Only one agent can hold CONTROL lease at a time
    broker.acquire_lease(
        device_id="tablet-vnc",
        agent_id="agent-1",
        mode=DeviceLeaseMode.CONTROL,
        ttl_seconds=15.0,
    )
    with pytest.raises(DeviceBrokerError, match="already has an active CONTROL lease"):
        broker.acquire_lease(
            device_id="tablet-vnc",
            agent_id="agent-2",
            mode=DeviceLeaseMode.CONTROL,
        )

    # When agent-1's lease expires (or is revoked on disconnect), agent-2 can acquire CONTROL
    broker.revoke_agent_leases("agent-1", reason="disconnect")
    lease2 = broker.acquire_lease(
        device_id="tablet-vnc",
        agent_id="agent-2",
        mode=DeviceLeaseMode.CONTROL,
    )
    assert lease2.agent_id == "agent-2"


def test_command_allowlist_and_operator_confirmation_enforced() -> None:
    broker = DeviceAgentBroker()
    broker.register_device(
        "desktop-wayland",
        transport_kind="wayland_desktop",
        allowed_capabilities=[DeviceCapability.COMMAND],
        allowed_commands=["playerctl status"],
        requires_confirmation_for=[DeviceCapability.COMMAND],
    )
    broker.acquire_lease(
        device_id="desktop-wayland",
        agent_id="desktop-agent",
        mode=DeviceLeaseMode.CONTROL,
    )

    # Unconfirmed command rejected
    with pytest.raises(DeviceBrokerError, match="requires explicit operator confirmation"):
        broker.execute_action(
            device_id="desktop-wayland",
            agent_id="desktop-agent",
            capability=DeviceCapability.COMMAND,
            payload={"command": "playerctl status"},
            operator_confirmed=False,
        )

    # Non-allowlisted command rejected even with confirmation
    with pytest.raises(DeviceBrokerError, match="not in the explicit allowlist"):
        broker.execute_action(
            device_id="desktop-wayland",
            agent_id="desktop-agent",
            capability=DeviceCapability.COMMAND,
            payload={"command": "rm -rf /"},
            operator_confirmed=True,
        )

    # Allowlisted + confirmed command succeeds
    ok = broker.execute_action(
        device_id="desktop-wayland",
        agent_id="desktop-agent",
        capability=DeviceCapability.COMMAND,
        payload={"command": "playerctl status"},
        operator_confirmed=True,
    )
    assert ok["ok"] is True


def test_move_workflow_verifies_destination_before_pausing_source() -> None:
    broker = DeviceAgentBroker()
    broker.register_device(
        "phone-adb",
        transport_kind="adb",
        allowed_capabilities=[DeviceCapability.MEDIA_CONTROL, DeviceCapability.OPEN_URL],
    )
    broker.register_device(
        "desktop-main",
        transport_kind="wayland_desktop",
        allowed_capabilities=[DeviceCapability.OPEN_URL, DeviceCapability.MEDIA_CONTROL],
    )
    broker.acquire_lease(device_id="phone-adb", agent_id="coord", mode=DeviceLeaseMode.CONTROL)
    broker.acquire_lease(device_id="desktop-main", agent_id="coord", mode=DeviceLeaseMode.CONTROL)

    # If target verification fails, source media is NOT paused
    aborted = broker.execute_move_workflow(
        agent_id="coord",
        source_device_id="phone-adb",
        target_device_id="desktop-main",
        resource_uri="https://example.org/doc",
        target_open_succeeded=False,
        pause_source=True,
    )
    assert aborted.target_opened is True
    assert aborted.target_verified is False
    assert aborted.source_paused is False
    assert aborted.aborted_reason == "target_verification_failed"

    # When target verification succeeds, source media is paused cleanly
    completed = broker.execute_move_workflow(
        agent_id="coord",
        source_device_id="phone-adb",
        target_device_id="desktop-main",
        resource_uri="https://example.org/doc",
        target_open_succeeded=True,
        pause_source=True,
    )
    assert completed.target_verified is True
    assert completed.source_paused is True
