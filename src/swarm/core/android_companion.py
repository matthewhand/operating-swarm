"""Android web secure-origin validator (#2380) and open-source voice companion session manager (#2374).

Provides:
- :class:`AndroidSecureOriginValidator` for verifying HTTPS/WSS/SAN/CA-trust and
  microphone readiness without ever allowing TLS verification bypasses.
- :class:`AndroidCompanionSessionManager` for managing open-source companion
  registration (OSI license gate), Android 14+ foreground microphone service
  disclosure state, monotonic ``generation_id`` reconnect protection, and
  Swarm voice intent parsing.
"""

from __future__ import annotations

import enum
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse


APPROVED_COMPANION_LICENSES: frozenset[str] = frozenset(
    {"Apache-2.0", "MIT", "BSD-3-Clause", "MPL-2.0"}
)


class CompanionServiceState(str, enum.Enum):
    """Explicit foreground service & privacy state on the Android companion (#2374)."""

    IDLE = "IDLE"
    WAKE_WORD_ARMED = "WAKE_WORD_ARMED"
    CAPTURING_UTTERANCE = "CAPTURING_UTTERANCE"
    PAUSED_PRIVACY = "PAUSED_PRIVACY"


class AndroidCompanionError(ValueError):
    """Raised when a companion security, privacy, or reconnect invariant is violated."""


@dataclass(frozen=True)
class SecureOriginReadinessReport:
    """Result of validating Android web secure-origin, WSS, and mic readiness (#2380)."""

    ready: bool
    origin_url: str
    ws_url: str
    is_secure_context: bool
    wss_ready: bool
    mic_ready: bool
    background_sustained: bool
    diagnostics: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "ready": self.ready,
            "origin_url": self.origin_url,
            "ws_url": self.ws_url,
            "is_secure_context": self.is_secure_context,
            "wss_ready": self.wss_ready,
            "mic_ready": self.mic_ready,
            "background_sustained": self.background_sustained,
            "diagnostics": list(self.diagnostics),
        }


class AndroidSecureOriginValidator:
    """Validates Android browser HTTPS/WSS/SAN/CA and microphone readiness (#2380)."""

    @staticmethod
    def evaluate(
        *,
        origin_url: str,
        ws_url: str,
        cert_san_hosts: tuple[str, ...] | list[str] = (),
        ca_chain_trusted: bool = False,
        mic_permission_granted: bool = False,
        allow_insecure_tls: bool = False,
    ) -> SecureOriginReadinessReport:
        diagnostics: list[str] = []

        if allow_insecure_tls:
            diagnostics.append("TLS_BYPASS_FORBIDDEN")

        parsed_origin = urlparse(origin_url)
        parsed_ws = urlparse(ws_url)
        host = (parsed_origin.hostname or "").lower()
        is_loopback = host in ("localhost", "127.0.0.1", "::1")

        if not host:
            diagnostics.append("INVALID_ORIGIN_URL")

        is_https = parsed_origin.scheme.lower() == "https"
        is_secure_context = is_https or (parsed_origin.scheme.lower() == "http" and is_loopback)
        if not is_secure_context:
            diagnostics.append("INSECURE_HTTP_ORIGIN_BLOCKS_GETUSERMEDIA")

        if is_https:
            if not ca_chain_trusted:
                diagnostics.append("UNTRUSTED_CA_CHAIN")
            normalized_sans = {h.lower() for h in cert_san_hosts}
            if not normalized_sans:
                diagnostics.append("MISSING_CERTIFICATE_SAN")
            elif host not in normalized_sans:
                diagnostics.append("SAN_MISMATCH")

        ws_scheme = parsed_ws.scheme.lower()
        if is_https and ws_scheme != "wss":
            diagnostics.append("INSECURE_WS_ON_HTTPS_ORIGIN")
            wss_ready = False
        elif ws_scheme == "wss":
            wss_ready = is_https and ("UNTRUSTED_CA_CHAIN" not in diagnostics) and ("SAN_MISMATCH" not in diagnostics)
        elif ws_scheme == "ws" and is_loopback and not is_https:
            wss_ready = True
        else:
            diagnostics.append("UNSUPPORTED_WS_SCHEME")
            wss_ready = False

        if not mic_permission_granted:
            diagnostics.append("MIC_PERMISSION_NOT_GRANTED")

        mic_ready = is_secure_context and mic_permission_granted and ("TLS_BYPASS_FORBIDDEN" not in diagnostics)
        ready = len(diagnostics) == 0 and is_secure_context and wss_ready and mic_ready

        return SecureOriginReadinessReport(
            ready=ready,
            origin_url=origin_url,
            ws_url=ws_url,
            is_secure_context=is_secure_context,
            wss_ready=wss_ready,
            mic_ready=mic_ready,
            # Mobile browsers cannot guarantee locked-screen background mic capture (#2380 / #2374)
            background_sustained=False,
            diagnostics=tuple(diagnostics),
        )


@dataclass
class CompanionSession:
    """State of a registered open-source Android voice companion device (#2374)."""

    device_id: str
    app_id: str
    spdx_license: str
    generation_id: int = 0
    room_id: str | None = None
    service_state: CompanionServiceState = CompanionServiceState.IDLE
    foreground_notification_visible: bool = False
    mic_permission_granted: bool = False
    tls_verified: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {
            "device_id": self.device_id,
            "app_id": self.app_id,
            "spdx_license": self.spdx_license,
            "generation_id": self.generation_id,
            "room_id": self.room_id,
            "service_state": self.service_state.value,
            "foreground_notification_visible": self.foreground_notification_visible,
            "mic_permission_granted": self.mic_permission_granted,
            "tls_verified": self.tls_verified,
        }


@dataclass(frozen=True)
class SwarmCompanionIntent:
    """Structured intent parsed from an Android companion voice/assistant command."""

    action: str  # "ATTACH_ROOM" | "DIRECT_UTTERANCE" | "PAUSE_MIC" | "STOP_SPEAKING"
    room_id: str | None = None
    target_agent_id: str | None = None
    utterance_text: str | None = None


_LAUNCH_ROOM_RE = re.compile(
    r"^(?:launch|open)\s+operating\s+swarm(?:\s+(?:in\s+)?room\s+([a-zA-Z0-9_-]+))?$",
    re.IGNORECASE,
)
_ASK_AGENT_RE = re.compile(
    r"^ask\s+([a-zA-Z0-9_.-]+)\s+(?:in\s+operating\s+swarm\s+)?to\s+(.+)$",
    re.IGNORECASE,
)


class AndroidCompanionSessionManager:
    """Manages Android voice companion sessions, wake-word privacy gates, and intents (#2374)."""

    def __init__(self) -> None:
        self._sessions: dict[str, CompanionSession] = {}

    def register_companion(
        self,
        *,
        device_id: str,
        app_id: str,
        spdx_license: str,
        tls_verified: bool = True,
    ) -> CompanionSession:
        if not device_id or not isinstance(device_id, str):
            raise AndroidCompanionError("device_id must be a non-empty string.")
        if spdx_license not in APPROVED_COMPANION_LICENSES:
            raise AndroidCompanionError(
                f"Companion license '{spdx_license}' is not in approved open-source set "
                f"{sorted(APPROVED_COMPANION_LICENSES)}."
            )
        if not tls_verified:
            raise AndroidCompanionError("Companion connections must use verified TLS.")

        session = CompanionSession(
            device_id=device_id,
            app_id=app_id,
            spdx_license=spdx_license,
            tls_verified=True,
        )
        self._sessions[device_id] = session
        return session

    def connect_session(
        self,
        *,
        device_id: str,
        generation_id: int,
        room_id: str,
    ) -> CompanionSession:
        session = self._sessions.get(device_id)
        if session is None:
            raise AndroidCompanionError(f"Unregistered companion device_id: {device_id}")
        if generation_id <= session.generation_id:
            raise AndroidCompanionError(
                f"STALE_GENERATION_ID: incoming generation {generation_id} <= current {session.generation_id}."
            )
        session.generation_id = int(generation_id)
        session.room_id = room_id
        return session

    def transition_service_state(
        self,
        *,
        device_id: str,
        new_state: CompanionServiceState,
        foreground_notification_visible: bool,
        mic_permission_granted: bool,
    ) -> CompanionSession:
        session = self._sessions.get(device_id)
        if session is None:
            raise AndroidCompanionError(f"Unregistered companion device_id: {device_id}")

        session.foreground_notification_visible = bool(foreground_notification_visible)
        session.mic_permission_granted = bool(mic_permission_granted)

        if new_state in (
            CompanionServiceState.WAKE_WORD_ARMED,
            CompanionServiceState.CAPTURING_UTTERANCE,
        ):
            if not session.foreground_notification_visible:
                raise AndroidCompanionError(
                    "Android foreground service notification must be visible before arming wake-word or capturing audio."
                )
            if not session.mic_permission_granted:
                raise AndroidCompanionError(
                    "RECORD_AUDIO permission must be granted before arming wake-word or capturing audio."
                )

        session.service_state = new_state
        return session

    @staticmethod
    def parse_intent(phrase: str, *, default_room_id: str = "default") -> SwarmCompanionIntent:
        clean = phrase.strip()
        if not clean:
            raise AndroidCompanionError("Intent phrase cannot be empty.")

        lower = clean.lower()
        if lower in ("pause mic", "mute microphone", "privacy mode"):
            return SwarmCompanionIntent(action="PAUSE_MIC", room_id=default_room_id)
        if lower in ("stop", "stop speaking", "quiet"):
            return SwarmCompanionIntent(action="STOP_SPEAKING", room_id=default_room_id)

        m_launch = _LAUNCH_ROOM_RE.match(clean)
        if m_launch:
            return SwarmCompanionIntent(
                action="ATTACH_ROOM",
                room_id=m_launch.group(1) or default_room_id,
            )

        m_ask = _ASK_AGENT_RE.match(clean)
        if m_ask:
            return SwarmCompanionIntent(
                action="DIRECT_UTTERANCE",
                room_id=default_room_id,
                target_agent_id=m_ask.group(1),
                utterance_text=m_ask.group(2).strip(),
            )

        return SwarmCompanionIntent(
            action="DIRECT_UTTERANCE",
            room_id=default_room_id,
            utterance_text=clean,
        )
