"""Focused verification tests for #2372: Read-only HA/MQTT environmental context bridge."""

from __future__ import annotations

import pytest

from swarm.core.ha_mqtt_bridge import (
    EnvironmentBridgeReadOnlyError,
    EnvironmentEventType,
    ReadOnlyEnvironmentBridge,
)


def test_normalizes_presence_and_occupancy_and_deduplicates_within_window() -> None:
    now = [1000.0]
    bridge = ReadOnlyEnvironmentBridge(
        dedupe_window_seconds=10.0,
        default_ttl_seconds=60.0,
        clock=lambda: now[0],
    )

    ev1 = bridge.ingest_event(
        source_kind="home_assistant",
        entity_id="binary_sensor.office_occupancy",
        state_value="on",
        zone_id="office",
        device_class="occupancy",
    )
    assert ev1 is not None
    assert ev1.event_type == EnvironmentEventType.ROOM_OCCUPIED
    assert ev1.zone_id == "office"

    # Duplicate state within 10s window is suppressed
    now[0] = 1004.0
    dup = bridge.ingest_event(
        source_kind="home_assistant",
        entity_id="binary_sensor.office_occupancy",
        state_value="on",
        zone_id="office",
        device_class="occupancy",
    )
    assert dup is None

    # After dedupe window expires, repeated heartbeat is accepted
    now[0] = 1015.0
    ev2 = bridge.ingest_event(
        source_kind="home_assistant",
        entity_id="binary_sensor.office_occupancy",
        state_value="on",
        zone_id="office",
        device_class="occupancy",
    )
    assert ev2 is not None
    assert ev2.event_type == EnvironmentEventType.ROOM_OCCUPIED


def test_ttl_staleness_and_disconnect_invalidate_entities() -> None:
    now = [2000.0]
    bridge = ReadOnlyEnvironmentBridge(default_ttl_seconds=30.0, clock=lambda: now[0])

    ev = bridge.ingest_event(
        source_kind="mqtt",
        entity_id="person.operator",
        state_value="home",
        zone_id="studio",
        device_class="presence",
    )
    assert ev is not None
    assert ev.event_type == EnvironmentEventType.PRESENCE_DETECTED

    state_fresh = bridge.get_entity_state("person.operator")
    assert state_fresh is not None
    assert state_fresh["stale"] is False

    # Advance past TTL -> marked stale on inspection
    now[0] = 2045.0
    state_expired = bridge.get_entity_state("person.operator")
    assert state_expired is not None
    assert state_expired["stale"] is True
    assert state_expired["event_type"] == EnvironmentEventType.ENTITY_STALE.value

    # Re-ingest fresh, then disconnect MQTT source -> emits ENTITY_STALE immediately
    now[0] = 2050.0
    bridge.ingest_event(
        source_kind="mqtt",
        entity_id="person.operator",
        state_value="home",
        zone_id="studio",
    )
    stale_events = bridge.mark_source_disconnected("mqtt")
    assert len(stale_events) == 1
    assert stale_events[0].event_type == EnvironmentEventType.ENTITY_STALE
    assert bridge.get_entity_state("person.operator")["stale"] is True


def test_strictly_read_only_refuses_service_calls_and_mqtt_actuation() -> None:
    bridge = ReadOnlyEnvironmentBridge()
    with pytest.raises(EnvironmentBridgeReadOnlyError, match="strictly read-only"):
        bridge.call_service("light", "turn_on", {"entity_id": "light.studio"})
    with pytest.raises(EnvironmentBridgeReadOnlyError, match="forbidden"):
        bridge.publish_actuation("robots/cmd_vel", {"linear": 1.0})
