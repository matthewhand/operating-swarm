"""Concrete Role adapters (REQ-852 Phase 1) — behavior-preserving.

Each subclass wraps an existing module (``tool_gate``, ``skeptic``,
``suggestions``, ``team_rosters``); delegation imports happen inside methods
so this module stays a leaf (``agent_roles`` imports it at module level to
populate the registry and derive the legacy tables).

Phase 1 keeps the runtime engine untouched: hooks expose the seams Phase 2
will migrate consumer call sites onto. Existing modules and their tests are
the behavior lock.

Adding a role = one class here + ``register_role``; badges, CSS classes,
aliases, mechanisms, and the ``/v1/roles/`` descriptor all derive from the
registry (no FE table edits).
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, ClassVar

from swarm.core.roles.base import (
    AdvisoryRole,
    Role,
    RoleContext,
    RoleOutcome,
    SupervisorRole,
    VerifierRole,
    Verdict,
    WorkerRole,
)
from swarm.core.roles.registry import register_role

__all__ = [
    "AdvisoryRole",
    "AdvisorRole",
    "AdminRole",
    "ChiefOfStaffRole",
    "DefaultRole",
    "EngineerRole",
    "FilterInRole",
    "FilterOutRole",
    "GateRole",
    "BelayRole",
    "PrimaryRole",
    "SkepticRole",
    "SuggestionsRole",
    "SupportRole",
    "SupervisorRole",
    "VerifierRole",
    "Verdict",
    "WorkerRole",
]

#: Role wording in badges, pickers and role-brief, separate from the seat name.
PRIMARY_ROLE_LABEL = "Primary"

#: Product name for the ``primary`` seat's address. ``primary@rig`` is the
#: canonical, resolvable spelling; the product name is what copy uses when it
#: is talking *about* the seat rather than addressing it.
PRIMARY_SEAT_NAME = "OS Bot"


@register_role
class PrimaryRole(SupervisorRole):
    """The one day-to-day operator seat — OS Bot, addressable ``primary@rig``.

    **A role, not a kind.** The four first-class kinds (``api``, ``cli``,
    ``remote``, ``team``) classify *where a turn runs*: an openai-agents
    ``Runner``, a CLI process, a remote harness, or a roster. ``primary``
    classifies *what job a seat does*, which is the axis
    :class:`~swarm.core.roles.base.Role` and this registry already own —
    ``validate_role_for_kind(role, seat_kind)`` takes both arguments
    independently precisely because a role rides on a kind rather than
    replacing one. So this is a role on an existing kind, and the kind it
    requires is declared once, in
    :data:`~swarm.core.roles.registry.API_ONLY_ROLE_IDS`: Primary absorbs
    Support's lifecycle / create / inbox tooling, which needs the
    swarm-side tool hooks only API seats have.

    **Singleton.** At most one seat may hold it
    (:data:`~swarm.core.roles.registry.SINGLETON_ROLE_IDS`). Two primaries
    is not a busier hub, it is an ambiguous one: ``primary@rig`` would
    resolve to ``ambiguous_role`` on every ask. The rule is decided in
    :func:`~swarm.core.roles.registry.validate_role_cardinality` and enforced
    on the durable write by
    :mod:`swarm.core.role_cardinality`.

    Metadata only here, like every other supervisor: the hooks are no-ops and
    this class adds no runtime behaviour of its own.
    """

    id: ClassVar[str] = "primary"
    aliases: ClassVar[tuple[str, ...]] = ("primary", "os_bot", "os-bot", "osbot")
    label: ClassVar[str] = PRIMARY_ROLE_LABEL
    badge: ClassVar[str | None] = PRIMARY_ROLE_LABEL
    allowed_everywhere: ClassVar[bool] = True
    mechanism: ClassVar[str] = "implement"
    mechanism_detail: ClassVar[str] = (
        "Day-to-day hub seat: takes any operator ask, does the reversible work "
        "itself, and hands the rest to a specialised role seat. One per rig — "
        "assign it to a second seat and the write is refused."
    )



@register_role
class AdminRole(SupervisorRole):
    """Administrator / onboarding seat.

    Has full lifecycle (create/archive agents) and topology (section ACL) authority.
    When the agent provider is set to ``bootstrap``, the consumer routes turns through
    the deterministic Bootstrap provider instead of LLM inference, guiding the user to
    configure their first inference provider.
    """

    id: ClassVar[str] = "admin"
    aliases: ClassVar[tuple[str, ...]] = ("admin", "administrator", "sysadmin")
    label: ClassVar[str] = "Admin"
    badge: ClassVar[str | None] = "Admin"
    allowed_everywhere: ClassVar[bool] = True
    mechanism: ClassVar[str] = "implement"
    mechanism_detail: ClassVar[str] = (
        "Administrator seat: full agent lifecycle + topology scope. "
        "Onboards fresh installs via the Bootstrap provider when no LLM is configured."
    )


@register_role
class DefaultRole(WorkerRole):
    """Ordinary worker (no badge). Metadata only — hooks are no-ops."""

    id: ClassVar[str] = "default"
    aliases: ClassVar[tuple[str, ...]] = ("default", "none", "worker", "agent", "coordinator")
    label: ClassVar[str] = ""
    badge: ClassVar[str | None] = None
    mechanism: ClassVar[str] = "none"
    mechanism_detail: ClassVar[str] = (
        "Worker agent executing standard conversational turns without role overrides."
    )



@register_role
class SupportRole(WorkerRole):
    """Support seat (REQ-7). Lifecycle-capable metadata; hooks are no-ops.

    **Retired** — absorbed by :class:`PrimaryRole`, which took over the
    day-to-day routing *and* this role's create / inbox / lifecycle tooling.
    Still registered on purpose: an install that already assigned it must
    keep resolving its badge and its stored role rather than being silently
    re-labelled. It is listed in
    :data:`~swarm.core.roles.registry.RETIRED_ROLE_IDS`, which is what stops
    the pickers offering it for a new assignment.
    """

    id: ClassVar[str] = "support"
    aliases: ClassVar[tuple[str, ...]] = ("support", "helper")
    label: ClassVar[str] = "Support"
    badge: ClassVar[str | None] = "Support"
    mechanism: ClassVar[str] = "implement"
    mechanism_detail: ClassVar[str] = (
        "Socratic support and agent lifecycle manager (REQ-7, REQ-154)."
    )


@register_role
class GateRole(VerifierRole):
    """Tool-call classifier intercepting execution requests before execution (Belay).

    Delegates to ``tool_gate.wrap_tools_with_gate`` (fail-open when unwired)
    and ``tool_gate.attach_gate_as_tool``. The veto path lives inside the
    wrappers at call time, matching today's behavior.
    """

    id: ClassVar[str] = "gate"
    aliases: ClassVar[tuple[str, ...]] = (
        "gate",
        "belay",
        "belayer",
        "tool_gate",
        "tool-gate",
        "toolgate",
    )
    label: ClassVar[str] = "Belay"
    badge: ClassVar[str | None] = "Belay"
    mechanism: ClassVar[str] = "intercept"
    mechanism_detail: ClassVar[str] = (
        "Tool-call classifier intercepting execution requests before execution."
    )

    def execute_verification(
        self, ctx: RoleContext, result: Any = None, payload: dict[str, Any] | None = None
    ) -> Verdict:
        """Fail-closed by default: unwired gate cannot approve calls.

        With a wired classifier (``params['classify_fn']`` / ``params['gate']``)
        a *dry* verdict can be derived from the pending calls; execution-time
        interception stays in :meth:`wrap_tool_calls`.
        """
        gate = ctx.params.get("gate")
        classify_fn = ctx.params.get("classify_fn")
        if gate is None and classify_fn is None:
            return Verdict(
                approved=False,
                failed=True,
                reason="gate verifier unwired — tool calls require manual approval",
            )
        calls = (payload or {}).get("calls") or []
        if not calls:
            return Verdict(approved=True, reason="no pending tool calls to classify")
        return Verdict(
            approved=False,
            failed=True,
            reason=f"{len(calls)} tool call(s) held for gate interception",
        )

    def wrap_tool_calls(
        self, ctx: RoleContext, calls: Sequence[Any]
    ) -> Sequence[Any] | RoleOutcome:
        from swarm.core.tool_gate import wrap_tools_with_gate

        gate = ctx.params.get("gate")
        classify_fn = ctx.params.get("classify_fn")
        if gate is None and classify_fn is None:
            return calls  # default-open: unwired → unchanged
        return wrap_tools_with_gate(
            list(calls),
            gate=gate,
            classify_fn=classify_fn,
            invoke_fn=ctx.params.get("invoke_fn"),
            elicit_fn=ctx.params.get("elicit_fn"),
            trace=ctx.trace or None,
        )

    def attach_as_tool(self, coordinator: Any, gate: Any) -> Any:  # noqa: ARG002 (phase-2 seam)
        """Phase-2 seam for ``attach_gate_as_tool`` (behavior-preserving)."""
        from swarm.core.tool_gate import attach_gate_as_tool

        return attach_gate_as_tool(coordinator, gate)


BelayRole = GateRole


@register_role
class SkepticRole(VerifierRole):
    """Post-run reviewer issuing bounded retry directives.

    ``run_bounded`` delegates to ``skeptic.run_with_skeptic`` (bounded
    retries, default 2). ``on_turn_end`` maps a ``SkepticRunResult`` to a
    ``RoleOutcome.retry_directive`` — the seam Phase 2 wires into the
    consumer turn loop.
    """

    id: ClassVar[str] = "skeptic"
    aliases: ClassVar[tuple[str, ...]] = ("skeptic", "reviewer")
    label: ClassVar[str] = "Skeptic"
    badge: ClassVar[str | None] = "Skeptic"
    mechanism: ClassVar[str] = "parse"
    mechanism_detail: ClassVar[str] = (
        "Post-run output validator performing bounded retries on failures."
    )

    def execute_verification(
        self, ctx: RoleContext, result: Any = None, payload: dict[str, Any] | None = None
    ) -> Verdict:
        """Map a ``SkepticRunResult``-shaped object onto the shared Verdict."""
        if result is None:
            return Verdict(approved=False, failed=True, reason="no result to verify (fail closed)")
        accomplished = getattr(result, "accomplished", None)
        findings = getattr(result, "findings", None) or []
        if accomplished is False:
            reason = str(findings[-1]) if findings else "skeptic rejected the turn"
            return Verdict(approved=False, failed=True, reason=reason)
        if accomplished is None:
            return Verdict(
                approved=False,
                failed=True,
                reason="verifier result undetermined (fail closed)",
            )
        return Verdict(approved=True, reason="skeptic accepted the turn")

    async def run_bounded(self, **kwargs: Any) -> Any:
        from swarm.core.skeptic import run_with_skeptic

        return await run_with_skeptic(**kwargs)

    def on_turn_end(self, ctx: RoleContext, result: Any) -> RoleOutcome:  # noqa: ARG002 (seam: ctx unused in phase 1)
        findings = getattr(result, "findings", None)
        accomplished = getattr(result, "accomplished", None)
        if accomplished is False and findings:
            return RoleOutcome(retry_directive=str(findings[-1]))
        return RoleOutcome()


@register_role
class AdvisorRole(AdvisoryRole):
    """One concise follow-up advice note after a completed turn.

    Phase 1 carries the resolution seam (``resolve_advisor`` →
    ``team_rosters.advisor_blueprint_for_agent``); the consumer still owns
    emission until the Phase-2 migration onto this hook. ``as_tool``/research
    backends (web / RAG / local store) land in Phase 4 (ambition d).
    """

    id: ClassVar[str] = "advisor"
    aliases: ClassVar[tuple[str, ...]] = ("advisor", "adviser", "mentor")
    label: ClassVar[str] = "Advisor"
    badge: ClassVar[str | None] = "Advisor"
    mechanism: ClassVar[str] = "parse"
    mechanism_detail: ClassVar[str] = (
        "Reviews a completed turn and posts one concise follow-up advice note (#181)."
    )

    def resolve_advisor(self, team_id: Any, agent_id: Any) -> str | None:
        from swarm.core.team_rosters import advisor_blueprint_for_agent

        return advisor_blueprint_for_agent(team_id, agent_id)


@register_role
class ChiefOfStaffRole(SupervisorRole):
    """Orchestrator seat with cross-team scope (REQ-28).

    **Retired** — absorbed by :class:`PrimaryRole`. Both were the same
    day-to-day routing job split in two; the hooks below stay because a seat
    that already carries this role still wires its topology tools, and
    unregistering the role would silently re-label it. It is listed in
    :data:`~swarm.core.roles.registry.RETIRED_ROLE_IDS`, which is what stops
    the pickers offering it for a new assignment.

    Lifecycle permission helpers stay in ``agent_roles`` (they cover Support
    too). Section / talk-ACL tools attach here so CoS is the tool-attach
    surface, not blueprint ad-hoc wiring.
    """

    id: ClassVar[str] = "chief_of_staff"
    aliases: ClassVar[tuple[str, ...]] = (
        "chief_of_staff",
        "chief-of-staff",
        "chiefofstaff",
        "cos",
        "chief",
    )
    label: ClassVar[str] = "CoS"
    badge: ClassVar[str | None] = "CoS"
    allowed_everywhere: ClassVar[bool] = True
    mechanism: ClassVar[str] = "intercept"
    mechanism_detail: ClassVar[str] = (
        "Orchestrator seat with cross-team communication and mailbox-wide scope (REQ-28)."
    )

    def attach_as_tool(self, coordinator: Any, topology: Any = None) -> list[str]:
        """Attach persistent section/topology tools to the CoS seat."""
        from swarm.core.cos_topology import install_topology_on_blueprint

        if coordinator is None or topology is None:
            return []
        return install_topology_on_blueprint(coordinator, topology)

    def as_tool(self, ctx: RoleContext) -> Any | None:
        from swarm.core.cos_topology import TopologyContext, attach_to_agent

        target = ctx.agent or ctx.coordinator
        topology = ctx.params.get("topology")
        if target is None or not isinstance(topology, TopologyContext):
            return None
        attached = attach_to_agent(target, topology)
        return attached or None


@register_role
class EngineerRole(WorkerRole):
    """Implementer seat (software dev / Chatty). Metadata only."""

    id: ClassVar[str] = "engineer"
    aliases: ClassVar[tuple[str, ...]] = ("engineer", "eng")
    label: ClassVar[str] = "Engineer"
    badge: ClassVar[str | None] = "Engineer"
    mechanism: ClassVar[str] = "implement"
    mechanism_detail: ClassVar[str] = (
        "Implementer seat for software development, test authoring, and file editing."
    )


@register_role
class SuggestionsRole(AdvisoryRole):
    """Quick-select follow-up prompt chips after a turn (REQ-85).

    ``as_tool`` resolves the wired suggestions specialist and delegates to
    ``suggestions.attach_suggestions_as_tool`` (fail-soft: no coordinator /
    no specialist → no tool).
    """

    id: ClassVar[str] = "suggestions"
    aliases: ClassVar[tuple[str, ...]] = ("suggestions", "suggestion", "suggest")
    label: ClassVar[str] = "Suggest"
    badge: ClassVar[str | None] = "Suggest"
    mechanism: ClassVar[str] = "parse"
    mechanism_detail: ClassVar[str] = (
        "Generates quick-select follow-up prompt chips after model turns (REQ-85)."
    )

    def specialist_for(self, ctx: RoleContext) -> Any | None:
        from swarm.core.agent_roles import ROLE_SUGGESTIONS, find_role_agent

        agents = ctx.params.get("agents") or getattr(ctx.coordinator, "_agents", None)
        if not agents:
            return None
        return find_role_agent(agents, ROLE_SUGGESTIONS)

    def as_tool(self, ctx: RoleContext) -> Any | None:
        from swarm.core.suggestions import attach_suggestions_as_tool

        specialist = self.specialist_for(ctx)
        if ctx.coordinator is None or specialist is None:
            return None
        attach_suggestions_as_tool(ctx.coordinator, specialist)
        return specialist


# --- #1743: the two boolean filter seats -----------------------------------
#
# Both are ``VerifierRole``s because both answer one yes/no-ish question, and
# both resolve through ``swarm.core.filter_dispatch``, which addresses them the
# way ``gate_dispatch`` addresses ``gate``: one seat in the caller's own rig,
# spelled ``filter_in@<rig>``. The registry is the only place a role is
# declared — aliases, badge label, css class, mechanism and the ``/v1/roles/``
# descriptor all derive from it — so neither role needed a table edit.
#
# ``execute_verification`` returns the *absent* answer rather than an opinion.
# The question these seats answer is a **boolean** about someone else's text (a
# prompt, a reply), so a free-form ``Verdict`` whose reason is prose would be the
# wrong shape: the caller in ``filter_verdict`` validates a strict
# ``{"allow": bool}`` and treats anything else as no answer at all. What belongs
# here is the unwired case, and it is deliberately the same shape ``gate``
# already returns — no filter seat bound means nothing was ever asked to judge
# anything.


@register_role
class FilterInRole(VerifierRole):
    """Pre-prompt boolean gate for the seat's own rig (``filter_in@rig``).

    Given the user's prompt and the rig policy, answers **allow** (send it to
    the main model) or **block** (never reach the model). Default backend is the
    System1 categorizer service; a structured-bool chat-model profile is the
    configured fallback, never a silent one. See ``swarm.core.filter_verdict``
    for the schema and ``swarm.core.filter_dispatch`` for the ``role@rig``
    resolution.
    """

    id: ClassVar[str] = "filter_in"
    # The hyphen spellings are published even though normalisation folds
    # ``-`` -> ``_`` before lookup, so a client that does not normalise still
    # resolves the address the way the issue spells it. A hyphenated *canonical*
    # id is unreachable under that same normalisation, which is why the
    # canonical id here is the underscored one.
    aliases: ClassVar[tuple[str, ...]] = (
        "filter_in",
        "filter-in",
        "filterin",
        "prompt_filter",
        "prompt-filter",
    )
    label: ClassVar[str] = "Filter in"
    badge: ClassVar[str | None] = "Filter in"
    mechanism: ClassVar[str] = "intercept"
    mechanism_detail: ClassVar[str] = (
        "Boolean pre-prompt gate for the seat's rig: allows or blocks the "
        "user's prompt before the main model runs (#1743)."
    )

    def execute_verification(
        self, ctx: RoleContext, result: Any = None, payload: dict[str, Any] | None = None
    ) -> Verdict:
        allow = (payload or {}).get("allow")
        if isinstance(allow, bool):
            return Verdict(approved=allow, reason="filter-in allow/block")
        return Verdict(
            approved=False,
            failed=True,
            reason="filter-in unwired — no filter seat is bound for this rig",
        )


@register_role
class FilterOutRole(VerifierRole):
    """Post-response boolean policy gate for the rig (``filter_out@rig``).

    Given the assistant's reply and the rig policy, answers **allow** (the reply
    is shown and stored) or **block** (it is replaced by a refusal and never
    reaches the transcript or the database). A streaming turn has already
    emitted partials by the time this runs: it redacts before persistence and
    cannot retract what it already streamed, which is the documented limit rather
    than a defect in the gate.
    """

    id: ClassVar[str] = "filter_out"
    aliases: ClassVar[tuple[str, ...]] = (
        "filter_out",
        "filter-out",
        "filterout",
        "output_filter",
        "output-filter",
    )
    label: ClassVar[str] = "Filter out"
    badge: ClassVar[str | None] = "Filter out"
    mechanism: ClassVar[str] = "intercept"
    mechanism_detail: ClassVar[str] = (
        "Boolean post-response policy gate for the seat's rig: allows or blocks "
        "the assistant's reply before it is shown or stored (#1743)."
    )

    def execute_verification(
        self, ctx: RoleContext, result: Any = None, payload: dict[str, Any] | None = None
    ) -> Verdict:
        allow = (payload or {}).get("allow")
        if isinstance(allow, bool):
            return Verdict(approved=allow, reason="filter-out allow/block")
        return Verdict(
            approved=False,
            failed=True,
            reason="filter-out unwired — no filter seat is bound for this rig",
        )
