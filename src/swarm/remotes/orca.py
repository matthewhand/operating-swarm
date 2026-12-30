"""Orca adapter — read-only host-local metadata connection."""

from __future__ import annotations

from typing import Any

from swarm.core.remotes import OperateResult
from swarm.remotes.base import RemoteAdapter
from swarm.remotes.registry import register_remote_adapter


@register_remote_adapter("orca")
class OrcaAdapter(RemoteAdapter):
    def list(self, timeout: float, query: str = "") -> OperateResult:  # noqa: ARG002
        from swarm.core import remotes

        return remotes._orca_unsupported(self.spec, "list")

    def send(
        self,
        prompt: str,  # noqa: ARG002
        timeout: float,  # noqa: ARG002
        *,
        target: str = "",  # noqa: ARG002
        session_id: str | None = None,  # noqa: ARG002
    ) -> OperateResult:
        from swarm.core import remotes

        return remotes._orca_unsupported(self.spec, "send")

    def health(self, timeout: float, config: dict[str, Any] | None = None):
        from swarm.core import remotes

        return remotes._orca_health(
            self.spec, timeout, self.config if config is None else config
        )
