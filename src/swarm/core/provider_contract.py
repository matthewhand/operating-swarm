"""Unified Provider Plugin Contract (#2768).

Defines the single protocol and normalized data schemas spanning API/vendor
providers, CLI drivers, ACP adapters, and remote agent harnesses so downstream
work (#2763 capability-gated tabs, #2764 model picker, #2767 verified defaults,
and #2769 quota guardrails) can rely on one predictable contract instead of
ad-hoc per-provider branches.

This module is intentionally additive in Phase 1: existing registries
(``provider_vendors``, ``cli_registry``, ``remote_harness`` / ``remotes``)
remain authoritative while adapters project them onto this contract.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, runtime_checkable

ProviderKind = Literal["api", "cli", "acp", "remote"]
UsageSource = Literal["live_api", "cli_probe", "local_ledger", "unsupported"]
UsageEventKind = Literal["turn_usage", "acp_usage_update", "estimate", "manual"]


@dataclass(frozen=True)
class ProviderCapabilities:
    """Normalized capability flags for a provider plugin."""

    chat: bool = True
    inbox: bool = False
    team: bool = False
    background_work: bool = False
    detach_tool: bool = False
    streaming: bool = True
    model_selection: bool = False
    sessions: bool = False
    tasks: bool = False
    routines: bool = False
    usage_probe: bool = False

    def as_dict(self) -> dict[str, bool]:
        return {
            "chat": self.chat,
            "inbox": self.inbox,
            "team": self.team,
            "background_work": self.background_work,
            "detach_tool": self.detach_tool,
            "streaming": self.streaming,
            "model_selection": self.model_selection,
            "sessions": self.sessions,
            "tasks": self.tasks,
            "routines": self.routines,
            "usage_probe": self.usage_probe,
        }


@dataclass(frozen=True)
class ProviderAuthStatus:
    """Normalized authentication state (never carries secret values)."""

    configured: bool
    authenticated: bool | None = None
    hint: str = ""
    error: str = ""

    def as_dict(self) -> dict[str, Any]:
        return {
            "configured": self.configured,
            "authenticated": self.authenticated,
            "hint": self.hint,
            "error": self.error,
        }


@dataclass(frozen=True)
class ProviderHealth:
    """Normalized provider health snapshot."""

    ok: bool
    status: str = "unknown"
    detail: str = ""
    latency_ms: float | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "status": self.status,
            "detail": self.detail,
            "latency_ms": self.latency_ms,
        }


@dataclass(frozen=True)
class ProviderModelInfo:
    """Normalized model catalog entry returned by ``list_models()``."""

    id: str
    label: str = ""
    is_default: bool = False
    context_window: int | None = None
    source: str = "catalog"

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "label": self.label or self.id,
            "is_default": self.is_default,
            "context_window": self.context_window,
            "source": self.source,
        }


@dataclass(frozen=True)
class ProviderUsageSnapshot:
    """Normalized account/window quota probe result for ``get_provider_usage()``."""

    provider_id: str
    source: UsageSource = "unsupported"
    percent_used: float | None = None
    spend_usd: float | None = None
    tokens_used: int | None = None
    reset_at: str | None = None
    window: str = ""
    freshness_seconds: float | None = None
    detail: str = ""

    @classmethod
    def unsupported(cls, provider_id: str, detail: str = "") -> ProviderUsageSnapshot:
        return cls(provider_id=provider_id, source="unsupported", detail=detail)

    def as_dict(self) -> dict[str, Any]:
        return {
            "provider_id": self.provider_id,
            "source": self.source,
            "percent_used": self.percent_used,
            "spend_usd": self.spend_usd,
            "tokens_used": self.tokens_used,
            "reset_at": self.reset_at,
            "window": self.window,
            "freshness_seconds": self.freshness_seconds,
            "detail": self.detail,
        }


@dataclass(frozen=True)
class NormalizedUsageEvent:
    """Per-turn or per-session usage payload (incl. ACP ``usage_update``)."""

    provider_id: str
    session_id: str = ""
    model: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    context_used: int | None = None
    context_limit: int | None = None
    estimated_usd: float | None = None
    source: UsageSource = "local_ledger"
    event_kind: UsageEventKind = "turn_usage"
    metadata: dict[str, Any] = field(default_factory=dict)

    @property
    def total_tokens(self) -> int:
        return max(0, self.input_tokens) + max(0, self.output_tokens)

    @classmethod
    def from_acp_usage_update(
        cls,
        provider_id: str,
        payload: dict[str, Any],
        *,
        session_id: str = "",
        model: str = "",
    ) -> NormalizedUsageEvent:
        """Normalize an ACP ``usage_update`` notification payload."""
        used = payload.get("used")
        size = payload.get("size")
        cost = payload.get("cost") if isinstance(payload.get("cost"), dict) else {}
        amount = cost.get("amount")
        return cls(
            provider_id=provider_id,
            session_id=session_id or str(payload.get("sessionId") or ""),
            model=model or str(payload.get("model") or ""),
            input_tokens=int(payload.get("inputTokens") or payload.get("input_tokens") or 0),
            output_tokens=int(payload.get("outputTokens") or payload.get("output_tokens") or 0),
            cached_tokens=int(payload.get("cachedTokens") or payload.get("cached_tokens") or 0),
            context_used=int(used) if isinstance(used, (int, float)) else None,
            context_limit=int(size) if isinstance(size, (int, float)) else None,
            estimated_usd=float(amount) if isinstance(amount, (int, float)) else None,
            source="cli_probe",
            event_kind="acp_usage_update",
            metadata={k: v for k, v in payload.items() if k not in {"used", "size", "cost"}},
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "provider_id": self.provider_id,
            "session_id": self.session_id,
            "model": self.model,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cached_tokens": self.cached_tokens,
            "total_tokens": self.total_tokens,
            "context_used": self.context_used,
            "context_limit": self.context_limit,
            "estimated_usd": self.estimated_usd,
            "source": self.source,
            "event_kind": self.event_kind,
            "metadata": dict(self.metadata),
        }


@dataclass(frozen=True)
class PreflightRequest:
    """Input to the single pre-flight execution hook before dispatching work."""

    provider_id: str
    kind: ProviderKind
    operation: Literal["chat_turn", "background_job", "team_fanout", "subagent_run"] = "chat_turn"
    session_id: str = ""
    model: str = ""
    estimated_tokens: int = 0
    fanout_count: int = 1


@dataclass(frozen=True)
class PreflightDecision:
    """Outcome of ``preflight_execution()`` (used by #2769 quota guardrails)."""

    allowed: bool = True
    code: str = "ok"
    reason: str = ""
    warning: str = ""
    retry_after_seconds: float | None = None
    provider_usage: ProviderUsageSnapshot | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "allowed": self.allowed,
            "code": self.code,
            "reason": self.reason,
            "warning": self.warning,
            "retry_after_seconds": self.retry_after_seconds,
            "provider_usage": self.provider_usage.as_dict() if self.provider_usage else None,
        }


class PreflightHook(Protocol):
    """Pluggable policy/limit check invoked at the single pre-flight choke point."""

    def __call__(self, request: PreflightRequest) -> PreflightDecision: ...


@runtime_checkable
class ProviderPlugin(Protocol):
    """Unified Provider Plugin Contract across API, CLI, ACP, and Remote families."""

    provider_id: str
    kind: ProviderKind
    display_name: str

    def capabilities(self) -> ProviderCapabilities: ...

    def auth_status(self) -> ProviderAuthStatus: ...

    def health_check(self) -> ProviderHealth: ...

    def list_models(self) -> list[ProviderModelInfo]: ...

    def get_provider_usage(self) -> ProviderUsageSnapshot: ...

    def preflight_execution(self, request: PreflightRequest) -> PreflightDecision: ...


def run_preflight_execution(
    request: PreflightRequest,
    hooks: list[PreflightHook] | tuple[PreflightHook, ...] = (),
) -> PreflightDecision:
    """Single pre-flight choke point across chat, background jobs, team, and subagents.

    Runs each registered hook in order; returns the first blocking decision or
    an allowed decision carrying the latest warning if any.
    """
    last_warning = ""
    last_usage: ProviderUsageSnapshot | None = None
    for hook in hooks:
        decision = hook(request)
        if decision.provider_usage is not None:
            last_usage = decision.provider_usage
        if decision.warning:
            last_warning = decision.warning
        if not decision.allowed:
            return decision
    return PreflightDecision(
        allowed=True,
        code="ok",
        warning=last_warning,
        provider_usage=last_usage,
    )


class _BaseProviderAdapter:
    """Shared default hooks for adapters wrapping legacy registries."""

    provider_id: str
    kind: ProviderKind
    display_name: str

    def __init__(self, provider_id: str, kind: ProviderKind, display_name: str) -> None:
        self.provider_id = provider_id
        self.kind = kind
        self.display_name = display_name

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities()

    def auth_status(self) -> ProviderAuthStatus:
        return ProviderAuthStatus(configured=True, authenticated=None)

    def health_check(self) -> ProviderHealth:
        return ProviderHealth(ok=True, status="unknown")

    def list_models(self) -> list[ProviderModelInfo]:
        return []

    def get_provider_usage(self) -> ProviderUsageSnapshot:
        return ProviderUsageSnapshot.unsupported(
            self.provider_id,
            detail="Live usage probe not implemented for this provider.",
        )

    def preflight_execution(self, request: PreflightRequest) -> PreflightDecision:
        return run_preflight_execution(request)

    def descriptor(self) -> dict[str, Any]:
        return {
            "provider_id": self.provider_id,
            "kind": self.kind,
            "display_name": self.display_name,
            "capabilities": self.capabilities().as_dict(),
            "auth": self.auth_status().as_dict(),
        }


class VendorProviderAdapter(_BaseProviderAdapter):
    """Projects a ``VendorSpec`` from ``swarm.core.provider_vendors`` onto the contract."""

    def __init__(self, spec: Any) -> None:
        super().__init__(
            provider_id=str(getattr(spec, "key", "")),
            kind="api",
            display_name=str(getattr(spec, "label", "") or getattr(spec, "key", "")),
        )
        self._spec = spec

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            chat=True,
            inbox=True,
            team=True,
            background_work=True,
            detach_tool=True,
            streaming=True,
            model_selection=True,
            sessions=True,
            tasks=True,
            routines=False,
            usage_probe=self.provider_id in {"litellm", "openrouter"},
        )

    def auth_status(self) -> ProviderAuthStatus:
        hint = str(getattr(self._spec, "env_hint", "") or "")
        return ProviderAuthStatus(configured=True, authenticated=None, hint=hint)


class CliProviderAdapter(_BaseProviderAdapter):
    """Projects a ``BaseCliAgent`` driver from ``swarm.core.cli_registry`` onto the contract."""

    def __init__(self, name: str, driver: Any, *, acp_capable: bool = False) -> None:
        super().__init__(
            provider_id=name,
            kind="acp" if acp_capable else "cli",
            display_name=str(getattr(driver, "display_name", "") or name),
        )
        self._driver = driver

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            chat=True,
            inbox=False,
            team=True,
            background_work=True,
            detach_tool=False,
            streaming=True,
            model_selection=True,
            sessions=True,
            tasks=False,
            routines=False,
            usage_probe=False,
        )


class RemoteProviderAdapter(_BaseProviderAdapter):
    """Projects a remote harness spec from ``swarm.core.remote_harness`` onto the contract."""

    def __init__(self, kind_key: str, label: str, remote_caps: Any | None = None) -> None:
        super().__init__(
            provider_id=kind_key,
            kind="remote",
            display_name=label or kind_key,
        )
        self._remote_caps = remote_caps

    def capabilities(self) -> ProviderCapabilities:
        rc = self._remote_caps
        if isinstance(rc, dict):
            sessions = bool(rc.get("sessions", False))
            tasks = bool(rc.get("tasks", False))
            routines = bool(rc.get("routines", False))
            send = bool(rc.get("send", True))
        elif rc is not None:
            sessions = bool(getattr(rc, "sessions", False))
            tasks = bool(getattr(rc, "tasks", False))
            routines = bool(getattr(rc, "routines", False))
            send = bool(getattr(rc, "send", True))
        else:
            sessions = False
            tasks = False
            routines = False
            send = True
        return ProviderCapabilities(
            chat=send and not (tasks and not sessions),
            inbox=tasks,
            team=send,
            background_work=False,
            detach_tool=False,
            streaming=False,
            model_selection=False,
            sessions=sessions,
            tasks=tasks,
            routines=routines,
            usage_probe=False,
        )


def build_provider_inventory() -> list[ProviderPlugin]:
    """Return contract adapters for all registered vendors, CLI drivers, and remote kinds."""
    items: list[ProviderPlugin] = []

    from swarm.core.provider_vendors import enabled_vendors

    for spec in enabled_vendors():
        items.append(VendorProviderAdapter(spec))

    from swarm.core.cli_registry import get_cli_registry

    registry = get_cli_registry()
    for name in registry.names():
        driver = registry.get(name)
        if driver is not None:
            items.append(CliProviderAdapter(name, driver))

    from swarm.core.remotes import kind_catalog

    for row in kind_catalog():
        if isinstance(row, dict):
            key = str(row.get("kind") or row.get("id") or "").strip()
            label = str(row.get("label") or key)
            if key:
                items.append(RemoteProviderAdapter(key, label, row.get("capabilities")))

    return items
