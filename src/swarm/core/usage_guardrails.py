"""Per-provider & per-session usage ledger and quota guardrails (#2769)."""

from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass
from typing import Any

from swarm.core.provider_contract import (
    NormalizedUsageEvent,
    PreflightDecision,
    PreflightRequest,
    ProviderUsageSnapshot,
)


@dataclass(frozen=True)
class ProviderQuotaLimit:
    """Self-imposed soft warning and hard stop thresholds for one provider."""

    provider_id: str
    unit: str = "tokens"  # "percent" | "tokens" | "usd"
    soft_warning: float | None = None
    hard_stop: float | None = None
    fanout_hard_stop: float | None = None
    window_seconds: float = 86400.0 * 7


@dataclass(frozen=True)
class SessionQuotaLimit:
    """Per-session cap (global default or per-session override)."""

    max_tokens: int | None = None
    max_usd: float | None = None
    max_context_percent: float | None = None
    soft_warning_ratio: float = 0.75


@dataclass
class _LedgerRow:
    ts: float
    event: NormalizedUsageEvent


class LocalUsageLedger:
    """Thread-safe rolling-window usage ledger (Phase 1 fallback for #2769)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._rows: list[_LedgerRow] = []

    def record(self, event: NormalizedUsageEvent, *, now: float | None = None) -> None:
        ts = time.time() if now is None else float(now)
        with self._lock:
            self._rows.append(_LedgerRow(ts=ts, event=event))

    def provider_totals(
        self,
        provider_id: str,
        *,
        window_seconds: float = 86400.0 * 7,
        now: float | None = None,
    ) -> dict[str, Any]:
        ts_now = time.time() if now is None else float(now)
        cutoff = ts_now - max(0.0, window_seconds)
        tokens = 0
        spend = 0.0
        saw_row = False
        saw_unpriced = False
        with self._lock:
            for row in self._rows:
                if row.ts >= cutoff and row.event.provider_id == provider_id:
                    saw_row = True
                    tokens += row.event.total_tokens
                    if row.event.estimated_usd is None:
                        saw_unpriced = True
                    else:
                        spend += row.event.estimated_usd
        # No rows is a known zero. One unpriced row makes the total unknown,
        # including when other rows in the window carried a price.
        spend_usd = None if (saw_row and saw_unpriced) else round(spend, 6)
        return {
            "provider_id": provider_id,
            "tokens": tokens,
            "spend_usd": spend_usd,
            "spend_known": spend_usd is not None,
        }

    def session_totals(self, session_id: str) -> dict[str, Any]:
        tokens = 0
        spend = 0.0
        saw_row = False
        saw_unpriced = False
        ctx_used: int | None = None
        ctx_limit: int | None = None
        with self._lock:
            for row in self._rows:
                if row.event.session_id == session_id:
                    saw_row = True
                    tokens += row.event.total_tokens
                    if row.event.estimated_usd is None:
                        saw_unpriced = True
                    else:
                        spend += row.event.estimated_usd
                    if row.event.context_used is not None:
                        ctx_used = row.event.context_used
                    if row.event.context_limit is not None:
                        ctx_limit = row.event.context_limit
        ctx_pct = (
            (ctx_used / ctx_limit) * 100.0
            if ctx_used is not None and ctx_limit and ctx_limit > 0
            else None
        )
        # No rows is a known zero. One unpriced row makes the total unknown,
        # including when other rows in the session carried a price.
        spend_usd = None if (saw_row and saw_unpriced) else round(spend, 6)
        return {
            "session_id": session_id,
            "tokens": tokens,
            "spend_usd": spend_usd,
            "context_used": ctx_used,
            "context_limit": ctx_limit,
            "context_percent": ctx_pct,
        }

    def list_provider_ids(self) -> list[str]:
        with self._lock:
            return sorted({row.event.provider_id for row in self._rows if row.event.provider_id})

    def list_session_ids(self) -> list[str]:
        with self._lock:
            return sorted({row.event.session_id for row in self._rows if row.event.session_id})


def _metered_value(snapshot: ProviderUsageSnapshot, unit: str, estimated_tokens: int) -> float | None:
    """The number a cap compares against, or None when that unit was not measured.

    ``None`` is unknown. It must not become zero: a hard stop compared with
    zero would allow the turn and report the provider as unused.
    """
    if unit == "percent":
        return None if snapshot.percent_used is None else float(snapshot.percent_used)
    if unit == "usd":
        return None if snapshot.spend_usd is None else float(snapshot.spend_usd)
    if snapshot.tokens_used is None:
        return None
    return float(snapshot.tokens_used) + max(0, estimated_tokens)


def make_quota_preflight_hook(
    ledger: LocalUsageLedger,
    *,
    provider_limits: dict[str, ProviderQuotaLimit] | None = None,
    session_limit: SessionQuotaLimit | None = None,
    live_usage_fn: Any | None = None,
):
    """Build a #2768-compatible pre-flight hook enforcing soft warnings and hard stops."""
    limits = dict(provider_limits or {})

    def _hook(req: PreflightRequest) -> PreflightDecision:
        warnings: list[str] = []
        snapshot: ProviderUsageSnapshot | None = None

        rule = limits.get(req.provider_id)
        if rule is not None:
            totals = ledger.provider_totals(req.provider_id, window_seconds=rule.window_seconds)
            if callable(live_usage_fn):
                maybe = live_usage_fn(req.provider_id)
                if isinstance(maybe, ProviderUsageSnapshot):
                    snapshot = maybe
            if snapshot is None:
                spend = totals["spend_usd"]
                snapshot = ProviderUsageSnapshot(
                    provider_id=req.provider_id,
                    source="local_ledger",
                    tokens_used=int(totals["tokens"]),
                    spend_usd=None if spend is None else float(spend),
                )

            current = _metered_value(snapshot, rule.unit, req.estimated_tokens)
            is_heavy = req.operation in {"team_fanout", "background_job", "subagent_run"} or req.fanout_count > 1
            hard = rule.fanout_hard_stop if (is_heavy and rule.fanout_hard_stop is not None) else rule.hard_stop
            if current is None and (hard is not None or rule.soft_warning is not None):
                # A configured cap with no measurement fails closed on a hard
                # stop. Treating the missing sample as zero would dispatch.
                if hard is not None:
                    return PreflightDecision(
                        allowed=False,
                        code="quota_unknown",
                        reason=(
                            f"Provider {req.provider_id} {rule.unit} usage is unknown, "
                            "so the hard stop cannot be applied."
                        ),
                        provider_usage=snapshot,
                    )
                warnings.append(f"Provider {req.provider_id} {rule.unit} usage is unknown.")
            elif current is not None:
                if hard is not None and current >= hard:
                    code = "provider_fanout_hard_stop" if (is_heavy and rule.fanout_hard_stop is not None) else "provider_quota_hard_stop"
                    return PreflightDecision(
                        allowed=False,
                        code=code,
                        reason=f"Provider {req.provider_id} reached {current:g} {rule.unit} (cap {hard:g} {rule.unit}).",
                        provider_usage=snapshot,
                    )
                if rule.soft_warning is not None and current >= rule.soft_warning:
                    warnings.append(
                        f"Provider {req.provider_id} nearing limit: {current:g}/{hard if hard is not None else '?'} {rule.unit}."
                    )

        if session_limit is not None and req.session_id:
            st = ledger.session_totals(req.session_id)
            ratio = session_limit.soft_warning_ratio if session_limit.soft_warning_ratio is not None else 0.75
            if session_limit.max_tokens is not None:
                used_tokens = st["tokens"] + max(0, req.estimated_tokens)
                if used_tokens >= session_limit.max_tokens:
                    return PreflightDecision(
                        allowed=False,
                        code="session_token_hard_stop",
                        reason=f"Session {req.session_id} reached token limit ({st['tokens']}/{session_limit.max_tokens}).",
                        provider_usage=snapshot,
                    )
                if used_tokens >= session_limit.max_tokens * ratio:
                    warnings.append(
                        f"Session {req.session_id} nearing token limit: {used_tokens}/{session_limit.max_tokens}."
                    )
            if session_limit.max_usd is not None and st["spend_usd"] is None:
                return PreflightDecision(
                    allowed=False,
                    code="quota_unknown",
                    reason=(
                        f"Session {req.session_id} spend is unknown, "
                        "so the hard stop cannot be applied."
                    ),
                    provider_usage=snapshot,
                )
            if session_limit.max_usd is not None and st["spend_usd"] is not None:
                if st["spend_usd"] >= session_limit.max_usd:
                    return PreflightDecision(
                        allowed=False,
                        code="session_spend_hard_stop",
                        reason=f"Session {req.session_id} reached spend limit (${st['spend_usd']:.4f}/${session_limit.max_usd:.4f}).",
                        provider_usage=snapshot,
                    )
                if st["spend_usd"] >= session_limit.max_usd * ratio:
                    warnings.append(
                        f"Session {req.session_id} nearing spend limit: ${st['spend_usd']:.4f}/${session_limit.max_usd:.4f}."
                    )
            if session_limit.max_context_percent is not None and st["context_percent"] is None:
                # The sample arrives from the turn itself. Missing is not zero,
                # and refusing here would make the cap impossible to satisfy.
                warnings.append(
                    f"Session {req.session_id} context usage is unknown."
                )
            elif session_limit.max_context_percent is not None and st["context_percent"] is not None:
                if st["context_percent"] >= session_limit.max_context_percent:
                    return PreflightDecision(
                        allowed=False,
                        code="session_context_hard_stop",
                        reason=f"Session {req.session_id} context at {st['context_percent']:.1f}% (cap {session_limit.max_context_percent:.1f}%).",
                        provider_usage=snapshot,
                    )
                if st["context_percent"] >= session_limit.max_context_percent * ratio:
                    warnings.append(
                        f"Session {req.session_id} nearing context limit: {st['context_percent']:.1f}%/{session_limit.max_context_percent:.1f}%."
                    )

        return PreflightDecision(
            allowed=True,
            code="ok",
            warning=" ".join(warnings),
            provider_usage=snapshot,
        )

    return _hook


_LIVE_PROBE_CACHE: dict[tuple[str, str, bytes], tuple[float, ProviderUsageSnapshot]] = {}
# Bound synchronization overhead independently of provider/account count.
_PROBE_LOCKS = tuple(threading.Lock() for _ in range(32))


def probe_litellm_key_usage(
    provider_id: str,
    *,
    base_url: str,
    api_key: str,
    ttl_seconds: float = 60.0,
    timeout: float = 5.0,
    http_get: Any | None = None,
    now: float | None = None,
) -> ProviderUsageSnapshot:
    """Query LiteLLM ``GET /key/info`` with a short TTL cache (#2769).

    Never logs or returns ``api_key``. Returns ``source="unsupported"`` if the
    endpoint is unreachable or missing expected budget fields.
    """
    import hashlib

    identity = (provider_id, base_url.rstrip("/"), hashlib.sha256(api_key.encode()).digest())
    with _PROBE_LOCKS[hash(identity) % len(_PROBE_LOCKS)]:
        return _probe_locked(identity, api_key, ttl_seconds, timeout, http_get, now)


def _probe_locked(identity, api_key, ttl_seconds, timeout, http_get, now):
    provider_id, base_url, _ = identity
    import json
    import urllib.request

    ts_now = time.time() if now is None else float(now)
    cached = _LIVE_PROBE_CACHE.get(identity)
    if cached is not None and 0 <= ts_now - cached[0] < ttl_seconds:
        return cached[1].__class__(
            **{**cached[1].as_dict(), "freshness_seconds": round(ts_now - cached[0], 2)}
        )

    url = f"{base_url.rstrip(chr(47))}/key/info"
    try:
        if http_get is not None:
            data = http_get(url, {"Authorization": f"Bearer {api_key}"}, timeout)
        else:
            req = urllib.request.Request(url, headers={"Authorization": f"Bearer {api_key}"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:  # noqa: BLE001 — degrade honestly
        return ProviderUsageSnapshot.unsupported(provider_id, detail=f"LiteLLM probe failed: {type(exc).__name__}")

    info = data.get("info") if isinstance(data, dict) and isinstance(data.get("info"), dict) else data
    if not isinstance(info, dict):
        return ProviderUsageSnapshot.unsupported(provider_id, detail="Unexpected LiteLLM /key/info payload")

    spend = info.get("spend")
    max_budget = info.get("max_budget")
    pct = None
    if isinstance(spend, (int, float)) and isinstance(max_budget, (int, float)) and max_budget > 0:
        pct = round((float(spend) / float(max_budget)) * 100.0, 2)
    snap = ProviderUsageSnapshot(
        provider_id=provider_id,
        source="live_api",
        percent_used=pct,
        spend_usd=float(spend) if isinstance(spend, (int, float)) else None,
        reset_at=str(info.get("budget_reset_at")) if info.get("budget_reset_at") else None,
        window=str(info.get("budget_duration") or ""),
        freshness_seconds=0.0,
    )
    _LIVE_PROBE_CACHE[identity] = (ts_now, snap)
    return snap


def ingest_acp_usage_update(
    ledger: LocalUsageLedger,
    provider_id: str,
    payload: dict[str, Any],
    *,
    session_id: str = "",
    model: str = "",
) -> NormalizedUsageEvent:
    """Normalize and record an ACP ``usage_update`` notification into the ledger."""
    event = NormalizedUsageEvent.from_acp_usage_update(
        provider_id,
        payload,
        session_id=session_id,
        model=model,
    )
    if isinstance(ledger, LocalUsageLedger):
        ledger.record(event)
        return event

    from swarm.core.dispatch_usage import active_leg

    leg = active_leg.get()
    hold = leg.hold if leg and leg.provider == provider_id and leg.session == session_id else None
    # Only a stable provider event identifier is safe to deduplicate.
    # Identical token counts can be legitimate consecutive reports.
    receipt = None
    event_id = payload.get("eventId")
    if isinstance(event_id, str) and event_id:
        import hashlib
        import json

        identity = json.dumps([provider_id, event.session_id, payload.get("sessionId"), event_id])
        receipt = hashlib.sha256(identity.encode()).hexdigest()
    ledger.record(event, receipt=receipt, hold=hold)
    return event


_DEFAULT_LEDGER = LocalUsageLedger()
_LIMITS_LOCK = threading.Lock()
_PROVIDER_LIMITS: dict[str, ProviderQuotaLimit] = {}
_SESSION_LIMIT: SessionQuotaLimit | None = None
_VALID_UNITS = frozenset({"percent", "tokens", "usd"})


def shared_ledger():
    path = os.environ.get("SWARM_USAGE_DB")
    if not path:
        return None
    from swarm.core.usage_store import SharedUsageLedger

    return SharedUsageLedger(path)


def get_default_ledger():
    """A configured journal must never silently fall back to empty counters."""
    return shared_ledger() or _DEFAULT_LEDGER


def get_quota_limits() -> tuple[dict[str, ProviderQuotaLimit], SessionQuotaLimit | None]:
    if store := shared_ledger():
        return store.limits()
    with _LIMITS_LOCK:
        return dict(_PROVIDER_LIMITS), _SESSION_LIMIT


def set_quota_limits(
    *,
    provider_limits: dict[str, ProviderQuotaLimit] | None = None,
    session_limit: SessionQuotaLimit | None = None,
    update_session_limit: bool = False,
    replace: bool = False,
) -> tuple[dict[str, ProviderQuotaLimit], SessionQuotaLimit | None]:
    """Update the selected quota policy atomically."""
    if store := shared_ledger():
        return store.configure(provider_limits, session_limit, update_session_limit, replace)
    global _SESSION_LIMIT
    with _LIMITS_LOCK:
        if replace:
            _PROVIDER_LIMITS.clear()
        if provider_limits is not None:
            for pid, rule in provider_limits.items():
                if not isinstance(pid, str) or not pid.strip():
                    raise ValueError("provider_id must be a non-empty string.")
                if rule.unit not in _VALID_UNITS:
                    raise ValueError(f"Unsupported limit unit: {rule.unit!r}.")
                _PROVIDER_LIMITS[pid.strip()] = rule
        if replace or update_session_limit or session_limit is not None:
            _SESSION_LIMIT = session_limit
        return dict(_PROVIDER_LIMITS), _SESSION_LIMIT


def clear_quota_limits() -> None:
    """Clear configured limits without discarding recorded usage."""
    if store := shared_ledger():
        store.configure({}, None, True, True)
        return
    global _SESSION_LIMIT
    with _LIMITS_LOCK:
        _PROVIDER_LIMITS.clear()
        _SESSION_LIMIT = None


def serialize_provider_limit(rule: ProviderQuotaLimit) -> dict[str, Any]:
    """Serialize a ProviderQuotaLimit without any secret fields."""
    return {
        "provider_id": rule.provider_id,
        "unit": rule.unit,
        "soft_warning": rule.soft_warning,
        "hard_stop": rule.hard_stop,
        "fanout_hard_stop": rule.fanout_hard_stop,
        "window_seconds": rule.window_seconds,
    }


def serialize_session_limit(rule: SessionQuotaLimit | None) -> dict[str, Any] | None:
    """Serialize a SessionQuotaLimit (or None when unconfigured)."""
    if rule is None:
        return None
    return {
        "max_tokens": rule.max_tokens,
        "max_usd": rule.max_usd,
        "max_context_percent": rule.max_context_percent,
        "soft_warning_ratio": rule.soft_warning_ratio,
    }


def build_usage_summary(
    *,
    ledger: LocalUsageLedger | None = None,
    session_id: str = "",
    window_seconds: float = 86400.0 * 7,
    now: float | None = None,
) -> dict[str, Any]:
    """Build a secret-free per-provider and per-session usage snapshot."""
    active_ledger = ledger if ledger is not None else get_default_ledger()
    provider_limits, session_limit = get_quota_limits()
    provider_ids = sorted(set(active_ledger.list_provider_ids()) | set(provider_limits.keys()))
    providers: list[dict[str, Any]] = []
    for pid in provider_ids:
        rule = provider_limits.get(pid)
        win = rule.window_seconds if rule is not None else window_seconds
        totals = active_ledger.provider_totals(pid, window_seconds=win, now=now)
        providers.append(
            {
                "provider_id": pid,
                "tokens": totals["tokens"],
                "spend_usd": totals["spend_usd"],
                "spend_known": totals["spend_known"],
                "percent": None,
                "window_seconds": win,
                "limit": serialize_provider_limit(rule) if rule is not None else None,
            }
        )
    session_data: dict[str, Any] | None = None
    if session_id:
        session_data = active_ledger.session_totals(session_id)
    return {
        "object": "usage_summary",
        "storage": "process" if isinstance(active_ledger, LocalUsageLedger) else "shared_local",
        "window_seconds": window_seconds,
        "providers": providers,
        "session": session_data,
        "session_limit": serialize_session_limit(session_limit),
    }


def evaluate_preflight(
    *,
    provider_id: str,
    kind: str = "api",
    operation: str = "chat_turn",
    session_id: str = "",
    model: str = "",
    estimated_tokens: int = 0,
    fanout_count: int = 1,
    ledger: LocalUsageLedger | None = None,
    live_usage_fn: Any | None = None,
) -> PreflightDecision:
    """Evaluate configured quota guardrails before dispatching work (#2769).

    Defaults safely to permissive (allowed, no warning) when no limits are
    configured so existing traffic and tests are unaffected.
    """
    from swarm.core.provider_contract import run_preflight_execution

    provider_limits, session_limit = get_quota_limits()
    if not provider_limits and session_limit is None:
        return PreflightDecision(allowed=True, code="ok")
    active_ledger = ledger if ledger is not None else get_default_ledger()
    hook = make_quota_preflight_hook(
        active_ledger,
        provider_limits=provider_limits,
        session_limit=session_limit,
        live_usage_fn=live_usage_fn,
    )
    req = PreflightRequest(
        provider_id=provider_id,
        kind=kind,  # type: ignore[arg-type]
        operation=operation,  # type: ignore[arg-type]
        session_id=session_id,
        model=model,
        estimated_tokens=estimated_tokens,
        fanout_count=fanout_count,
    )
    return run_preflight_execution(req, hooks=(hook,))
