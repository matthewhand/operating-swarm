"""Synchronized multi-screen Swarm cockpit state (#2379) and physical mount/power validator (#2381).

Provides:
- :class:`CockpitScreenSynchronizer` (#2379) — Multi-screen cursor tracking,
  exactly-once touch action deduplication, truthful ``LOCAL``/``HYBRID``/``CLOUD``
  routing badge synthesis, and distinct ``MUTE_AUDIO`` vs ``STOP_AGENT_TASK``
  vs ``HARDWARE_ESTOP`` controls.
- :class:`PhysicalCockpitValidator` (#2381) — Parametric 3D-printable mount
  tolerance/ventilation checks and USB-C power/thermal headroom validation.
"""

from __future__ import annotations

import enum
from dataclasses import dataclass, field
from typing import Any

from swarm.core.capability_fabric import CapabilityFabricRouter, FabricCapability
from swarm.core.device_agent_broker import DeviceAgentBroker
from swarm.core.robot_presence import RobotMcpAdapter
from swarm.core.voice_rooms import VoiceRoomState


class CockpitStopKind(str, enum.Enum):
    """Three distinct interruption / stop semantics across the cockpit (#2379)."""

    MUTE_AUDIO = "MUTE_AUDIO"
    STOP_AGENT_TASK = "STOP_AGENT_TASK"
    HARDWARE_ESTOP = "HARDWARE_ESTOP"


class CockpitSyncError(ValueError):
    """Raised when a cockpit screen action or physical validation fails."""


@dataclass
class AttachedCockpitScreen:
    """Connected screen client (desktop, touch slate, or pocket companion)."""

    screen_id: str
    form_factor: str  # "desktop" | "tablet" | "phone"
    last_synced_seq: int = 0
    min_touch_target_px: int = 44


class CockpitScreenSynchronizer:
    """Synchronizes room, routing, and emergency stop controls across multiple screens (#2379)."""

    def __init__(
        self,
        *,
        room: VoiceRoomState,
        fabric: CapabilityFabricRouter,
        device_broker: DeviceAgentBroker | None = None,
        robots: list[RobotMcpAdapter] | None = None,
    ) -> None:
        self.room = room
        self.fabric = fabric
        self.device_broker = device_broker
        self.robots = list(robots or [])
        self.screens: dict[str, AttachedCockpitScreen] = {}
        self._processed_actions: dict[str, dict[str, Any]] = {}

    def attach_screen(
        self,
        screen_id: str,
        *,
        form_factor: str = "desktop",
        min_touch_target_px: int = 44,
    ) -> dict[str, Any]:
        if form_factor not in ("desktop", "tablet", "phone"):
            raise CockpitSyncError(f"Unsupported form_factor: {form_factor}")
        if min_touch_target_px < 44:
            raise CockpitSyncError(
                f"Touch target size {min_touch_target_px}px is below WCAG 44px minimum (#2379)."
            )
        screen = AttachedCockpitScreen(
            screen_id=screen_id,
            form_factor=form_factor,
            last_synced_seq=self.room.seq,
            min_touch_target_px=min_touch_target_px,
        )
        self.screens[screen_id] = screen
        return self.sync_screen(screen_id)

    def detach_screen(self, screen_id: str) -> None:
        """Detach a UI screen without cancelling server-owned room tasks or floor state."""
        self.screens.pop(screen_id, None)

    def sync_screen(self, screen_id: str) -> dict[str, Any]:
        screen = self.screens.get(screen_id)
        if screen is None:
            raise CockpitSyncError(f"Unknown screen_id: {screen_id}")
        previous_seq = screen.last_synced_seq
        snap = self.room.snapshot(after_seq=previous_seq)
        screen.last_synced_seq = self.room.seq

        capability_routes = {
            cap.value: self.fabric.resolve(cap).to_dict()
            for cap in (
                FabricCapability.LLM,
                FabricCapability.SYSTEM1,
                FabricCapability.STT,
                FabricCapability.TTS,
                FabricCapability.VISION,
            )
        }
        return {
            "screen_id": screen.screen_id,
            "form_factor": screen.form_factor,
            "routing_badge": self.fabric.policy.badge_summary(),
            "capability_routes": capability_routes,
            "room": snap,
            "estop_active": any(r.estop_active for r in self.robots),
        }

    def dispatch_stop_action(
        self,
        *,
        client_action_id: str,
        stop_kind: CockpitStopKind,
        actor_id: str,
        target_participant_id: str | None = None,
        task_id: str | None = None,
    ) -> dict[str, Any]:
        """Execute one of the 3 distinct stop controls with exactly-once deduplication."""
        if not client_action_id:
            raise CockpitSyncError("client_action_id is required for idempotent cross-screen dispatch.")
        if client_action_id in self._processed_actions:
            cached = dict(self._processed_actions[client_action_id])
            cached["deduplicated"] = True
            return cached

        if stop_kind == CockpitStopKind.MUTE_AUDIO:
            if not target_participant_id:
                raise CockpitSyncError("target_participant_id is required for MUTE_AUDIO.")
            p = self.room.mute_participant_audio(
                target_participant_id,
                muted=True,
                actor_id=actor_id,
            )
            receipt = {
                "ok": True,
                "stop_kind": stop_kind.value,
                "target_participant_id": target_participant_id,
                "audio_muted": p.audio_muted,
                "tasks_cancelled": 0,
                "estop_triggered": False,
                "deduplicated": False,
            }

        elif stop_kind == CockpitStopKind.STOP_AGENT_TASK:
            if not target_participant_id:
                raise CockpitSyncError("target_participant_id is required for STOP_AGENT_TASK.")
            cancelled = self.room.cancel_agent_work(
                target_participant_id,
                actor_id=actor_id,
                task_id=task_id,
            )
            receipt = {
                "ok": True,
                "stop_kind": stop_kind.value,
                "target_participant_id": target_participant_id,
                "tasks_cancelled": len(cancelled),
                "estop_triggered": False,
                "deduplicated": False,
            }

        elif stop_kind == CockpitStopKind.HARDWARE_ESTOP:
            self.room.interrupt_speaker(actor_id=actor_id, reason="hardware_estop")
            for robot in self.robots:
                robot.trigger_estop(actor_id=actor_id, reason="cockpit_hardware_estop")
            revoked_leases = 0
            if self.device_broker is not None:
                for p_id in list(self.room.participants):
                    revoked_leases += self.device_broker.revoke_agent_leases(
                        p_id,
                        reason="cockpit_hardware_estop",
                    )
            receipt = {
                "ok": True,
                "stop_kind": stop_kind.value,
                "robots_halted": len(self.robots),
                "device_leases_revoked": revoked_leases,
                "estop_triggered": True,
                "deduplicated": False,
            }
        else:
            raise CockpitSyncError(f"Unsupported stop_kind: {stop_kind}")

        self._processed_actions[client_action_id] = receipt
        return receipt


# ----------------------------------------------------------------------
# #2381: Parametric Mount & Power/Thermal Safety Validator
# ----------------------------------------------------------------------


@dataclass(frozen=True)
class MountPocketSpec:
    """Parametric 3D-printable device pocket geometry (#2381)."""

    device_label: str
    width_mm: float
    thickness_mm: float
    clearance_mm: float = 0.8
    wall_thickness_mm: float = 3.0
    ventilation_cutout_ratio: float = 0.30
    has_usb_strain_relief: bool = True


@dataclass(frozen=True)
class PowerBudgetSpec:
    """USB-C power and thermal measurement parameters (#2381)."""

    host_port_max_watts: float
    auxiliary_draw_watts: float
    powered_hub_used: bool
    measured_sustained_temp_c: float | None = None


class PhysicalCockpitValidator:
    """Validates parametric 3D mount safety and USB power/thermal budgets (#2381)."""

    @staticmethod
    def validate_mount_pocket(spec: MountPocketSpec) -> dict[str, Any]:
        problems: list[str] = []
        if spec.width_mm <= 0 or spec.thickness_mm <= 0:
            problems.append("INVALID_DEVICE_DIMENSIONS")
        if spec.clearance_mm < 0.6:
            problems.append("INSUFFICIENT_POCKET_CLEARANCE_MM")
        if spec.wall_thickness_mm < 2.4:
            problems.append("WALL_THICKNESS_TOO_THIN")
        if spec.ventilation_cutout_ratio < 0.25:
            problems.append("INSUFFICIENT_VENTILATION_CUTOUT")
        if not spec.has_usb_strain_relief:
            problems.append("MISSING_USB_STRAIN_RELIEF")
        return {
            "valid": len(problems) == 0,
            "device_label": spec.device_label,
            "inner_pocket_width_mm": round(spec.width_mm + 2 * spec.clearance_mm, 2),
            "inner_pocket_depth_mm": round(spec.thickness_mm + 2 * spec.clearance_mm, 2),
            "problems": problems,
        }

    @staticmethod
    def validate_power_budget(spec: PowerBudgetSpec) -> dict[str, Any]:
        problems: list[str] = []
        required_budget = spec.auxiliary_draw_watts * 1.2
        if not spec.powered_hub_used and spec.host_port_max_watts < required_budget:
            problems.append("HOST_PORT_POWER_BUDGET_EXCEEDED_USE_POWERED_HUB")
        if spec.measured_sustained_temp_c is None:
            problems.append("UNVERIFIED_THERMAL_MEASUREMENT")
        elif spec.measured_sustained_temp_c > 45.0:
            problems.append("THERMAL_LIMIT_EXCEEDED")
        return {
            "safe": len(problems) == 0,
            "required_watts_with_headroom": round(required_budget, 2),
            "powered_hub_used": spec.powered_hub_used,
            "problems": problems,
        }
