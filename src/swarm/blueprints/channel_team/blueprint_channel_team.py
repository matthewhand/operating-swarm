"""Channel Team Blueprint — dynamic multi-agent room/channel team."""

from __future__ import annotations

from typing import Any, ClassVar

from swarm.core.kind_bases import TeamBlueprint


class ChannelTeamBlueprint(TeamBlueprint):
    """Dynamic multi-agent collaboration room/channel with add/remove member lifecycle."""

    kind = TeamBlueprint.kind
    seat_type = TeamBlueprint.seat_type
    strategy: ClassVar[str] = "channel"

    metadata: ClassVar[dict[str, Any]] = {
        "name": "channel_team",
        "title": "Channel Team (Dynamic Collaborative Room)",
        "description": "A dynamic multi-agent room where members can be added and removed at runtime.",
        "version": "1.0.0",
        "author": "Operating Swarm Team",
        "tags": ["team", "channel", "dynamic", "multi-agent"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    def __init__(self, blueprint_id: str = "channel_team", config: dict[str, Any] | None = None, **kwargs: Any) -> None:
        super().__init__(blueprint_id, config=config, **kwargs)
        self._members: list[dict[str, Any]] = []

    def get_roster(self) -> list[dict[str, Any]]:
        return list(self._members)

    def add_member(self, agent_id: str, role: str = "member") -> None:
        """Dynamically subscribe an agent to this channel."""
        if not any(m.get("id") == agent_id for m in self._members):
            self._members.append({"id": agent_id, "role": role})

    def remove_member(self, agent_id: str) -> None:
        """Dynamically unsubscribe an agent from this channel."""
        self._members = [m for m in self._members if m.get("id") != agent_id]
