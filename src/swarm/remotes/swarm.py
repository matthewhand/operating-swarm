"""Swarm-remote adapter (slice 2). Remote swarm-to-swarm list/send."""

from __future__ import annotations

from swarm.core.remotes import HealthResult, OperateResult
from swarm.remotes.base import RemoteAdapter
from swarm.remotes.registry import register_remote_adapter


@register_remote_adapter("swarm")
class SwarmAdapter(RemoteAdapter):
    def list(self, timeout: float, query: str = "") -> OperateResult:
        from swarm.core import remotes

        return remotes._swarm_list(self.spec, timeout)

    def send(
        self,
        prompt: str,
        timeout: float,
        *,
        target: str = "",
        session_id: str | None = None,
    ) -> OperateResult:
        from swarm.core import remotes

        # ``session_id`` is the child's own ``resp_*`` id and the whole point of
        # the Responses path: without it every turn is a fresh conversation, and
        # the send degrades to a single prompt. Routed through ``remotes`` rather
        # than imported directly so the historical monkeypatch seam on that
        # module keeps working.
        return remotes._swarm_send(
            self.spec, prompt, target, timeout, session_id=session_id
        )

    def health(self, timeout: float, config: dict | None = None) -> HealthResult:
        """Generic health, plus which send path this child actually supports.

        Reachability does not say whether the child holds the session: a current
        child and one that predates ``/v1/responses`` answer ``GET /health``
        identically, yet only one of them remembers anything between turns. The
        route probe is what turns "it works" into a mode an operator can read —
        it rides the verdict's detail, which is the line ``swarm-cli remotes
        health`` prints and the REST health call returns.

        It re-probes instead of trusting the send path's cache, so a child
        upgraded underneath the parent is picked up on the next health check.
        Nothing is asked of a child that is not there: a capability question put
        to a dead port is a second timeout whose answer would be
        indistinguishable from a real verdict.
        """
        from swarm.core.remote_impls import swarm_kind

        result = super().health(timeout, config)
        if not result.ok or not (self.spec.base_url or "").strip():
            return result
        mode = swarm_kind.probe_responses_mode(self.spec, timeout)
        result.detail = f"{result.detail} · {swarm_kind.send_mode_sentence(mode)}"
        return result
