"""Tests for Provider-Independent Agent Identity and Session Continuity (#2599).

Covers:
- Versioned portable context envelope with bounded token size, secret redaction, and lost capabilities.
- Privacy-safe masking of provider-native session IDs.
- Provider-binding lifecycle: resume, handoff, recreate, and unable_to_resume.
- Fail-closed recovery: side-effect execution blocks fallback; free-tier quota fails closed without silent paid fallback.
- Truthful UI notices explicitly acknowledging that native memory is not equivalent.
"""

from __future__ import annotations

import pytest

from swarm.core.agent_continuity import (
    CURRENT_ENVELOPE_SCHEMA_VERSION,
    ContinuityEnvelope,
    build_continuity_envelope,
    classify_provider_failure,
    evaluate_continuity_transition,
    mask_private_session_id,
)


class TestAgentContinuityEnvelope:
    def test_envelope_construction_and_redaction(self):
        messages = [
            {"role": "user", "content": "My secret key is sk-1234567890abcdef and password=SuperSecret!"},
            {"role": "assistant", "content": "I understand. I will not repeat sk-1234567890abcdef."},
            {"role": "tool", "content": "result of command with Bearer secret-token-xyz"},
        ]

        envelope = build_continuity_envelope(
            owner_principal="alice",
            agent_id="code_agent",
            conversation_id="conv_123",
            workspace_root="/home/user/workspace",
            system_prompt="System prompt with api_key=secret-key-123",
            messages=messages,
            source_provider="api",
            source_model="gpt-4o",
            target_provider="cli",
            token_budget=1000,
        )

        assert envelope.schema_version == CURRENT_ENVELOPE_SCHEMA_VERSION
        assert envelope.owner_principal == "alice"
        assert envelope.agent_id == "code_agent"
        assert envelope.source_provider == "api"

        # Check redactions
        assert "[REDACTED]" in envelope.system_prompt
        assert "secret-key-123" not in envelope.system_prompt

        for msg in envelope.carried_messages:
            assert "sk-1234567890abcdef" not in msg["content"]
            assert "secret-token-xyz" not in msg["content"]
            assert "[REDACTED]" in msg["content"]

        # Check lost capabilities (e.g. prompt cache and native memory)
        assert "provider_native_cache" in envelope.lost_capabilities
        assert "provider_native_session_memory" in envelope.lost_capabilities

    def test_session_id_masking(self):
        native_id = "native_sess_private_raw_guid_987654321"
        masked = mask_private_session_id(native_id)
        assert masked.startswith("os-sess-")
        assert native_id not in masked
        assert len(masked) == 20
        # Empty string yields empty
        assert mask_private_session_id("") == ""


class TestContinuityLifecycleTransitions:
    def test_same_provider_live_session_resumes(self):
        result = evaluate_continuity_transition(
            owner_principal="alice",
            agent_id="agent_1",
            conversation_id="conv_1",
            current_provider="api",
            current_model="claude-3-5-sonnet",
            current_native_session_id="native_session_abc",
            target_provider="api",
            target_model="claude-3-5-sonnet",
            transcript=[{"role": "user", "content": "Hi"}],
            has_executed_side_effects=False,
            is_native_session_live=True,
        )

        assert result.action == "resume"
        assert result.can_fallback is True
        assert "Resuming active native session" in result.reason
        assert result.public_session_ref.startswith("os-sess-")

    def test_provider_switch_before_side_effects_hands_off_cleanly(self):
        transcript = [
            {"role": "user", "content": "Please inspect this repo."},
            {"role": "assistant", "content": "Sure, looking into it."},
        ]

        result = evaluate_continuity_transition(
            owner_principal="alice",
            agent_id="agent_1",
            conversation_id="conv_1",
            current_provider="api",
            current_model="claude-3-5-sonnet",
            current_native_session_id="native_session_abc",
            target_provider="cli",
            target_model="step-5-preview",
            transcript=transcript,
            has_executed_side_effects=False,
        )

        assert result.action == "handoff"
        assert result.can_fallback is True
        assert result.envelope is not None
        assert len(result.envelope.carried_messages) == 2
        # Truthful notice explicitly alerts user about native memory non-equivalence
        assert "Native memory is not equivalent" in result.truthful_notice

    def test_provider_switch_after_side_effects_fails_closed(self):
        # Observable side effects (file edit, bash command, tool call) have already occurred
        result = evaluate_continuity_transition(
            owner_principal="alice",
            agent_id="agent_1",
            conversation_id="conv_1",
            current_provider="cli",
            current_model="opencode",
            current_native_session_id="native_session_cli_123",
            target_provider="api",
            target_model="gpt-4o",
            transcript=[{"role": "user", "content": "run script"}],
            has_executed_side_effects=True,  # side effects took place
        )

        assert result.action == "unable_to_resume"
        assert result.can_fallback is False
        assert "Observable side effects have already executed" in result.reason
        assert "Cannot switch provider after observable tool or file side effects" in result.truthful_notice

    def test_fresh_session_recreates(self):
        result = evaluate_continuity_transition(
            owner_principal="alice",
            agent_id="agent_1",
            conversation_id="conv_empty",
            current_provider="api",
            current_model="gpt-4o",
            current_native_session_id="",
            target_provider="api",
            target_model="gpt-4o",
            transcript=[],
            has_executed_side_effects=False,
        )

        assert result.action == "recreate"
        assert result.can_fallback is True
        assert "No prior transcript found" in result.reason


class TestFailureClassification:
    def test_side_effects_block_retry(self):
        can_retry, reason = classify_provider_failure(
            error_type="rate_limit",
            has_executed_side_effects=True,
            is_free_tier=False,
        )
        assert can_retry is False
        assert "actions were already executed on host" in reason

    def test_free_tier_quota_blocks_silent_paid_fallback(self):
        can_retry, reason = classify_provider_failure(
            error_type="429 Too Many Requests (Quota Exceeded)",
            has_executed_side_effects=False,
            is_free_tier=True,
        )
        assert can_retry is False
        assert "Refusing silent fallback to metered/paid model" in reason

    def test_auth_failure_fails_closed(self):
        can_retry, reason = classify_provider_failure(
            error_type="401 Unauthorized",
            has_executed_side_effects=False,
            is_free_tier=False,
        )
        assert can_retry is False
        assert "Authentication failed" in reason

    def test_timeout_before_side_effects_permits_retry(self):
        can_retry, reason = classify_provider_failure(
            error_type="Gateway Timeout (504)",
            has_executed_side_effects=False,
            is_free_tier=False,
        )
        assert can_retry is True
        assert "Eligible for retry" in reason
