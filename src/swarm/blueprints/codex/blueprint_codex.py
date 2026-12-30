"""Codex CLI blueprint — native Codex CLI / app-server harness."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import CliBlueprint


class CodexCliBlueprint(CliBlueprint):
    """Native Codex CLI harness."""

    kind = CliBlueprint.kind
    seat_type = CliBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "codex",
        "title": "Codex CLI",
        "description": "Native Codex CLI execution harness.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["cli", "codex"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    DEFAULT_CLI_ID: ClassVar[str] = "codex"
    DEFAULT_MODEL: ClassVar[str] = "default"
