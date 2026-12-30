"""Focused verification tests for #2374 (Android voice companion) and #2380 (Android web secure-origin)."""

from __future__ import annotations

import pytest

from swarm.core.android_companion import (
    AndroidCompanionError,
    AndroidCompanionSessionManager,
    AndroidSecureOriginValidator,
    CompanionServiceState,
)


def test_secure_origin_validator_accepts_trusted_https_san_and_wss() -> None:
    report = AndroidSecureOriginValidator.evaluate(
        origin_url="https://swarm.internal.example",
        ws_url="wss://swarm.internal.example/ws/room",
        cert_san_hosts=["swarm.internal.example"],
        ca_chain_trusted=True,
        mic_permission_granted=True,
    )
    assert report.ready is True
    assert report.is_secure_context is True
    assert report.wss_ready is True
    assert report.mic_ready is True
    assert report.background_sustained is False
    assert report.diagnostics == ()


def test_secure_origin_validator_rejects_tls_bypass_untrusted_ca_and_san_mismatch() -> None:
    report = AndroidSecureOriginValidator.evaluate(
        origin_url="https://swarm.internal.example",
        ws_url="ws://swarm.internal.example/ws/room",
        cert_san_hosts=["other.example"],
        ca_chain_trusted=False,
        mic_permission_granted=True,
        allow_insecure_tls=True,
    )
    assert report.ready is False
    assert "TLS_BYPASS_FORBIDDEN" in report.diagnostics
    assert "UNTRUSTED_CA_CHAIN" in report.diagnostics
    assert "SAN_MISMATCH" in report.diagnostics
    assert "INSECURE_WS_ON_HTTPS_ORIGIN" in report.diagnostics


def test_companion_session_enforces_open_source_license_foreground_disclosure_and_generation_id() -> None:
    mgr = AndroidCompanionSessionManager()

    # Proprietary/unverified license is rejected
    with pytest.raises(AndroidCompanionError, match="not in approved open-source set"):
        mgr.register_companion(
            device_id="phone-1",
            app_id="org.example.proprietary",
            spdx_license="Proprietary",
        )

    mgr.register_companion(
        device_id="phone-1",
        app_id="org.openswarm.companion",
        spdx_license="Apache-2.0",
    )

    # Monotonic generation_id prevents stale mobile socket from overwriting newer session
    s1 = mgr.connect_session(device_id="phone-1", generation_id=10, room_id="room-main")
    assert s1.generation_id == 10
    with pytest.raises(AndroidCompanionError, match="STALE_GENERATION_ID"):
        mgr.connect_session(device_id="phone-1", generation_id=9, room_id="room-old")

    # Cannot arm wake word without visible foreground notification and mic permission
    with pytest.raises(AndroidCompanionError, match="foreground service notification"):
        mgr.transition_service_state(
            device_id="phone-1",
            new_state=CompanionServiceState.WAKE_WORD_ARMED,
            foreground_notification_visible=False,
            mic_permission_granted=True,
        )

    armed = mgr.transition_service_state(
        device_id="phone-1",
        new_state=CompanionServiceState.WAKE_WORD_ARMED,
        foreground_notification_visible=True,
        mic_permission_granted=True,
    )
    assert armed.service_state == CompanionServiceState.WAKE_WORD_ARMED


def test_companion_intent_parsing_launch_and_directed_utterance() -> None:
    i1 = AndroidCompanionSessionManager.parse_intent("Launch Operating Swarm in room studio")
    assert i1.action == "ATTACH_ROOM"
    assert i1.room_id == "studio"

    i2 = AndroidCompanionSessionManager.parse_intent(
        "Ask architect in Operating Swarm to review the schema",
        default_room_id="studio",
    )
    assert i2.action == "DIRECT_UTTERANCE"
    assert i2.target_agent_id == "architect"
    assert i2.utterance_text == "review the schema"
