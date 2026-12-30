"""Contract conformance tests for the unified Provider Plugin Contract (#2768)."""

from __future__ import annotations

from swarm.core.provider_contract import (
    NormalizedUsageEvent,
    PreflightDecision,
    PreflightRequest,
    ProviderCapabilities,
    ProviderPlugin,
    ProviderUsageSnapshot,
    RemoteProviderAdapter,
    build_provider_inventory,
    run_preflight_execution,
)


def test_inventory_conforms_to_protocol() -> None:
    inventory = build_provider_inventory()
    assert len(inventory) > 0
    kinds = set()
    for plugin in inventory:
        assert isinstance(plugin, ProviderPlugin)
        assert plugin.provider_id
        assert plugin.display_name
        assert plugin.kind in {"api", "cli", "acp", "remote"}
        kinds.add(plugin.kind)

        caps = plugin.capabilities()
        assert isinstance(caps, ProviderCapabilities)
        if plugin.kind in {"api", "cli", "acp"}:
            assert caps.inbox == caps.tasks == (plugin.kind == "api")
        assert set(caps.as_dict().keys()) == {
            "chat",
            "inbox",
            "team",
            "background_work",
            "detach_tool",
            "streaming",
            "model_selection",
            "sessions",
            "tasks",
            "routines",
            "usage_probe",
        }

        auth = plugin.auth_status()
        assert isinstance(auth.configured, bool)

        usage = plugin.get_provider_usage()
        assert isinstance(usage, ProviderUsageSnapshot)
        assert usage.provider_id == plugin.provider_id
        assert usage.source in {"live_api", "cli_probe", "local_ledger", "unsupported"}

        health = plugin.health_check()
        assert isinstance(health.ok, bool)

        decision = plugin.preflight_execution(
            PreflightRequest(provider_id=plugin.provider_id, kind=plugin.kind)
        )
        assert isinstance(decision, PreflightDecision)
        assert decision.allowed is True

    assert "api" in kinds
    assert "cli" in kinds
    assert "remote" in kinds


def test_task_only_remote_hides_chat_capability() -> None:
    adapter = RemoteProviderAdapter(
        "paperclip",
        "Paperclip",
        remote_caps={"tasks": True, "sessions": False, "send": True},
    )
    caps = adapter.capabilities()
    assert caps.tasks is True
    assert caps.sessions is False
    assert caps.chat is False
    assert caps.inbox is True


def test_acp_usage_update_normalization() -> None:
    event = NormalizedUsageEvent.from_acp_usage_update(
        "opencode",
        {
            "used": 12000,
            "size": 128000,
            "cost": {"amount": 0.042, "currency": "USD"},
            "inputTokens": 9000,
            "outputTokens": 3000,
        },
        session_id="sess-123",
        model="test-model",
    )
    assert event.provider_id == "opencode"
    assert event.session_id == "sess-123"
    assert event.model == "test-model"
    assert event.total_tokens == 12000
    assert event.context_used == 12000
    assert event.context_limit == 128000
    assert event.estimated_usd == 0.042
    assert event.source == "cli_probe"
    assert event.event_kind == "acp_usage_update"


def test_preflight_execution_runs_hooks_and_blocks_first_failure() -> None:
    req = PreflightRequest(
        provider_id="litellm",
        kind="api",
        operation="team_fanout",
        fanout_count=5,
    )
    calls: list[str] = []

    def warn_hook(_: PreflightRequest) -> PreflightDecision:
        calls.append("warn")
        return PreflightDecision(allowed=True, warning="At 78% of weekly quota")

    def block_hook(_: PreflightRequest) -> PreflightDecision:
        calls.append("block")
        return PreflightDecision(
            allowed=False,
            code="quota_hard_stop",
            reason="Hard stop reached (90% > 85%)",
        )

    def never_hook(_: PreflightRequest) -> PreflightDecision:
        calls.append("never")
        return PreflightDecision(allowed=True)

    decision = run_preflight_execution(req, [warn_hook, block_hook, never_hook])
    assert decision.allowed is False
    assert decision.code == "quota_hard_stop"
    assert calls == ["warn", "block"]


def test_sessions_do_not_imply_an_inbox():
    caps = RemoteProviderAdapter("fixture", "Fixture", {"sessions": True, "send": True}).capabilities()
    assert caps.sessions and caps.chat and not caps.inbox and not caps.tasks
