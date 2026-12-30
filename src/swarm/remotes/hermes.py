"""Hermes adapter (slice 2). Nous Hermes run dispatch + job polling.
List takes no query in the legacy impl; send is session-resumable.
"""

from __future__ import annotations

from swarm.core.remotes import OperateResult
from swarm.remotes.base import RemoteAdapter
from swarm.remotes.registry import register_remote_adapter


def send_hermes(spec, prompt: str, timeout: float, target: str, session_id: str | None, *, remote_model: str = ""):
    from swarm.core import remotes

    if target and target not in (spec.id, session_id):
        return OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail="Select a Hermes profile and an explicit session before sending.",
            gap="hermes_target_mismatch",
        )
    kwargs = {"remote_model": remote_model} if remote_model != "" else {}
    return remotes._hermes_send(spec, prompt, timeout, session_id=session_id, **kwargs)


@register_remote_adapter("hermes")
class HermesAdapter(RemoteAdapter):
    def list(self, timeout: float, query: str = "") -> OperateResult:
        from swarm.core import remotes

        return remotes._hermes_list(self.spec, timeout)

    def send(
        self,
        prompt: str,
        timeout: float,
        *,
        target: str = "",
        session_id: str | None = None,
        remote_model: str = "",
    ) -> OperateResult:
        return send_hermes(self.spec, prompt, timeout, target, session_id, remote_model=remote_model)
