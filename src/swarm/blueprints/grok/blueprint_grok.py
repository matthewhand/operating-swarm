"""Grok CLI blueprint — native Grok CLI harness."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import CliBlueprint


class GrokCliBlueprint(CliBlueprint):
    """Native grok execution with native sessions and approval policies."""

    kind = CliBlueprint.kind
    seat_type = CliBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "grok",
        "title": "Grok CLI",
        "description": "Native Grok CLI execution harness with persistent sessions.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["cli", "grok"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    DEFAULT_CLI_ID: ClassVar[str] = "grok"
    DEFAULT_MODEL: ClassVar[str] = "default"
