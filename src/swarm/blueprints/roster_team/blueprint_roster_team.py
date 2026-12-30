"""Roster Team Blueprint — polymorphic wrapper for stored team rosters."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import TeamBlueprint


class RosterTeamBlueprint(TeamBlueprint):
    """Polymorphic runner for stored team rosters (sequential relay, concurrent fan-out)."""

    kind = TeamBlueprint.kind
    seat_type = TeamBlueprint.seat_type

    metadata: ClassVar[dict[str, Any]] = {
        "name": "roster_team",
        "title": "Roster Team (Stored Workflow)",
        "description": "Polymorphic execution harness for stored team rosters.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["team", "roster", "workflow"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    def __init__(
        self,
        blueprint_id: str = "roster_team",
        config: dict[str, Any] | None = None,
        roster_id: str | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(blueprint_id, config=config, **kwargs)
        self.roster_id = roster_id or blueprint_id

    def get_roster(self) -> list[dict[str, Any]]:
        from swarm.core.team_rosters import resolve_roster

        r = resolve_roster(self.roster_id)
        return list((r or {}).get("members") or [])

    def get_strategy(self) -> str:
        from swarm.core.team_rosters import normalize_sequential, resolve_roster

        r = resolve_roster(self.roster_id) or {}
        return "sequential" if normalize_sequential(r.get("sequential")) else "direct"
