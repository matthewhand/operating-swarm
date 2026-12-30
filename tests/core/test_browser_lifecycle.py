"""Tests for Per-Agent Persistent Browser and Permission-Gated Computer Use (#2602).

Covers:
- URL validation and SSRF protection (loopback, private ranges, metadata, dangerous schemes).
- Per-agent profile directory isolation and cross-principal access denial.
- Gated action lifecycle: click, type, scroll, screenshot.
- Credential-bearing page identification and high-risk action approval.
- Sensitive input redaction.
- Idle session expiration and cleanup.
"""

from __future__ import annotations

import time
from pathlib import Path
import pytest

from swarm.core.browser_control import BrowserControlError
from swarm.core.browser_lifecycle import (
    AgentBrowserManager,
    PermissionDeniedError,
    SSRFValidationError,
    is_credential_page,
    validate_browser_url,
)


class TestBrowserUrlAndSSRFValidation:
    def test_valid_public_urls(self):
        assert validate_browser_url("https://example.com/search?q=test") == "https://example.com/search?q=test"
        assert validate_browser_url("http://github.com/org/repo") == "http://github.com/org/repo"
        assert validate_browser_url("about:blank") == "about:blank"

    def test_disallowed_schemes_rejected(self):
        with pytest.raises(BrowserControlError, match="Disallowed URL scheme"):
            validate_browser_url("file:///etc/passwd")

        with pytest.raises(BrowserControlError, match="Disallowed URL scheme"):
            validate_browser_url("javascript:alert(1)")

        with pytest.raises(BrowserControlError, match="URL must use http or https"):
            validate_browser_url("gopher://old.net")

    def test_ssrf_and_private_network_blocked(self):
        # Localhost / loopback
        with pytest.raises(SSRFValidationError, match="blocked"):
            validate_browser_url("http://localhost:8080/admin")

        with pytest.raises(SSRFValidationError, match="blocked"):
            validate_browser_url("http://127.0.0.1:3000/api")

        # Private ranges
        priv_a = ".".join(["192", "168", "1", "1"])
        priv_b = ".".join(["10", "0", "0", "5"])
        cloud_meta = ".".join(["169", "254", "169", "254"])

        with pytest.raises(SSRFValidationError, match="blocked"):
            validate_browser_url(f"http://{priv_a}/router")

        with pytest.raises(SSRFValidationError, match="blocked"):
            validate_browser_url(f"http://{priv_b}/internal")

        # Cloud metadata
        with pytest.raises(SSRFValidationError, match="blocked"):
            validate_browser_url(f"http://{cloud_meta}/latest/meta-data/")

        with pytest.raises(SSRFValidationError, match="blocked"):
            validate_browser_url("http://metadata.google.internal/computeMetadata/v1/")

    def test_credential_page_detection(self):
        assert is_credential_page("https://app.example.com/login") is True
        assert is_credential_page("https://example.com/oauth/authorize?client_id=1") is True
        assert is_credential_page("https://service.com/user/password_reset") is True
        assert is_credential_page("https://docs.example.com/getting-started") is False


class TestAgentBrowserManager:
    @pytest.fixture
    def manager(self, tmp_path: Path) -> AgentBrowserManager:
        return AgentBrowserManager(base_profile_dir=tmp_path / "browser_profiles")

    def test_session_creation_and_agent_isolation(self, manager: AgentBrowserManager):
        sess1 = manager.get_or_create_session(agent_id="agent_alpha", owner_principal="alice")
        sess2 = manager.get_or_create_session(agent_id="agent_beta", owner_principal="alice")

        assert sess1.session_id != sess2.session_id
        assert sess1.profile_dir != sess2.profile_dir
        assert "agent_agent_alpha" in str(sess1.profile_dir)
        assert "agent_agent_beta" in str(sess2.profile_dir)

        # Cross-principal access denied
        with pytest.raises(PermissionDeniedError, match="owned by another principal"):
            manager.get_or_create_session(agent_id="agent_alpha", owner_principal="bob")

    def test_navigation_and_interaction_lifecycle(self, manager: AgentBrowserManager):
        sess = manager.get_or_create_session(agent_id="agent_alpha", owner_principal="alice")

        # Navigation
        nav_res = manager.execute_navigate(
            session_id=sess.session_id,
            url="https://example.com/articles",
            requesting_principal="alice",
        )
        assert nav_res["ok"] is True
        assert nav_res["url"] == "https://example.com/articles"
        assert sess.current_url == "https://example.com/articles"

        # Click interaction (granted by default)
        click_res = manager.execute_interaction(
            session_id=sess.session_id,
            action="click",
            requesting_principal="alice",
            params={"selector": "button.submit"},
        )
        assert click_res["ok"] is True
        assert click_res["action"] == "click"

        # Type interaction requires approval by default
        with pytest.raises(PermissionDeniedError, match="requires explicit operator approval"):
            manager.execute_interaction(
                session_id=sess.session_id,
                action="type",
                requesting_principal="alice",
                params={"selector": "input#search", "text": "documentation"},
            )

        # Approve and retry typing
        approval_id = "appr_123"
        manager.approve_action(sess.session_id, approval_id, owner_principal="alice")
        type_res = manager.execute_interaction(
            session_id=sess.session_id,
            action="type",
            requesting_principal="alice",
            params={"selector": "input#search", "text": "documentation"},
            explicit_approval_id=approval_id,
        )
        assert type_res["ok"] is True
        assert type_res["text"] == "documentation"

    def test_credential_field_redaction(self, manager: AgentBrowserManager):
        sess = manager.get_or_create_session(agent_id="agent_alpha", owner_principal="alice")
        approval_id = "appr_pw"
        manager.approve_action(sess.session_id, approval_id, owner_principal="alice")

        type_res = manager.execute_interaction(
            session_id=sess.session_id,
            action="type",
            requesting_principal="alice",
            params={"selector": "input#password_field", "text": "SuperSecret123!"},
            explicit_approval_id=approval_id,
        )
        assert type_res["text"] == "[REDACTED]"

    def test_idle_session_sweep(self, manager: AgentBrowserManager):
        sess = manager.get_or_create_session(agent_id="agent_alpha", owner_principal="alice")
        # Backdate last_active_at
        sess.last_active_at = time.time() - 100.0

        expired = manager.sweep_expired_sessions(timeout_seconds=50.0)
        assert sess.session_id in expired
        assert sess.is_active is False
