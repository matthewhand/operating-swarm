"""OpenMausBot (OMB) remote blueprint."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import RemoteBlueprint


class OpenMousBotBlueprint(RemoteBlueprint):
    """Dedicated gateway connecting to OpenMausBot (OMB)."""

    kind = RemoteBlueprint.kind
    seat_type = RemoteBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "openmousbot",
        "title": "OpenMausBot (OMB) Remote",
        "description": "Dedicated gateway connecting to OpenMausBot (OMB) protocol.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["remote", "omb", "openmousbot"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    REMOTE_NAME: ClassVar[str] = "omb"
