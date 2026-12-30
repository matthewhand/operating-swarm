"""Rakazo remote blueprint."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import RemoteBlueprint


class RakazoRemoteBlueprint(RemoteBlueprint):
    """Dedicated gateway connecting to Rakazo thread protocol."""

    kind = RemoteBlueprint.kind
    seat_type = RemoteBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "rakazo",
        "title": "Rakazo Remote",
        "description": "Dedicated gateway connecting to Rakazo thread protocol.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["remote", "rakazo"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    REMOTE_NAME: ClassVar[str] = "rakazo"
