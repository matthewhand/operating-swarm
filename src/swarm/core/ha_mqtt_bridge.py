"""Read-only Home Assistant and MQTT environmental context bridge (#2372).

Normalizes presence, occupancy, and sensor state transitions into typed
Operating Swarm environment events with deduplication, TTL-based staleness,
and disconnect expiry.

Wave 1 safety boundary:
- This bridge is strictly read-only environmental context. Any attempt to invoke
  Home Assistant service calls or publish MQTT actuation commands through this
  bridge raises :class:`EnvironmentBridgeReadOnlyError`.
"""

from __future__ import annotations

import enum
import hashlib
import time
from dataclasses import dataclass, field
from typing import Any


class EnvironmentEventType(str, enum.Enum):
    """Normalized environmental event taxonomy (#2372)."""

    PRESENCE_DETECTED = "PRESENCE_DETECTED"
    ROOM_OCCUPIED = "ROOM_OCCUPIED"
    SENSOR_CHANGED = "SENSOR_CHANGED"
    ENTITY_AVAILABLE = "ENTITY_AVAILABLE"
    ENTITY_STALE = "ENTITY_STALE"


class EnvironmentBridgeError(ValueError):
    """Raised when an incoming environmental payload is malformed."""


class EnvironmentBridgeReadOnlyError(PermissionError):
    """Raised on any attempt to actuate devices or call services via the read-only bridge."""


@dataclass(frozen=True)
class NormalizedEnvironmentEvent:
    """Typed, deduplicated environmental context event."""

    event_id: str
    event_type: EnvironmentEventType
    source_kind: str  # "home_assistant" | "mqtt"
    entity_id: str
    zone_id: str
    state_value: str
    attributes: dict[str, Any]
    observed_at: float
    ttl_seconds: float
    idempotency_key: str

    def is_stale(self, now: float) -> bool:
        return (now - self.observed_at) > self.ttl_seconds

    def to_dict(self, *, now: float | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "event_id": self.event_id,
            "event_type": self.event_type.value,
            "source_kind": self.source_kind,
            "entity_id": self.entity_id,
            "zone_id": self.zone_id,
            "state_value": self.state_value,
            "attributes": dict(self.attributes),
            "observed_at": self.observed_at,
            "ttl_seconds": self.ttl_seconds,
            "idempotency_key": self.idempotency_key,
        }
        if now is not None:
            payload["stale"] = self.is_stale(now)
        return payload


@dataclass
class EntitySnapshot:
    """Latest known state for a monitored environmental entity."""

    entity_id: str
    zone_id: str
    source_kind: str
    state_value: str
    event_type: EnvironmentEventType
    observed_at: float
    ttl_seconds: float
    disconnected: bool = False
    attributes: dict[str, Any] = field(default_factory=dict)

    def is_stale(self, now: float) -> bool:
        return self.disconnected or ((now - self.observed_at) > self.ttl_seconds)

    def to_dict(self, *, now: float) -> dict[str, Any]:
        stale = self.is_stale(now)
        return {
            "entity_id": self.entity_id,
            "zone_id": self.zone_id,
            "source_kind": self.source_kind,
            "state_value": self.state_value,
            "event_type": (
                EnvironmentEventType.ENTITY_STALE.value if stale else self.event_type.value
            ),
            "observed_at": self.observed_at,
            "ttl_seconds": self.ttl_seconds,
            "stale": stale,
            "disconnected": self.disconnected,
            "attributes": dict(self.attributes),
        }


class ReadOnlyEnvironmentBridge:
    """Normalizes HA/MQTT sensor updates while enforcing read-only non-actuation."""

    def __init__(
        self,
        *,
        dedupe_window_seconds: float = 5.0,
        default_ttl_seconds: float = 120.0,
        clock: Any = time.time,
    ) -> None:
        self.dedupe_window_seconds = float(dedupe_window_seconds)
        self.default_ttl_seconds = float(default_ttl_seconds)
        self._clock = clock
        self._entities: dict[str, EntitySnapshot] = {}
        self._recent_keys: dict[str, float] = {}
        self._events: list[NormalizedEnvironmentEvent] = []

    @property
    def events(self) -> list[NormalizedEnvironmentEvent]:
        return list(self._events)

    def call_service(self, *args: Any, **kwargs: Any) -> None:
        raise EnvironmentBridgeReadOnlyError(
            "Home Assistant / MQTT bridge is strictly read-only in Wave 1; actuation is forbidden."
        )

    def publish_actuation(self, *args: Any, **kwargs: Any) -> None:
        raise EnvironmentBridgeReadOnlyError(
            "MQTT actuation is forbidden on the read-only environment bridge; use a leased MCP adapter."
        )

    def _classify_event_type(
        self,
        entity_id: str,
        state_value: str,
        device_class: str | None = None,
    ) -> EnvironmentEventType:
        lowered_id = entity_id.lower()
        lowered_val = state_value.lower()
        dclass = (device_class or "").lower()
        if lowered_val in ("unavailable", "unknown", "offline"):
            return EnvironmentEventType.ENTITY_STALE
        if dclass in ("occupancy",) or "occupancy" in lowered_id:
            if lowered_val in ("on", "true", "occupied", "home", "detected"):
                return EnvironmentEventType.ROOM_OCCUPIED
            return EnvironmentEventType.SENSOR_CHANGED
        if dclass in ("presence", "motion") or lowered_id.startswith(("person.", "device_tracker.", "binary_sensor.motion")):
            if lowered_val in ("on", "true", "home", "detected", "present"):
                return EnvironmentEventType.PRESENCE_DETECTED
            return EnvironmentEventType.SENSOR_CHANGED
        if lowered_val in ("online", "available", "ready"):
            return EnvironmentEventType.ENTITY_AVAILABLE
        return EnvironmentEventType.SENSOR_CHANGED

    def ingest_event(
        self,
        *,
        source_kind: str,
        entity_id: str,
        state_value: str,
        zone_id: str = "default",
        device_class: str | None = None,
        attributes: dict[str, Any] | None = None,
        ttl_seconds: float | None = None,
        idempotency_key: str | None = None,
    ) -> NormalizedEnvironmentEvent | None:
        if source_kind not in ("home_assistant", "mqtt"):
            raise EnvironmentBridgeError(f"Unsupported source_kind: {source_kind}")
        if not entity_id or not isinstance(entity_id, str):
            raise EnvironmentBridgeError("entity_id must be a non-empty string.")
        if not isinstance(state_value, str) or not state_value.strip():
            raise EnvironmentBridgeError("state_value must be a non-empty string.")

        now = float(self._clock())
        clean_entity = entity_id.strip()
        clean_state = state_value.strip()
        clean_zone = (zone_id or "default").strip() or "default"
        ttl = float(self.default_ttl_seconds if ttl_seconds is None else ttl_seconds)
        attrs = dict(attributes or {})

        dedupe_basis = idempotency_key or f"{source_kind}:{clean_entity}:{clean_zone}:{clean_state}"
        digest = hashlib.sha256(dedupe_basis.encode("utf-8")).hexdigest()[:16]
        last_seen = self._recent_keys.get(digest)
        if last_seen is not None and (now - last_seen) < self.dedupe_window_seconds:
            return None

        self._recent_keys[digest] = now
        ev_type = self._classify_event_type(clean_entity, clean_state, device_class=device_class)
        event = NormalizedEnvironmentEvent(
            event_id=f"env-{digest}-{int(now * 1000)}",
            event_type=ev_type,
            source_kind=source_kind,
            entity_id=clean_entity,
            zone_id=clean_zone,
            state_value=clean_state,
            attributes=attrs,
            observed_at=now,
            ttl_seconds=ttl,
            idempotency_key=digest,
        )
        self._events.append(event)
        self._entities[clean_entity] = EntitySnapshot(
            entity_id=clean_entity,
            zone_id=clean_zone,
            source_kind=source_kind,
            state_value=clean_state,
            event_type=ev_type,
            observed_at=now,
            ttl_seconds=ttl,
            disconnected=(ev_type == EnvironmentEventType.ENTITY_STALE),
            attributes=attrs,
        )
        return event

    def mark_source_disconnected(self, source_kind: str) -> list[NormalizedEnvironmentEvent]:
        """Mark all entities from a disconnected source as ENTITY_STALE immediately."""
        if source_kind not in ("home_assistant", "mqtt"):
            raise EnvironmentBridgeError(f"Unsupported source_kind: {source_kind}")
        now = float(self._clock())
        stale_events: list[NormalizedEnvironmentEvent] = []
        for snap in self._entities.values():
            if snap.source_kind != source_kind or snap.disconnected:
                continue
            snap.disconnected = True
            snap.event_type = EnvironmentEventType.ENTITY_STALE
            digest = hashlib.sha256(
                f"stale:{source_kind}:{snap.entity_id}:{now}".encode("utf-8")
            ).hexdigest()[:16]
            ev = NormalizedEnvironmentEvent(
                event_id=f"env-stale-{digest}",
                event_type=EnvironmentEventType.ENTITY_STALE,
                source_kind=source_kind,
                entity_id=snap.entity_id,
                zone_id=snap.zone_id,
                state_value="stale_disconnected",
                attributes={"previous_state": snap.state_value},
                observed_at=now,
                ttl_seconds=0.0,
                idempotency_key=digest,
            )
            self._events.append(ev)
            stale_events.append(ev)
        return stale_events

    def get_entity_state(self, entity_id: str) -> dict[str, Any] | None:
        snap = self._entities.get(entity_id)
        if snap is None:
            return None
        return snap.to_dict(now=float(self._clock()))
