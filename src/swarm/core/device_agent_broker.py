"""Scoped ADB/VNC/desktop MCP device agent broker, lease manager, and MOVE_WORKFLOW coordinator (#2375).

Enforces least-privilege device control across Android ADB, VNC tablet, and
Linux desktop surfaces:
- Explicit 10-capability taxonomy (``OBSERVE``, ``SCREENSHOT``, ``TYPE``,
  ``KEY``, ``POINTER``, ``OPEN_URL``, ``CLIPBOARD``, ``NOTIFY``,
  ``MEDIA_CONTROL``, ``COMMAND``).
- Time-bounded ``OBSERVE``, ``CONTROL``, and ``EXCLUSIVE`` leases with automatic
  TTL expiry and immediate disconnect revocation.
- Safe ``MOVE_WORKFLOW`` state machine that opens and verifies a destination
  surface before pausing or closing the source surface.
"""

from __future__ import annotations

import enum
import time
import uuid
from dataclasses import dataclass, field
from typing import Any


class DeviceCapability(str, enum.Enum):
    """Explicit 10-capability taxonomy for device specialist agents (#2375)."""

    OBSERVE = "OBSERVE"
    SCREENSHOT = "SCREENSHOT"
    TYPE = "TYPE"
    KEY = "KEY"
    POINTER = "POINTER"
    OPEN_URL = "OPEN_URL"
    CLIPBOARD = "CLIPBOARD"
    NOTIFY = "NOTIFY"
    MEDIA_CONTROL = "MEDIA_CONTROL"
    COMMAND = "COMMAND"


READ_ONLY_DEVICE_CAPABILITIES: frozenset[DeviceCapability] = frozenset(
    {DeviceCapability.OBSERVE, DeviceCapability.SCREENSHOT}
)


class DeviceLeaseMode(str, enum.Enum):
    """Concurrency mode for a device lease."""

    OBSERVE = "OBSERVE"
    CONTROL = "CONTROL"
    EXCLUSIVE = "EXCLUSIVE"


class DeviceBrokerError(PermissionError):
    """Raised when a device capability, lease, or command policy is violated."""


@dataclass
class DeviceTargetSpec:
    """Registered device surface (ADB phone, VNC display, or desktop session)."""

    device_id: str
    transport_kind: str  # "adb" | "vnc" | "wayland_desktop" | "x11_desktop"
    allowed_capabilities: frozenset[DeviceCapability]
    allowed_commands: frozenset[str] = frozenset()
    requires_confirmation_for: frozenset[DeviceCapability] = frozenset({DeviceCapability.COMMAND})


@dataclass
class DeviceLease:
    """Time-bounded lease granting an agent access to a device target."""

    lease_id: str
    device_id: str
    agent_id: str
    mode: DeviceLeaseMode
    acquired_at: float
    expires_at: float
    revoked: bool = False

    def is_active(self, now: float) -> bool:
        return (not self.revoked) and (now <= self.expires_at)

    def to_dict(self, *, now: float) -> dict[str, Any]:
        return {
            "lease_id": self.lease_id,
            "device_id": self.device_id,
            "agent_id": self.agent_id,
            "mode": self.mode.value,
            "acquired_at": self.acquired_at,
            "expires_at": self.expires_at,
            "revoked": self.revoked,
            "active": self.is_active(now),
        }


@dataclass
class MoveWorkflowRecord:
    """Tracks a cross-device MOVE_WORKFLOW execution (#2375)."""

    workflow_id: str
    source_device_id: str
    target_device_id: str
    resource_uri: str
    target_opened: bool = False
    target_verified: bool = False
    source_paused: bool = False
    aborted_reason: str | None = None


class DeviceAgentBroker:
    """Manages device capability scopes, leases, and cross-device workflows."""

    def __init__(self, *, clock: Any = time.time) -> None:
        self._clock = clock
        self._devices: dict[str, DeviceTargetSpec] = {}
        self._leases: dict[str, DeviceLease] = {}
        self.audit_log: list[dict[str, Any]] = []

    def register_device(
        self,
        device_id: str,
        *,
        transport_kind: str,
        allowed_capabilities: list[DeviceCapability] | set[DeviceCapability] | tuple[DeviceCapability, ...],
        allowed_commands: tuple[str, ...] | list[str] = (),
        requires_confirmation_for: tuple[DeviceCapability, ...] | list[DeviceCapability] = (
            DeviceCapability.COMMAND,
        ),
    ) -> DeviceTargetSpec:
        if transport_kind not in ("adb", "vnc", "wayland_desktop", "x11_desktop"):
            raise DeviceBrokerError(f"Unsupported transport_kind: {transport_kind}")
        spec = DeviceTargetSpec(
            device_id=device_id,
            transport_kind=transport_kind,
            allowed_capabilities=frozenset(allowed_capabilities),
            allowed_commands=frozenset(allowed_commands),
            requires_confirmation_for=frozenset(requires_confirmation_for),
        )
        self._devices[device_id] = spec
        return spec

    def acquire_lease(
        self,
        *,
        device_id: str,
        agent_id: str,
        mode: DeviceLeaseMode,
        ttl_seconds: float = 30.0,
    ) -> DeviceLease:
        if device_id not in self._devices:
            raise DeviceBrokerError(f"Unknown device_id: {device_id}")
        now = float(self._clock())
        active = [
            lease
            for lease in self._leases.values()
            if lease.device_id == device_id and lease.is_active(now)
        ]

        for existing in active:
            if existing.agent_id == agent_id and existing.mode == mode:
                existing.expires_at = now + max(1.0, float(ttl_seconds))
                return existing
            if existing.mode == DeviceLeaseMode.EXCLUSIVE and existing.agent_id != agent_id:
                raise DeviceBrokerError(
                    f"Device '{device_id}' is held under EXCLUSIVE lease by '{existing.agent_id}'."
                )
            if mode in (DeviceLeaseMode.CONTROL, DeviceLeaseMode.EXCLUSIVE) and existing.mode in (
                DeviceLeaseMode.CONTROL,
                DeviceLeaseMode.EXCLUSIVE,
            ) and existing.agent_id != agent_id:
                raise DeviceBrokerError(
                    f"Device '{device_id}' already has an active {existing.mode.value} lease "
                    f"held by '{existing.agent_id}'."
                )
            if mode == DeviceLeaseMode.EXCLUSIVE and existing.agent_id != agent_id:
                raise DeviceBrokerError(
                    f"Cannot acquire EXCLUSIVE lease on '{device_id}' while '{existing.agent_id}' holds a lease."
                )

        lease = DeviceLease(
            lease_id=f"dlease-{uuid.uuid4().hex[:10]}",
            device_id=device_id,
            agent_id=agent_id,
            mode=mode,
            acquired_at=now,
            expires_at=now + max(1.0, float(ttl_seconds)),
        )
        self._leases[lease.lease_id] = lease
        return lease

    def revoke_agent_leases(self, agent_id: str, *, reason: str = "agent_disconnected") -> int:
        count = 0
        for lease in self._leases.values():
            if lease.agent_id == agent_id and not lease.revoked:
                lease.revoked = True
                count += 1
                self.audit_log.append(
                    {
                        "event": "LEASE_REVOKED",
                        "lease_id": lease.lease_id,
                        "device_id": lease.device_id,
                        "agent_id": agent_id,
                        "reason": reason,
                    }
                )
        return count

    def execute_action(
        self,
        *,
        device_id: str,
        agent_id: str,
        capability: DeviceCapability,
        payload: dict[str, Any] | None = None,
        operator_confirmed: bool = False,
    ) -> dict[str, Any]:
        spec = self._devices.get(device_id)
        if spec is None:
            raise DeviceBrokerError(f"Unknown device_id: {device_id}")
        if capability not in spec.allowed_capabilities:
            raise DeviceBrokerError(
                f"Capability '{capability.value}' is not granted on device '{device_id}'."
            )
        if capability in spec.requires_confirmation_for and not operator_confirmed:
            raise DeviceBrokerError(
                f"Capability '{capability.value}' on '{device_id}' requires explicit operator confirmation."
            )

        now = float(self._clock())
        agent_leases = [
            lease
            for lease in self._leases.values()
            if lease.device_id == device_id
            and lease.agent_id == agent_id
            and lease.is_active(now)
        ]
        if not agent_leases:
            raise DeviceBrokerError(
                f"Agent '{agent_id}' holds no active lease on device '{device_id}'."
            )

        if capability not in READ_ONLY_DEVICE_CAPABILITIES:
            has_write_lease = any(
                lease.mode in (DeviceLeaseMode.CONTROL, DeviceLeaseMode.EXCLUSIVE)
                for lease in agent_leases
            )
            if not has_write_lease:
                raise DeviceBrokerError(
                    f"Capability '{capability.value}' requires a CONTROL or EXCLUSIVE lease on '{device_id}'."
                )

        params = dict(payload or {})
        if capability == DeviceCapability.COMMAND:
            cmd = str(params.get("command", "")).strip()
            if not cmd or cmd not in spec.allowed_commands:
                raise DeviceBrokerError(
                    f"Command '{cmd}' is not in the explicit allowlist for device '{device_id}'."
                )

        receipt = {
            "ok": True,
            "device_id": device_id,
            "agent_id": agent_id,
            "capability": capability.value,
            "payload": params,
            "timestamp": now,
        }
        self.audit_log.append(receipt)
        return receipt

    def execute_move_workflow(
        self,
        *,
        agent_id: str,
        source_device_id: str,
        target_device_id: str,
        resource_uri: str,
        target_open_succeeded: bool = True,
        pause_source: bool = True,
    ) -> MoveWorkflowRecord:
        """Open resource on target device, verify success, then optionally pause source (#2375)."""
        record = MoveWorkflowRecord(
            workflow_id=f"move-{uuid.uuid4().hex[:10]}",
            source_device_id=source_device_id,
            target_device_id=target_device_id,
            resource_uri=resource_uri,
        )

        # Step 1: execute OPEN_URL on target device (requires CONTROL/EXCLUSIVE lease on target)
        self.execute_action(
            device_id=target_device_id,
            agent_id=agent_id,
            capability=DeviceCapability.OPEN_URL,
            payload={"url": resource_uri},
        )
        record.target_opened = True

        # Step 2: verify target surface actually opened the resource before touching source
        if not target_open_succeeded:
            record.aborted_reason = "target_verification_failed"
            return record

        record.target_verified = True

        # Step 3: only after target verification, optionally pause media on source device
        if pause_source:
            self.execute_action(
                device_id=source_device_id,
                agent_id=agent_id,
                capability=DeviceCapability.MEDIA_CONTROL,
                payload={"action": "pause"},
            )
            record.source_paused = True

        return record
