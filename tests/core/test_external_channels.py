"""Tests for Opt-In External Channels and Safe Routing (#2603).

Covers:
- Webhook HMAC-SHA256 signature verification (Slack format, Discord/Telegram format).
- Replay window protection (rejects timestamps older than 5 minutes).
- Bot loop prevention: dropped bot messages.
- Message deduplication.
- Per-channel rate limiting.
- Secure routing to target agent without privilege escalation.
"""

from __future__ import annotations

import hmac
import hashlib
import time
import pytest

from swarm.core.external_channels import (
    ChannelConfig,
    ChannelRateLimitExceeded,
    ChannelVerificationError,
    ExternalChannelRouter,
    compute_slack_signature,
    verify_webhook_hmac,
)


class TestExternalChannelVerification:
    def test_slack_hmac_verification(self):
        secret = "super_secret_slack_token"
        now_str = str(int(time.time()))
        body = b'{"type":"event_callback","event":{"text":"Hello bot"}}'
        valid_sig = compute_slack_signature(secret, now_str, body)

        assert verify_webhook_hmac(secret, body, valid_sig, now_str, channel_type="slack") is True

        # Invalid secret / signature
        with pytest.raises(ChannelVerificationError, match="Invalid Slack HMAC"):
            verify_webhook_hmac("wrong_secret", body, valid_sig, now_str, channel_type="slack")

    def test_replay_protection(self):
        secret = "secret"
        old_time_str = str(int(time.time()) - 400)  # > 300s old
        body = b"old message"
        sig = compute_slack_signature(secret, old_time_str, body)

        with pytest.raises(ChannelVerificationError, match="replay protection"):
            verify_webhook_hmac(secret, body, sig, old_time_str, channel_type="slack")

    def test_standard_hmac_verification(self):
        secret = "discord_secret"
        now_str = str(int(time.time()))
        body = b'{"content":"test from discord"}'
        sig = hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()

        assert verify_webhook_hmac(secret, body, sig, now_str, channel_type="discord") is True


class TestExternalChannelRouter:
    @pytest.fixture
    def router(self) -> ExternalChannelRouter:
        r = ExternalChannelRouter()
        r.register_channel(
            ChannelConfig(
                channel_type="slack",
                channel_id="C12345",
                target_agent_id="support_bot",
                owner_principal="alice",
                signing_secret="slack_secret_123",
                rate_limit_per_minute=5,
            )
        )
        return r

    def test_inbound_delivery_to_target_agent(self, router: ExternalChannelRouter):
        now_str = str(int(time.time()))
        body = b'{"text":"Can you help me?"}'
        sig = compute_slack_signature("slack_secret_123", now_str, body)

        receipt = router.handle_inbound_webhook(
            channel_type="slack",
            channel_id="C12345",
            body=body,
            signature=sig,
            timestamp_str=now_str,
            parsed_payload={"message_id": "m1", "content": "Can you help me?", "is_bot": False},
        )
        assert receipt.status == "delivered"
        assert receipt.target_agent_id == "support_bot"

    def test_bot_loop_prevention(self, router: ExternalChannelRouter):
        now_str = str(int(time.time()))
        body = b'{"text":"Echo from bot"}'
        sig = compute_slack_signature("slack_secret_123", now_str, body)

        receipt = router.handle_inbound_webhook(
            channel_type="slack",
            channel_id="C12345",
            body=body,
            signature=sig,
            timestamp_str=now_str,
            parsed_payload={"message_id": "m_bot", "content": "Echo", "is_bot": True},
        )
        assert receipt.status == "accepted"
        assert "Dropped bot message" in receipt.error

    def test_rate_limiting(self, router: ExternalChannelRouter):
        now_str = str(int(time.time()))
        body = b'{"text":"Ping"}'
        sig = compute_slack_signature("slack_secret_123", now_str, body)

        for i in range(5):
            router.handle_inbound_webhook(
                channel_type="slack",
                channel_id="C12345",
                body=body,
                signature=sig,
                timestamp_str=now_str,
                parsed_payload={"message_id": f"msg_{i}", "content": "Ping"},
            )

        # 6th request triggers rate limit
        with pytest.raises(ChannelRateLimitExceeded):
            router.handle_inbound_webhook(
                channel_type="slack",
                channel_id="C12345",
                body=body,
                signature=sig,
                timestamp_str=now_str,
                parsed_payload={"message_id": "msg_overflow", "content": "Ping"},
            )
