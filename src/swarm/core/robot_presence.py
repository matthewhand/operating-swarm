"""Embodied robot MCP adapter (#2376), Reachy Subconscious affect bridge (#2377), and presence endpoints (#2378).

Provides three coordinated Wave 1 capabilities:
1. :class:`RobotMcpAdapter` (#2376) — Curated 8-tool ROS 2 / hardware MCP
   surface with strict velocity/angle/duration bounds, lease enforcement,
   hardware e-stop gate, and direct camera-to-vision routing (bypassing Home
   Assistant).
2. :class:`ReachySubconsciousBridge` (#2377) — High-level emotion, attention,
   and engagement bridge that leaves low-level animation keyframing to local
   Reachy Subconscious and enforces ``ESTOP > LOCAL_REFLEX > OPERATOR_OVERRIDE > SWARM_LLM``
   precedence with TTL fallback.
3. :class:`EmbodiedPresenceRegistry` (#2378) — Dynamic robot audio/camera
   presence endpoint registry with echo guard and automatic spare-compute
   preemption when local reflex loops become active.
"""

from __future__ import annotations

import enum
import time
from dataclasses import dataclass, field
from typing import Any

from swarm.core.capability_fabric import CapabilityFabricRouter, FabricCapability


ALLOWED_ROBOT_MCP_TOOLS: frozenset[str] = frozenset(
    {
        "capture_frame",
        "observe_state",
        "head_gaze",
        "pan_tilt",
        "arm_primitive",
        "drive_bounded",
        "cancel_motion",
        "stop_motion",
    }
)

ACTUATION_ROBOT_TOOLS: frozenset[str] = frozenset(
    {"head_gaze", "pan_tilt", "arm_primitive", "drive_bounded"}
)

ALLOWED_ARM_PRIMITIVES: frozenset[str] = frozenset(
    {"home", "wave", "point_forward", "tuck_safe"}
)


class RobotSafetyError(PermissionError):
    """Raised when a robot MCP call violates allowlist, bounds, lease, or e-stop rules."""


@dataclass
class RobotBoundsSpec:
    """Physical safety bounds enforced on every curated robot motion call (#2376)."""

    max_linear_mps: float = 0.35
    max_angular_rps: float = 1.0
    max_duration_s: float = 5.0
    max_pan_deg: float = 90.0
    max_tilt_deg: float = 45.0


class RobotMcpAdapter:
    """Bounded ROS 2 / hardware MCP adapter with e-stop, lease, and direct vision routing (#2376)."""

    def __init__(
        self,
        *,
        robot_id: str,
        bounds: RobotBoundsSpec | None = None,
        fabric: CapabilityFabricRouter | None = None,
        clock: Any = time.time,
    ) -> None:
        self.robot_id = robot_id
        self.bounds = bounds or RobotBoundsSpec()
        self.fabric = fabric
        self._clock = clock
        self.estop_active: bool = False
        self.active_lease_owner: str | None = None
        self.lease_expires_at: float = 0.0
        self.motion_active: bool = False
        self.telemetry_history: list[dict[str, Any]] = []

    def grant_control_lease(self, agent_id: str, *, ttl_seconds: float = 15.0) -> None:
        now = float(self._clock())
        if (
            self.active_lease_owner is not None
            and self.active_lease_owner != agent_id
            and now <= self.lease_expires_at
        ):
            raise RobotSafetyError(
                f"Robot '{self.robot_id}' control lease is already held by '{self.active_lease_owner}'."
            )
        self.active_lease_owner = agent_id
        self.lease_expires_at = now + max(1.0, float(ttl_seconds))

    def trigger_estop(self, *, actor_id: str, reason: str = "emergency_stop") -> dict[str, Any]:
        self.estop_active = True
        self.motion_active = False
        self.active_lease_owner = None
        self.lease_expires_at = 0.0
        event = {
            "robot_id": self.robot_id,
            "tool": "stop_motion",
            "estop_active": True,
            "actor_id": actor_id,
            "reason": reason,
            "timestamp": float(self._clock()),
        }
        self.telemetry_history.append(event)
        return event

    def clear_estop(self, *, operator_id: str) -> None:
        if not operator_id:
            raise RobotSafetyError("operator_id is required to clear hardware e-stop.")
        self.estop_active = False

    def invoke_tool(
        self,
        *,
        tool_name: str,
        agent_id: str,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if tool_name not in ALLOWED_ROBOT_MCP_TOOLS:
            raise RobotSafetyError(
                f"Tool '{tool_name}' is not in the curated robot MCP allowlist "
                f"{sorted(ALLOWED_ROBOT_MCP_TOOLS)}."
            )

        now = float(self._clock())
        args = dict(params or {})

        # Stop/cancel are always allowed without a lease so any caller can halt motion
        if tool_name in ("stop_motion", "cancel_motion"):
            self.motion_active = False
            receipt = {
                "ok": True,
                "robot_id": self.robot_id,
                "tool": tool_name,
                "motion_active": False,
                "timestamp": now,
            }
            self.telemetry_history.append(receipt)
            return receipt

        if tool_name == "observe_state":
            return {
                "ok": True,
                "robot_id": self.robot_id,
                "estop_active": self.estop_active,
                "motion_active": self.motion_active,
                "active_lease_owner": (
                    self.active_lease_owner if now <= self.lease_expires_at else None
                ),
            }

        if tool_name == "capture_frame":
            # Direct camera-to-vision routing without Home Assistant (#2376)
            vision_worker: str | None = None
            if self.fabric is not None:
                verdict = self.fabric.resolve(FabricCapability.VISION, agent_id=agent_id)
                if not verdict.ok:
                    raise RobotSafetyError(
                        f"Direct camera capture blocked: no eligible VISION worker ({verdict.rejected_reasons})."
                    )
                vision_worker = verdict.selected_worker_id
            return {
                "ok": True,
                "robot_id": self.robot_id,
                "tool": "capture_frame",
                "routed_via": "direct_robot_mcp",
                "home_assistant_used": False,
                "vision_worker_id": vision_worker,
                "timestamp": now,
            }

        # All actuation tools require e-stop clear + valid control lease + parameter bounds
        if self.estop_active:
            raise RobotSafetyError(f"Robot '{self.robot_id}' hardware e-stop is active; motion refused.")
        if self.active_lease_owner != agent_id or now > self.lease_expires_at:
            raise RobotSafetyError(
                f"Agent '{agent_id}' does not hold an active control lease on robot '{self.robot_id}'."
            )

        if tool_name == "drive_bounded":
            linear = float(args.get("linear_mps", 0.0))
            angular = float(args.get("angular_rps", 0.0))
            duration = float(args.get("duration_s", 0.0))
            if abs(linear) > self.bounds.max_linear_mps:
                raise RobotSafetyError(
                    f"linear_mps={linear} exceeds max_linear_mps={self.bounds.max_linear_mps}."
                )
            if abs(angular) > self.bounds.max_angular_rps:
                raise RobotSafetyError(
                    f"angular_rps={angular} exceeds max_angular_rps={self.bounds.max_angular_rps}."
                )
            if duration <= 0.0 or duration > self.bounds.max_duration_s:
                raise RobotSafetyError(
                    f"duration_s={duration} must be in (0, {self.bounds.max_duration_s}]."
                )
            self.motion_active = True

        elif tool_name in ("pan_tilt", "head_gaze"):
            pan = float(args.get("pan_deg", 0.0))
            tilt = float(args.get("tilt_deg", 0.0))
            if abs(pan) > self.bounds.max_pan_deg or abs(tilt) > self.bounds.max_tilt_deg:
                raise RobotSafetyError(
                    f"Angle (pan={pan}, tilt={tilt}) exceeds bounds "
                    f"(+-{self.bounds.max_pan_deg}, +-{self.bounds.max_tilt_deg})."
                )
            self.motion_active = True

        elif tool_name == "arm_primitive":
            primitive = str(args.get("primitive", "")).strip()
            if primitive not in ALLOWED_ARM_PRIMITIVES:
                raise RobotSafetyError(
                    f"Arm primitive '{primitive}' is not in curated set {sorted(ALLOWED_ARM_PRIMITIVES)}."
                )
            self.motion_active = True

        receipt = {
            "ok": True,
            "robot_id": self.robot_id,
            "tool": tool_name,
            "agent_id": agent_id,
            "params": args,
            "timestamp": now,
        }
        self.telemetry_history.append(receipt)
        return receipt


# ----------------------------------------------------------------------
# #2377: Reachy Subconscious High-Level Emotion / Attention Bridge
# ----------------------------------------------------------------------


class AffectSourcePriority(int, enum.Enum):
    """Precedence hierarchy for Reachy Subconscious affect updates (#2377)."""

    IDLE_DEFAULT = 10
    SWARM_LLM = 40
    OPERATOR_OVERRIDE = 60
    LOCAL_REFLEX = 80
    ESTOP = 100


ALLOWED_EMOTIONS: frozenset[str] = frozenset(
    {"neutral", "curious", "happy", "focused", "thinking", "surprised", "sleepy", "alert_safe"}
)


@dataclass(frozen=True)
class SubconsciousState:
    """High-level expressive intent consumed by local Reachy Subconscious (#2377)."""

    emotion: str
    attention_target: str
    engagement_level: float
    speaking_intent: bool
    source_priority: AffectSourcePriority
    expires_at: float | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "emotion": self.emotion,
            "attention_target": self.attention_target,
            "engagement_level": self.engagement_level,
            "speaking_intent": self.speaking_intent,
            "source_priority": self.source_priority.name,
            "expires_at": self.expires_at,
        }


class ReachySubconsciousBridge:
    """Translates Swarm high-level emotion/engagement into local Subconscious state (#2377)."""

    def __init__(self, *, clock: Any = time.time) -> None:
        self._clock = clock
        self._active: SubconsciousState = self._default_state()

    @staticmethod
    def _default_state() -> SubconsciousState:
        return SubconsciousState(
            emotion="neutral",
            attention_target="forward",
            engagement_level=0.2,
            speaking_intent=False,
            source_priority=AffectSourcePriority.IDLE_DEFAULT,
            expires_at=None,
        )

    def current_state(self) -> SubconsciousState:
        now = float(self._clock())
        if self._active.expires_at is not None and now > self._active.expires_at:
            self._active = self._default_state()
        return self._active

    def set_affect(
        self,
        *,
        emotion: str,
        attention_target: str = "speaker",
        engagement_level: float = 0.7,
        speaking_intent: bool = False,
        source_priority: AffectSourcePriority = AffectSourcePriority.SWARM_LLM,
        ttl_seconds: float = 15.0,
        raw_servo_frames: Any = None,
    ) -> SubconsciousState:
        if raw_servo_frames is not None:
            raise RobotSafetyError(
                "ReachySubconsciousBridge only accepts high-level affect/attention; "
                "raw servo keyframe arrays belong to local Subconscious."
            )
        if emotion not in ALLOWED_EMOTIONS:
            raise RobotSafetyError(
                f"Unsupported emotion '{emotion}'; allowed: {sorted(ALLOWED_EMOTIONS)}."
            )
        if not (0.0 <= float(engagement_level) <= 1.0):
            raise RobotSafetyError("engagement_level must be between 0.0 and 1.0.")

        current = self.current_state()
        if int(source_priority) < int(current.source_priority):
            raise RobotSafetyError(
                f"Affect update from {source_priority.name} cannot preempt active "
                f"higher-priority state {current.source_priority.name}."
            )

        now = float(self._clock())
        self._active = SubconsciousState(
            emotion=emotion,
            attention_target=attention_target,
            engagement_level=float(engagement_level),
            speaking_intent=bool(speaking_intent),
            source_priority=source_priority,
            expires_at=now + max(0.5, float(ttl_seconds)),
        )
        return self._active

    def clear_priority_state(self, *, minimum_priority: AffectSourcePriority) -> SubconsciousState:
        if int(self._active.source_priority) <= int(minimum_priority):
            self._active = self._default_state()
        return self._active


# ----------------------------------------------------------------------
# #2378: Embodied Presence Endpoints, Media Routing & Reflex Preemption
# ----------------------------------------------------------------------


@dataclass
class EmbodiedPresenceEndpoint:
    """Dynamic robot or room hardware presence endpoint (#2378)."""

    endpoint_id: str
    zone_id: str
    mic_supported: bool = True
    speaker_supported: bool = True
    camera_supported: bool = True
    spare_compute_worker_id: str | None = None
    heartbeat_at: float = 0.0
    ttl_seconds: float = 30.0
    active_tts_playing: bool = False
    reflex_load: float = 0.0

    def is_online(self, now: float) -> bool:
        return (now - self.heartbeat_at) <= self.ttl_seconds


class EmbodiedPresenceRegistry:
    """Coordinates robot audio/camera presence endpoints and spare-compute priority (#2378)."""

    def __init__(
        self,
        *,
        fabric: CapabilityFabricRouter | None = None,
        reflex_preempt_threshold: float = 0.6,
        clock: Any = time.time,
    ) -> None:
        self.fabric = fabric
        self.reflex_preempt_threshold = float(reflex_preempt_threshold)
        self._clock = clock
        self._endpoints: dict[str, EmbodiedPresenceEndpoint] = {}

    def register_endpoint(
        self,
        endpoint_id: str,
        *,
        zone_id: str = "default",
        mic_supported: bool = True,
        speaker_supported: bool = True,
        camera_supported: bool = True,
        spare_compute_worker_id: str | None = None,
        ttl_seconds: float = 30.0,
    ) -> EmbodiedPresenceEndpoint:
        ep = EmbodiedPresenceEndpoint(
            endpoint_id=endpoint_id,
            zone_id=zone_id,
            mic_supported=mic_supported,
            speaker_supported=speaker_supported,
            camera_supported=camera_supported,
            spare_compute_worker_id=spare_compute_worker_id,
            heartbeat_at=float(self._clock()),
            ttl_seconds=float(ttl_seconds),
        )
        self._endpoints[endpoint_id] = ep
        return ep

    def update_reflex_telemetry(
        self,
        endpoint_id: str,
        *,
        reflex_load: float,
        reflex_active: bool = False,
    ) -> EmbodiedPresenceEndpoint:
        ep = self._endpoints.get(endpoint_id)
        if ep is None:
            raise RobotSafetyError(f"Unknown presence endpoint_id: {endpoint_id}")
        ep.heartbeat_at = float(self._clock())
        ep.reflex_load = float(reflex_load)
        busy = bool(reflex_active or (ep.reflex_load >= self.reflex_preempt_threshold))
        if ep.spare_compute_worker_id and self.fabric is not None:
            self.fabric.record_heartbeat(ep.spare_compute_worker_id, reflex_busy=busy)
        return ep

    def route_tts_to_endpoint(
        self,
        *,
        endpoint_id: str,
        agent_id: str,
        voice_id: str,
        text: str,
    ) -> dict[str, Any]:
        ep = self._endpoints.get(endpoint_id)
        if ep is None:
            raise RobotSafetyError(f"Unknown presence endpoint_id: {endpoint_id}")
        now = float(self._clock())
        if not ep.is_online(now):
            raise RobotSafetyError(f"Presence endpoint '{endpoint_id}' heartbeat has expired.")
        if not ep.speaker_supported:
            raise RobotSafetyError(f"Presence endpoint '{endpoint_id}' does not advertise a speaker.")
        ep.active_tts_playing = True
        return {
            "ok": True,
            "endpoint_id": endpoint_id,
            "zone_id": ep.zone_id,
            "agent_id": agent_id,
            "voice_id": voice_id,
            "text": text,
        }

    def ingest_endpoint_utterance(
        self,
        *,
        endpoint_id: str,
        transcript_text: str,
        barge_in_verified: bool = False,
    ) -> dict[str, Any] | None:
        ep = self._endpoints.get(endpoint_id)
        if ep is None:
            raise RobotSafetyError(f"Unknown presence endpoint_id: {endpoint_id}")
        now = float(self._clock())
        if not ep.is_online(now) or not ep.mic_supported:
            raise RobotSafetyError(f"Presence endpoint '{endpoint_id}' microphone is unavailable.")

        # Acoustic self-echo guard: ignore unverified mic input while robot speaker is playing TTS
        if ep.active_tts_playing and not barge_in_verified:
            return None

        if barge_in_verified:
            ep.active_tts_playing = False

        return {
            "source_endpoint_id": endpoint_id,
            "zone_id": ep.zone_id,
            "transcript_text": transcript_text.strip(),
            "barge_in_verified": barge_in_verified,
        }
