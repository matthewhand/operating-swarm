"""Paperclip adapter — task delegation over the existing remote seam.

``remotes.operate()`` dispatches every declared kind through the adapter
registry, so this adapter is what makes list / send reachable. The wire
behavior lives in :mod:`swarm.core.remote_impls.paperclip`; this class adds
no logic of its own beyond the health route and the two task verbs.
"""

from __future__ import annotations

from typing import Any

from swarm.core.remotes import OperateResult
from swarm.remotes.base import RemoteAdapter
from swarm.remotes.registry import register_remote_adapter


@register_remote_adapter("paperclip")
class PaperclipAdapter(RemoteAdapter):
    def list(self, timeout: float, query: str = "") -> OperateResult:
        from swarm.core import remotes

        return remotes._paperclip_list(self.spec, timeout, query=query)

    def send(
        self,
        prompt: str,
        timeout: float,
        target: str = "",
        session_id: str | None = None,
    ) -> OperateResult:
        from swarm.core import remotes

        return remotes._paperclip_send(
            self.spec, prompt, timeout, session_id=session_id, target=target
        )

    def health(self, timeout: float = 3.0, config: dict[str, Any] | None = None) -> Any:
        """Probe the documented route.

        The generic prober asks the spec's default ``/health``, which this
        instance does not serve, so a live server would answer 404 and be
        reported as a dead harness. Asking the real question costs one call.
        """
        from swarm.core import remotes

        return remotes._paperclip_health(self.spec, timeout)

    def task(self, task_ref: str, timeout: float) -> OperateResult:
        """Read one task: status, runs, and any recorded result."""
        from swarm.core import remotes

        return remotes._paperclip_task(self.spec, task_ref, timeout)

    def cancel_task(self, task_ref: str, timeout: float) -> OperateResult:
        """Request cancellation; report whether upstream confirmed it."""
        from swarm.core import remotes

        return remotes._paperclip_cancel_task(self.spec, task_ref, timeout)