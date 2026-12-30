"""Hermes remote blueprint — dedicated Hermes /v1/runs gateway."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import RemoteBlueprint


class HermesRemoteBlueprint(RemoteBlueprint):
    """Dedicated gateway to Hermes agent run API."""

    kind = RemoteBlueprint.kind
    seat_type = RemoteBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "hermes",
        "title": "Hermes Remote",
        "description": "Dedicated gateway connecting to Hermes agent /v1/runs endpoint.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["remote", "hermes"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    REMOTE_NAME: ClassVar[str] = "hermes"
