"""Heterogeneous local/LAN/cloud AI capability routing fabric (#2371).

Decouples agent identity from physical inference endpoints across seven
capability classes (``LLM``, ``SYSTEM1``, ``STT``, ``TTS``, ``VISION``,
``EMBEDDING``, ``RERANKER``) with explicit privacy/speed policy modes
(``PRIVATE``, ``HYBRID``, ``PERFORMANCE``), time-aware health expiry, spare-compute
preemption, and explainable routing verdicts.

Key invariant:
- A capability governed by ``PRIVATE`` policy never routes or falls back to a
  ``CLOUD`` worker, even when every ``LOCAL`` and ``LAN`` worker is offline,
  expired, or rate-limited.
"""

from __future__ import annotations

import enum
import re
import time
from dataclasses import dataclass, field
from typing import Any


class FabricCapability(str, enum.Enum):
    """First-class capability surfaces routed by the capability fabric (#2371)."""

    LLM = "LLM"
    SYSTEM1 = "SYSTEM1"
    STT = "STT"
    TTS = "TTS"
    VISION = "VISION"
    EMBEDDING = "EMBEDDING"
    RERANKER = "RERANKER"


class WorkerLocality(str, enum.Enum):
    """Network/privacy locality tier of a worker endpoint."""

    LOCAL = "LOCAL"
    LAN = "LAN"
    CLOUD = "CLOUD"


class FabricPolicyMode(str, enum.Enum):
    """Operator-selected routing policy mode."""

    PRIVATE = "PRIVATE"
    HYBRID = "HYBRID"
    PERFORMANCE = "PERFORMANCE"


class CapabilityFabricError(ValueError):
    """Raised on invalid worker registration or routing policy violation."""


_ENV_REF_RE = re.compile(r"^[A-Z][A-Z0-9_]{1,127}$")


@dataclass
class FabricWorkerSpec:
    """Registered worker advertising one or more AI capabilities."""

    worker_id: str
    locality: WorkerLocality
    capabilities: frozenset[FabricCapability]
    priority: int = 100
    structured_output_supported: bool = False
    voice_ids: tuple[str, ...] = ()
    spare_compute_only: bool = False
    reflex_busy: bool = False
    secret_env_ref: str | None = None
    heartbeat_at: float = 0.0
    ttl_seconds: float = 30.0
    degraded: bool = False
    rate_limited_until: float = 0.0

    def __post_init__(self) -> None:
        if not self.worker_id or not isinstance(self.worker_id, str):
            raise CapabilityFabricError("worker_id must be a non-empty string.")
        if not self.capabilities:
            raise CapabilityFabricError(f"Worker '{self.worker_id}' must advertise at least one capability.")
        if self.secret_env_ref is not None:
            if not _ENV_REF_RE.fullmatch(self.secret_env_ref):
                raise CapabilityFabricError(
                    "secret_env_ref must be an uppercase environment variable reference "
                    "(never a raw credential or token)."
                )

    def rejection_reason(
        self,
        *,
        capability: FabricCapability,
        effective_mode: FabricPolicyMode,
        require_structured_output: bool = False,
        required_voice_id: str | None = None,
        now: float,
    ) -> str | None:
        if capability not in self.capabilities:
            return "capability_not_advertised"
        if effective_mode == FabricPolicyMode.PRIVATE and self.locality == WorkerLocality.CLOUD:
            return "cloud_egress_forbidden_by_private_policy"
        if self.degraded:
            return "worker_marked_degraded"
        if self.spare_compute_only and self.reflex_busy:
            return "spare_compute_preempted_by_local_reflex"
        if self.rate_limited_until > now:
            return "worker_rate_limited"
        if (now - self.heartbeat_at) > self.ttl_seconds:
            return "worker_heartbeat_expired"
        if require_structured_output and not self.structured_output_supported:
            return "structured_output_unsupported"
        if required_voice_id and self.voice_ids and required_voice_id not in self.voice_ids:
            return "voice_id_unavailable"
        return None

    def to_dict(self, *, now: float | None = None) -> dict[str, Any]:
        ts = float(time.time() if now is None else now)
        expired = (ts - self.heartbeat_at) > self.ttl_seconds
        return {
            "worker_id": self.worker_id,
            "locality": self.locality.value,
            "capabilities": sorted(c.value for c in self.capabilities),
            "priority": self.priority,
            "structured_output_supported": self.structured_output_supported,
            "voice_ids": list(self.voice_ids),
            "spare_compute_only": self.spare_compute_only,
            "reflex_busy": self.reflex_busy,
            "secret_env_ref": self.secret_env_ref,
            "degraded": self.degraded,
            "expired": expired,
            "rate_limited": self.rate_limited_until > ts,
        }


@dataclass(frozen=True)
class FabricRoutingPolicy:
    """Global and per-capability privacy/performance routing policy."""

    default_mode: FabricPolicyMode = FabricPolicyMode.PRIVATE
    capability_overrides: dict[FabricCapability, FabricPolicyMode] = field(default_factory=dict)
    agent_worker_pins: dict[tuple[str, FabricCapability], str] = field(default_factory=dict)

    def effective_mode_for(self, capability: FabricCapability) -> FabricPolicyMode:
        if self.default_mode == FabricPolicyMode.PRIVATE:
            return FabricPolicyMode.PRIVATE
        if self.default_mode == FabricPolicyMode.PERFORMANCE:
            return self.capability_overrides.get(capability, FabricPolicyMode.PERFORMANCE)
        # HYBRID defaults to PRIVATE unless explicitly overridden per capability
        return self.capability_overrides.get(capability, FabricPolicyMode.PRIVATE)

    def badge_summary(self) -> str:
        modes = {self.effective_mode_for(cap) for cap in FabricCapability}
        if modes == {FabricPolicyMode.PRIVATE}:
            return "LOCAL"
        if FabricPolicyMode.PERFORMANCE in modes and FabricPolicyMode.PRIVATE in modes:
            return "HYBRID"
        if modes == {FabricPolicyMode.PERFORMANCE}:
            return "CLOUD"
        return "HYBRID"


@dataclass(frozen=True)
class FabricRouteVerdict:
    """Explainable routing verdict returned for every capability resolution."""

    capability: FabricCapability
    effective_mode: FabricPolicyMode
    selected_worker_id: str | None
    selected_locality: WorkerLocality | None
    fallback_used: bool
    candidates_considered: tuple[str, ...]
    rejected_reasons: dict[str, str]

    @property
    def ok(self) -> bool:
        return self.selected_worker_id is not None

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "capability": self.capability.value,
            "effective_mode": self.effective_mode.value,
            "selected_worker_id": self.selected_worker_id,
            "selected_locality": self.selected_locality.value if self.selected_locality else None,
            "fallback_used": self.fallback_used,
            "candidates_considered": list(self.candidates_considered),
            "rejected_reasons": dict(self.rejected_reasons),
        }


class CapabilityFabricRouter:
    """Registry and deterministic selector for local/LAN/cloud AI workers."""

    def __init__(
        self,
        *,
        policy: FabricRoutingPolicy | None = None,
        clock: Any = time.time,
    ) -> None:
        self.policy = policy or FabricRoutingPolicy()
        self._clock = clock
        self._workers: dict[str, FabricWorkerSpec] = {}

    def register_worker(
        self,
        worker_id: str,
        *,
        locality: WorkerLocality,
        capabilities: list[FabricCapability] | set[FabricCapability] | tuple[FabricCapability, ...],
        priority: int = 100,
        structured_output_supported: bool = False,
        voice_ids: tuple[str, ...] | list[str] = (),
        spare_compute_only: bool = False,
        secret_env_ref: str | None = None,
        ttl_seconds: float = 30.0,
    ) -> FabricWorkerSpec:
        spec = FabricWorkerSpec(
            worker_id=worker_id,
            locality=locality,
            capabilities=frozenset(capabilities),
            priority=int(priority),
            structured_output_supported=bool(structured_output_supported),
            voice_ids=tuple(voice_ids),
            spare_compute_only=bool(spare_compute_only),
            secret_env_ref=secret_env_ref,
            heartbeat_at=float(self._clock()),
            ttl_seconds=float(ttl_seconds),
        )
        self._workers[worker_id] = spec
        return spec

    def record_heartbeat(
        self,
        worker_id: str,
        *,
        degraded: bool = False,
        reflex_busy: bool | None = None,
    ) -> FabricWorkerSpec:
        worker = self._workers.get(worker_id)
        if worker is None:
            raise CapabilityFabricError(f"Unknown worker_id: {worker_id}")
        worker.heartbeat_at = float(self._clock())
        worker.degraded = bool(degraded)
        if reflex_busy is not None:
            worker.reflex_busy = bool(reflex_busy)
        return worker

    def mark_rate_limited(self, worker_id: str, *, cooldown_seconds: float = 30.0) -> None:
        worker = self._workers.get(worker_id)
        if worker is None:
            raise CapabilityFabricError(f"Unknown worker_id: {worker_id}")
        worker.rate_limited_until = float(self._clock()) + max(0.0, float(cooldown_seconds))

    def _sort_key(
        self,
        worker: FabricWorkerSpec,
        *,
        effective_mode: FabricPolicyMode,
        pinned_worker_id: str | None,
    ) -> tuple[int, int, int, int, str]:
        is_pinned = 0 if (pinned_worker_id and worker.worker_id == pinned_worker_id) else 1
        # Spare-compute endpoints (e.g. embodied robots) rank behind dedicated workers unless pinned
        spare_penalty = 1 if (worker.spare_compute_only and is_pinned != 0) else 0
        if effective_mode == FabricPolicyMode.PERFORMANCE:
            locality_rank = {
                WorkerLocality.CLOUD: 0,
                WorkerLocality.LOCAL: 1,
                WorkerLocality.LAN: 2,
            }[worker.locality]
        else:
            locality_rank = {
                WorkerLocality.LOCAL: 0,
                WorkerLocality.LAN: 1,
                WorkerLocality.CLOUD: 2,
            }[worker.locality]
        return (is_pinned, spare_penalty, locality_rank, -worker.priority, worker.worker_id)

    def resolve(
        self,
        capability: FabricCapability,
        *,
        agent_id: str | None = None,
        require_structured_output: bool = False,
        required_voice_id: str | None = None,
    ) -> FabricRouteVerdict:
        now = float(self._clock())
        effective_mode = self.policy.effective_mode_for(capability)
        pinned_worker_id = (
            self.policy.agent_worker_pins.get((agent_id, capability))
            if agent_id
            else None
        )

        ordered = sorted(
            self._workers.values(),
            key=lambda w: self._sort_key(
                w,
                effective_mode=effective_mode,
                pinned_worker_id=pinned_worker_id,
            ),
        )

        considered: list[str] = []
        rejected: dict[str, str] = {}
        selected: FabricWorkerSpec | None = None
        first_capable_rejected = False

        for worker in ordered:
            if capability not in worker.capabilities:
                continue
            considered.append(worker.worker_id)
            reason = worker.rejection_reason(
                capability=capability,
                effective_mode=effective_mode,
                require_structured_output=require_structured_output,
                required_voice_id=required_voice_id,
                now=now,
            )
            if reason is not None:
                rejected[worker.worker_id] = reason
                if selected is None:
                    first_capable_rejected = True
                continue
            if selected is None:
                selected = worker

        return FabricRouteVerdict(
            capability=capability,
            effective_mode=effective_mode,
            selected_worker_id=selected.worker_id if selected else None,
            selected_locality=selected.locality if selected else None,
            fallback_used=bool(selected is not None and first_capable_rejected),
            candidates_considered=tuple(considered),
            rejected_reasons=rejected,
        )


_DEFAULT_FABRIC_ROUTER: CapabilityFabricRouter | None = None


def get_default_fabric_router() -> CapabilityFabricRouter:
    """Return the process-wide CapabilityFabricRouter instance (#2371)."""
    global _DEFAULT_FABRIC_ROUTER
    if _DEFAULT_FABRIC_ROUTER is None:
        _DEFAULT_FABRIC_ROUTER = CapabilityFabricRouter()
    return _DEFAULT_FABRIC_ROUTER


def set_default_fabric_router(router: CapabilityFabricRouter | None) -> None:
    """Override or reset the process-wide CapabilityFabricRouter instance (#2371)."""
    global _DEFAULT_FABRIC_ROUTER
    _DEFAULT_FABRIC_ROUTER = router

