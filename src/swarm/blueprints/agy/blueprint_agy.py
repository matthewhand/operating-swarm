"""Agy CLI blueprint — native Gemini CLI harness."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import CliBlueprint


class AgyCliBlueprint(CliBlueprint):
    """Native agy execution harness."""

    kind = CliBlueprint.kind
    seat_type = CliBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "agy",
        "title": "Agy (Gemini CLI)",
        "description": "Native Gemini CLI harness with streaming NDJSON and effort control.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["cli", "agy", "gemini"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    DEFAULT_CLI_ID: ClassVar[str] = "agy"
    DEFAULT_MODEL: ClassVar[str] = "default"
