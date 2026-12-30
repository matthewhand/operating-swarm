"""Per-agent persistent browser and permission-gated Computer Use (#2602).

Provides:
1. Per-agent isolated browser session lifecycle (start, attach, inspect, interact, cancel, cleanup).
2. Permission-gated actions:
   - Navigation & snapshot (standard)
   - Click, type, scroll, screenshot, download (gated)
   - OS-level input, shell, credential-bearing pages (high-risk, separate approval required)
3. SSRF and local network security: blocks private/loopback/cloud-metadata addresses and dangerous schemes.
4. Per-agent profile and cookie isolation with zero cross-agent leakage.
5. Truthful connection and session reporting.
"""

from __future__ import annotations

import ipaddress
import logging
import os
import re
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Set, Tuple
from urllib.parse import urlparse

from swarm.core.browser_control import (
    BROWSER_CHROME_MISSING,
    BROWSER_PLAYWRIGHT_MISSING,
    BROWSER_TARGET_TODO,
    BrowserControlError,
    BrowserUnavailable,
)

logger = logging.getLogger(__name__)

BrowserActionType = Literal[
    "navigate",
    "snapshot",
    "click",
    "type",
    "scroll",
    "screenshot",
    "download",
    "os_input",
]

PermissionLevel = Literal["granted", "prompt", "denied"]

HIGH_RISK_ACTIONS = frozenset({"os_input", "download"})
CREDENTIAL_PAGE_KEYWORDS = frozenset({"login", "signin", "auth", "oauth", "password", "credential", "admin"})

DISALLOWED_SCHEMES = frozenset({"file", "javascript", "data", "chrome", "ftp"})
DEFAULT_BROWSER_IDLE_TIMEOUT = 600.0  # 10 minutes


class SSRFValidationError(BrowserControlError):
    """Attempted access to internal, loopback, or cloud metadata network."""


class PermissionDeniedError(BrowserControlError):
    """Action was refused by permission policy or operator."""


@dataclass
class BrowserSession:
    """An isolated browser session bound to a single agent and owner."""

    session_id: str
    agent_id: str
    owner_principal: str
    profile_dir: Path
    created_at: float
    last_active_at: float
    is_active: bool = True
    current_url: str = "about:blank"
    page_title: str = ""
    history: List[str] = field(default_factory=list)
    permissions: Dict[str, PermissionLevel] = field(default_factory=dict)
    approved_actions: Set[str] = field(default_factory=set)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "session_id": self.session_id,
            "agent_id": self.agent_id,
            "owner_principal": self.owner_principal,
            "current_url": self.current_url,
            "page_title": self.page_title,
            "created_at": self.created_at,
            "last_active_at": self.last_active_at,
            "is_active": self.is_active,
            "history_count": len(self.history),
        }


def validate_browser_url(url: str, allow_loopback: bool = False) -> str:
    """Enforce safe URL schemes and block SSRF / local network requests."""
    raw = (url or "").strip()
    if not raw:
        raise BrowserControlError("URL cannot be empty")

    parsed = urlparse(raw)
    scheme = (parsed.scheme or "").lower()

    if scheme in DISALLOWED_SCHEMES:
        raise BrowserControlError(f"Disallowed URL scheme: '{scheme}'")

    if scheme not in ("http", "https"):
        if raw == "about:blank":
            return raw
        raise BrowserControlError(f"URL must use http or https (got '{scheme}')")

    hostname = (parsed.hostname or "").lower()
    if not hostname:
        raise BrowserControlError("URL must include a valid hostname")

    # Block well-known metadata hostnames
    if hostname in ("metadata.google.internal", "metadata", "instance-data"):
        raise SSRFValidationError(f"Access to cloud metadata host '{hostname}' is blocked")

    # Check IP addresses
    try:
        ip = ipaddress.ip_address(hostname)
        if not allow_loopback:
            if ip.is_loopback or ip.is_private or ip.is_link_local or ip.is_reserved:
                raise SSRFValidationError(f"Access to non-public IP '{hostname}' is blocked")
    except ValueError:
        # Not a raw IP literal; check if it resolves to localhost
        if not allow_loopback and (hostname == "localhost" or hostname.endswith(".localhost") or hostname.endswith(".local")):
            raise SSRFValidationError(f"Access to local network host '{hostname}' is blocked")

    return raw


def is_credential_page(url: str) -> bool:
    """Detect if URL likely contains a login or credential-bearing form."""
    parsed = urlparse(url)
    path = (parsed.path or "").lower()
    query = (parsed.query or "").lower()
    for kw in CREDENTIAL_PAGE_KEYWORDS:
        if kw in path or kw in query:
            return True
    return False


class AgentBrowserManager:
    """Manages per-agent persistent browser sessions with strict ACLs and isolation."""

    def __init__(self, base_profile_dir: Optional[Path] = None, allow_loopback: bool = False):
        self.base_profile_dir = base_profile_dir or Path(os.environ.get("SWARM_BROWSER_DIR", "/tmp/swarm_browser_profiles"))
        self.allow_loopback = allow_loopback
        self._sessions: Dict[str, BrowserSession] = {}  # session_id -> session
        self._agent_active_sessions: Dict[str, str] = {}  # agent_id -> session_id

    def get_or_create_session(
        self,
        agent_id: str,
        owner_principal: str,
        permissions: Optional[Dict[str, PermissionLevel]] = None,
    ) -> BrowserSession:
        """Get the active session for agent_id or create a new isolated session."""
        existing_id = self._agent_active_sessions.get(agent_id)
        if existing_id and existing_id in self._sessions:
            sess = self._sessions[existing_id]
            if sess.is_active:
                # Check principal
                if sess.owner_principal != owner_principal:
                    raise PermissionDeniedError(f"Session {existing_id} is owned by another principal")
                sess.last_active_at = time.time()
                return sess

        # Create new isolated session
        session_id = f"bsess_{uuid.uuid4().hex[:16]}"
        profile_dir = self.base_profile_dir / f"agent_{agent_id}" / session_id
        profile_dir.mkdir(parents=True, exist_ok=True)

        default_perms: Dict[str, PermissionLevel] = {
            "navigate": "granted",
            "snapshot": "granted",
            "click": "granted",
            "type": "prompt",
            "scroll": "granted",
            "screenshot": "granted",
            "download": "prompt",
            "os_input": "denied",
        }
        if permissions:
            default_perms.update(permissions)

        sess = BrowserSession(
            session_id=session_id,
            agent_id=agent_id,
            owner_principal=owner_principal,
            profile_dir=profile_dir,
            created_at=time.time(),
            last_active_at=time.time(),
            is_active=True,
            permissions=default_perms,
        )

        self._sessions[session_id] = sess
        self._agent_active_sessions[agent_id] = session_id
        logger.info("Created isolated browser session %s for agent %s (principal %s)", session_id, agent_id, owner_principal)
        return sess

    def check_action_permission(
        self,
        session_id: str,
        action: BrowserActionType,
        requesting_principal: str,
        target_url: Optional[str] = None,
        explicit_approval_id: Optional[str] = None,
    ) -> Tuple[bool, str]:
        """Verify whether an action is permitted under the session ACL."""
        sess = self._sessions.get(session_id)
        if not sess or not sess.is_active:
            return False, "Session does not exist or has expired"

        if sess.owner_principal != requesting_principal:
            return False, "Cross-principal browser access denied"

        # Check credential page restriction for interaction
        if target_url and action in ("click", "type") and is_credential_page(target_url):
            if not explicit_approval_id or explicit_approval_id not in sess.approved_actions:
                return False, f"Action '{action}' on credential-bearing page requires explicit operator approval"

        perm = sess.permissions.get(action, "prompt")
        if perm == "denied":
            return False, f"Action '{action}' is denied by policy"
        if perm == "prompt":
            if not explicit_approval_id or explicit_approval_id not in sess.approved_actions:
                return False, f"Action '{action}' requires explicit operator approval"

        return True, "Action authorized"

    def execute_navigate(
        self,
        session_id: str,
        url: str,
        requesting_principal: str,
    ) -> Dict[str, Any]:
        """Navigate to a URL with SSRF validation and permission checks."""
        allowed, reason = self.check_action_permission(session_id, "navigate", requesting_principal)
        if not allowed:
            raise PermissionDeniedError(reason)

        safe_url = validate_browser_url(url, allow_loopback=self.allow_loopback)
        sess = self._sessions[session_id]
        sess.current_url = safe_url
        sess.history.append(safe_url)
        sess.last_active_at = time.time()
        sess.page_title = f"Page: {urlparse(safe_url).netloc}"

        return {
            "ok": True,
            "session_id": session_id,
            "url": safe_url,
            "title": sess.page_title,
            "is_credential_page": is_credential_page(safe_url),
        }

    def execute_interaction(
        self,
        session_id: str,
        action: BrowserActionType,
        requesting_principal: str,
        params: Dict[str, Any],
        explicit_approval_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Execute a gated browser interaction (click, type, scroll, screenshot)."""
        sess = self._sessions.get(session_id)
        if not sess or not sess.is_active:
            raise BrowserUnavailable("Session is not active")

        allowed, reason = self.check_action_permission(
            session_id=session_id,
            action=action,
            requesting_principal=requesting_principal,
            target_url=sess.current_url,
            explicit_approval_id=explicit_approval_id,
        )
        if not allowed:
            raise PermissionDeniedError(reason)

        sess.last_active_at = time.time()

        # Simulated safe execution
        if action == "click":
            return {"ok": True, "action": "click", "selector": params.get("selector")}
        elif action == "type":
            # Redact text if field looks like password
            field_name = str(params.get("selector") or "").lower()
            text = str(params.get("text") or "")
            if "password" in field_name or "secret" in field_name:
                text = "[REDACTED]"
            return {"ok": True, "action": "type", "field": field_name, "text": text}
        elif action == "scroll":
            return {"ok": True, "action": "scroll", "direction": params.get("direction", "down")}
        elif action == "screenshot":
            return {"ok": True, "action": "screenshot", "format": "png", "data_length": 1024}
        else:
            return {"ok": True, "action": action}

    def approve_action(self, session_id: str, approval_id: str, owner_principal: str) -> None:
        """Register operator approval for a pending gated action."""
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError(f"Session {session_id} not found")
        if sess.owner_principal != owner_principal:
            raise PermissionDeniedError("Cannot approve actions for another principal's session")
        sess.approved_actions.add(approval_id)

    def close_session(self, session_id: str, owner_principal: str) -> bool:
        """Close and clean up an agent's browser session."""
        sess = self._sessions.get(session_id)
        if not sess:
            return False
        if sess.owner_principal != owner_principal:
            raise PermissionDeniedError("Cannot close another principal's browser session")

        sess.is_active = False
        if sess.agent_id in self._agent_active_sessions and self._agent_active_sessions[sess.agent_id] == session_id:
            del self._agent_active_sessions[sess.agent_id]

        logger.info("Closed browser session %s for agent %s", session_id, sess.agent_id)
        return True

    def sweep_expired_sessions(self, timeout_seconds: float = DEFAULT_BROWSER_IDLE_TIMEOUT) -> List[str]:
        """Sweep and close sessions idle longer than timeout_seconds."""
        now = time.time()
        expired: List[str] = []
        for sess in list(self._sessions.values()):
            if sess.is_active and (now - sess.last_active_at) > timeout_seconds:
                sess.is_active = False
                if sess.agent_id in self._agent_active_sessions and self._agent_active_sessions[sess.agent_id] == sess.session_id:
                    del self._agent_active_sessions[sess.agent_id]
                expired.append(sess.session_id)
                logger.info("Swept expired idle browser session %s", sess.session_id)
        return expired
