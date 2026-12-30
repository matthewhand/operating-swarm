"""Team roster executor.

A **team send** (``params.team`` + ``params.target`` = ``all``, one member id,
or a comma-separated list of member ids)
used to fall back to a text stub whenever ``blueprint_id_for_team_target()``
could not name a single blueprint-backed member. Rosters whose members point at
``cli:<name>`` / ``remote:<id>`` (or at several blueprint members at once) never
ran. This module executes each runnable member for real and aggregates the
replies.

Dispatch is by member ``source`` prefix:

* ``blueprint:<id>`` -> instantiate the blueprint and drain one ``run()`` turn.
* ``cli:<name>``     -> one-shot the configured CLI adapter (headless).
* ``remote:<id>``    -> ``remotes.operate(<id>, "send", ...)`` (also accepts the
  ``placeholder:remote:<id>`` default source shape).

Everything is isolated per member: one slow or failing member is recorded as an
error on its own :class:`MemberResult` and never fails the roster. A
``per_member_timeout`` bounds each call.

The executor performs **no** network/CLI work at import time and never raises
for a runtime member failure.

one team send runs every runnable member **concurrently** unless the roster
sets ``sequential``. There is no worker lock around the legs — each member is
its own task. A leg keeps its stable ``member_id``, emits
``queued → running → done|error|cancelled``, and :meth:`FanOutCancel.cancel`
stops that task only. Siblings keep running.

With ``sequential`` on, the same legs run **one at a time in roster order**
and each member is handed the replies of the members before it, so the
roster order decides the group's answer instead of only its latency. That
ordering is also the stall risk: a leg that never returns would freeze every
later member. It cannot — every leg is bounded by ``per_member_timeout``,
``_run_one`` converts a raise / timeout / cancel into a
:class:`MemberResult` rather than an exception, and
:meth:`FanOutCancel.cancel` marks a leg that has not started so the loop
skips it.
A single-member send is the same path with one leg. Cancelling a remote
leg sets a thread event that ``remotes.operate`` observes, so the worker
stops instead of running the poll out. A cancelled leg is omitted from
the aggregate.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Any

from swarm.core.decision_routing import (
    SIGNAL_OFF as DECISION_SIGNAL_OFF,
)
from swarm.core.decision_routing import (
    DecisionConfigError,
    DecisionOutcome,
    build_snapshot,
    decide_responder,
    normalize_decision_config,
)
from swarm.core.external_task import (
    EXTERNAL_TASK_KEY,
    external_task_receipt,
    receipt_from_operate_data,
)
from swarm.core.team_cos import cos_brief_for_member, find_member
from swarm.core.team_rosters import (
    blueprint_id_from_source,
    normalize_member,
    normalize_sequential,
    resolve_roster,
    single_addressed_member,
)

logger = logging.getLogger(__name__)

DEFAULT_PER_MEMBER_TIMEOUT = 90.0

# How a delegated ``cli:`` leg continues a stored native session. ``resume``
# replays the thread when it is idle and takes the adapter's one-writer refusal
# when it is not, so a leg can never become a second writer on a thread the
# operator is holding. ``fork`` would always start a new thread and ``observe``
# never spawns at all; neither is chosen here because a delegation that silently
# diverges from the thread it is answering in is the failure this closes.
# Reversal is this one constant.
DELEGATED_CONTINUATION_MODE = "resume"

BLUEPRINT_PREFIX = "blueprint:"
CLI_PREFIX = "cli:"
REMOTE_PREFIX = "remote:"
# ``team_rosters._default_source`` emits this shape for kind=remote members.
PLACEHOLDER_REMOTE_PREFIX = "placeholder:remote:"

_REMOTE_TEXT_KEYS = (
    "text",
    "response",
    "reply",
    "message",
    "content",
    "answer",
    "output",
    "result",
)


@dataclass
class MemberResult:
    """Outcome of running one roster member."""

    member_id: str
    label: str
    kind: str
    ok: bool
    text: str = ""
    error: str | None = None
    elapsed_ms: int = 0
    #: queued/running are transient. Terminal: done, error, cancelled.
    status: str = ""
    #: The canonical external-task receipt when this leg delegated to a task
    #: harness (``RemoteCapabilities.tasks``), else ``None``. It is a receipt,
    #: not an answer, so it never replaces ``text``; it rides beside it so the
    #: turn that records the leg can store the correlated upstream identity.
    external_task: dict[str, Any] | None = None


@dataclass
class RemoteLegOutcome:
    """What one ``remote:`` delegation produced.

    ``text`` is what the leg contributes to the transcript. ``external_task``
    is the canonical receipt when the remote is a **task** harness, else
    ``None``. The two are separate because a receipt is not an answer: the leg
    must say something truthful in the transcript *and* the recording turn must
    be able to store the correlated upstream identity, and collapsing the two
    is how a task id ends up rendered as though it were a reply.
    """

    text: str = ""
    external_task: dict[str, Any] | None = None


@dataclass
class RosterRun:
    """All per-member results for one roster send plus the rendered text."""

    roster_id: str
    target: str
    results: list[MemberResult] = field(default_factory=list)
    combined: str = ""
    #: The labelled blocks that were handed to ``on_leg_text``, in **completion**
    #: order. Empty for a caller that renders the aggregate only at the end
    #: (no sink wired), and for a run where every leg was cancelled or produced
    #: nothing. ``combined`` is exactly ``"\n\n".join(leg_blocks)`` whenever this
    #: is populated, so the streamed text and the persisted text are the same
    #: bytes and the final HTML swap is not a second copy of the answer.
    leg_blocks: list[str] = field(default_factory=list)
    # Set by the consumer that sent this run's live activity frames.
    batch_id: str = ""
    quota_error: str = ""

    @property
    def any_ok(self) -> bool:
        return any(r.ok and r.text.strip() for r in self.results)

    @property
    def external_task(self) -> dict[str, Any] | None:
        """The run's single external-task receipt, or ``None``.

        One receipt per recorded turn is the projection's contract: the value
        names **one** correlated upstream task, so a run whose legs submitted
        several cannot honestly be reduced to one without losing which is
        which. Such a run records none, and each leg's transcript line already
        names its own reference. Ambiguity is reported as absence rather than
        as whichever task happened to finish last.

        Only legs that actually contributed count, which is the same rule
        :func:`_leg_block` applies to their text: a cancelled or failed leg's
        answer is discarded, so its receipt goes with it rather than leaving a
        durable record of a submission the transcript deliberately does not
        show.
        """
        receipts = [
            external_task_receipt(r.external_task)
            for r in self.results
            if r.external_task and r.ok and r.text.strip()
        ]
        receipts = [receipt for receipt in receipts if receipt is not None]
        if len(receipts) != 1:
            return None
        return receipts[0]


def cli_name_from_member_source(source: Any) -> str | None:
    """CLI adapter name from a ``cli:<name>`` member source."""
    text = str(source or "").strip()
    if text.lower().startswith(CLI_PREFIX):
        return text.split(":", 1)[1].strip() or None
    return None


def remote_id_from_member_source(source: Any) -> str | None:
    """Remote id from ``remote:<id>`` or ``placeholder:remote:<id>``."""
    text = str(source or "").strip()
    low = text.lower()
    if low.startswith(PLACEHOLDER_REMOTE_PREFIX):
        return text.split(":", 2)[2].strip() or None
    if low.startswith(REMOTE_PREFIX):
        return text.split(":", 1)[1].strip() or None
    return None


def dispatch_target(member: dict[str, Any]) -> tuple[str | None, str | None]:
    """Return ``(kind, target_id)`` for a member, or ``(None, None)``."""
    if not isinstance(member, dict):
        return (None, None)
    source = member.get("source")
    blueprint_id = blueprint_id_from_source(source)
    if blueprint_id:
        return ("blueprint", blueprint_id)
    cli_name = cli_name_from_member_source(source)
    if cli_name:
        return ("cli", cli_name)
    remote_id = remote_id_from_member_source(source)
    if remote_id:
        return ("remote", remote_id)
    return (None, None)


def _normalized_members(roster: dict[str, Any]) -> list[dict[str, Any]]:
    raw = roster.get("members")
    if not isinstance(raw, list):
        return []
    members: list[dict[str, Any]] = []
    for row in raw:
        if not isinstance(row, dict):
            continue
        try:
            members.append(normalize_member(row))
        except ValueError:
            members.append(dict(row))
    return members


def team_turn_lock_member(target: Any) -> str:
    """Member id for the per-member turn lock, or ``''`` for a shared transcript.

    A single member serialises on that member so two members can interleave.
    ``all``, ``*``, a blank target, and a comma-separated subset all write one
    team transcript, so they keep the team-wide lock. A trailing comma does
    not make one id into a subset: ``m1,`` locks on ``m1``.
    """
    return single_addressed_member(target)


def resolve_members_for_target(
    roster: dict[str, Any], target: Any = None
) -> list[dict[str, Any]]:
    """Members a team send should reach.

    ``all`` / ``*`` reach every member. One id reaches that member. A
    comma-separated list reaches each named member, in the order written,
    with duplicates collapsed. An unknown id — alone or as one piece of a
    list — returns an empty list so callers can refuse the request instead of
    delivering to a quiet subset. ``team:`` / ``herdr:`` members still have
    no runtime; they are resolved here and dropped later by
    :func:`runnable_members`.
    """
    members = _normalized_members(roster)
    dest = str(target or "").strip() or "all"
    if dest in {"all", "*"}:
        return members
    if "," in dest:
        out: list[dict[str, Any]] = []
        seen: set[str] = set()
        for piece in (part.strip() for part in dest.split(",")):
            if not piece:
                continue
            found = find_member(members, piece)
            if found is None:
                return []
            mid = str(found.get("id") or found.get("member_id") or piece)
            if mid not in seen:
                seen.add(mid)
                out.append(found)
        return out
    member = find_member(members, dest)
    return [member] if member is not None else []


def runnable_members(
    roster: dict[str, Any], target: Any = None
) -> list[dict[str, Any]]:
    """Resolved members whose ``source`` maps to a dispatchable runtime."""
    out: list[dict[str, Any]] = []
    for member in resolve_members_for_target(roster, target):
        kind, _ = dispatch_target(member)
        if kind:
            out.append(member)
    return out


def roster_has_runnable_members(roster_id: Any, target: Any = None) -> bool:
    """True when the roster resolves and has at least one runnable member."""
    roster = resolve_roster(str(roster_id or "").strip())
    if not isinstance(roster, dict):
        return False
    return bool(runnable_members(roster, target))


def team_send_fans_out(team_id: Any, target: Any = None) -> bool:
    """True when a team send must run the concurrent executor.

    Shipped N≥3 rosters resolve a blueprint id for ``target=all`` via the
    chief of staff. Sending that id through ``respond_with_blueprint``
    runs one member and skips the rest. More than one runnable member is
    a fan-out. A single blueprint member stays on the blueprint path; a
    single CLI or remote member still uses the executor.
    """
    roster = resolve_roster(str(team_id or "").strip())
    if not isinstance(roster, dict):
        return False
    return len(runnable_members(roster, target)) > 1


# --- Optional decision routing ---------------------------------------------
#
# A roster that stores a ``decision`` block answers "who answers when the whole
# roster is addressed" with one eligible member instead of a fan-out. The
# decision step itself lives in ``decision_routing``; this is the dispatch-side
# seam, because dispatch is what this module already owns: the outcome is a
# ``target`` the existing single-member path runs unchanged, or a refusal that
# dispatches nothing.
#
# The three passes through here are deliberate. A send that already names a
# member is the operator's own choice; an unresolvable or empty roster is the
# stub's existing business; only a whole-roster send into a configured roster is
# a routing decision at all. Everything that is not configured therefore keeps
# the exact behaviour it had before this seam existed.

ROUTE_PASSTHROUGH = "passthrough"
ROUTE_SELECTED = "selected"
ROUTE_REFUSED = "refused"

_ROUTE_ALL_TARGETS = frozenset({"all", "*"})


@dataclass(frozen=True)
class RosterRoute:
    """What a team send should dispatch, after any decision routing."""

    status: str
    #: The target the existing dispatch path should run: the original one for a
    #: pass-through, or the selected member id.
    target: str
    decision: DecisionOutcome | None = None
    reason: str = ""

    @property
    def refused(self) -> bool:
        return self.status == ROUTE_REFUSED

    @property
    def selected(self) -> bool:
        return self.status == ROUTE_SELECTED

    def event_text(self) -> str:
        """The operator-visible routing line. Carries no configured address."""
        if self.decision is None or not self.decision.selected:
            return ""
        outcome = self.decision
        where = {
            "decision_service": "decision service",
            "chat_llm_schema": "chat model",
            "chat_llm_instruction": "chat model",
        }.get(outcome.signal, outcome.signal or "decision routing")
        label = outcome.label or outcome.member_id
        return f"Decision routing selected {label} ({where})."

    def public_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "target": self.target,
            "reason": self.reason,
            "decision": self.decision.public_dict() if self.decision else None,
        }


async def resolve_routed_target(
    roster_id: Any,
    target: Any = None,
    message: str = "",
    *,
    service_call=None,
    llm_select=None,
) -> RosterRoute:
    """Resolve one member for a whole-roster send, or refuse with a reason.

    Never raises for a decision failure and never dispatches. A refusal is the
    honest outcome for an unreachable service, an unusable chat model, an id that
    is not in this turn's snapshot, a roster that changed underneath the
    decision, and for the ``sequential`` + ``decision`` combination that would
    otherwise leave one stored flag silently ignored.
    """
    dest = str(target or "").strip() or "all"
    roster = resolve_roster(str(roster_id or "").strip())
    if dest not in _ROUTE_ALL_TARGETS:
        if not isinstance(roster, dict) or not resolve_members_for_target(roster, dest):
            return RosterRoute(
                status=ROUTE_REFUSED, target=dest,
                reason="A selected recipient is no longer on this team. Choose a current recipient.",
            )
        return RosterRoute(status=ROUTE_PASSTHROUGH, target=dest)
    if not isinstance(roster, dict):
        return RosterRoute(status=ROUTE_PASSTHROUGH, target=dest)

    try:
        config = normalize_decision_config(roster.get("decision"))
    except DecisionConfigError as exc:
        return RosterRoute(
            status=ROUTE_REFUSED,
            target=dest,
            reason=f"decision routing is misconfigured: {exc}",
        )
    if config.get("signal") == DECISION_SIGNAL_OFF:
        return RosterRoute(status=ROUTE_PASSTHROUGH, target=dest)

    members = runnable_members(roster, dest)
    if not members:
        return RosterRoute(status=ROUTE_PASSTHROUGH, target=dest)
    if normalize_sequential(roster.get("sequential")):
        # A relay orders several members; a routed send names one. Rather than
        # pick a precedence the operator never chose, refuse and say so.
        return RosterRoute(
            status=ROUTE_REFUSED,
            target=dest,
            reason=(
                "this roster relays members in order (sequential) and also "
                "configures decision routing; a send cannot do both, so nothing "
                "was dispatched"
            ),
        )

    try:
        snapshot = build_snapshot(members)
    except DecisionConfigError as exc:
        return RosterRoute(
            status=ROUTE_REFUSED, target=dest, reason=str(exc)
        )

    outcome = await decide_responder(
        snapshot, message, config, service_call=service_call, llm_select=llm_select
    )
    if not outcome.selected:
        return RosterRoute(
            status=ROUTE_REFUSED, target=dest, decision=outcome, reason=outcome.reason
        )

    # The snapshot decided; the live registry is what execute_roster will read.
    # A roster edited between the two must not be able to redirect a decision
    # that already ran, so the selected member is re-checked here against the
    # same dispatch source and refused when it moved.
    live = runnable_members(resolve_roster(str(roster_id or "").strip()) or {}, dest)
    live_member = next(
        (m for m in live if str(m.get("id") or "") == outcome.member_id), None
    )
    if live_member is None or str(live_member.get("source") or "") != snapshot.source_of(
        outcome.member_id
    ):
        return RosterRoute(
            status=ROUTE_REFUSED,
            target=dest,
            decision=outcome,
            reason=(
                "the roster changed while the routing decision was running, so "
                "nothing was dispatched"
            ),
        )
    return RosterRoute(
        status=ROUTE_SELECTED, target=outcome.member_id, decision=outcome
    )


def _text_from_data(data: Any) -> str:
    if isinstance(data, str):
        return data.strip()
    if isinstance(data, dict):
        for key in _REMOTE_TEXT_KEYS:
            if key in data:
                nested = _text_from_data(data[key])
                if nested:
                    return nested
        for value in data.values():
            nested = _text_from_data(value)
            if nested:
                return nested
    if isinstance(data, list):
        for item in data:
            nested = _text_from_data(item)
            if nested:
                return nested
    return ""


def _declared_text(data: Any) -> str:
    """Reply text from the payload's **own declared** text keys only.

    The recursive scan in :func:`_text_from_data` is a last resort for a remote
    that answers under an unexpected key. It is the wrong tool for a payload
    that declares itself a receipt: ``{"task_ref": "paperclip:issue:ab12…",
    "task_status": "todo", "receipt_only": true}`` has no reply in it at all,
    and the scan will return the task id, the status word, or the id of the
    field naming the next command as though upstream had *answered*.
    """
    if isinstance(data, dict):
        for key in _REMOTE_TEXT_KEYS:
            if key in data:
                nested = _text_from_data(data[key])
                if nested:
                    return nested
    return ""


def _declares_receipt(data: Any) -> bool:
    """Whether the payload says it is a receipt rather than a reply."""
    if not isinstance(data, dict):
        return False
    return data.get("receipt_only") is True or receipt_from_operate_data(data) is not None


def _remote_reply_text(result: Any) -> str:
    """Best-effort reply text from an :class:`~swarm.core.remotes.OperateResult`.

    A receipt-only payload yields no reply text even when it carries strings:
    its own declared text keys first, and nothing at all after that, so the
    recursive fallback cannot promote a task id to an answer.
    """
    data = getattr(result, "data", None)
    text = _declared_text(data)
    if text:
        return text
    if _declares_receipt(data):
        return ""
    text = _text_from_data(data)
    if text:
        return text
    detail = getattr(result, "detail", "")
    if isinstance(detail, str) and detail.strip() and detail != "Hermes reply":
        return detail.strip()
    return ""


async def _run_blueprint_member(
    blueprint_id: str,
    prompt: str,
    *,
    brief: str | None = None,
    config: dict[str, Any] | None = None,
    timeout: float | None = None,
) -> str:
    """Run one blueprint member headlessly and return its reply text."""
    _ = (config, timeout)
    from swarm.views.utils import get_blueprint_instance

    messages: list[dict[str, Any]] = []
    if brief:
        messages.append({"role": "developer", "content": brief})
    messages.append({"role": "user", "content": prompt})

    instance = await get_blueprint_instance(blueprint_id)
    if instance is None:
        raise RuntimeError(f"blueprint '{blueprint_id}' was not found")

    from swarm.views.chat_views import _chunk_is_final, _extract_message_from_chunk

    parts: list[str] = []
    final_text = ""
    async for chunk in instance.run(messages):
        message = _extract_message_from_chunk(chunk)
        if message is None:
            continue
        piece = str(message.get("content") or "")
        if _chunk_is_final(chunk):
            final_text = piece
            break
        if piece:
            parts.append(piece)
    # a ``final`` chunk no longer *overwrites* the stream — it used to,
    # so a producer that streams the body and marks only its last delta final
    # lost every delta before it and the team turn rendered that one token.
    # This is the only collector in the tree that has to rebuild the answer from
    # the stream: the interactive chat appends each non-final piece to the DOM
    # and then renders the final message over it (see
    # ``swarm/chat/stubs_mixin.py``), so it never has to keep them.
    #
    # The final chunk is authoritative only when it *reproduces* the stream.
    # ``blueprint_remote_harness`` streams deltas and then finishes with the
    # assembled text, so there the final is a superset and must not be appended
    # a second time. Otherwise it is the tail of the same message and belongs at
    # the end of what was already streamed. A final that repeats a prefix is the
    # stream itself, so the longer of the two wins either way.
    streamed = "".join(parts)
    if not final_text or not streamed:
        text = final_text or streamed
    elif final_text.startswith(streamed):
        text = final_text
    elif streamed.startswith(final_text):
        text = streamed
    else:
        text = streamed + final_text
    text = text.strip()
    if not text:
        raise RuntimeError("blueprint returned no reply")
    return text


def _delegated_resume_id(
    cli_name: str, adapter: Any, owner: dict[str, str] | None,
    *, workdir: str | None = None,
) -> str | None:
    """The stored native session a delegated leg may replay, or ``None``.

    The same two owners the direct seat send uses: ``cli_sessions`` for the id
    and ``CliAdapter.can_resume`` for the harness's declared ability, reached
    through ``session_policy.resume_cli_session_id`` so on-mode threads (which
    must never fake a restored transcript) answer ``None`` exactly as they do
    for a direct chat.

    ``owner`` is the **outer turn's** thread, not the member's name. The leg is
    attributed to the member so the run registry can name the seat that made
    it, but the native session belongs to the conversation the delegation
    happened in — the same key ``blueprint_cli_agent._stored_session`` writes
    under for a direct chat to this CLI on this thread.

    A stored id whose recorded workspace is gone is dropped rather than
    replayed: the next leg would find the same missing directory and fail the
    same way, and this is the half of the guard that never produces a failed
    turn at all.
    """
    if not owner:
        return None
    user_key = str(owner.get("user_key") or "").strip()
    agent_id = str(owner.get("agent_id") or "").strip()
    conversation_id = str(owner.get("conversation_id") or "").strip()
    if not user_key or not agent_id:
        return None
    if not callable(getattr(adapter, "can_resume", None)) or not adapter.can_resume():
        return None
    from swarm.core.cli_sessions import (
        get_cli_session_workspace,
        put_cli_session,
        session_workspace_missing,
    )
    from swarm.core.session_policy import resume_cli_session_id

    stored = resume_cli_session_id(
        agent_id,
        None,
        user_key=user_key,
        cli_name=cli_name,
        conversation_id=conversation_id,
    )
    if not stored:
        return None
    recorded_workdir = get_cli_session_workspace(
        user_key, agent_id, cli_name, conversation_id=conversation_id
    )
    if session_workspace_missing(recorded_workdir):
        put_cli_session(
            user_key, agent_id, cli_name, None, conversation_id=conversation_id
        )
        return None
    if workdir and recorded_workdir:
        from pathlib import Path

        policy = getattr(adapter, "session_policy", None)
        scoped = callable(policy) and policy().get("session_workspace_scoped", False)
        if scoped and Path(recorded_workdir).resolve() != Path(workdir).resolve():
            # A workspace-scoped session from another project cannot silently
            # reclaim that project's working directory. Its native history is
            # retained; this leg starts a fresh session in the selected Folder.
            return None
    return stored


def _remember_delegated_session(
    cli_name: str,
    owner: dict[str, str] | None,
    session_id: str | None,
    workdir: str | None,
) -> None:
    """Store the native session a delegated leg minted, with its workspace.

    Without this the id the adapter parsed is dropped on the floor: the next leg
    has nothing to find and mints another one, so a member's delegated history
    becomes an unbounded series of orphaned threads, none of them reachable from
    the UI. The workspace is recorded with the id for the reason
    ``blueprint_cli_agent._remember_session`` gives — it is the only thing that
    lets a later turn tell a resumable id from one whose directory is gone, and
    only the leg that ran the CLI knows where it ran it.
    """
    if not owner or not session_id:
        return
    user_key = str(owner.get("user_key") or "").strip()
    agent_id = str(owner.get("agent_id") or "").strip()
    if not user_key or not agent_id:
        return
    from swarm.core.cli_sessions import put_cli_session

    try:
        put_cli_session(
            user_key,
            agent_id,
            cli_name,
            session_id,
            conversation_id=str(owner.get("conversation_id") or "").strip(),
            workdir=workdir,
        )
    except Exception:
        # Recording is bookkeeping, not the leg's answer. A store that cannot
        # be written must not turn a completed delegation into a failed one.
        logger.debug("delegated CLI session id not recorded", exc_info=True)


def _adapter_for_cli_member(cli_name: str, config: dict[str, Any] | None) -> tuple[Any, str]:
    """The adapter a ``cli:`` roster member dispatches through, and the CLI it used.

    ``team_rosters._default_source`` writes ``cli:<member id>`` for a CLI member,
    and the designer stores a CLI seat under its own seat id
    (``POST /v1/agents/design/`` -> ``cli: opencode``), so the literal member id
    is usually *not* an adapter name. The interactive chat turn already resolves
    that case -- it reads the seat's configured ``cli`` off the loaded agent --
    so the same resolution belongs here rather than in a second roster-only
    spelling. Only when the literal name is not a configured adapter do we ask the
    design store which CLI that seat runs; a member that names a CLI directly
    (``cli:opencode``, ``cli:pi``) still resolves to itself and never consults a
    store.

    The design store is read through its module attribute, not a name captured
    at import, so ``load_designs`` stays the one seam a caller can redirect.
    """
    from swarm.blueprints.common import cli_fusion_support

    registry = cli_fusion_support.build_registry(config or {})
    try:
        return registry.get(cli_name), cli_name
    except Exception as direct_error:
        # The literal member id is not an adapter name -- the normal case for a
        # roster authored from designer seats.
        resolved = _configured_cli_for_seat(cli_name)
        if resolved and resolved != cli_name:
            try:
                return registry.get(resolved), resolved
            except Exception as exc:
                raise RuntimeError(
                    f"CLI adapter '{resolved}' is not configured on this host; seat "
                    f"{cli_name!r} runs it."
                ) from exc
        # Not a designed CLI seat: report what the leg has always reported.
        raise RuntimeError(
            f"CLI adapter '{cli_name}' is not configured: {direct_error}"
        ) from direct_error


def _configured_cli_for_seat(agent_id: str) -> str | None:
    """The CLI a designer-created seat runs, or ``None`` when it is not one."""
    ident = str(agent_id or "").strip()
    if not ident:
        return None
    try:
        from swarm.core import router_designs

        designs = router_designs.load_designs()
    except Exception:
        logger.warning("Roster member %s: design store unreadable", ident, exc_info=True)
        return None
    for design in designs if isinstance(designs, list) else []:
        if not isinstance(design, dict) or str(design.get("agent_id") or "") != ident:
            continue
        if str(design.get("kind") or "") != "cli":
            return None
        cli = str(design.get("cli") or "").strip().lower()
        return cli or None
    return None


async def _run_cli_member(
    cli_name: str,
    prompt: str,
    *,
    brief: str | None = None,
    config: dict[str, Any] | None = None,
    timeout: float | None = None,
    owner: dict[str, str] | None = None,
) -> str:
    """One-shot a configured CLI adapter and return its reply text.

    A delegated leg carries the calling thread's native session in and out: it
    replays the stored id when the harness declares it can, and records the id
    it minted so the next delegation continues the same thread instead of
    starting an orphan. With no ``owner`` the leg is exactly what it always was
    — one fresh session.

    ``cli_name`` is a roster member's ``cli:`` target. It is usually the seat id
    the roster stored, so the adapter is resolved through
    :func:`_adapter_for_cli_member`; the native-session bookkeeping below then
    uses the **resolved** CLI, because that is the harness that owns the session.
    """
    _ = timeout
    from swarm.blueprints.common.cli_fusion_support import async_cli_turn_workdir
    from swarm.core.cli_run_registry import current_run_owner

    adapter, resolved_cli = _adapter_for_cli_member(cli_name, config)
    cli_name = resolved_cli

    effective = f"{brief}\n\n{prompt}" if brief else prompt
    # The member owns its Folder; the outer turn owns the native-session key.
    # Reading the execution owner preserves that distinction during fan-out.
    member_owner = current_run_owner() or {}
    member_id = str(member_owner.get("agent_id") or cli_name)
    async with async_cli_turn_workdir(member_id) as workdir:
        result = await adapter.run(
            effective,
            workdir=workdir,
            session_id=_delegated_resume_id(cli_name, adapter, owner, workdir=workdir),
            session_mode=DELEGATED_CONTINUATION_MODE,
        )
        if getattr(result, "ok", False) and str(getattr(result, "text", "") or "").strip():
            _remember_delegated_session(
                cli_name, owner, getattr(result, "session_id", None), workdir
            )
            return str(result.text).strip()
    reason = (
        getattr(result, "error", None)
        or str(getattr(result, "stderr", "") or "").strip()
        or "CLI returned no reply"
    )
    raise RuntimeError(str(reason))


def remote_leg_target(member: dict[str, Any], remote_id: str) -> str:
    """Bot id for a Rakazo leg.

    ``dispatch_target`` returns the configured remote instance. Rakazo send
    refuses an empty bot id, and the member id is the bot the roster selected.
    Other remote kinds keep an empty target so a display id is not sent as a
    session.
    """
    member_id = str(member.get("id") or "").strip()
    instance = str(remote_id or "").strip()
    if not member_id or member_id == instance:
        return ""
    try:
        from swarm.core.remotes import kind_of_instance

        kind = kind_of_instance(instance)
    except Exception:
        return ""
    if kind != "rakazo":
        return ""
    return member_id


async def _run_remote_member(
    remote_id: str,
    prompt: str,
    *,
    brief: str | None = None,
    target: str = "",
    session_id: str | None = None,
    config: dict[str, Any] | None = None,
    timeout: float | None = None,
    stop: threading.Event | None = None,
) -> RemoteLegOutcome:
    """Send the prompt to a configured remote and return what it produced.

    ``operate`` blocks on a worker thread bound to ``stop``. Setting that
    event (fan-out cancel, or this task being cancelled) makes the worker
    raise :class:`~swarm.core.remotes.RemoteCallCancelled` at its next poll
    sleep or HTTP GET. This coroutine waits for that worker to exit before
    propagating cancellation.

    A **task** harness (Paperclip today) answers with an acceptance receipt
    rather than with words, and that is a successful delegation, not a failed
    one. Its receipt is returned beside the transcript line so the recording
    turn can store the correlated upstream identity; upstream's own ``detail``
    is used verbatim as the line, because it already names the reference and
    states that acceptance is not completion, and a second wording invented
    here would be a second source of truth for the same fact.
    """
    from swarm.core import remotes

    effective = f"{brief}\n\n{prompt}" if brief else prompt
    kwargs: dict[str, Any] = {"prompt": effective, "config": config}
    if target:
        kwargs["target"] = target
    if session_id:
        kwargs["session_id"] = session_id
    if timeout is not None:
        kwargs["timeout"] = timeout
    if stop is None:
        stop = threading.Event()
    done = threading.Event()
    box: dict[str, Any] = {}

    def _call() -> None:
        try:
            with remotes.remote_cancel_scope(stop):
                box["result"] = remotes.operate(remote_id, "send", **kwargs)
        except remotes.RemoteCallCancelled:
            box["cancelled"] = True
        except Exception as exc:  # noqa: BLE001 — recorded for the awaiting leg
            box["error"] = exc
        finally:
            done.set()

    threading.Thread(
        target=_call,
        name=f"roster-remote-{remote_id}",
        daemon=True,
    ).start()
    try:
        while not done.is_set():
            await asyncio.sleep(0.05)
    except asyncio.CancelledError:
        stop.set()
        await asyncio.shield(asyncio.to_thread(done.wait, 5.0))
        raise
    if box.get("cancelled"):
        raise asyncio.CancelledError()
    if "error" in box:
        raise box["error"]
    result = box.get("result")
    if not getattr(result, "ok", False):
        raise RuntimeError(str(getattr(result, "detail", "") or "remote send failed"))
    text = _remote_reply_text(result)
    receipt = receipt_from_operate_data(getattr(result, "data", None))
    if not text and receipt is not None:
        text = str(getattr(result, "detail", "") or "").strip()
    if not text:
        raise RuntimeError(str(getattr(result, "detail", "") or "remote returned no reply"))
    return RemoteLegOutcome(text=text, external_task=receipt)


def _leg_block(result: MemberResult, *, chief: bool = False) -> str:
    """The one labelled block a finished leg contributes to the transcript.

    Shared by :func:`_aggregate` (roster order, whole run rendered at the end)
    and the streaming path (completion order, one block per leg as it lands) so
    the two can never disagree about what a leg looks like or about which legs
    are allowed to speak. Position is not decided here — ``_aggregate`` owns the
    Chief-of-Staff hoist.

    Returns ``""`` when the leg contributes nothing: a cancelled leg, and a leg
    that neither replied nor reported an error. Cancel is cooperative rather
    than a kill, so a stopped leg's result is *discarded*; a discarded answer
    must not reach the transcript as a half-written block.
    """
    if result.status == "cancelled":
        # A stopped leg is not a failure the user asked to read back.
        return ""
    label = str(result.label or result.member_id or "member")
    if chief:
        label = f"{label} (Chief of Staff)"
    if result.ok and result.text.strip():
        return f"{label}:\n{result.text.strip()}"
    if result.error:
        return f"{label}: [failed: {result.error}]"
    return ""


def _aggregate(roster: dict[str, Any], results: list[MemberResult]) -> str:
    """Render labelled member replies, preserving roster order.

    A declared Chief of Staff (if it produced a reply) is prepended as the
    coordinating answer; it is not repeated in the per-member list.
    """
    cos_id = str(roster.get("chief_of_staff_id") or "").strip()
    cos_result = next(
        (r for r in results if cos_id and r.member_id == cos_id and r.ok and r.text.strip()),
        None,
    )
    blocks: list[str] = []
    if cos_result is not None:
        blocks.append(_leg_block(cos_result, chief=True))
    for result in results:
        if cos_result is not None and result.member_id == cos_result.member_id:
            continue
        block = _leg_block(result)
        if block:
            blocks.append(block)
    return "\n\n".join(blocks)


def _relay_line(label: str, result: MemberResult) -> str:
    """One ``- label: ...`` relay line for a finished sequential leg.

    A leg that failed or was stopped still gets a line. Hiding it would let
    the next member believe it was first in the chain, and a chain that
    silently drops a member is exactly the stall this path must not have.
    """
    name = str(label or result.member_id or "member").strip()
    if result.status == "cancelled":
        return f"- {name}: [stopped before replying]"
    if result.ok and result.text.strip():
        return f"- {name}: {result.text.strip()}"
    return f"- {name}: [failed: {result.error or 'no reply'}]"


def _relay_prompt(message: str, relay: list[str]) -> str:
    """The operator's message plus the replies the earlier members produced.

    This is what makes a sequential roster's *order* load-bearing rather than
    cosmetic: with the same prompt for every member, running them one at a
    time would only change when they finish, not what they answer. With the
    relay, member 3 sees member 1's and member 2's answers, so moving a
    member up the roster changes the group's result — which is why the
    composer says so while the toggle is on.
    """
    if not relay:
        return message
    return (
        f"{message}\n\n"
        "Earlier replies in this sequential group run, in the order they ran:\n"
        + "\n".join(relay)
    )



@dataclass
class FanOutEvent:
    """One status transition for a concurrent roster leg."""

    leg_id: str
    status: str
    label: str = ""
    kind: str = ""
    open_id: str = ""


class FanOutCancel:
    """Stop one fan-out leg without touching its siblings.

    ``cancel(leg_id)`` records the request and cancels that leg's task.
    The task observes the mark at its next await (or before it starts) and
    records status ``cancelled``. Other legs keep running.
    """

    def __init__(self) -> None:
        self._tasks: dict[str, asyncio.Task] = {}
        self._known: set[str] = set()
        self._requested: set[str] = set()
        self._stops: dict[str, threading.Event] = {}

    def track(self, leg_id: str) -> None:
        key = str(leg_id or "").strip()
        if key:
            self._known.add(key)

    def bind(self, leg_id: str, task: asyncio.Task) -> None:
        key = str(leg_id or "").strip()
        if not key:
            return
        self._known.add(key)
        self._tasks[key] = task
        if key in self._requested:
            self._interrupt(task)

    def bind_stop(self, leg_id: str, stop: threading.Event) -> None:
        """Register the remote worker's cancel event for this leg."""
        key = str(leg_id or "").strip()
        if not key:
            return
        self._stops[key] = stop
        if key in self._requested:
            stop.set()

    @staticmethod
    def _interrupt(task: asyncio.Task) -> bool:
        """Cancel a leg that is already awaiting.

        A task that has not started must not be ``cancel()``-ed. Python
        then never runs the coroutine, ``gather`` surfaces
        ``CancelledError``, and the roster send aborts instead of
        recording ``cancelled``. The body sees ``is_requested`` at its
        first line and exits on its own.
        """
        if task.done():
            return False
        coro = task.get_coro()
        # A fresh coroutine already has ``cr_frame``. It has not started
        # until it is running or suspended at an await (``cr_suspended``).
        started = bool(
            getattr(coro, "cr_running", False) or getattr(coro, "cr_suspended", False)
        )
        if not started:
            return True
        task.cancel()
        return True

    def is_requested(self, leg_id: str) -> bool:
        return str(leg_id or "").strip() in self._requested

    def cancel(self, leg_id: str) -> bool:
        """Return True when this call stops a live (or not-yet-started) leg."""
        key = str(leg_id or "").strip()
        if not key or key not in self._known:
            return False
        self._requested.add(key)
        stop = self._stops.get(key)
        if stop is not None:
            stop.set()
        task = self._tasks.get(key)
        if task is None:
            return True
        return self._interrupt(task)

    def cancel_all(self) -> int:
        """Stop every tracked leg. Returns how many this call actually stopped."""
        stopped = 0
        for leg_id in list(self._known):
            if self.cancel(leg_id):
                stopped += 1
        return stopped

    def forget(self, leg_id: str) -> bool:
        """Drop a settled leg's cancel bookkeeping. True when it knew the leg.

        A caller that runs one of these for days — the background delegation
        registry is the one that does — would otherwise grow ``_known``,
        ``_requested``, ``_tasks`` and ``_stops`` without bound, and a cancel
        registry that only ever grows is a slow leak. Safe to call for a leg
        that was never tracked, and safe to call twice.

        The roster fan-out path does not use this: its handles live for one
        send and the object is discarded with it.
        """
        key = str(leg_id or "").strip()
        if not key:
            return False
        knew = (
            key in self._known
            or key in self._requested
            or key in self._tasks
            or key in self._stops
        )
        self._known.discard(key)
        self._requested.discard(key)
        self._tasks.pop(key, None)
        self._stops.pop(key, None)
        return knew

    def tracked(self) -> int:
        """How many legs this cancel registry still knows about."""
        return len(self._known)


async def _emit_fan_out(
    event: FanOutEvent,
    *,
    on_status,
    status_log: list[FanOutEvent] | None,
    lock: asyncio.Lock | None = None,
) -> None:
    """Record a transition, then notify the sink. Cancel is not swallowed.

    ``lock`` covers only the sink call, never the member run, so concurrent
    legs cannot interleave a websocket write.
    """
    async def _deliver() -> None:
        if on_status is None:
            return
        try:
            result = on_status(event)
            if inspect.isawaitable(result):
                await result
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.debug("fan-out status sink failed", exc_info=True)

    # Record only after the sink returns. A cancel at this await must not
    # leave a log row whose socket frame never went out — the caller emits
    # ``cancelled`` exactly once on the way out.
    if lock is None:
        await _deliver()
    else:
        async with lock:
            await _deliver()
    if status_log is not None:
        status_log.append(event)


async def _emit_leg_text(
    result: MemberResult,
    *,
    blocks: list[str],
    on_leg_text,
    lock: asyncio.Lock | None = None,
    chief: bool = False,
) -> None:
    """Hand one finished leg's block to the transcript sink, as it completes.

    This is the streaming half of :func:`_aggregate`. The block itself comes
    from :func:`_leg_block`, so a streamed leg and an aggregated leg are the
    same bytes and a leg the aggregate would have omitted cannot appear here.

    Records first, notifies second. The block is part of ``run.combined``
    whether or not the frame reached a live socket, so a consumer that went
    away mid-fan-out loses the display without losing the answer. Delivery is
    best-effort for the same reason :func:`_emit_fan_out` is: a dead socket
    must not abort the roster, because the siblings are still paying for their
    inference. ``lock`` covers the record and the send together, so two legs
    cannot interleave a half-written row.

    The sink receives the *appendable fragment*: the block, prefixed with the
    blank-line separator when it is not the first. The caller appends fragments
    to a stream that the final message later replaces wholesale, so the
    concatenation of the fragments must equal ``run.combined`` exactly —
    otherwise the final swap is a second, differently-broken copy of the answer.
    """
    if on_leg_text is None:
        return
    block = _leg_block(result, chief=chief)
    if not block:
        return

    async def _deliver(fragment: str) -> None:
        try:
            value = on_leg_text(fragment, result)
            if inspect.isawaitable(value):
                await value
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.debug("fan-out leg text sink failed", exc_info=True)

    async def _record_and_deliver() -> None:
        # Decided under the lock so two legs cannot both believe they were first.
        first = not blocks
        blocks.append(block)
        await _deliver(block if first else f"\n\n{block}")

    if lock is None:
        await _record_and_deliver()
    else:
        async with lock:
            await _record_and_deliver()


def _notify_fan_out_detached(
    event: FanOutEvent,
    on_status,
    lock: asyncio.Lock | None = None,
) -> None:
    """Best-effort status emit from a task that is already being cancelled."""
    if on_status is None:
        return

    async def _notify() -> None:
        try:
            if lock is None:
                result = on_status(event)
                if inspect.isawaitable(result):
                    await result
                return
            async with lock:
                result = on_status(event)
                if inspect.isawaitable(result):
                    await result
        except Exception:
            logger.debug("fan-out cancel notify failed", exc_info=True)

    try:
        asyncio.get_running_loop().create_task(_notify())
    except RuntimeError:
        logger.debug("fan-out cancel notify had no running loop", exc_info=True)


def _load_config(config: dict[str, Any] | None) -> dict[str, Any]:
    if isinstance(config, dict):
        return config
    try:
        from swarm.core.requirements import load_active_config

        loaded = load_active_config()
        loaded = dict(loaded) if isinstance(loaded, dict) else {}
    except Exception:
        logger.debug("team roster executor could not load active config", exc_info=True)
        loaded = {}
    # ``load_active_config`` merges only ``llm`` / ``mcpServers`` / ``remotes``
    # (see ``config_loader.load_full_configuration``). A roster member
    # ``cli:<name>`` resolves against top-level ``cli_agents`` (and
    # ``cli_fusion``), so without them every CLI member is denied as "not
    # configured" even when the host has it set up. Read them from the same
    # discovered file and substitute env placeholders like the app does.
    if not loaded.get("cli_agents"):
        try:
            from swarm.core import config_loader
            from swarm.core.remotes import load_raw_config

            raw, _path = load_raw_config()
            for key in ("cli_agents", "cli_fusion"):
                if not loaded.get(key) and isinstance(raw.get(key), dict):
                    loaded[key] = config_loader._substitute_env_vars(raw[key])
        except Exception:
            logger.debug("team roster executor could not load cli_agents", exc_info=True)
    return loaded


async def execute_roster(
    roster_id: str,
    target: Any,
    message: str,
    *,
    config: dict[str, Any] | None = None,
    per_member_timeout: float = DEFAULT_PER_MEMBER_TIMEOUT,
    on_status=None,
    cancel: FanOutCancel | None = None,
    status_log: list[FanOutEvent] | None = None,
    sequential: bool | None = None,
    on_leg_text=None,
    on_quota_warning=None,
    usage_session: str = "",
    usage_receipt: str = "",
) -> RosterRun:
    """Run every runnable member the send reaches and aggregate the replies.

    Never raises for a member failure or timeout; a missing roster yields an
    empty :class:`RosterRun` (callers fall back to the stub).

    Scheduling is the roster's ``sequential`` flag, overridable per call.
    Off (the stored default) runs the members **concurrently** —
    ``asyncio.gather`` of one task per member. On runs them **one at a time
    in roster order**, and each member's prompt carries the replies of the
    members before it, so the roster order decides the result rather than
    decorating it. Nothing here holds a lock across the legs. Each member id
    is stable for the life of the send. ``on_status`` / ``status_log`` observe
    ``queued → running → done|error|cancelled``. ``cancel.cancel(member_id)``
    stops that leg only.

    A sequential run still advances past a member that raises, times out, or
    is cancelled: every leg has a ``per_member_timeout`` ceiling and
    :meth:`FanOutCancel.cancel` marks a not-yet-started leg, which the loop
    skips. One bad member cannot stall the rest of the roster.

    ``on_leg_text`` opts into **streaming the content, not just the status**:
    each leg's block is handed to the sink as that leg settles, so a three-leg
    fan-out shows three answers as they land instead of one blob after the
    slowest member. It receives ``(fragment, MemberResult)``. Without it
    nothing changes — the run is assembled at the end exactly as before.

    Two properties come with it and are load-bearing:

    * **Completion order, not dispatch order.** The sink sees blocks in the
      order the legs finished, and ``combined`` becomes their concatenation.
      A reader watching the turn cannot un-read what they already saw, so the
      rendered text has to match the streamed order; there is no "reordered on
      completion" pass.
    * **No synthesis step afterwards.** ``combined`` *is* the streamed text.
      The Chief of Staff is not hoisted to the front when streaming — it keeps
      its ``(Chief of Staff)`` marker and takes its place in completion order,
      because a block that has already been read cannot be moved above a block
      the reader has already seen below it.
    """
    rid = str(roster_id or "").strip()
    dest = str(target or "").strip() or "all"
    run = RosterRun(roster_id=rid, target=dest)

    roster = resolve_roster(rid)
    if not isinstance(roster, dict):
        return run

    cos_id = str(roster.get("chief_of_staff_id") or "").strip()
    candidates = runnable_members(roster, dest)
    if not candidates:
        return run

    # Check the resolved dispatch set before scheduling even the first leg.
    # The enclosing conversation can name a different provider entirely.
    from swarm.core.usage_guardrails import evaluate_preflight

    handle = cancel if cancel is not None else FanOutCancel()
    # Stop can arrive during a warning or while waiting for the journal.
    for member in candidates:
        handle.track(str(member.get("id") or ""))

    warnings: list[str] = []
    for kind, provider in dict.fromkeys(map(dispatch_target, candidates)):
        if not provider:
            continue
        decision = evaluate_preflight(
            provider_id=provider,
            kind="api" if kind == "blueprint" else str(kind),
            operation="team_fanout" if len(candidates) > 1 else "chat_turn",
            fanout_count=len(candidates),
        )
        if not decision.allowed:
            run.quota_error = decision.reason or "Team provider quota reached."
            return run
        if decision.warning:
            warnings.append(decision.warning)
    if on_quota_warning is not None:
        for warning in dict.fromkeys(warnings):
            await on_quota_warning(warning)

    resolved_config = _load_config(config)
    emit_lock = asyncio.Lock()
    # ``None`` means "whatever the roster says"; an explicit bool overrides it
    # so a caller (and a test) can pick a scheduling mode for one send.
    ordered = bool(roster.get("sequential")) if sequential is None else bool(sequential)

    async def _run_one(
        member: dict[str, Any], prompt: str | None = None
    ) -> MemberResult:
        member_id = str(member.get("id") or "")
        label = str(member.get("name") or member_id)
        kind, target_id = dispatch_target(member)
        kind_name = kind or ""
        open_id = str(target_id or member_id)
        start = time.monotonic()

        def event(status: str) -> FanOutEvent:
            return FanOutEvent(
                leg_id=member_id,
                status=status,
                label=label,
                kind=kind_name,
                open_id=open_id,
            )

        def result(
            *,
            ok: bool,
            status: str,
            text: str = "",
            error: str | None = None,
        ) -> MemberResult:
            return MemberResult(
                member_id=member_id,
                label=label,
                kind=kind_name,
                ok=ok,
                text=text,
                error=error,
                elapsed_ms=int((time.monotonic() - start) * 1000),
                status=status,
            )

        try:
            if handle.is_requested(member_id):
                await _emit_fan_out(event("cancelled"), on_status=on_status, status_log=status_log, lock=emit_lock)
                return result(ok=False, status="cancelled", error="cancelled")

            await _emit_fan_out(event("running"), on_status=on_status, status_log=status_log, lock=emit_lock)
            if handle.is_requested(member_id):
                raise asyncio.CancelledError()

            brief = None
            if dest in {"all", "*", cos_id}:
                brief = cos_brief_for_member(roster, member_id)

            ask = message if prompt is None else prompt
            debit = debits.get(member_id)
            if debit:
                debit.start(ask)
            outcome: RemoteLegOutcome | None = None
            if kind == "blueprint":
                text = await asyncio.wait_for(
                    _run_blueprint_member(
                        target_id,
                        ask,
                        brief=brief,
                        config=resolved_config,
                        timeout=per_member_timeout,
                    ),
                    timeout=per_member_timeout,
                )
            elif kind == "cli":
                # Each worker runs under its OWN member identity, inheriting the
                # conversation and user from the turn's owner. Without this every
                # worker's child process registers as the team, so the durable
                # run registry cannot attribute a run to the seat that made it.
                from swarm.core.cli_run_registry import (
                    bind_run_owner,
                    current_run_owner,
                    reset_run_owner,
                )

                outer = current_run_owner() or {}
                member_owner = {
                    "user_key": str(outer.get("user_key") or "u0"),
                    "agent_id": member_id or str(outer.get("agent_id") or "cli_agent"),
                    "conversation_id": str(outer.get("conversation_id") or ""),
                }
                owner_token = bind_run_owner(member_owner)
                try:
                    text = await asyncio.wait_for(
                        _run_cli_member(
                            target_id,
                            ask,
                            brief=brief,
                            config=resolved_config,
                            timeout=per_member_timeout,
                            # Attribution and storage are different keys. The
                            # run is attributed to the member; the native
                            # session belongs to the turn's own thread, so a leg
                            # can continue — and must record — that one.
                            owner=outer,
                        ),
                        timeout=per_member_timeout,
                    )
                finally:
                    reset_run_owner(owner_token)
            else:
                stop = threading.Event()
                handle.bind_stop(member_id, stop)
                outcome = await asyncio.wait_for(
                    _run_remote_member(
                        target_id,
                        ask,
                        brief=brief,
                        target=remote_leg_target(member, str(target_id or "")),
                        config=resolved_config,
                        timeout=per_member_timeout,
                        stop=stop,
                    ),
                    timeout=per_member_timeout,
                )
                text = outcome.text
            if debit:
                debit.complete(text)
            text = (text or "").strip()
            if text:
                done = result(ok=True, status="done", text=text)
                if outcome is not None and outcome.external_task is not None:
                    # A task harness's acceptance receipt rides on the leg that
                    # earned it. It is validated here, once, by the one
                    # normalizer, so the executor's own copy can never disagree
                    # with the copy the recording turn stores.
                    done.external_task = external_task_receipt(outcome.external_task)
                # Content before status: the running card must not read ``Done``
                # while the answer it is announcing is still in flight.
                await _emit_leg_text(
                    done,
                    blocks=run.leg_blocks,
                    on_leg_text=on_leg_text,
                    lock=emit_lock,
                    chief=bool(cos_id) and member_id == cos_id,
                )
                await _emit_fan_out(event("done"), on_status=on_status, status_log=status_log, lock=emit_lock)
                return done
            empty = result(ok=False, status="error", error="empty reply")
            await _emit_leg_text(
                empty,
                blocks=run.leg_blocks,
                on_leg_text=on_leg_text,
                lock=emit_lock,
                chief=bool(cos_id) and member_id == cos_id,
            )
            await _emit_fan_out(event("error"), on_status=on_status, status_log=status_log, lock=emit_lock)
            return empty
        except asyncio.CancelledError:
            cancelled = event("cancelled")
            # The cancel may already have been logged by the ``is_requested``
            # path before this await observed the task cancel.
            already = status_log is not None and any(
                entry.leg_id == member_id and entry.status == "cancelled"
                for entry in status_log
            )
            if status_log is not None and not already:
                status_log.append(cancelled)
            if not already:
                _notify_fan_out_detached(cancelled, on_status, emit_lock)
            # A cancelled leg publishes nothing: cancel is cooperative, so the
            # blocked call already gave up and its result is discarded. Emitting
            # here would put a half-answer in the transcript as a finished row.
            return result(ok=False, status="cancelled", error="cancelled")
        except TimeoutError:
            failed = result(
                ok=False,
                status="error",
                error=f"timed out after {per_member_timeout:g}s",
            )
            await _emit_leg_text(
                failed,
                blocks=run.leg_blocks,
                on_leg_text=on_leg_text,
                lock=emit_lock,
                chief=bool(cos_id) and member_id == cos_id,
            )
            await _emit_fan_out(event("error"), on_status=on_status, status_log=status_log, lock=emit_lock)
            return failed
        except Exception as exc:  # noqa: BLE001 — one member must never fail the team
            failed = result(
                ok=False,
                status="error",
                error=str(exc) or type(exc).__name__,
            )
            # The same ``[failed: …]`` line ``_aggregate`` renders, so a streamed
            # failure and an aggregated failure are the same text.
            await _emit_leg_text(
                failed,
                blocks=run.leg_blocks,
                on_leg_text=on_leg_text,
                lock=emit_lock,
                chief=bool(cos_id) and member_id == cos_id,
            )
            await _emit_fan_out(event("error"), on_status=on_status, status_log=status_log, lock=emit_lock)
            return failed

    from swarm.core.dispatch_usage import Dispatch, DispatchRefused

    routes = [
        (str(member.get("id") or ""), provider, "api" if kind == "blueprint" else kind)
        for member in candidates
        for kind, provider in [dispatch_target(member)]
    ]
    try:
        admission = Dispatch(usage_session, usage_receipt, routes, message)
        async with admission.admitted() as debits:
            for member in candidates:
                member_id = str(member.get("id") or "")
                label = str(member.get("name") or member_id)
                kind, target_id = dispatch_target(member)
                await _emit_fan_out(
                    FanOutEvent(
                        leg_id=member_id,
                        status="queued",
                        label=label,
                        kind=kind or "",
                        open_id=str(target_id or member_id),
                    ),
                    on_status=on_status,
                    status_log=status_log,
                    lock=emit_lock,
                )

            if not ordered:
                tasks = []
                for member in candidates:
                    member_id = str(member.get("id") or "")
                    task = asyncio.create_task(_run_one(member), name=f"fanout:{member_id}")
                    handle.bind(member_id, task)
                    tasks.append(task)

                run.results = list(await asyncio.gather(*tasks))
            else:
                # Sequential: one member at a time in roster order, each seeing the
                # replies already collected. A leg that raises, times out or was
                # cancelled resolves to a MemberResult (never an exception), and
                # ``handle.bind`` sees a not-yet-started task as a cancel mark the
                # body honours on entry, so the loop always advances past a bad leg.
                results: list[MemberResult] = []
                relay: list[str] = []
                for member in candidates:
                    member_id = str(member.get("id") or "")
                    label = str(member.get("name") or member_id)
                    task = asyncio.create_task(
                        _run_one(member, _relay_prompt(message, relay)),
                        name=f"fanout:{member_id}",
                    )
                    handle.bind(member_id, task)
                    leg = await task
                    results.append(leg)
                    relay.append(_relay_line(label, leg))
                run.results = results

    except DispatchRefused as exc:
        run.quota_error = str(exc)
        return run

    # Streamed: ``combined`` must be exactly what the sink already showed, or
    # the transcript's final message would re-print the answer in a different
    # order than the reader watched it arrive. Not streamed: unchanged.
    if on_leg_text is None:
        run.combined = _aggregate(roster, run.results)
    else:
        run.combined = "\n\n".join(run.leg_blocks)
    return run
