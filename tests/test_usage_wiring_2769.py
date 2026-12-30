"""Tests for #2769 backend wiring: ACP ingest, pre-flight hooks, and REST API."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from rest_framework.test import APIRequestFactory, force_authenticate

from swarm.core import usage_guardrails
from swarm.core.acp_adapter import AcpAdapter
from swarm.core.acp_protocol import AcpStdioClient, _usage_from_update
from swarm.core.provider_contract import NormalizedUsageEvent
from swarm.core.usage_guardrails import (
    LocalUsageLedger,
    ProviderQuotaLimit,
    SessionQuotaLimit,
)
from swarm.views.usage_api import UsageLimitsView, UsageSummaryView


@pytest.fixture(autouse=True)
def _reset_usage_store():
    """Keep the process-wide ledger and quota limits isolated per test."""
    ledger = usage_guardrails.get_default_ledger()
    with ledger._lock:  # noqa: SLF001 — test isolation
        ledger._rows.clear()  # noqa: SLF001
    usage_guardrails.clear_quota_limits()
    yield
    with ledger._lock:  # noqa: SLF001
        ledger._rows.clear()  # noqa: SLF001
    usage_guardrails.clear_quota_limits()


def _make_user(username: str = "tester"):
    return SimpleNamespace(
        is_authenticated=True,
        is_staff=True,
        is_superuser=True,
        username=username,
        get_username=lambda: username,
    )


def test_usage_from_update_parses_session_update_and_direct_method():
    nested = {
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "sess-abc",
            "update": {
                "sessionUpdate": "usage_update",
                "inputTokens": 120,
                "outputTokens": 30,
                "used": 150,
                "size": 1000,
                "cost": {"amount": 0.012},
            },
        },
    }
    parsed = _usage_from_update(nested)
    assert parsed is not None
    assert parsed["sessionId"] == "sess-abc"
    assert parsed["inputTokens"] == 120
    assert parsed["outputTokens"] == 30

    direct = {
        "jsonrpc": "2.0",
        "method": "usage_update",
        "params": {"sessionId": "sess-direct", "inputTokens": 10, "outputTokens": 5},
    }
    assert _usage_from_update(direct) == {
        "sessionId": "sess-direct",
        "inputTokens": 10,
        "outputTokens": 5,
    }

    text_only = {
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {"update": {"sessionUpdate": "agent_message_chunk", "text": "hi"}},
    }
    assert _usage_from_update(text_only) is None


def test_acp_client_handle_line_invokes_usage_callback_and_swallows_errors():
    seen: list[dict] = []
    client = AcpStdioClient(["fake"], on_usage_update=lambda p: seen.append(p))
    msg = {
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s-1",
            "update": {"sessionUpdate": "usage_update", "inputTokens": 50, "outputTokens": 25},
        },
    }
    client._dispatch_line(json.dumps(msg))  # noqa: SLF001
    assert len(seen) == 1
    assert seen[0]["sessionId"] == "s-1"
    assert seen[0]["inputTokens"] == 50

    def _boom(_payload):
        raise RuntimeError("boom")

    safe_client = AcpStdioClient(["fake"], on_usage_update=_boom)
    safe_client._dispatch_line(json.dumps(msg))  # noqa: SLF001 — must not raise


def test_acp_adapter_handle_usage_update_ingests_into_default_ledger():
    adapter = AcpAdapter.__new__(AcpAdapter)
    adapter.config = SimpleNamespace(name="codex-acp")
    adapter.conversation_id = "conv-42"

    adapter._handle_usage_update(  # noqa: SLF001
        {
            "inputTokens": 200,
            "outputTokens": 100,
            "used": 300,
            "size": 1000,
            "cost": {"amount": 0.05},
        }
    )

    ledger = usage_guardrails.get_default_ledger()
    pt = ledger.provider_totals("codex-acp")
    assert pt["tokens"] == 300
    assert pt["spend_usd"] == pytest.approx(0.05)

    st = ledger.session_totals("conv-42")
    assert st["tokens"] == 300
    assert st["context_percent"] == pytest.approx(30.0)


def test_preflight_permissive_default_when_unconfigured():
    decision = usage_guardrails.evaluate_preflight(
        provider_id="openai",
        kind="api",
        operation="chat_turn",
        session_id="sess-none",
    )
    assert decision.allowed is True
    assert decision.code == "ok"
    assert decision.warning == ""


def test_preflight_soft_warning_hard_stop_and_fanout_hard_stop():
    ledger = usage_guardrails.get_default_ledger()
    ledger.record(
        NormalizedUsageEvent(
            provider_id="anthropic",
            session_id="sess-1",
            input_tokens=600,
            output_tokens=0,
            estimated_usd=0.06,
        )
    )
    usage_guardrails.set_quota_limits(
        provider_limits={
            "anthropic": ProviderQuotaLimit(
                provider_id="anthropic",
                unit="tokens",
                soft_warning=500,
                hard_stop=1000,
                fanout_hard_stop=550,
            )
        }
    )

    # Normal chat turn at 600 tokens: soft warning, still allowed.
    chat_dec = usage_guardrails.evaluate_preflight(
        provider_id="anthropic",
        kind="api",
        operation="chat_turn",
        session_id="sess-1",
    )
    assert chat_dec.allowed is True
    assert "nearing limit" in chat_dec.warning

    # Team fan-out at 600 tokens: blocked by stricter fanout_hard_stop (550).
    fanout_dec = usage_guardrails.evaluate_preflight(
        provider_id="anthropic",
        kind="api",
        operation="team_fanout",
        session_id="sess-1",
        fanout_count=2,
    )
    assert fanout_dec.allowed is False
    assert fanout_dec.code == "provider_fanout_hard_stop"

    # Push past normal hard_stop (1000).
    ledger.record(
        NormalizedUsageEvent(
            provider_id="anthropic",
            session_id="sess-1",
            input_tokens=500,
            output_tokens=0,
        )
    )
    hard_dec = usage_guardrails.evaluate_preflight(
        provider_id="anthropic",
        kind="api",
        operation="chat_turn",
        session_id="sess-1",
    )
    assert hard_dec.allowed is False
    assert hard_dec.code == "provider_quota_hard_stop"


def test_chat_jobs_quota_exceeded_exception():
    from swarm.core.chat_jobs import QuotaExceeded

    exc = QuotaExceeded("quota reached")
    assert exc.status_code == 429


def test_rest_usage_summary_and_limits_round_trip_without_secrets():
    factory = APIRequestFactory()
    user = _make_user()

    ledger = usage_guardrails.get_default_ledger()
    ledger.record(
        NormalizedUsageEvent(
            provider_id="openai",
            session_id="s-rest",
            input_tokens=150,
            output_tokens=50,
            estimated_usd=0.02,
        )
    )

    # Reject secret fields in PUT /v1/usage/limits/
    bad_req = factory.put(
        "/v1/usage/limits/",
        {"api_key": "sk-should-never-be-accepted", "providers": []},
        format="json",
    )
    force_authenticate(bad_req, user=user)
    bad_resp = UsageLimitsView.as_view()(bad_req)
    assert bad_resp.status_code == 400
    assert "sk-should-never-be-accepted" not in json.dumps(bad_resp.data)

    # Reject invalid unit
    bad_unit_req = factory.put(
        "/v1/usage/limits/",
        {"providers": [{"provider_id": "openai", "unit": "bananas"}]},
        format="json",
    )
    force_authenticate(bad_unit_req, user=user)
    assert UsageLimitsView.as_view()(bad_unit_req).status_code == 400

    # Valid PUT /v1/usage/limits/
    put_req = factory.put(
        "/v1/usage/limits/",
        {
            "providers": [
                {
                    "provider_id": "openai",
                    "unit": "tokens",
                    "soft_warning": 100,
                    "hard_stop": 500,
                    "fanout_hard_stop": 300,
                }
            ],
            "session_limit": {
                "max_tokens": 1000,
                "max_usd": 1.5,
                "max_context_percent": 90.0,
            },
        },
        format="json",
    )
    force_authenticate(put_req, user=user)
    put_resp = UsageLimitsView.as_view()(put_req)
    assert put_resp.status_code == 200
    assert put_resp.data["providers"][0]["fanout_hard_stop"] == 300
    assert put_resp.data["session_limit"]["max_tokens"] == 1000
    assert "api_key" not in json.dumps(put_resp.data).lower()

    # GET /v1/usage/limits/
    get_lim_req = factory.get("/v1/usage/limits/")
    force_authenticate(get_lim_req, user=user)
    get_lim_resp = UsageLimitsView.as_view()(get_lim_req)
    assert get_lim_resp.status_code == 200
    assert len(get_lim_resp.data["providers"]) == 1

    # GET /v1/usage/summary/?session_id=s-rest
    sum_req = factory.get("/v1/usage/summary/?session_id=s-rest")
    force_authenticate(sum_req, user=user)
    sum_resp = UsageSummaryView.as_view()(sum_req)
    assert sum_resp.status_code == 200
    assert sum_resp.data["providers"][0]["provider_id"] == "openai"
    assert sum_resp.data["providers"][0]["tokens"] == 200
    assert sum_resp.data["providers"][0]["spend_usd"] == pytest.approx(0.02)
    assert sum_resp.data["session"]["session_id"] == "s-rest"
    assert sum_resp.data["session"]["tokens"] == 200
    assert "api_key" not in json.dumps(sum_resp.data).lower()


def test_unknown_meter_with_a_hard_stop_is_not_zero():
    """A missing percent sample must deny. A known zero under a higher token cap stays allowed."""
    usage_guardrails.set_quota_limits(
        provider_limits={
            "local-fake": ProviderQuotaLimit(
                provider_id="local-fake",
                unit="percent",
                hard_stop=80,
            )
        }
    )
    denied = usage_guardrails.evaluate_preflight(
        provider_id="local-fake",
        kind="api",
        operation="chat_turn",
        session_id="sess-unknown",
    )
    assert denied.allowed is False
    assert denied.code == "quota_unknown"
    assert "unknown" in denied.reason

    usage_guardrails.set_quota_limits(
        provider_limits={
            "local-fake": ProviderQuotaLimit(
                provider_id="local-fake",
                unit="tokens",
                hard_stop=1000,
            )
        }
    )
    allowed = usage_guardrails.evaluate_preflight(
        provider_id="local-fake",
        kind="api",
        operation="chat_turn",
        session_id="sess-unknown",
    )
    assert allowed.allowed is True
    assert allowed.code == "ok"


def test_acp_usage_keeps_the_conversation_when_the_payload_names_another_session():
    adapter = AcpAdapter.__new__(AcpAdapter)
    adapter.config = SimpleNamespace(name="codex-acp")
    adapter.conversation_id = "conv-42"
    adapter._handle_usage_update(  # noqa: SLF001
        {
            "sessionId": "agent-session",
            "inputTokens": 10,
            "outputTokens": 5,
            "used": 15,
            "size": 100,
        }
    )
    ledger = usage_guardrails.get_default_ledger()
    assert ledger.session_totals("conv-42")["tokens"] == 15
    assert ledger.session_totals("agent-session")["tokens"] == 0


def test_unpriced_session_spend_is_unknown_and_an_empty_session_is_zero():
    ledger = usage_guardrails.get_default_ledger()
    ledger.record(
        NormalizedUsageEvent(
            provider_id="local-fake",
            session_id="sess-noprice",
            input_tokens=10,
            output_tokens=0,
        )
    )
    assert ledger.session_totals("sess-noprice")["spend_usd"] is None
    assert ledger.session_totals("sess-empty")["spend_usd"] == 0
    ledger.record(
        NormalizedUsageEvent(
            provider_id="priced-only",
            session_id="sess-mixed",
            input_tokens=4,
            output_tokens=0,
            estimated_usd=0.25,
        )
    )
    ledger.record(
        NormalizedUsageEvent(
            provider_id="priced-only",
            session_id="sess-mixed",
            input_tokens=4,
            output_tokens=0,
        )
    )
    ledger.record(
        NormalizedUsageEvent(
            provider_id="priced-only",
            session_id="sess-priced",
            input_tokens=2,
            output_tokens=0,
            estimated_usd=0.25,
        )
    )
    assert ledger.session_totals("sess-mixed")["spend_usd"] is None
    assert ledger.provider_totals("priced-only")["spend_usd"] is None
    assert ledger.provider_totals("priced-only")["spend_known"] is False
    assert ledger.session_totals("sess-priced")["spend_usd"] == 0.25

    usage_guardrails.set_quota_limits(session_limit=SessionQuotaLimit(max_usd=1.0))
    denied = usage_guardrails.evaluate_preflight(
        provider_id="local-fake",
        kind="api",
        operation="chat_turn",
        session_id="sess-noprice",
    )
    assert denied.allowed is False
    assert denied.code == "quota_unknown"
    mixed = usage_guardrails.evaluate_preflight(
        provider_id="priced-only",
        kind="api",
        operation="chat_turn",
        session_id="sess-mixed",
    )
    assert mixed.allowed is False
    assert mixed.code == "quota_unknown"

    allowed = usage_guardrails.evaluate_preflight(
        provider_id="local-fake",
        kind="api",
        operation="chat_turn",
        session_id="sess-empty",
    )
    assert allowed.allowed is True
    assert allowed.code == "ok"

    usage_guardrails.set_quota_limits(session_limit=SessionQuotaLimit(max_context_percent=50))
    waiting = usage_guardrails.evaluate_preflight(
        provider_id="local-fake",
        kind="api",
        operation="chat_turn",
        session_id="sess-empty",
    )
    assert waiting.allowed is True
    assert "context usage is unknown" in waiting.warning
