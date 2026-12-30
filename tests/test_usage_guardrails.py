"""Unit tests for #2769 usage ledger and quota pre-flight guardrails."""

from __future__ import annotations

from swarm.core.provider_contract import (
    NormalizedUsageEvent,
    PreflightRequest,
    ProviderUsageSnapshot,
    run_preflight_execution,
)
from swarm.core.usage_guardrails import (
    LocalUsageLedger,
    ProviderQuotaLimit,
    SessionQuotaLimit,
    make_quota_preflight_hook,
)


def test_provider_soft_warning_and_stricter_fanout_hard_stop() -> None:
    ledger = LocalUsageLedger()
    hook = make_quota_preflight_hook(
        ledger,
        provider_limits={
            "litellm": ProviderQuotaLimit(
                provider_id="litellm",
                unit="percent",
                soft_warning=75.0,
                hard_stop=90.0,
                fanout_hard_stop=80.0,
            )
        },
        live_usage_fn=lambda pid: ProviderUsageSnapshot(
            provider_id=pid,
            source="live_api",
            percent_used=82.0,
            reset_at="2026-12-31T00:00:00Z",
        ),
    )

    chat_decision = run_preflight_execution(
        PreflightRequest(provider_id="litellm", kind="api", operation="chat_turn"),
        [hook],
    )
    assert chat_decision.allowed is True
    assert "nearing limit" in chat_decision.warning

    fanout_decision = run_preflight_execution(
        PreflightRequest(provider_id="litellm", kind="api", operation="team_fanout", fanout_count=4),
        [hook],
    )
    assert fanout_decision.allowed is False
    assert fanout_decision.code == "provider_fanout_hard_stop"


def test_session_context_limit_from_acp_usage_update() -> None:
    ledger = LocalUsageLedger()
    ledger.record(
        NormalizedUsageEvent.from_acp_usage_update(
            "opencode",
            {"used": 90000, "size": 100000, "cost": {"amount": 0.12}},
            session_id="s-1",
            model="opencode/hy4-flash-free",
        )
    )
    hook = make_quota_preflight_hook(
        ledger,
        session_limit=SessionQuotaLimit(max_context_percent=85.0),
    )
    decision = run_preflight_execution(
        PreflightRequest(provider_id="opencode", kind="acp", session_id="s-1"),
        [hook],
    )
    assert decision.allowed is False
    assert decision.code == "session_context_hard_stop"
    assert "90.0%" in decision.reason


def test_local_ledger_token_hard_stop() -> None:
    ledger = LocalUsageLedger()
    ledger.record(
        NormalizedUsageEvent(
            provider_id="openai",
            session_id="s-2",
            input_tokens=800,
            output_tokens=250,
            estimated_usd=0.05,
        )
    )
    hook = make_quota_preflight_hook(
        ledger,
        provider_limits={
            "openai": ProviderQuotaLimit(provider_id="openai", unit="tokens", hard_stop=1000)
        },
    )
    decision = run_preflight_execution(
        PreflightRequest(provider_id="openai", kind="api", session_id="s-2"),
        [hook],
    )
    assert decision.allowed is False
    assert decision.code == "provider_quota_hard_stop"


def test_probe_litellm_key_usage_caches_and_degrades() -> None:
    from swarm.core.usage_guardrails import _LIVE_PROBE_CACHE, probe_litellm_key_usage

    _LIVE_PROBE_CACHE.clear()
    calls = 0

    def fake_get(url: str, headers: dict, timeout: float):
        nonlocal calls
        calls += 1
        assert url.endswith("/key/info")
        assert "Bearer test-key" in headers["Authorization"]
        return {"info": {"spend": 12.5, "max_budget": 50.0, "budget_duration": "30d", "budget_reset_at": "2027-01-01"}}

    s1 = probe_litellm_key_usage("litellm-test", base_url="http://litellm.local:4000", api_key="test-key", http_get=fake_get, now=100.0)
    s2 = probe_litellm_key_usage("litellm-test", base_url="http://litellm.local:4000", api_key="test-key", http_get=fake_get, now=110.0)
    assert s1.source == "live_api"
    assert s1.percent_used == 25.0
    assert s2.freshness_seconds == 10.0
    assert calls == 1

    def failing_get(*_args):
        raise RuntimeError("boom")

    err = probe_litellm_key_usage("litellm-down", base_url="http://litellm.local:4000", api_key="test-key", http_get=failing_get, now=100.0)
    assert err.source == "unsupported"
    assert "test-key" not in err.detail


def test_ingest_acp_usage_update_records_in_ledger() -> None:
    from swarm.core.usage_guardrails import ingest_acp_usage_update

    ledger = LocalUsageLedger()
    ev = ingest_acp_usage_update(ledger, "opencode", {"used": 500, "size": 10000}, session_id="s-acp")
    assert ev.event_kind == "acp_usage_update"
    totals = ledger.session_totals("s-acp")
    assert totals["context_used"] == 500
    assert totals["context_percent"] == 5.0


def test_usage_probe_cache_separates_accounts_and_coalesces_threads():
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from swarm.core.usage_guardrails import _LIVE_PROBE_CACHE, probe_litellm_key_usage

    entered, release = Event(), Event()
    calls = []

    def fetch(url, headers, timeout):
        calls.append(url)
        entered.set()
        assert release.wait(5)
        return {"spend": len(calls), "max_budget": 10}

    def probe(key, base="https://fixture.invalid"):
        return probe_litellm_key_usage(
            "synthetic", base_url=base, api_key=key, now=30, http_get=fetch
        ).spend_usd

    _LIVE_PROBE_CACHE.clear()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(probe, "first-fake-key")
        assert entered.wait(5)
        second = pool.submit(probe, "first-fake-key")
        release.set()
        assert first.result() == second.result() == 1
    assert probe("another-fake-key") == 2
    assert probe("another-fake-key", "https://other.invalid") == 3
    assert "fake-key" not in repr(_LIVE_PROBE_CACHE)
