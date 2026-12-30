"""Nested Swarm remote blueprint."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import RemoteBlueprint


class NestedSwarmBlueprint(RemoteBlueprint):
    """Dedicated gateway connecting to child Operating Swarm instances over HTTP."""

    kind = RemoteBlueprint.kind
    seat_type = RemoteBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "nested_swarm",
        "title": "Nested Swarm Remote",
        "description": "Dedicated gateway connecting to child Operating Swarm instances over HTTP.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["remote", "nested_swarm", "swarm"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    REMOTE_NAME: ClassVar[str] = "swarm"
