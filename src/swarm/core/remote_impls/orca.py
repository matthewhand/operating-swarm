"""Read-only local Orca remote implementation (bounded v1.4.299 metadata)."""

from __future__ import annotations

import importlib
import time
from typing import TYPE_CHECKING, Any

from swarm.core.orca_metadata import collect_metadata

if TYPE_CHECKING:
    from swarm.core.remotes import HealthResult, OperateResult, RemoteSpec

R: Any = importlib.import_module("swarm.core.remotes")

__all__ = ["_orca_health", "_orca_unsupported"]

_READINESS_COPY = {
    "ready": "Local Orca runtime ready",
    "starting": "Local Orca runtime starting",
    "degraded": "Local Orca runtime degraded (graph_not_ready)",
}


def _normalized_inventory(snapshot: dict[str, Any]) -> dict[str, Any]:
    agents = snapshot.get("agents") if isinstance(snapshot.get("agents"), dict) else {}
    complete = agents.get("complete") is True
    return {
        "total": agents.get("total") if complete else None,
        "active": agents.get("active") if complete else None,
        "idle": agents.get("idle") if complete else None,
        "attention": agents.get("attention") if complete else None,
        "complete": complete,
        "scope": str(snapshot.get("scope") or "local"),
        "reason": str(agents.get("reason") or ""),
    }


def _orca_health(
    spec: RemoteSpec,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
) -> HealthResult:
    """Probe the host-local ``orca-ide`` CLI for redacted status & counts."""
    started = time.monotonic()
    snapshot = collect_metadata(timeout_s=timeout, remote_id=spec.id)
    latency_ms = int((time.monotonic() - started) * 1000)
    status = str(snapshot.get("status") or "unknown")
    readiness = str(snapshot.get("readiness") or "unknown")
    reason = str(snapshot.get("reason") or "collection_failed")

    if status == "online":
        inventory = _normalized_inventory(snapshot)
        base_detail = _READINESS_COPY.get(readiness, "Local Orca runtime online")
        detail = (
            base_detail
            if inventory["complete"]
            else f"{base_detail}; inventory incomplete ({inventory['reason'] or reason})"
        )
        return R.HealthResult(
            remote=spec.id,
            ok=True,
            state="UP",
            detail=detail,
            version=snapshot.get("runtime_version"),
            latency_ms=latency_ms,
            url="local",
            remote_kind="orca",
            inventory=inventory,
        )

    if status == "offline":
        return R.HealthResult(
            remote=spec.id,
            ok=False,
            state="DOWN",
            detail=f"Local Orca runtime offline ({reason})",
            latency_ms=latency_ms,
            url="local",
            remote_kind="orca",
        )

    if reason == "binary_unavailable":
        return R.HealthResult(
            remote=spec.id,
            ok=False,
            state="UNKNOWN",
            detail=(
                "orca-ide binary not found on host "
                "(install Orca or set SWARM_ORCA_IDE_BINARY on the host)"
            ),
            latency_ms=latency_ms,
            url="local",
            gap="orca_binary_unavailable",
            remote_kind="orca",
        )

    return R.HealthResult(
        remote=spec.id,
        ok=False,
        state="UNKNOWN",
        detail=f"Local Orca metadata unavailable ({reason})",
        latency_ms=latency_ms,
        url="local",
        remote_kind="orca",
    )


def _orca_unsupported(spec: RemoteSpec, op: str) -> OperateResult:
    """Orca is a read-only metadata connection; list and send are disabled."""
    return R.OperateResult(
        remote=spec.id,
        op=op,
        ok=False,
        detail=(
            "Orca is a read-only local metadata connection; "
            "list and send are not supported."
        ),
        gap="orca_read_only",
    )
