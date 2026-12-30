"""Herdr adapter (slice 2). CLI/SSH multiplexer: pane list, send,
interrogate. Forwards to the legacy impls the herdr suites pin; ``config``
stays threaded because Herdr resolves its transport (local vs SSH) from it.
"""

from __future__ import annotations

from typing import Any

from swarm.core.remotes import OperateResult
from swarm.remotes.base import RemoteAdapter
from swarm.remotes.registry import register_remote_adapter


@register_remote_adapter("herdr")
class HerdrAdapter(RemoteAdapter):
    def list(self, timeout: float, query: str = "") -> OperateResult:
        del query
        from swarm.core import remotes

        return remotes._herdr_list(self.spec, timeout, self.config)

    def send(
        self,
        prompt: str,
        timeout: float,
        *,
        target: str = "",
        session_id: str | None = None,
    ) -> OperateResult:
        del prompt, timeout, target, session_id
        return OperateResult(
            self.spec.id,
            "send",
            False,
            "Herdr terminal is read-only; select its native machine and tab.",
        )

    def interrogate(
        self,
        target: str,
        timeout: float,
        config: dict[str, Any] | None = None,
    ) -> OperateResult:
        del target, timeout, config
        return OperateResult(
            self.spec.id,
            "interrogate",
            False,
            "Use the exact native terminal read operation.",
        )

    def health(self, timeout: float, config: dict[str, Any] | None = None):
        """CLI/SSH probe first (never a guessed HTTP host); generic fallback."""
        from swarm.core import remotes

        probed = remotes._herdr_health(
            self.spec, timeout, self.config if config is None else config
        )
        if probed is not None:
            return probed
        return super().health(timeout, config)
