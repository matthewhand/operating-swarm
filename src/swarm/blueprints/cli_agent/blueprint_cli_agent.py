"""CLI Agent blueprint — expose a single configured agentic CLI over the
OpenAI-compatible API.

This is the minimal drop-in: a request to ``model: "cli_agent"`` runs one
configured CLI (``claude``, ``gemini``, ...) one-shot and streams its answer
back as a normal chat completion. Which CLI runs is chosen by (in order) the
per-request ``cli`` param, the config ``cli_fusion.default_cli``, or the first
CLI actually installed on this host.

See :mod:`swarm.core.cli_adapter` for the lifecycle layer and
``cli_fusion`` for multi-CLI deliberation.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any, ClassVar

from swarm.blueprints.common import cli_fusion_support as support
from swarm.core.cli_adapter import CliAdapter, CliResult
from swarm.core.cli_session_error import (
    is_fatal_config_error,
    missing_session_notice_text,
    should_recover_cli_session,
    workspace_gone_notice_text,
)
from swarm.core.cli_session_hop import (
    PendingCliHopChanged,
    approved_cli_route,
    claim_preference_route,
    approved_adapter_digest,
    record_preference_outcome,
    estimate_tokens,
    preference_destination,
    require_project_cli_route,
    stamp_project_cli_if_unset,
)
from swarm.core.cli_sessions import (
    clear_cli_session,
    get_cli_session,
    get_cli_session_workspace,
    is_resume_failure_text,
    put_cli_session,
    resolve_thread,
    session_workspace_missing,
    thread_session_id,
)
from swarm.core.consensus import run_consensus
from swarm.core.kind_bases import CliKindBase
from swarm.core.native_task import (
    NATIVE_TASK_PARAM,
    NativeTaskRefused,
    NativeTaskTarget,
)
from swarm.core.session_policy import resume_cli_session_id

logger = logging.getLogger(__name__)


def _pending_hop_changed_chunk() -> dict:
    return support.message_chunk(
        "The CLI route changed before this turn started. Reopen the conversation before sending again.",
        final=True,
        meta=support.dispatch_failed_meta(),
    )


def _cli_failure_text(result: Any) -> str:
    """Every stream of a failed :class:`CliResult` as one string.

    The classifier must see the same text the adapter reported — a
    non-zero exit puts it in ``error``, a provider may only print it, and a
    rejected session id has shown up in all three.
    """
    if result is None:
        return ""
    return " ".join(
        str(part or "")
        for part in (
            getattr(result, "error", None),
            getattr(result, "stderr", None),
            getattr(result, "text", None),
        )
    ).strip()


class CliAgentBlueprint(CliKindBase):
    """Run one configured agentic CLI as an OpenAI-compatible model."""

    metadata: ClassVar[dict[str, Any]] = {
        "name": "cli_agent",
        "title": "CLI Agent (single external CLI)",
        "description": (
            "Expose a single configured agentic CLI (claude, gemini, codex, ...) "
            "over the OpenAI-compatible API. The 'cli' param selects which one."
        ),
        "version": "0.1.0",
        "author": "Operating Swarm Team",
        "tags": ["cli", "subagent", "adapter", "openai-compatible"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    def __init__(self, blueprint_id: str = "cli_agent", config=None, config_path=None, **kwargs):
        super().__init__(blueprint_id, config=config, config_path=config_path, **kwargs)
        self._params: dict[str, Any] = {}
        from swarm.blueprints.common.tool_utils import PatchedFunctionTool

        self.status_line_tool = PatchedFunctionTool(self.status_line, "status_line")

    def set_params(self, params: dict[str, Any] | None) -> None:
        """Capture per-request params forwarded by the API view."""
        self._params = dict(params or {})

    def status_line(
        self,
        workdir: str | None = None,
        cli: str | None = None,
        preset: str | None = None,
        session: str | None = None,
    ) -> str:
        """REQ-843: omp-inspired status line for this CLI turn. Never raises."""
        from swarm.core.omp_status_line import render_status_line

        params = dict(self._params)
        return render_status_line(
            workdir=workdir or params.get(support.PARAM_WORKDIR) or params.get(support.PARAM_CWD),
            cli=cli or params.get(support.PARAM_CLI),
            preset=preset or params.get("status_line_preset") or "ascii",
            session=session,
        )

    def _status_line_chunk(
        self,
        *,
        workdir: str | None,
        cli: str,
        params: dict[str, Any],
        session: str | None = None,
    ) -> dict[str, Any] | None:
        line = self.status_line(
            workdir=workdir,
            cli=cli,
            preset=params.get("status_line_preset"),
            session=session,
        )
        if not line:
            return None
        return support.progress_chunk(line)

    def _thread_ref(self, params: dict[str, Any]) -> tuple[str, str] | None:
        return resolve_thread(params, default_agent=self.blueprint_id)

    def _stored_session(self, params: dict[str, Any], cli_name: str) -> str | None:
        ref = self._thread_ref(params)
        conversation_id = str(params.get("conversation_id") or "")
        stored = None
        if ref is not None:
            stored = get_cli_session(
                ref[0],
                ref[1],
                cli_name,
                conversation_id=conversation_id,
            )
        return resume_cli_session_id(
            self.blueprint_id,
            stored,
            user_key=ref[0] if ref is not None else None,
            cli_name=cli_name,
            conversation_id=conversation_id,
        )

    def _remember_session(
        self,
        params: dict[str, Any],
        cli_name: str,
        session_id: str | None,
        workdir: str | None = None,
    ) -> None:
        """Persist a CLI session id **with the directory it was minted in**.

        The workspace is not decoration: it is the only thing that lets the
        next turn tell a resumable id from one whose workspace has been
        deleted, and it can only be recorded by the turn that ran the CLI,
        because that is the turn that knows where it ran it. Recording the id
        without it leaves the guard with nothing to check.
        """
        ref = self._thread_ref(params)
        if ref is None:
            return
        binding = params.get("_quick_workspace_binding")
        if binding is not None:
            if binding.session_id:
                return  # an exact continuation never changes its binding
            from swarm.core.cli_session_stores import provider_store_dir
            from swarm.core.quick_workspace import provider_workspace, quick_workspace_binding

            current = quick_workspace_binding(*ref, str(params.get("conversation_id") or ""))
            if current != binding or not session_id or provider_workspace(cli_name, session_id, provider_store_dir(cli_name)) != workdir:
                logger.warning("Refusing to store an unverified pinned native session identity.")
                return
        put_cli_session(
            ref[0],
            ref[1],
            cli_name,
            session_id,
            conversation_id=str(params.get("conversation_id") or ""),
            workdir=workdir,
        )

    def _stamp_store_session(
        self,
        params: dict[str, Any],
        adapter: Any,
        result: Any,
        workdir: str | None = None,
    ) -> None:
        """capture the CLI's own session id when stdout carries none.

        omp prints plain text under ``-p`` so ``result.session_id`` is always
        empty, yet omp persists every session under its agent dir. After a
        successful production turn (no ``--no-session`` in the cmd), stamp the
        newest store id so the next turn resumes and the notice stays honest.
        Only CLIs whose catalog declares a store kind are touched; store reads
        never mutate the CLI's files.
        """
        try:
            if getattr(result, "session_id", None):
                return
            if not getattr(result, "ok", False):
                return
            cmd = list(getattr(getattr(adapter, "config", None), "cmd", None) or [])
            if "--no-session" in cmd:  # smoke/verify run — ephemeral by design
                return
            from swarm.core import cli_catalog
            from swarm.core.cli_session_stores import (
                latest_session_id_from_store,
            )

            name = str(getattr(adapter, "name", "") or "")
            if cli_catalog.list_sessions_store(name) is None:
                return
            store_dir = cli_catalog.list_sessions_store_dir(name)
            sid = latest_session_id_from_store(name, store_dir)
            if sid:
                self._remember_session(params, name, sid, workdir=workdir)
        except Exception:
            logger.debug("provider-store session stamp skipped", exc_info=True)

    def _forget_session(self, params: dict[str, Any], cli_name: str) -> None:
        ref = self._thread_ref(params)
        if ref is None:
            return
        clear_cli_session(
            ref[0],
            ref[1],
            cli_name,
            conversation_id=str(params.get("conversation_id") or ""),
        )

    def _turn_prompt(
        self,
        messages: list[dict[str, Any]],
        full_prompt: str,
        params: dict[str, Any],
        workdir: str | None,
        *,
        resume: bool,
    ) -> str:
        if not resume:
            return full_prompt
        # The host session already holds the earlier turns. The resumed prompt
        # is the newest user text. A timestamp tag and a timezone header are
        # context for a fresh transcript, not part of that turn.
        latest = support.latest_user_prompt(messages)
        if not latest:
            return full_prompt
        prompt, _applied = support.apply_skill_to_prompt(latest, params, workdir=workdir)
        return prompt

    @staticmethod
    def _dispatch_prompt(
        adapter: Any, prepared: dict[str, Any], full_prompt: str
    ) -> str:
        # An ACP session may expire after preparation. The full transcript
        # then restores ordinary context, while a hop already supplies the
        # specific bounded context for its new session.
        if (
            not prepared.get("hop")
            and getattr(adapter, "owns_acp_session", False)
            and not adapter.has_live_session()
        ):
            return full_prompt
        return str(prepared.get("prompt") or full_prompt)

    def _settle_prepared_hop(
        self,
        cli_name: str,
        params: dict[str, Any],
        prepared: dict[str, Any],
        result: CliResult | None,
    ) -> None:
        hop = prepared.get("hop")
        if not hop:
            return
        ref = self._thread_ref(params)
        if ref is None:
            return
        from swarm.core.cli_session_hop import settle_claimed_hop

        try:
            settle_claimed_hop(
                ref[0],
                ref[1],
                cli_name,
                hop,
                retry=(
                    result is not None
                    and not result.ok
                    and getattr(result, "prompt_started", None) is False
                ),
                conversation_id=str(params.get("conversation_id") or ""),
            )
        except OSError:
            logger.warning("Could not settle the claimed CLI hop", exc_info=True)

    def _session_workspace_lost(self, params: dict[str, Any], adapter: Any) -> bool:
        """True when this thread's stored id lives in a workspace that is gone.

        The **proactive** guard, and the one the operator asked for: do not
        replay an id whose directory no longer exists, because for a
        workspace-scoped harness the replay can only fail. Most often the
        workspace is one Swarm itself minted and removed at the end of the run
        that created the session, so this is not a rare operator accident — it
        is the ordinary shape of a per-run workdir followed by another turn.

        Three things it deliberately does not do:

        * **guess the workspace.** It reads the directory recorded next to the
          id by the turn that actually ran the CLI. No record means no claim, so
          a thread written before workspaces were stored keeps today's
          behaviour rather than being cut off from a session that may be fine.
        * **apply itself to a harness that has not said its sessions are
          workspace-scoped.** ``session_workspace_scoped`` is the per-harness
          declaration, read here because the answer belongs to the provider and
          not to shared classifier code. agy's store is flat and id-keyed, so
          its sessions outlive their directory; skipping the resume there throws
          away a good session for nothing. An entry that declares nothing is
          treated the same way — see
          :func:`swarm.core.cli_catalog.session_workspace_scoped` for why the
          undeclared default has to be the non-destructive one.
        * **answer for a filesystem it cannot see.** A seat resolved to a remote
          endpoint runs its CLI on another host, so the recorded path belongs to
          a filesystem this process has no business ``stat``-ing — and on such a
          seat the workdir is still minted and cleaned up locally, which would
          make the check report the workspace gone on every single turn. Swarm
          cannot verify it, so the guard does not claim that it did.
        """
        try:
            scoped = adapter.session_policy()["session_workspace_scoped"]
        except Exception:
            # No resolved policy: do not invent one. Stay on today's path.
            return False
        if not scoped:
            return False
        if self._remote_host(adapter, params):
            return False
        ref = self._thread_ref(params)
        if ref is None:
            return False
        workspace = get_cli_session_workspace(
            ref[0],
            ref[1],
            str(getattr(adapter, "name", "") or ""),
            conversation_id=str(params.get("conversation_id") or ""),
        )
        return session_workspace_missing(workspace)

    def _workspace_gone_notice(self, adapter: Any, params: dict[str, Any]) -> dict:
        """Session line for a turn that skipped a resume without attempting it."""
        host = self._remote_host(adapter, params)
        return support.session_notice_chunk(
            adapter.name,
            resumed=False,
            host=host,
            text=workspace_gone_notice_text(adapter.name, host=host),
            recovered=True,
        )

    def _fork_live_native_session(
        self, params: dict[str, Any], ref: tuple[str, str]
    ) -> bool:
        """True when a live CLI process already owns this thread's native session.

        One writer per native thread. Two `turns on the same conversation — the
        ordinary one, and a durable background job submitted against it — both
        read the *same* stored session id and both replay it, and the harness
        that keeps a writer lock refuses the second (codex) while one that does
        not (opencode) silently lets two processes write the same thread. The
        adapter's lock refusal cannot be the only guard, because it only exists
        for the store kinds that declare one.

        The question is therefore asked of the existing owner of "is one of our
        CLI children alive on this thread": ``cli_run_registry`` — the same
        ``(user_key, seat, conversation)`` triple ``_cli_job_run_owner`` uses to
        scope a cancellation to exactly one process, so a turn that is about to
        become a second writer and a stop that is about to kill one process
        cannot disagree about who owns the thread. No second liveness record
        is introduced; the answer is re-read at launch, and a child that has
        already exited is not "live" to anything.
        """
        from swarm.core.cli_run_registry import is_cli_run_running

        try:
            return is_cli_run_running(
                ref[0],
                ref[1],
                conversation_id=str(params.get("conversation_id") or ""),
            )
        except Exception:  # pragma: no cover - registry unreadable → do not gate
            logger.debug("cli run registry liveness unreadable", exc_info=True)
            return False

    def _forked_session_notice(self, adapter: Any, params: dict[str, Any]) -> dict:
        """Session line for a turn that deliberately started a separate thread."""
        host = self._remote_host(adapter, params)
        from swarm.core.cli_session_error import forked_native_session_notice_text

        return support.session_notice_chunk(
            adapter.name,
            resumed=False,
            host=host,
            text=forked_native_session_notice_text(adapter.name, host=host),
            forked=True,
        )

    def _prepare_cli_turn(
        self,
        adapter: Any,
        messages: list[dict[str, Any]],
        full_prompt: str,
        params: dict[str, Any],
        workdir: str | None,
        *,
        protect_project_route: bool = False,
    ) -> dict[str, Any]:
        """Resume, or force a new session with a context seed.

        This is the single place both CLI paths — the streaming fast path and
        the non-streaming failover loop — decide whether to replay a stored id,
        so the workspace guard belongs here. Recovering afterwards, from the
        CLI's own rejection, is the backstop for a harness that reports the
        failure in a way nothing on the wire can key off; this is the half that
        never produces a failed turn at all.

        ``session_guard_notice`` is the guard's own session line, present only
        when a guard fired — the workspace guard or the fork guard. Both yield
        sites use it to stand in for the generic "Started a new …" line, which
        would otherwise repeat it. It is one key for two guards on purpose: the
        key answers "did a guard already announce a session line?", which is the
        only question the yield sites ask.

        ``session_mode`` is set to ``"fork"`` when the thread's stored id
        belongs to a native session that is still live. The stored id stays in
        ``resume_id`` because it is the thing being forked *from*; the adapter
        turns it into the provider's fork argv, or into a genuinely fresh
        session for a harness that declares none. What it must never become is a
        second concurrent resume, so the caller is told which happened.
        """
        if adapter.name == "agy" and params.get("_named_agy_verified"):
            from swarm.core.cli_adapter import EXACT_RESUME_MODE
            stored = params.get("_named_agy_sid")
            return {"resume_id": stored,
                    "prompt": self._turn_prompt(messages, full_prompt, params, workdir, resume=bool(stored)),
                    "session_mode": EXACT_RESUME_MODE if stored else None,
                    "exact_binding": True, "protect_project_route": True, "hop": None, "notice": None}
        binding = params.get("_quick_workspace_binding")
        if binding is not None:
            from swarm.core.cli_adapter import EXACT_RESUME_MODE
            from swarm.core.cli_session_hop import prepare_cli_turn

            ref = self._thread_ref(params)
            if ref and protect_project_route and not binding.session_id:
                handoff = prepare_cli_turn(
                    *ref, adapter.name, messages, full_prompt, support.latest_user_prompt(messages),
                    conversation_id=str(params.get("conversation_id") or ""),
                    stored_session_id=None, can_resume=False, consume_hop=False, allow_implicit_hop=False,
                )
                if handoff["hop"]:
                    return {**handoff, "exact_binding": True, "protect_project_route": True}
            stored = binding.session_id
            return {
                "resume_id": stored,
                "prompt": self._turn_prompt(messages, full_prompt, params, workdir, resume=bool(stored)),
                "session_mode": EXACT_RESUME_MODE if stored else None,
                "exact_binding": True,
                "protect_project_route": protect_project_route,
                "hop": None,
                "notice": None,
            }
        stored = self._stored_session(params, adapter.name)
        owns_acp = bool(getattr(adapter, "owns_acp_session", False))
        acp_live = bool(
            owns_acp
            and callable(getattr(adapter, "has_live_session", None))
            and adapter.has_live_session()
        )
        can_resume = bool(stored and adapter.can_resume()) or acp_live
        pinned_pi = (
            adapter.name == "pi"
            and getattr(getattr(adapter, "config", None), "parse", None) == "json:pi.final"
            and bool(stored)
        )
        can_resume = can_resume or pinned_pi
        # An exact Pi binding is verified against the session file at dispatch.
        # Never discard it here and convert a missing workspace to a new turn.
        workspace_gone = (
            can_resume and not owns_acp and not pinned_pi
            and self._session_workspace_lost(params, adapter)
        )
        if workspace_gone:
            # Unrecoverable, and the next turn would find the same missing
            # directory, so drop the id now instead of re-deciding forever.
            self._forget_session(params, adapter.name)
            can_resume = False
        latest = support.latest_user_prompt(messages)
        if latest:
            latest, _applied = support.apply_skill_to_prompt(latest, params, workdir=workdir)
        ref = self._thread_ref(params)
        # The fork guard reads the registry only when there is an id to protect,
        # so the common first turn pays nothing for it. ``can_resume`` already
        # means "this turn is about to replay a stored native session", which is
        # exactly the condition under which a second writer matters.
        forked = bool(
            can_resume
            and not owns_acp
            and ref is not None
            and self._fork_live_native_session(params, ref)
        )
        if ref is None:
            return {
                "resume_id": None if owns_acp else (stored if can_resume else None),
                "acp_continuing": bool(owns_acp and acp_live),
                "prompt": self._turn_prompt(
                    messages, full_prompt, params, workdir, resume=can_resume
                ),
                "hop": None,
                "notice": None,
                "session_guard_notice": (
                    self._workspace_gone_notice(adapter, params) if workspace_gone else None
                ),
            }
        from swarm.core.cli_session_hop import prepare_cli_turn

        prepared = prepare_cli_turn(
            ref[0],
            ref[1],
            adapter.name,
            messages,
            full_prompt,
            latest,
            conversation_id=str(params.get("conversation_id") or ""),
            stored_session_id=stored,
            can_resume=can_resume,
            mode=str(params.get("hop_mode") or params.get("session_hop_mode") or ""),
            token_budget=params.get("hop_token_budget") or params.get("token_budget"),
            config=self._config if isinstance(getattr(self, "_config", None), dict) else None,
            consume_hop=False,
            allow_implicit_hop=not protect_project_route,
        )
        prepared["protect_project_route"] = protect_project_route
        hop_pending = bool(prepared.get("hop"))
        if pinned_pi and not hop_pending:
            prepared["exact_binding"] = True
        if forked and not hop_pending:
            # Set after the hop layer, so a hop that already announced a fresh
            # session is not contradicted by a fork notice as well — same rule
            # the workspace guard follows below.
            prepared["session_mode"] = "fork"
            prepared["forked"] = True
            if not pinned_pi and not prepared.get("notice"):
                prepared["session_guard_notice"] = self._forked_session_notice(
                    adapter, params
                )
        if workspace_gone and not prepared.get("notice"):
            # Its own key, not ``notice``: that one carries a *string* the hop
            # layer produced and is wrapped as context-carried text at the yield
            # sites, while this is already a session-notice chunk with
            # ``session_recovered`` set. A pending hop keeps the line instead —
            # it has already announced the fresh session, and two notices would
            # say it twice. The hop is the rarer case, so it wins.
            prepared["session_guard_notice"] = self._workspace_gone_notice(
                adapter, params
            )
        if owns_acp and adapter.name == "omp" and stored and not hop_pending:
            # A selected OMP thread must still belong to this live pool entry.
            # The adapter rechecks it at dispatch, including after idle expiry.
            prepared.update(resume_id=stored, session_mode="exact", exact_binding=True)
        elif owns_acp:
            # ACP session ids are not CLI --resume tokens. A process that is
            # still in the pool is a continuation; the notice says so — unless
            # a hop is pending, which always starts a fresh ACP session.
            prepared["resume_id"] = None
            prepared["acp_continuing"] = bool(acp_live) and not hop_pending
        if hop_pending and owns_acp:
            prepared["session_mode"] = "fresh"
        return prepared

    def _claim_prepared_hop(
        self, cli_name: str, params: dict[str, Any], prepared: dict[str, Any]
    ) -> None:
        hop = prepared.get("hop")
        protect_project_route = prepared.get("protect_project_route")
        if hop is None and not protect_project_route:
            return
        from swarm.core.cli_session_hop import claim_pending_hop

        ref = self._thread_ref(params)
        conversation_id = str(params.get("conversation_id") or "")
        if hop is None and ref is not None:
            require_project_cli_route(
                *ref, cli_name, conversation_id=conversation_id, allow_pending=False
            )
            return
        claimed = None
        if ref is not None:
            claimed = claim_pending_hop(
                ref[0],
                ref[1],
                cli_name,
                conversation_id=conversation_id,
                expected_hop=hop,
            )
        if claimed is None:
            raise PendingCliHopChanged
        prepared["hop"] = claimed

    def _seat_remote(self, params: dict[str, Any]) -> dict[str, Any] | None:
        """per-agent remote endpoint stored on the custom rail seat."""
        agent_id = str(params.get("agent") or params.get("agent_id") or "").strip()
        if not agent_id:
            return None
        try:
            from swarm.views.blueprint_library_views import get_user_blueprint_library

            lib = get_user_blueprint_library()
        except Exception:
            return None
        for row in lib.get("custom") or []:
            if isinstance(row, dict) and str(row.get("id") or "") == agent_id:
                remote = row.get("remote")
                return remote if isinstance(remote, dict) else None
        return None

    def _remote_host(self, adapter: Any, params: dict[str, Any]) -> str | None:
        from swarm.core.cli_remote import remote_endpoint_label, resolve_cli_remote

        endpoint = resolve_cli_remote(
            getattr(adapter, "name", None),
            config=self._config if isinstance(self._config, dict) else None,
            params=params,
            seat_remote=self._seat_remote(params),
        )
        cfg_remote = getattr(getattr(adapter, "config", None), "remote", None)
        if endpoint is None and cfg_remote:
            endpoint = cfg_remote
        return remote_endpoint_label(endpoint)

    def _session_notice(
        self,
        adapter: Any,
        params: dict[str, Any],
        *,
        resumed: bool,
        recovered: bool = False,
    ) -> dict[str, Any]:
        host = self._remote_host(adapter, params)
        return support.session_notice_chunk(
            adapter.name,
            resumed=resumed,
            host=host,
            text=(
                missing_session_notice_text(adapter.name, host=host)
                if recovered
                else None
            ),
            recovered=recovered,
        )

    def _recovered_notice(self, adapter: Any, params: dict[str, Any]) -> dict[str, Any]:
        """Session line for a turn that recovered from a missing session.

        Named here so the streaming path, which recovers mid-stream before it
        knows whether the fresh run succeeds, says what happened instead of
        repeating the generic "Started a new session" a first turn produces.
        """
        return self._session_notice(adapter, params, resumed=False, recovered=True)

    def _runtime_adapter(self, adapter: Any, params: dict[str, Any]) -> Any:
        """Prefer AcpAdapter when the seat mode and host allow it."""
        from swarm.core.acp_mode import bind_runtime_adapter

        return bind_runtime_adapter(
            adapter,
            params=params,
            config=self._config,
            conversation_id=str(params.get("conversation_id") or ""),
            default_agent=self.blueprint_id,
        )

    def _acp_user_notice_chunk(self, params: dict[str, Any]) -> dict[str, Any] | None:
        text = str(params.get("acp_user_notice") or "").strip()
        if not text:
            return None
        return support.progress_chunk(f"_{text}_")

    def _mark_active_cli(
        self, params: dict[str, Any], cli_name: str, *, protect_project_route: bool = False
    ) -> None:
        ref = self._thread_ref(params)
        if ref is None:
            return
        try:
            from swarm.core import chat_store

            conversation_id = str(params.get("conversation_id") or "")
            if protect_project_route:
                stamp_project_cli_if_unset(*ref, cli_name, conversation_id=conversation_id)
                return
            chat_store.save(
                ref[0],
                ref[1],
                None,
                conversation_id=conversation_id,
                # The stamp belongs on the thread's OWN record, next to the
                # session id it explains. Written to the agent's default file
                # it is invisible to the next turn, which then reads an
                # unstamped thread and hops off a phantom ``_default``.
                session_id=thread_session_id(
                    ref[0], ref[1], conversation_id=conversation_id
                ),
                active_cli=cli_name,
            )
        except Exception:
            logger.debug("Could not persist active_cli=%s", cli_name, exc_info=True)

    async def _invoke_cli(
        self,
        adapter: CliAdapter,
        messages: list[dict[str, Any]],
        full_prompt: str,
        params: dict[str, Any],
        workdir: str | None,
        prepared: dict[str, Any] | None = None,
    ) -> tuple[CliResult, bool, bool]:
        """Run one CLI, replaying a stored session id when the CLI can resume.

        Returns ``(result, resumed, recovered)``. ``resumed`` is True only when a
        stored id was passed and the run succeeded without falling back to a new
        session. ``recovered`` is True when the CLI rejected that id and this
        turn ran fresh instead — the caller says so rather than claiming a
        resume that never happened.

        ``prepared["forked"]`` is the third continuation, and ``resumed`` is
        False for it by construction: the stored id was passed as the thing to
        branch **from**, so reporting a resume here would tell the operator
        their thread continued when nothing was replayed.
        """
        adapter = self._runtime_adapter(adapter, params)
        prepared = prepared or self._prepare_cli_turn(
            adapter, messages, full_prompt, params, workdir
        )
        stored = prepared.get("resume_id")
        can_resume = bool(stored)
        forked = bool(prepared.get("forked"))
        prompt = self._dispatch_prompt(adapter, prepared, full_prompt)
        binding = params.get("_quick_workspace_binding")
        if binding is not None:
            from asgiref.sync import sync_to_async
            from swarm.core.agent_folder import AgentFolderError
            from swarm.core.cli_session_stores import provider_store_dir
            from swarm.core.quick_workspace import provider_workspace, quick_workspace_binding, validate_workspace

            ref = self._thread_ref(params)
            cid = str(params.get("conversation_id") or "")
            current = await sync_to_async(quick_workspace_binding)(*ref, cid) if ref else None
            if (current != binding or adapter.name != binding.cli
                    or getattr(adapter, "owns_acp_session", False)):
                return CliResult(adapter.name, ok=False, text="", error=(
                    "The selected native route changed. Open History again before sending."
                )), False, False
            try:
                canonical = await sync_to_async(validate_workspace)(workdir)
            except AgentFolderError:
                canonical = None
            if canonical is None or canonical != workdir:
                return CliResult(adapter.name, ok=False, text="", error=(
                    "The conversation's original working folder is unavailable."
                )), False, False
            if stored and await sync_to_async(provider_workspace)(
                adapter.name, stored, provider_store_dir(adapter.name)
            ) != workdir:
                return CliResult(adapter.name, ok=False, text="", error=(
                    "The native session's original working folder could not be verified."
                )), False, False
        route = params.get("_preference_cli_route")
        if route and adapter.config.prompt_mode == "arg" and len(prompt.encode()) > 120_000:
            return CliResult(adapter.name, ok=False, text="",
                             error="The message exceeds this provider's command-line input limit."), False, False
        if prepared.get("hop") and route and estimate_tokens(prompt) > route["token_budget"] + 1024:
            return CliResult(adapter.name, ok=False, text="",
                             error="The next message and carried context exceed this route's input budget."), False, False
        self._claim_prepared_hop(adapter.name, params, prepared)
        if route and prepared.get("hop"):
            await sync_to_async(record_preference_outcome)(ref[0], cid, route["id"], state="dispatching", native_id=None)
        result = None
        try:
            result = await adapter.run(
                prompt,
                workdir=workdir,
                session_id=stored if can_resume else None,
                session_mode=prepared.get("session_mode"),
            )
        finally:
            self._settle_prepared_hop(adapter.name, params, prepared, result)
        if binding is not None and route and result.ok and (
            not result.session_id or result.parse_error
            or await sync_to_async(provider_workspace)(
                adapter.name, result.session_id, provider_store_dir(adapter.name)
            ) != workdir
        ):
            result.ok = False
            result.error = result.parse_error or "The provider did not confirm a native session in the selected working folder."
            result.session_id = None
        if (binding is not None or params.get("_named_agy_verified")) and stored and (
            result.session_id != stored or result.fresh_session or result.parse_error
        ):
            if result.ok:
                result.error = "The provider did not confirm the selected native session. The original binding was kept."
            result.ok = False
            result.session_id = None
        if not result.ok and support.agy_account_verification_notice(adapter.name, _cli_failure_text(result)):
            return result, False, False
        resumed = can_resume and result.ok and not forked
        recovered = False
        # A stored id the CLI no longer recognises is recoverable, not fatal:
        # drop it, run once fresh, and say so. One retry, never a loop, and
        # never for a credential or model fault — that would hide a real
        # problem and cost a turn to hide it. A fork is excluded: nothing was
        # replayed, so the id it branched from is still the live turn's, and
        # clearing it here would destroy a binding this turn does not own.
        if (
            not prepared.get("hop")
            and not prepared.get("exact_binding")
            and not forked
            and should_recover_cli_session(
                _cli_failure_text(result), session_id=stored if can_resume else None
            )
        ):
            self._forget_session(params, adapter.name)
            fresh_prompt = self._turn_prompt(
                messages, full_prompt, params, workdir, resume=False
            )
            result = await adapter.run(fresh_prompt, workdir=workdir, session_id=None)
            resumed = False
            recovered = True
        if forked:
            # Deliberately write nothing back. The binding this turn branched
            # from is still owned by the live process that holds it: recording
            # this run's new id over it would point the *next* interactive turn
            # at the background thread, and `get_cli_session` falls back to an
            # agent-wide newest-first scan, so it would leak into other
            # conversations too. The durable receipt is the record of this run.
            pass
        elif (result.session_id and not getattr(adapter, "owns_acp_session", False)
              and (binding is None or (result.ok and not result.parse_error))):
            self._remember_session(
                params, adapter.name, result.session_id, workdir=workdir
            )
        elif resumed and stored and not getattr(adapter, "owns_acp_session", False):
            self._remember_session(params, adapter.name, stored, workdir=workdir)
        elif not prepared.get("exact_binding") and not getattr(adapter, "owns_acp_session", False):
            self._stamp_store_session(params, adapter, result, workdir=workdir)
        if route and prepared.get("hop"):
            if result.ok and not result.session_id:
                result.ok = False
                result.error = "The provider did not return a native session receipt."
            await sync_to_async(record_preference_outcome)(
                ref[0], cid, route["id"],
                state=("completed" if result.ok else
                       "awaiting_turn" if result.prompt_started is False else "failed"),
                native_id=result.session_id if result.ok else None,
            )
        if result.ok and params.get("_named_agy_verified") and ref and result.session_id:
            from swarm.core.agy_native_route import stamp_binding
            from swarm.core.cli_session_stores import agy_native_last_model
            sid = result.session_id
            store = params.get("_named_agy_store")
            model = await sync_to_async(agy_native_last_model)(store, sid)
            if not await sync_to_async(stamp_binding)(*ref, cid, sid, store, model):
                logger.warning("AGY returned no verified native binding; another turn requires explicit selection.")
        if result.ok and not prepared.get("hop"):
            self._mark_active_cli(
                params, adapter.name,
                protect_project_route=bool(prepared.get("protect_project_route")),
            )
        return result, resumed, recovered

    async def run(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        # Snapshot params once before any await: the API view may reuse a cached
        # singleton instance for param-less requests, so self._params can be
        # mutated by a concurrent request across await points.
        params = dict(self._params)

        from swarm.core.cli_run_registry import (
            bind_run_owner,
            claim_cli_turn,
            reset_run_owner,
            run_owner_from_params,
        )

        target = params.pop(NATIVE_TASK_PARAM, None)
        params.pop("_quick_workspace_binding", None)
        owner = run_owner_from_params(params)
        quick_binding = None
        if not isinstance(target, NativeTaskTarget):
            from asgiref.sync import sync_to_async
            from swarm.core.quick_workspace import quick_workspace_binding

            ref = self._thread_ref(params)
            cid = str(params.get("conversation_id") or "")
            if ref and cid:
                quick_binding = await sync_to_async(quick_workspace_binding)(*ref, cid)
        exact = isinstance(target, NativeTaskTarget) or quick_binding is not None
        if isinstance(target, NativeTaskTarget) and target.job_id:
            owner["job_id"] = target.job_id
        from contextlib import nullcontext

        dispatch_guard = (
            claim_preference_route(owner["user_key"], owner["conversation_id"])
            if params.get(support.PARAM_CLI) and owner["user_key"] and owner["conversation_id"]
            else nullcontext(True)
        )
        with dispatch_guard as stable, claim_cli_turn(owner, exact=exact) as admitted:
            if not stable:
                yield _pending_hop_changed_chunk()
                return
            if not admitted:
                raise NativeTaskRefused("The native session is busy.")
            owner_token = bind_run_owner(owner)
            try:
                if isinstance(target, NativeTaskTarget):
                    async for chunk in self._run_native_task(messages, params, target):
                        yield chunk
                    return
                async for chunk in self._run_cli_turn(messages, params, quick_binding=quick_binding, **kwargs):
                    yield chunk
            finally:
                reset_run_owner(owner_token)

    def _gemini_project_store_cli(self, cli_name: str) -> bool:
        """True for native Gemini or a configured CLI alias to its store."""
        from swarm.core.cli_catalog import GEMINI_SESSIONS_STORE, list_sessions_store

        name = str(cli_name or "").strip().lower()
        return bool(name and list_sessions_store(name, self._config) == GEMINI_SESSIONS_STORE)

    def _gemini_bound_workspace(self, params: dict[str, Any]) -> tuple[str | None, str | None]:
        """The selected Gemini conversation's durable cwd, or a refusal reason.

        This comes from the user+conversation JSON record, NOT the current
        browser's Folder or a global agent default. A bound ID with no saved
        workspace is a legacy/unsafe selection: refuse it before CLI execution.
        """
        from swarm.core.agent_folder import AgentFolderError, resolve_agent_folder

        ref = self._thread_ref(params)
        if ref is None:
            return None, None
        # An absent conversation id selects the default agent-thread record.
        # That record can also carry an old Gemini UUID: it must never escape
        # project verification merely because this client omitted the id.
        conversation = str(params.get("conversation_id") or "")
        requested_cli = str(params.get("cli") or "").strip().lower()
        if requested_cli and not self._gemini_project_store_cli(requested_cli):
            return None, None
        name = requested_cli or "gemini"
        bound_id = get_cli_session(ref[0], ref[1], name, conversation_id=conversation)
        if not bound_id:
            return None, None
        saved = get_cli_session_workspace(ref[0], ref[1], name, conversation_id=conversation)
        if not saved:
            return None, "Gemini resume requires a verified project Folder. Select the native session again."
        try:
            saved = resolve_agent_folder(saved)
        except AgentFolderError:
            return None, "The Gemini session's original project Folder is unavailable."
        if not saved:
            return None, "The Gemini session's original project Folder is unavailable."
        incoming = params.get("folder")
        if isinstance(incoming, str) and incoming.strip():
            try:
                requested = resolve_agent_folder(incoming)
            except AgentFolderError:
                return None, "The requested Gemini project Folder is invalid."
            if requested != saved:
                return None, "Gemini resume project mismatch. Switch sessions to change projects."
        return saved, None

    def _gemini_resume_guard(
        self, params: dict[str, Any], workdir: str | None, cli_name: str = "gemini"
    ) -> str | None:
        """Fail closed before native resume if the saved UUID/project no longer match."""
        ref = self._thread_ref(params)
        if ref is None:
            return None
        conversation = str(params.get("conversation_id") or "")
        # The default thread is also a possible resume source. A stored Gemini
        # id without its own verified cwd is unsafe even for legacy/no-cid turns.
        sid = get_cli_session(ref[0], ref[1], cli_name, conversation_id=conversation)
        if not sid:
            return None
        saved = get_cli_session_workspace(ref[0], ref[1], cli_name, conversation_id=conversation)
        if not saved or not workdir or str(Path(workdir).resolve()) != saved:
            return "Gemini resume refused: project binding is missing or mismatched."
        from swarm.core.cli_catalog import list_sessions_store_dir
        from swarm.core.cli_session_stores import gemini_session_file_for_project

        if gemini_session_file_for_project(
            list_sessions_store_dir(cli_name, self._config), saved, sid
        ) is None:
            return "Gemini resume refused: session is absent or invalid in its original project."
        return None

    def validate_native_task(
        self, params: dict[str, Any], target: NativeTaskTarget, *, agent: str,
    ) -> tuple[CliAdapter, str | None]:
        from rest_framework.exceptions import ValidationError

        from swarm.core.agent_folder import AgentFolderError, resolve_agent_folder
        from swarm.core.cli_adapter import CliAdapterError
        from swarm.core.native_task import validate_exact_mode

        provider = params["cli"]
        config = self._config or {}
        try:
            adapter = support.build_registry(config).get(provider)
        except CliAdapterError as exc:
            raise ValidationError("The selected CLI provider is unavailable.") from exc
        entry = (config.get("cli_agents") or {}).get(provider) or {}
        validate_exact_mode(provider, entry)
        if provider == "pi":
            from swarm.core.pi_print import FORMAT

            if adapter.config.parse != FORMAT:
                raise ValidationError("Exact Pi selection requires structured Pi session output.")
        if adapter.config.remote or self._remote_host(adapter, {**params, "agent": agent}):
            raise ValidationError("This remote route cannot guarantee an exact native resume.")
        policy = adapter.session_policy()
        if provider != "omp" and not any("{session_id}" in arg for arg in policy["resume_argv"]):
            raise ValidationError("The selected CLI does not support an exact native resume.")
        if provider != "omp" and not (adapter.config.parse or "").startswith("json:"):
            raise ValidationError("Exact resume requires structured JSON output with a session ID.")
        if provider != "omp" and not adapter.is_available():
            raise ValidationError("The selected CLI executable is unavailable.")

        try:
            saved = resolve_agent_folder(target.workspace)
            requested = params.get("cwd")
            if requested and (not saved or resolve_agent_folder(requested) != saved):
                raise ValidationError("The requested cwd differs from the native session workspace.")
            if saved and saved != target.workspace:
                raise ValidationError("The recorded native session workspace no longer resolves to the same path.")
        except AgentFolderError as exc:
            raise ValidationError("The native session workspace is unavailable or mismatched.") from exc
        workspace_required = (
            target.workspace or policy["session_workspace_scoped"] or self._gemini_project_store_cli(provider)
        )
        if workspace_required and not saved:
            raise ValidationError("A valid recorded workspace is required for this native session.")
        if adapter.config.cwd and (not saved or adapter.config.cwd not in (saved, "{workdir}")):
            raise ValidationError("The CLI cwd override differs from the native session workspace.")
        return adapter, saved

    async def _run_native_task(
        self, messages: list[dict[str, Any]], params: dict[str, Any], target: NativeTaskTarget,
    ) -> Any:
        from rest_framework.exceptions import ValidationError

        from swarm.core.cli_adapter import EXACT_RESUME_MODE
        from swarm.core.cli_run_registry import is_cli_run_running
        from swarm.core.workdir import cleanup_run_workdir

        ref = self._thread_ref(params)
        if ref is None or params.get("conversation_id") != target.conversation_id:
            raise NativeTaskRefused("The native session binding changed.")
        from asgiref.sync import sync_to_async
        from swarm.core.native_gemini_omp_history import is_readonly_binding

        if await sync_to_async(is_readonly_binding)(
            ref[0], ref[1], target.conversation_id, params["cli"], target.session_id
        ):
            raise NativeTaskRefused("This imported native history is read-only.")
        if is_cli_run_running(*ref, conversation_id=target.conversation_id):
            raise NativeTaskRefused("The native session is busy.")
        try:
            adapter, saved = self.validate_native_task(params, target, agent=ref[1])
        except ValidationError as exc:
            raise NativeTaskRefused("The native route or workspace changed before dispatch.") from exc
        if self._gemini_project_store_cli(adapter.name):
            error = self._gemini_resume_guard(params, saved, adapter.name)
            if error:
                raise NativeTaskRefused(error)

        prompt = support.latest_user_prompt(messages)
        if not prompt:
            raise NativeTaskRefused("No prompt provided.")
        if adapter.name == "omp":
            from swarm.core.native_task import run_omp_job

            # Never enter auto resolution, which may start a fresh client.
            if target.job_id:
                result = await run_omp_job(
                    target, adapter.config, prompt, user_key=ref[0], seat_id=ref[1], swarm_config=self._config,
                )
            else:
                # Interactive turns have socket cancellation, not a durable job.
                # Exact mode refuses a cold, busy or replaced native client.
                from swarm.core.acp_adapter import AcpAdapter

                client = AcpAdapter(
                    adapter.config, conversation_id=target.conversation_id,
                    user_key=ref[0], seat_id=ref[1], swarm_config=self._config,
                )
                result = await client.run(
                    prompt, workdir=saved, session_id=target.session_id, session_mode="exact",
                )
        else:
            workdir = saved or support.resolve_workdir({}, required=True)
            try:
                result = await adapter.run(
                    prompt, workdir=workdir, session_id=target.session_id, session_mode=EXACT_RESUME_MODE,
                )
            finally:
                if not saved:
                    cleanup_run_workdir(workdir)
        if not result.ok:
            raise NativeTaskRefused("The CLI refused the exact native resume or failed during the turn.")
        if result.parse_error:
            raise NativeTaskRefused("The CLI did not return a usable native session answer.")
        if result.session_id != target.session_id or result.fresh_session is True:
            raise NativeTaskRefused("The CLI did not confirm the requested native session.")
        if not result.text.strip():
            raise NativeTaskRefused("The native session returned no answer.")
        yield support.message_chunk(result.text, final=True)

    async def _run_cli_turn(
        self, messages: list[dict[str, Any]], params: dict[str, Any], *, quick_binding=None, **kwargs
    ) -> Any:
        # A blueprint can declare desired inference traits in its metadata
        # ("inference_profile") instead of naming a CLI; honor it unless the
        # request explicitly set a cli or its own profile.
        if support.PARAM_CLI not in params and support.PARAM_PROFILE not in params:
            bp_profile = self.metadata.get("inference_profile")
            if bp_profile:
                params[support.PARAM_PROFILE] = bp_profile

        prompt = support.render_prompt(messages)
        if not prompt:
            yield support.message_chunk("No prompt provided.", final=True)
            return

        # Optional skill: `skill=<name>` prepends a discovered skill's
        # instructions to the prompt (portable across whichever CLI runs) and
        # stages any bundled assets into the workdir for write-mode CLIs.
        from swarm.core.agent_folder import AgentFolderError, resolve_session_cwd_async
        from swarm.core.user_preferences import SectionFolderReadError
        from swarm.core.workdir import (
            WorkdirEscapeError,
            cleanup_run_workdir,
            is_auto_workdir_request,
        )

        params.pop("_pinned_quick_workspace", None)
        auto_workdir = False
        workdir: str | None = None
        # Use the conversation's persisted native project, including after a
        # browser reload or on a second client with no local Folder setting.
        bound_gemini_cwd, gemini_error = self._gemini_bound_workspace(params)
        if gemini_error:
            yield support.message_chunk(gemini_error, final=True)
            return
        if bound_gemini_cwd:
            params["folder"] = bound_gemini_cwd
        if quick_binding is not None:
            from asgiref.sync import sync_to_async
            from swarm.core.quick_workspace import validate_workspace

            pinned = quick_binding.folder
            try:
                if not pinned or quick_binding.host_folder != pinned or await sync_to_async(validate_workspace)(pinned) != pinned:
                    raise AgentFolderError("The conversation's original working folder changed.")
            except AgentFolderError as exc:
                yield support.message_chunk(str(exc), final=True, meta=support.dispatch_failed_meta())
                return
            params = {**params, "folder": pinned, "_pinned_quick_workspace": pinned,
                      "_quick_workspace_binding": quick_binding}
        try:
            folder_cwd = await resolve_session_cwd_async(
                agent_id=str(params.get("agent") or params.get("agent_id") or self.blueprint_id),
                params=params,
            )
            if params.get("_pinned_quick_workspace") and folder_cwd != params["_pinned_quick_workspace"]:
                raise AgentFolderError("The conversation's original working folder is unavailable.")
            if folder_cwd:
                # Folder is an explicit cwd — do not remap or mint.
                workdir = folder_cwd
            else:
                raw_wd = params.get(support.PARAM_WORKDIR) or params.get(support.PARAM_CWD)
                auto_workdir = is_auto_workdir_request(raw_wd)
                # Blank workdir/cwd mints a marked per-run temp under
                # SWARM_WORKSPACES_DIR — never the Django process CWD.
                workdir = support.resolve_workdir(params, required=True)
        except AgentFolderError as e:
            yield support.message_chunk(str(e), final=True)
            return
        except SectionFolderReadError:
            yield support.message_chunk(
                "Section folder preferences are unavailable; CLI not started.", final=True
            )
            return
        except WorkdirEscapeError as e:
            yield support.message_chunk(str(e), final=True)
            return

        try:
            async for chunk in self._run_cli_turn_in_workdir(
                messages, params, prompt, workdir, **kwargs
            ):
                yield chunk
        finally:
            if auto_workdir:
                cleanup_run_workdir(workdir)

    async def _run_cli_turn_in_workdir(
        self,
        messages: list[dict[str, Any]],
        params: dict[str, Any],
        prompt: str,
        workdir: str | None,
        **kwargs: Any,
    ) -> Any:
        from swarm.core.agent_skills import (
            consume_applied_first_run,
            merge_pending_first_run,
            skill_seat_from_params,
        )
        from swarm.core.skills import requested_skill_names

        # ``agent`` is the seat key used by folder/remote resolution in this
        # file. The shared ``cli_agent`` engine id is not a seat.
        blueprint_seat = str(self.blueprint_id or "").strip()
        if blueprint_seat.lower() in {"", "cli_agent"}:
            blueprint_seat = ""
        agent_id = skill_seat_from_params(params, kwargs.get("agent_id"), blueprint_seat or None)
        skill_params = merge_pending_first_run(agent_id, params)
        requested = requested_skill_names(skill_params)
        if requested:
            prompt, applied, missing = support.apply_skills_to_prompt(
                prompt, skill_params, workdir=workdir, agent_id=agent_id
            )
            consume_applied_first_run(agent_id, applied)
            for name in applied:
                yield support.progress_chunk(
                    f"_Applying skill `{name}` (`skills/{name}/SKILL.md`)…_"
                )
            for name in missing:
                yield support.progress_chunk(
                    f"_Skill `{name}` not found — running without it._"
                )

        # Per-model inference-profile resolution: with a profile in play and
        # neither an explicit cli nor a default_cli set, resolve to the closest
        # (cli, model) and pin both — so e.g. a "deep reasoning" ask lands on
        # gemini's pro model, not its flash default.
        params = {k:v for k,v in params.items() if k not in {"_named_agy_verified", "_named_agy_sid", "_named_agy_store"}}
        ref = self._thread_ref(params)
        explicit_cli = str(params.get(support.PARAM_CLI) or "").strip()
        route = approved_cli_route(*ref, str(params.get("conversation_id") or "")) if ref else None
        named_agy = (ref[1] if ref else agent_id) in {"agy_agent", "agy"}
        if named_agy and not route:
            from swarm.core import chat_store

            cid = str(params.get("conversation_id") or "")
            record = chat_store.load(*ref, conversation_id=cid, allow_shared_webhook=False) if ref and cid else None
            bindings = chat_store.normalize_cli_sessions((record or {}).get("cli_sessions"))
            active = (record or {}).get("active_cli") or ""
            history = [m for m in [*messages, *((record or {}).get("messages") or [])]
                       if isinstance(m, dict) and m.get("role") in {"user", "assistant"}]
            historical = any(m.get("role") == "assistant" for m in history) or any(
                len([m for m in source if isinstance(m, dict) and m.get("role") == "user"]) > 1
                for source in (messages, (record or {}).get("messages") or [])
            )
            sid = bindings.get("agy")
            from swarm.core.agy_native_route import verified_binding
            from swarm.core.cli_catalog import list_sessions_store_dir
            from asgiref.sync import sync_to_async
            store = list_sessions_store_dir("agy", self._config)
            valid = bool(ref and cid and explicit_cli in {"", "agy"} and active in {"", "agy"}
                         and set(bindings) <= {"agy"} and (not historical or sid)
                         and (not record or record.get("conversation_id") == cid)
                         and not self._seat_remote(params) and not params.get(support.PARAM_CLI_REMOTE)
                         and not params.get("remote") and not params.get("cli_switch"))
            if valid:
                valid = await sync_to_async(verified_binding)(*ref, cid, sid, store, first_turn=not historical)
            if not valid:
                yield support.message_chunk(
                    "This conversation is not bound to AGY and has no verified native session. Choose an AGY session before sending.",
                    final=True, meta=support.dispatch_failed_meta(),
                )
                return
            # Exact raw continuation or a verified empty new conversation; no
            # implicit ACP, recovery fork, model substitution, or provider fallback.
            explicit_cli = "agy"
            params = {**params, support.PARAM_CLI: "agy", support.PARAM_FALLBACK: [],
                      support.PARAM_FAILOVER: False, support.PARAM_CONSENSUS: False,
                      support.PARAM_CLI_REMOTE: None, "remote": None, "acp_mode": "raw",
                      "_named_agy_verified": True, "_named_agy_sid": sid,
                      "_named_agy_store": store}
        if route:
            try:
                if (explicit_cli != route["target"] or workdir != route["workspace"]
                        or params.get("cli_switch") != route["id"] or self._seat_remote(params)
                        or (params.get(support.PARAM_MODEL) or "") != route["model"]
                        or params.get("_quick_workspace_binding") is None):
                    raise ValueError("The CLI route or working folder changed. Reload before sending.")
                adapter, _ = preference_destination(self._config, ref[1], route["target"], route["model"])
                if approved_adapter_digest(adapter) != route["execution"]:
                    raise ValueError("The selected provider command changed. Reload before sending.")
            except ValueError as exc:
                yield support.message_chunk(str(exc), final=True, meta=support.dispatch_failed_meta())
                return
            params = {
                **params, "_preference_cli_route": route,
                support.PARAM_MODEL: route["model"], support.PARAM_FALLBACK: [],
                support.PARAM_FAILOVER: False, support.PARAM_CONSENSUS: False, "acp_mode": "raw",
                support.PARAM_CLI_REMOTE: None, "remote": None,
            }
        protect_project_route = bool(route or named_agy or (explicit_cli and ref and ref[1].endswith("-agy")))
        if protect_project_route and ref is not None:
            try:
                require_project_cli_route(
                    *ref, explicit_cli, conversation_id=str(params.get("conversation_id") or "")
                )
            except PendingCliHopChanged:
                yield _pending_hop_changed_chunk()
                return

        config = self._config
        default_cli = ((config or {}).get("cli_fusion") or {}).get("default_cli")
        desired = params.get(support.PARAM_PROFILE) or ((config or {}).get("cli_fusion") or {}).get("profile")
        auto_profile = bool(desired and not params.get(support.PARAM_CLI) and not default_cli)
        if auto_profile:
            cli, model = support.resolve_profile_candidate(
                desired, config, support.build_registry(config)
            )
            if cli:
                params[support.PARAM_CLI] = cli
                if model:
                    agents = dict((config or {}).get("cli_agents") or {})
                    pinned = support.profile_model_pin(cli, model, support.build_registry(config), config)
                    if not pinned:
                        yield support.message_chunk(
                            "The selected profile model cannot be pinned to the native CLI.",
                            final=True, meta=support.dispatch_failed_meta(),
                        )
                        return
                    agents[cli] = pinned
                    config = {**config, "cli_agents": agents}
                    yield support.progress_chunk(
                        f"_Inference profile → `{cli}` model `{model}`…_"
                    )
                else:
                    yield support.progress_chunk(f"_Inference profile → `{cli}`…_")

        seat_remote = self._seat_remote(params)
        if seat_remote and not params.get(support.PARAM_CLI_REMOTE) and not params.get(
            "remote"
        ):
            params = {**params, support.PARAM_CLI_REMOTE: seat_remote}
        registry = support.apply_overrides(
            support.build_registry(config), params, config=config
        )
        if auto_profile and params.get(support.PARAM_CLI) and not support.implicit_cli_safe(params[support.PARAM_CLI], registry, config):
            yield support.message_chunk("The automatically selected native route could not be verified after applying overrides.",
                                        final=True, meta=support.dispatch_failed_meta())
            return
        chain = support.resolve_failover_chain(config, params, registry)
        # File-backed raw history is readable, but an imported session must
        # not become a fresh CLI turn or another provider's fallback.
        if ref:
            from swarm.core.omp_picker import uses_live_picker
            for native_name, label in (("gemini", "Gemini"), ("omp", "OMP"), ("qwen", "Qwen")):
                if native_name == "omp" and uses_live_picker("omp", config or {}):
                    continue
                if route and route["target"] != native_name:
                    continue  # separately authorized, validated provider handoff
                if native_name not in chain and ref[1] not in {"cli_agent", native_name + "_agent"}:
                    continue
                native_sid = get_cli_session(
                    ref[0], ref[1], native_name,
                    conversation_id=str(params.get("conversation_id") or ""),
                )
                from asgiref.sync import sync_to_async
                from swarm.core.native_gemini_omp_history import is_readonly_binding
                if native_sid and await sync_to_async(is_readonly_binding)(
                    ref[0], ref[1], str(params.get("conversation_id") or ""), native_name, native_sid
                ):
                    yield support.message_chunk(
                        f"{label} native history is readable, but continuation has not been verified. Start a new session to send.",
                        final=True, meta=support.dispatch_failed_meta(),
                    )
                    return

        if named_agy and not route:
            from swarm.core.agy_native_route import execution_identity
            if chain != ["agy"] or not execution_identity(registry.get("agy"),
                    params.get("_named_agy_store"), support.requested_cli_model(params)):
                yield support.message_chunk(
                    "The selected AGY executable, model or native store could not be verified. Choose the original native route or update AGY Preferences.",
                    final=True, meta=support.dispatch_failed_meta(),
                )
                return
            if params.get("_named_agy_sid") and ref and self._fork_live_native_session(params, ref):
                yield support.message_chunk("This native AGY session is busy. Wait for its current run to complete.",
                                            final=True, meta=support.dispatch_failed_meta())
                return
        if chain and chain[0] == "pi":
            requested = support.requested_cli_model(params)
            actual = support._configured_cli_model("pi", registry.get("pi").config.cmd)
            if requested and requested != actual:
                yield support.message_chunk("The selected Pi model was not accepted by its native provider. No substitute was used.", final=True, meta=support.dispatch_failed_meta())
                return
        if not chain:
            yield support.message_chunk(
                support.UNCONFIGURED_CLI_AGENTS_MESSAGE,
                final=True,
                meta=support.dispatch_failed_meta(support.fatal_config_meta()),
            )
            return

        # No verified current operator-consent token exists. In particular,
        # params.cli may be synthesized from saved seats, resumes or jobs.
        from swarm.core.grok_route_policy import MESSAGE
        if any(support.is_grok_target(name, registry, config) for name in chain):
            yield support.message_chunk(MESSAGE, final=True, meta=support.dispatch_failed_meta())
            return

        # The reviewed local Pi proof currently covers the raw native process
        # only, not a previously bound or resumed ACP process.
        from swarm.core.local_native_gateway import ERROR as LOCAL_GATEWAY_ERROR, inherited_transport_refused
        if "pi" in chain and inherited_transport_refused(registry.get("pi"), config, params):
            yield support.message_chunk(LOCAL_GATEWAY_ERROR, final=True, meta=support.dispatch_failed_meta())
            return

        binding = params.get("_quick_workspace_binding")
        if binding is not None:
            from asgiref.sync import sync_to_async
            from swarm.core.quick_workspace import local_workspace_supported

            from swarm.core.cli_session_hop import pending_hop

            seeded = bool(route and ref and pending_hop(
                *ref, route["target"], conversation_id=str(params.get("conversation_id") or "")
            ))
            if not binding.session_id and not seeded and (binding.native_selection or any(
                row.get("role") == "assistant" for row in messages if isinstance(row, dict)
            )):
                yield support.message_chunk("This conversation has no verified native session. Choose its session from History before continuing.",
                                            final=True, meta=support.dispatch_failed_meta())
                return
            cli = chain[0]
            supported = ref and await sync_to_async(local_workspace_supported)(
                config, ref[1], cli, mode_override=params.get("acp_mode"), handoff=bool(route)
            )
            if (
                not supported or binding.cli != cli or binding.cli_folder != workdir or len(chain) != 1
                or seat_remote or params.get(support.PARAM_CLI_REMOTE) or params.get("remote")
                or registry.get(cli).config.remote
                or registry.get(cli).config.cwd not in (None, "", "{workdir}")
                or params.get(support.PARAM_CONSENSUS) or registry.get(cli).config.consensus
                or (binding.session_id and self._fork_live_native_session(params, ref))
            ):
                yield support.message_chunk("This conversation's original execution route is unavailable.",
                                            final=True, meta=support.dispatch_failed_meta())
                return


        # The requested session has an immutable native project boundary.
        # Check again at the point of dispatch: a directory or native file may
        # have gone away since POST selection. No model or CLI call is made on
        # mismatch, including streaming and default non-streaming paths.
        native_gemini = next(
            (name for name in chain if self._gemini_project_store_cli(name)), None
        )
        if native_gemini:
            gemini_error = self._gemini_resume_guard(params, workdir, native_gemini)
            if gemini_error:
                yield support.message_chunk(
                    gemini_error, final=True,
                    meta=support.dispatch_failed_meta(support.fatal_config_meta()),
                )
                return

        # Consensus agents: if the selected agent is designated as a consensus
        # agent (or the request asks for consensus), calling it runs a PANEL
        # instead of a single call. A per-request `consensus` param overrides the
        # agent's config designation (set it falsy to force a single call).
        selected = registry.get(chain[0])
        spec = params[support.PARAM_CONSENSUS] if support.PARAM_CONSENSUS in params else selected.config.consensus
        panel_spec = support.resolve_consensus_spec(
            spec, selected.name, registry, config=config, explicit=support.PARAM_CONSENSUS in params
        )
        if panel_spec is not None:
            panel_names, judge_name = panel_spec
            if any(support.is_grok_target(name, registry, config)
                   for name in [*panel_names, *([judge_name] if judge_name else [])]):
                yield support.message_chunk(MESSAGE, final=True, meta=support.dispatch_failed_meta())
                return
            if not panel_names:
                yield support.message_chunk(
                    "Consensus routing is unavailable. Explicitly choose its participants and judge.",
                    final=True, meta=support.dispatch_failed_meta(),
                )
                return
            yield support.progress_chunk(
                f"_`{selected.name}` is a consensus agent → panel: {', '.join(panel_names)} "
                f"(judge: {judge_name or 'none'})…_"
            )
            panel = registry.resolve_panel(panel_names)
            judge = registry.get(judge_name) if judge_name else None
            cons = await run_consensus(
                prompt, panel, judge, workdirs=dict.fromkeys(registry.names(), workdir)
            )
            for r in cons.results:
                if not r.ok:
                    yield support.progress_chunk(f"_• {r.name} failed: {r.error}_")
            yield support.message_chunk(
                cons.answer or "All consensus panelists failed.",
                final=True,
                meta=support.backend_meta([r.name for r in cons.ok_results], judge_name),
            )
            return

        # Streaming-text fast path: stream the first *installed* candidate
        # incrementally. No mid-stream failover — once bytes are on the wire we
        # can't unsend them — so this commits to one CLI.
        if kwargs.get("stream") and binding is None and not params.get("_named_agy_verified"):
            target = next((n for n in chain if registry.get(n).is_available()), None)
            if target is not None and (registry.get(target).config.parse or "text") == "text":
                adapter = self._runtime_adapter(registry.get(target), params)
                yield support.progress_chunk(f"_Streaming CLI agent `{target}`…_")
                notice = self._acp_user_notice_chunk(params)
                if notice:
                    yield notice
                prepared = self._prepare_cli_turn(
                    adapter, messages, prompt, params, workdir,
                    protect_project_route=protect_project_route,
                )
                stored = prepared.get("resume_id")
                can_resume = bool(stored)
                forked = bool(prepared.get("forked"))
                status = self._status_line_chunk(
                    workdir=workdir,
                    cli=target,
                    params=params,
                    session=str(stored) if stored else None,
                )
                if status:
                    yield status
                if prepared.get("session_guard_notice"):
                    # Already a session-notice chunk: the guard's line names the
                    # fresh session, so the generic one below would repeat it.
                    yield prepared["session_guard_notice"]
                if prepared.get("notice"):
                    yield support.context_carried_chunk(str(prepared["notice"]))
                # REQ-92: new-session status is context for the reply — emit first.
                # A live ACP process is the same session, so the line says resumed.
                if prepared.get("acp_continuing") and not prepared.get(
                    "session_guard_notice"
                ):
                    yield self._session_notice(adapter, params, resumed=True)
                elif not can_resume and not prepared.get("session_guard_notice"):
                    yield self._session_notice(adapter, params, resumed=False)
                turn_prompt = self._dispatch_prompt(adapter, prepared, prompt)
                result = None
                try:
                    self._claim_prepared_hop(adapter.name, params, prepared)
                except PendingCliHopChanged:
                    yield _pending_hop_changed_chunk()
                    return
                try:
                    async for chunk in adapter.stream_run(
                        turn_prompt,
                        workdir=workdir,
                        session_id=stored if can_resume else None,
                        session_mode=prepared.get("session_mode"),
                    ):
                        if chunk.final:
                            result = chunk.result
                        elif chunk.delta:
                            yield support.message_chunk(chunk.delta)  # incremental delta
                finally:
                    self._settle_prepared_hop(adapter.name, params, prepared, result)
                if result is not None and not result.ok:
                    if notice := support.agy_account_verification_notice(adapter.name, _cli_failure_text(result)):
                        yield support.message_chunk(notice, final=True, meta=support.dispatch_failed_meta())
                        return
                # A fork replayed nothing, so it never resumes: see _invoke_cli.
                resumed = can_resume and result is not None and result.ok and not forked
                # Same exclusion as _invoke_cli: a fork replayed nothing, so the
                # stored id is not this turn's to drop.
                if (
                    result is not None
                    and not prepared.get("hop")
                    and not prepared.get("exact_binding")
                    and not forked
                    and should_recover_cli_session(
                        _cli_failure_text(result), session_id=stored if can_resume else None
                    )
                ):
                    # One retry, no loop: drop the dead id, run fresh, say so.
                    self._forget_session(params, adapter.name)
                    yield self._recovered_notice(adapter, params)
                    turn_prompt = self._turn_prompt(
                        messages, prompt, params, workdir, resume=False
                    )
                    result = None
                    async for chunk in adapter.stream_run(turn_prompt, workdir=workdir):
                        if chunk.final:
                            result = chunk.result
                        elif chunk.delta:
                            yield support.message_chunk(chunk.delta)
                    resumed = False
                elif can_resume:
                    # A fork already emitted its own line above, so it must not
                    # also emit the generic "Resumed/Started" one.
                    if not forked and (resumed or not prepared.get("exact_binding")):
                        yield self._session_notice(adapter, params, resumed=resumed)
                if forked:
                    pass  # the live binding stays the live turn's; see _invoke_cli
                elif (
                    result is not None
                    and result.session_id
                    and not getattr(adapter, "owns_acp_session", False)
                ):
                    self._remember_session(
                        params, adapter.name, result.session_id, workdir=workdir
                    )
                elif (
                    resumed
                    and stored
                    and not getattr(adapter, "owns_acp_session", False)
                ):
                    self._remember_session(
                        params, adapter.name, stored, workdir=workdir
                    )
                elif not prepared.get("exact_binding") and not getattr(adapter, "owns_acp_session", False):
                    self._stamp_store_session(params, adapter, result, workdir=workdir)
                if result is not None and result.ok and not prepared.get("hop"):
                    self._mark_active_cli(
                        params, adapter.name,
                        protect_project_route=bool(prepared.get("protect_project_route")),
                    )
                if result is not None and result.terminated:
                    yield support.terminated_notice_chunk()
                    return
                if result is None or not result.ok:
                    err = (result.error if result else None) or "unknown error"
                    text = support.format_cli_error(adapter, err)
                    # an unwritable CLI state dir gets its remedy
                    # appended, not a bare failure the operator must decode.
                    text = support.annotate_cli_failure(text)
                    # Every candidate is spent by now, so this turn answered
                    # nothing. Say so in the machine channel as well as in the
                    # sentence: a durable caller records a failed job from the
                    # marker, never by reading this text.
                    yield support.message_chunk(
                        text,
                        final=True,
                        meta=support.dispatch_failed_meta(
                            support.fatal_config_meta()
                            if is_fatal_config_error(err) or is_resume_failure_text(err)
                            else None
                        ),
                    )
                elif result.parse_error:
                    logger.warning("CLI %s parse issue: %s", target, result.parse_error)
                # On success the content was already streamed as deltas.
                return
            # json-parse target (or nothing installed): fall through to failover.

        # Non-streaming (and json-in-stream): try each candidate, first ok wins.
        last: tuple[str, str] | None = None
        for name in chain:
            if route:
                adapter, _ = preference_destination(config, ref[1], name, route["model"])
            else:
                adapter = registry.get(name)
            if not adapter.is_available():
                yield support.progress_chunk(f"_Skipping `{name}` (not installed); failing over…_")
                continue
            yield support.progress_chunk(f"_Running CLI agent `{name}`…_")
            adapter = self._runtime_adapter(adapter, params)
            notice = self._acp_user_notice_chunk(params)
            if notice:
                yield notice
            prepared = self._prepare_cli_turn(
                adapter, messages, prompt, params, workdir,
                protect_project_route=protect_project_route,
            )
            announce_new = not bool(prepared.get("resume_id"))
            status = self._status_line_chunk(
                workdir=workdir,
                cli=name,
                params=params,
                session=str(prepared.get("resume_id") or "") or None,
            )
            if status:
                yield status
            if prepared.get("session_guard_notice"):
                # Already a session-notice chunk, yielded as-is: stringifying it
                # would put a dict repr in front of the operator and stop
                # :func:`swarm.core.chat_transcript.is_cli_session_notice`
                # recognising the line in a restored transcript. It also names the
                # fresh session, so it stands in for the generic line below.
                yield prepared["session_guard_notice"]
            if prepared.get("notice"):
                yield support.context_carried_chunk(str(prepared["notice"]))
            # REQ-92: new-session line before the CLI runs so it precedes the reply.
            # A live ACP process is the same session, so the line says resumed.
            if prepared.get("acp_continuing") and not prepared.get(
                "session_guard_notice"
            ):
                yield self._session_notice(adapter, params, resumed=True)
            elif announce_new and not prepared.get("session_guard_notice"):
                yield self._session_notice(adapter, params, resumed=False)
            try:
                result, resumed, recovered = await self._invoke_cli(
                    adapter, messages, prompt, params, workdir, prepared=prepared
                )
            except PendingCliHopChanged:
                yield _pending_hop_changed_chunk()
                return
            if result.terminated:
                yield support.terminated_notice_chunk()
                return
            if not announce_new and not prepared.get("forked") and (binding is None or resumed):
                # ``recovered`` distinguishes "your session was gone, I started a
                # new one" from a plain resume, so the line stays honest. A fork
                # already emitted its own line above, and repeating the generic
                # one would erase the only sentence that says why.
                yield self._session_notice(
                    adapter, params, resumed=resumed, recovered=recovered
                )
            if result.ok:
                # Surface the CLI's own tool/subagent progress (stderr) as
                # bubble-less status lines — context, never the assistant reply.
                for line in support.cli_progress_lines(result.stderr):
                    yield support.cli_progress_chunk(line)
                if result.parse_error:
                    logger.warning("CLI %s parse issue: %s", name, result.parse_error)
                yield support.message_chunk(result.text, final=True, meta={
                    **support.backend_meta([name]),
                    "cli_provenance": {
                        "provider": adapter.name,
                        "origin": "execution" if not result.parse_error else None,
                        "model": params.get(support.PARAM_MODEL),
                        "native_session_id": result.session_id,
                    },
                })
                return
            if notice := support.agy_account_verification_notice(name, _cli_failure_text(result)):
                yield support.message_chunk(notice, final=True, meta=support.dispatch_failed_meta())
                return
            last = (name, result.error or "unknown error")
            if result.routing_refused or last[1] == LOCAL_GATEWAY_ERROR:
                yield support.message_chunk(last[1], final=True, meta=support.dispatch_failed_meta())
                return
            native_parse_failure = result.parse_error and (adapter.name, adapter.config.parse) in {
                ("pi", "json:pi.final"),
                ("opencode", "jsonl:opencode.final"),
            }
            if prepared.get("hop") or binding is not None or native_parse_failure:
                # An admitted native turn with an unconfirmed result must not replay on another CLI.
                break
            yield support.progress_chunk(f"_`{name}` failed: {last[1]} — failing over…_")

        detail = f" (last — {last[0]}: {last[1]})" if last else ""
        detail = support.annotate_cli_failure(detail)  # remedy on state-dir EACCES
        text = f"All CLI candidates failed{detail}."
        meta = (
            support.fatal_config_meta()
            if last is None or is_fatal_config_error(last[1]) or is_resume_failure_text(last[1])
            else None
        )
        # The turn answered nothing; the sentence above is written for a
        # person, so the machine marker travels with it.
        yield support.message_chunk(text, final=True, meta=support.dispatch_failed_meta(meta))
