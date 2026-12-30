"""OpenCode CLI blueprint — native OpenCode execution harness."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import CliBlueprint


class OpenCodeCliBlueprint(CliBlueprint):
    """Native OpenCode execution harness."""

    kind = CliBlueprint.kind
    seat_type = CliBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "opencode",
        "title": "OpenCode CLI",
        "description": "Native OpenCode execution harness with auto permissions.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["cli", "opencode"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    DEFAULT_CLI_ID: ClassVar[str] = "opencode"
    DEFAULT_MODEL: ClassVar[str] = "default"
