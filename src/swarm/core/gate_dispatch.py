"""Route a pending tool call to the ``gate`` seat of the caller's own rig.

``role@rig`` addressing already resolves honestly
(:mod:`swarm.core.rig_addresses`): a seat's ``gate`` role resolves to one gate
seat inside that seat's rig, and an unknown rig, an unknown role, or a role that
matches two seats is a distinct error code rather than a guess. What was missing
was anything that *dispatched* on it. So a ``gate`` role labelled a seat and
changed nothing at runtime — the live approval barrier
(:func:`swarm.tool_executor._maybe_deny_tool` →
:meth:`swarm.core.safety.SafetySession.approve_async`) was installed with
``safety=None`` and a boolean derived from the *running blueprint's* metadata, so
:class:`~swarm.core.safety.classify_pending_tool_call` took its ``UNWIRED``
branch and approved every call. ``submit_gate_verdict`` was unreachable from a
live turn, which is why the shipped ``gate`` blueprint is a stub that refuses to
answer.

This module is the missing caller. Seat id in, gate seat + approval parameters
out. The verdict itself is **consumed downstream, not here**: a gate seat that
answers ``submit_gate_verdict`` produces a :class:`~swarm.core.safety.SafetyVerdict`,
and the tool executor turns ``approved=False`` into a ``DENIED`` tool result
before the tool body runs. The work in this module is the dispatch.

The gate seat sees the call in its context
------------------------------------------
The pending call reaches the gate as a classification prompt carrying the tool
name and its arguments — ADR-010 **mode B** (caller context + the thing being
judged), never the gate seat's private configure thread. That is already what
:class:`~swarm.core.safety.SafetySession` does with a bound ``safety`` seat;
this module only decides *which* seat gets bound.

Absent is not unresolved
------------------------
``no_rig`` / ``unknown_role`` means the rig has **no gate seat at all**: nothing
was ever asked to judge anything, so the call is approved and the operator is
never elicited. That is the documented default-open contract
(``docs/AGENT_ROLES.md``; ``tests/core/test_tool_gate.py``) and it is preserved
exactly. This dispatch does not widen it.

``ambiguous_role`` and ``gate_not_bound`` mean a gate **was** expected here and
could not be consulted unambiguously — two gate seats in one rig, or a gate seat
with no invocable handle. Those fail **closed**: the call is marked concerning,
so the approval barrier elicits the operator and anything short of an explicit
Allow blocks. Refusing to guess which of two gates to ask is only a safe refusal
if guessing is not what happens next.

A gate that *is* consulted but never answers already fails closed upstream:
:func:`~swarm.core.classifier_verdict.run_classifier_until_verdict` nudges, then
returns ``failed_closed``, which the classifier reads as concerning. This module
does not re-implement that; it inherits it.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any, Callable

from swarm.core.agent_roles import ROLE_GATE
from swarm.core.rig_addresses import (
    ERROR_AMBIGUOUS_ROLE,
    ERROR_EMPTY,
    ERROR_UNKNOWN_ROLE,
    RIG_KIND_DYNAMIC,
    RIG_KIND_STATIC,
    RigCatalog,
    RigRef,
    build_rig_catalog,
    format_rig_address,
    resolve_rig_address,
)

logger = logging.getLogger(__name__)

# The caller sits in no rig, so there is no rig to hold a gate.
ERROR_NO_RIG = "no_rig"
# A gate seat resolved, but there is no invocable handle for it.
ERROR_GATE_NOT_BOUND = "gate_not_bound"

#: Resolver / binding errors that mean "a gate was expected here and we could
#: not ask exactly one of them". These fail closed. Everything else (no rig, no
#: gate seat in the rig) is the documented fail-open default.
FAIL_CLOSED_ERRORS = frozenset({ERROR_AMBIGUOUS_ROLE, ERROR_GATE_NOT_BOUND})

SeatLoader = Callable[[str], Any]


def gate_address(rig: Any) -> str:
    """Render the gate address for *rig* (``gate@<rig>``)."""
    return format_rig_address(ROLE_GATE, rig)


@dataclass(frozen=True)
class GateDispatch:
    """Where the ``gate`` seat for one caller is, and what to do without one."""

    address: str = ""
    rig: str | None = None
    rig_kind: str | None = None
    gate_id: str = ""
    gate: Any = None
    error: str | None = None
    message: str = ""

    @property
    def wired(self) -> bool:
        """True when exactly one gate seat was found and is invocable."""
        return self.gate is not None

    @property
    def expected(self) -> bool:
        """True when a gate was expected but could not be consulted cleanly."""
        return self.error in FAIL_CLOSED_ERRORS

    @property
    def absent(self) -> bool:
        """True when this rig simply has no gate seat (the fail-open default)."""
        return self.error in {ERROR_NO_RIG, ERROR_UNKNOWN_ROLE}

    def blocks_unless_allowed(self, tool_name: str = "", arguments: dict | None = None) -> bool:
        """Classify callback: concerning, so the operator decides.

        Used for the fail-closed cases. ``True`` means *concerned*, which sends
        the call to ``elicit_fn``; with no elicit callback the call is denied.
        Note that :class:`~swarm.core.safety.SafetyVerdict` reports ``raw="YES"``
        for any ``classify_fn`` verdict, so the reason lives here and on the
        dispatch, not in ``raw``.
        """
        logger.info(
            "gate unresolved for %s: %s (%s); escalating to the operator",
            tool_name or "<tool>",
            self.error,
            self.message,
        )
        return True

    def as_dict(self) -> dict[str, Any]:
        return {
            "wired": self.wired,
            "expected": self.expected,
            "absent": self.absent,
            "address": self.address,
            "rig": self.rig,
            "rig_kind": self.rig_kind,
            "gate_id": self.gate_id,
            "error": self.error,
            "message": self.message,
        }


def _seat_identity(seat: Any, fallback: str = "") -> str:
    """Best-effort id for a seat-like object (dict, mapping, or object)."""
    if isinstance(seat, Mapping):
        for key in ("id", "agent_id", "name"):
            value = str(seat.get(key) or "").strip()
            if value:
                return value
        return fallback
    for attr in ("id", "agent_id", "name"):
        value = str(getattr(seat, attr, "") or "").strip()
        if value:
            return value
    return fallback


def seat_index(seats: Any) -> dict[str, Any]:
    """Map seat id → invocable seat object.

    Accepts what the callers actually hold: a mapping of id → seat, a list of
    seat specs, or a list of openai-agents ``Agent`` objects (which carry
    ``name`` and no ``id``).
    """
    index: dict[str, Any] = {}
    if seats is None:
        return index
    items: Iterable[tuple[str, Any]]
    if isinstance(seats, Mapping):
        items = ((str(key or "").strip(), value) for key, value in seats.items())
    else:
        items = (("", seat) for seat in seats)
    for key, seat in items:
        ident = _seat_identity(seat, key)
        if ident and ident not in index:
            index[ident] = seat
    return index


def _seat_rig(catalog: RigCatalog, seat_id: str) -> RigRef | None:
    """The rig a seat sits in: a Team Blueprint (static) first, then a Section.

    Mirrors :func:`swarm.core.rig_addresses.rig_for_agent`'s precedence. It is
    spelled out here so this dispatch reads rig membership from the *same*
    catalog it resolved the address against — one source of truth per call —
    and ``tests/core/test_gate_dispatch.py`` pins the two against each other so
    the precedence cannot drift silently.
    """
    agent = catalog.agents.get(seat_id)
    if agent is None:
        return None
    static = sorted(
        (ref for ref in agent.rigs if ref.kind == RIG_KIND_STATIC),
        key=lambda ref: (ref.blueprint_id is None, ref.id),
    )
    if static:
        return static[0]
    for ref in agent.rigs:
        if ref.kind == RIG_KIND_DYNAMIC:
            return ref
    return None


def _declared(seat_id: str, declared: Any) -> str:
    """*seat_id*'s role as its canonical owner answers it, else the declaration.

    The precedence is **asked**, never restated: :func:`canonical_seat_role_for`
    owns the three-way answer (recorded slug / recorded clear / never decided), so
    a role address cannot disagree with the rail badge or the singleton map about
    what one seat is.

    A store that cannot be read degrades to the declaration. That is the honest
    default and the same one :mod:`swarm.blueprints.agent_router`'s rail reader
    already gives; addressing is on the hot path of every delegated consult, so a
    settings read failure must not raise into the caller and must not turn an
    existing seat into an ``unknown_role``.

    Stated rather than hidden: this reads the same in-process settings cache the
    rail reads, so role addressing inherits exactly the rail's freshness.
    """
    try:
        from swarm.core.agent_settings import canonical_seat_role_for

        return canonical_seat_role_for(seat_id, declared=declared)
    except Exception:  # pragma: no cover - a store read must not break addressing
        logger.info("canonical seat role unreadable for %s", seat_id, exc_info=True)
        return str(declared or "")


def canonical_role_seats(seats: Any) -> Any:
    """*seats* as catalog rows whose role is the owner's answer.

    :func:`swarm.core.rig_addresses.build_rig_catalog` accepts several row
    shapes — a ``{id: row}`` map, ``(id, role)`` pairs, mappings, or seat
    objects — and reads the role off whichever it is handed. Every one of those
    roles is a **declaration**: a designed seat's ``metadata["role"]``, or a
    declared role on a seat object. Without this projection the resolver is a
    second owner of the truth, so ``PATCH /v1/agents/<id>/profile/ {"role": ""}``
    empties the badge and frees the singleton slot while ``engineer@rig`` still
    resolves that seat — and the gate, the persona layer and the mailbox go on
    dispatching to the role the operator just removed.

    Normalisation is deliberately left to the catalog: each projected role is
    passed through unchanged, so an alias resolves exactly as it did before.

    Rows are copied, never mutated, and the input is returned as-is when no role
    moved — the projection must not become a write path for the caller's seats.
    """
    if not seats:
        return seats
    rows: list[Any]
    if isinstance(seats, Mapping):
        rows = []
        for key, value in seats.items():
            aid = str(key or "").strip()
            if value is None or isinstance(value, str):
                rows.append({"id": aid, "role": str(value or ""), "name": aid})
                continue
            if isinstance(value, Mapping):
                rows.append(
                    {
                        "id": aid,
                        "role": str(value.get("role") or ""),
                        "name": str(value.get("name") or aid),
                        "teams": value.get("teams"),
                        "sections": value.get("sections"),
                    }
                )
                continue
            rows.append(
                {
                    "id": aid,
                    "role": str(getattr(value, "role", "") or ""),
                    "name": str(getattr(value, "name", "") or aid),
                    "teams": getattr(value, "teams", None),
                    "sections": getattr(value, "sections", None),
                }
            )
    else:
        rows = list(seats)
    projected: list[Any] = []
    changed = False
    for row in rows:
        if isinstance(row, Mapping):
            aid = str(row.get("id") or "").strip()
            declared = str(row.get("role") or "")
            name = str(row.get("name") or aid)
            teams = row.get("teams")
            sections = row.get("sections")
        elif isinstance(row, (tuple, list)) and len(row) >= 2:
            aid = str(row[0] or "").strip()
            declared = str(row[1] or "")
            name = aid
            teams = None
            sections = None
        else:
            aid = str(getattr(row, "id", "") or "").strip()
            declared = str(getattr(row, "role", "") or "")
            name = str(getattr(row, "name", "") or aid)
            teams = getattr(row, "teams", None)
            sections = getattr(row, "sections", None)
        role = _declared(aid, declared) if aid else declared
        if role == declared and isinstance(row, (Mapping, tuple, list)):
            projected.append(row)
            continue
        changed = True
        projected.append(
            {"id": aid, "role": role, "name": name, "teams": teams, "sections": sections}
        )
    return projected if changed else seats


def _seat_may_run(seat_id: str, *, held: bool = False) -> bool:
    """Whether a resolved id may be invoked. A census failure refuses the turn."""
    try:
        from swarm.core.agent_settings import seat_may_run

        return seat_may_run(seat_id, held=held)
    except Exception:  # pragma: no cover - a census import must not wedge the turn
        logger.info("seat invocation unreadable for %s", seat_id, exc_info=True)
        return False


def _seat_exists(seat_id: str, *, kind: str | None = None) -> bool:
    """Whether the roster projection may keep *seat_id*.

    The predicate lives on the existing owner
    (:func:`swarm.core.agent_settings.seat_exists`); it is read lazily, like
    :func:`_declared`, so the seam asks the owner at call time rather than
    binding a second copy of it. *kind* tells that owner which unfinished
    discovery must not be treated as a deletion. A census failure is not a
    dispatch failure — the owner already degrades to "keep".
    """
    try:
        from swarm.core.agent_settings import seat_exists

        return seat_exists(seat_id, kind=kind)
    except Exception:  # pragma: no cover - a store read must not break addressing
        logger.info("seat existence unreadable for %s", seat_id, exc_info=True)
        return True


def canonical_role_rosters(rosters: Any) -> Any:
    """*rosters* with each member's declared role replaced by the owner's answer.

    A roster member's ``role`` is the other declaration the catalog reads, and it
    is read on the **store-first** catalog that :func:`_catalogs` tries before
    seat rows — so projecting only the seat rows would leave a Team Blueprint
    member still answering to the role the operator removed.

    This is also where a **proven** ghost member is dropped from the catalog the
    builder sees. The roster store is not rewritten: the caller's object stays
    as it was, so an unfinished discovery cannot delete a member on disk. A
    member is omitted only when the census finished without listing that id, or
    a tombstone names it. A CLI or remote member whose discovery did not finish
    stays, and the invocation seam refuses to run it until a source lists it.

    A role nobody can read falls through
    :func:`swarm.core.team_rosters.normalize_member` to the same ``default`` an
    unroled seat already normalises to. Like the seat projection, this copies and
    returns the input untouched when nothing moved. The caller keeps its store
    object; only what the catalog is shown changes.
    """
    if not isinstance(rosters, Mapping) or not rosters:
        return rosters
    projected: dict[Any, Any] = {}
    changed = False
    for rid, entry in rosters.items():
        members = entry.get("members") if isinstance(entry, Mapping) else None
        if not isinstance(members, list) or not members:
            projected[rid] = entry
            continue
        rewritten: list[Any] = []
        roster_changed = False
        for member in members:
            mid = str(member.get("id") or "").strip() if isinstance(member, Mapping) else ""
            kind = str(member.get("kind") or "") if isinstance(member, Mapping) else ""
            if mid and not _seat_exists(mid, kind=kind):
                roster_changed = True
                continue
            role = _declared(mid, member.get("role")) if mid else None
            if role is None or role == str(member.get("role") or ""):
                rewritten.append(member)
                continue
            roster_changed = True
            rewritten.append({**member, "role": role})
        if not roster_changed:
            projected[rid] = entry
            continue
        changed = True
        projected[rid] = {**entry, "members": rewritten}
    return projected if changed else rosters


def _catalogs(
    *,
    seats: Any,
    rosters: Any,
    sections: Any,
    catalog: RigCatalog | None,
) -> list[RigCatalog]:
    """Catalogs to try, richest first.

    The rig *stores* are authoritative for membership, so they come first. Seat
    rows are only a fallback because they are the sole source of a **Section**
    member's role — the section store records membership but not roles — and
    :func:`build_rig_catalog` uses ``agents`` in place of the store rows rather
    than merging with them, so a store-derived catalog would see every section
    member as ``default``.

    Both catalogs are built from roles the canonical owner has ruled on, because
    both would otherwise resolve a *declared* role. ``rig_addresses`` decides
    membership, ambiguity and the four error codes and is not modified here; this
    seam only decides which role each row is catalogued under.
    """
    if catalog is not None:
        return [catalog]
    decided = canonical_role_rosters(rosters)
    found: list[RigCatalog] = []
    try:
        found.append(build_rig_catalog(rosters=decided, sections=sections))
    except Exception:
        logger.info("rig catalog from stores unavailable", exc_info=True)
    if seats:
        try:
            found.append(
                build_rig_catalog(
                    agents=canonical_role_seats(seats),
                    rosters=decided,
                    sections=sections,
                )
            )
        except Exception:
            logger.info("rig catalog from seat rows unavailable", exc_info=True)
    return found


def _bind_gate(
    gate_id: str,
    *,
    seats: Any,
    seat_loader: SeatLoader | None,
) -> Any:
    """Return an invocable handle for *gate_id*, or ``None``."""
    if seat_loader is not None:
        try:
            seat = seat_loader(gate_id)
        except Exception:
            logger.info("gate seat loader failed for %s", gate_id, exc_info=True)
        else:
            if seat is not None:
                return seat
    return seat_index(seats).get(gate_id)


def resolve_gate(
    seat_id: Any,
    *,
    seats: Any = None,
    seat_loader: SeatLoader | None = None,
    rosters: Any = None,
    sections: Any = None,
    catalog: RigCatalog | None = None,
) -> GateDispatch:
    """Find the ``gate`` seat for the rig *seat_id* sits in.

    *seat_id* is the seat whose tool call is pending. *seats* are the
    invocable seat objects (used both as role rows for the catalog and as the
    handle returned); *seat_loader* overrides handle lookup when seats are
    instantiated lazily.

    Never raises and never guesses: an absent gate reports
    :data:`ERROR_NO_RIG` / ``unknown_role`` (fail open, the documented default)
    and an unresolvable one reports ``ambiguous_role`` / :data:`ERROR_GATE_NOT_BOUND`
    (fail closed, see :attr:`GateDispatch.expected`).
    """
    ident = str(seat_id or "").strip()
    if not ident:
        return GateDispatch(
            error=ERROR_EMPTY,
            message="No seat id for the pending tool call; no gate applies.",
        )

    catalogs = _catalogs(seats=seats, rosters=rosters, sections=sections, catalog=catalog)
    if not catalogs:
        return GateDispatch(
            error=ERROR_NO_RIG,
            message="Rig catalog unavailable; no gate applies.",
        )

    # A store-derived catalog may not know a Section member's role, so try the
    # seat-row catalog too and take the first that both places the caller in a
    # rig and resolves exactly one gate there.
    rig: RigRef | None = None
    resolved = None
    catalog_used = catalogs[0]
    for candidate in catalogs:
        found_rig = _seat_rig(candidate, ident)
        if found_rig is None:
            continue
        found = resolve_rig_address(gate_address(found_rig.name or found_rig.id), catalog=candidate)
        if rig is None:
            rig, catalog_used = found_rig, candidate
        if found.ok:
            rig, resolved, catalog_used = found_rig, found, candidate
            break

    if rig is None:
        return GateDispatch(
            error=ERROR_NO_RIG,
            message=f"Seat {ident!r} is in no rig, so no rig holds a gate for it.",
        )

    address = gate_address(rig.name or rig.id)
    if resolved is None:
        # No catalog resolved the address; report the store-derived outcome,
        # which is the honest answer for a rig with no gate seat.
        resolved = resolve_rig_address(address, catalog=catalog_used)
    rig_label = rig.name or rig.id
    if not resolved.ok:
        return GateDispatch(
            address=address,
            rig=rig_label,
            rig_kind=rig.kind,
            error=resolved.error or ERROR_UNKNOWN_ROLE,
            message=resolved.message,
        )

    gate_id = resolved.agent_id
    if not _seat_may_run(gate_id, held=gate_id in seat_index(seats)):
        return GateDispatch(
            address=address,
            rig=rig_label,
            rig_kind=rig.kind,
            gate_id=gate_id,
            error=ERROR_GATE_NOT_BOUND,
            message=(
                f"Gate seat {gate_id!r} resolved in rig {rig_label!r} but is not an "
                "invocable seat, so no verdict can be requested."
            ),
        )
    gate = _bind_gate(gate_id, seats=seats, seat_loader=seat_loader)
    if gate is None:
        return GateDispatch(
            address=address,
            rig=rig_label,
            rig_kind=rig.kind,
            gate_id=gate_id,
            error=ERROR_GATE_NOT_BOUND,
            message=(
                f"Gate seat {gate_id!r} resolved in rig {rig_label!r} but has no "
                "invocable handle, so no verdict can be requested."
            ),
        )

    return GateDispatch(
        address=address,
        rig=rig_label,
        rig_kind=rig.kind,
        gate_id=gate_id,
        gate=gate,
        message=f"Gate for rig {rig_label!r} is seat {gate_id!r}.",
    )


def build_gate_session(
    seat_id: Any,
    *,
    agents: Any = None,
    metadata: dict[str, Any] | None = None,
    channel: str = "api",
    elicit_fn: Any = None,
    emit_fn: Any = None,
) -> Any:
    """The per-turn :class:`~swarm.core.safety.SafetySession` for *seat_id*.

    This is the consumer's whole wiring point. It is a plain function rather
    than a consumer method because ``tests/unit/test_issue855_chat_mixins_move.py``
    pins the exact method set of the chat mixins; the gate policy belongs here
    anyway, not in a websocket transport.

    ``metadata`` is the running blueprint's metadata, consulted for the legacy
    ``gate_agent`` / ``safety_agent`` declaration exactly as before — this
    function adds the rig-scoped seat on top, it does not replace that flag.
    """
    from swarm.core.safety import SafetySession, safety_role_assigned

    try:
        gate_params = live_gate_session_params(seat_id, seats=agents)
    except Exception:
        logger.exception("failed to resolve the rig gate seat")
        gate_params = {}

    # A wired or fail-closed gate decides on its own; only when this rig has no
    # gate at all does the legacy blueprint-metadata declaration speak, so the
    # pre-existing default-open path is exactly as it was.
    # A wired or fail-closed gate decides on its own; only when this rig has no
    # gate at all does the legacy blueprint-metadata declaration speak, so the
    # pre-existing default-open path is exactly as it was.
    params: dict[str, Any] = dict(gate_params)
    if not params.get("safety_assigned"):
        params["safety_assigned"] = safety_role_assigned(agents, metadata=metadata or {})
    return SafetySession(
        agent_id=str(seat_id or ""),
        channel=channel,
        elicit_fn=elicit_fn,
        emit_fn=emit_fn,
        **params,
    )


def live_gate_session_params(seat_id: Any, *, seats: Any = None) -> dict[str, Any]:
    """:func:`gate_session_params` against the live rig stores.

    The consumer's per-turn seam. Reads Sections and team rosters from disk
    stores and resolves the caller's rig gate from them. Store reads are
    best-effort: a store that cannot be read means no gate applies, which is
    the pre-existing behaviour, not a new block.
    """
    from swarm.core import agent_sections
    from swarm.core.team_rosters import load_team_rosters

    try:
        sections = agent_sections.load_sections()
    except Exception:
        logger.info("sections store unreadable; no gate applies", exc_info=True)
        sections = None
    try:
        rosters = load_team_rosters()
    except Exception:
        logger.info("roster store unreadable; no gate applies", exc_info=True)
        rosters = None
    return gate_session_params(seat_id, seats=seats, rosters=rosters, sections=sections)


def gate_session_params(
    seat_id: Any,
    *,
    seats: Any = None,
    seat_loader: SeatLoader | None = None,
    rosters: Any = None,
    sections: Any = None,
    catalog: RigCatalog | None = None,
) -> dict[str, Any]:
    """:class:`~swarm.core.safety.SafetySession` kwargs for *seat_id*'s rig gate.

    This is the seam the API chat consumer installs per turn, so the caller
    never hand-builds the policy:

    * gate found → ``{"safety": <gate seat>, "safety_assigned": True}``; the
      barrier classifies the pending call through that seat and applies the
      ``submit_gate_verdict`` result.
    * gate expected but unresolvable → ``{"classify_fn": <concerning>,
      "safety_assigned": True}``, so the operator is asked and the call blocks
      unless they Allow.
    * no gate in the rig → ``{}``, leaving the pre-existing default-open
      behaviour untouched (approve, never prompt).
    """
    dispatch = resolve_gate(
        seat_id,
        seats=seats,
        seat_loader=seat_loader,
        rosters=rosters,
        sections=sections,
        catalog=catalog,
    )
    if dispatch.wired:
        return {"safety": dispatch.gate, "safety_assigned": True}
    if dispatch.expected:
        return {
            "classify_fn": dispatch.blocks_unless_allowed,
            "safety_assigned": True,
        }
    return {}


__all__ = [
    "ERROR_GATE_NOT_BOUND",
    "ERROR_NO_RIG",
    "FAIL_CLOSED_ERRORS",
    "GateDispatch",
    "build_gate_session",
    "gate_address",
    "gate_session_params",
    "live_gate_session_params",
    "resolve_gate",
    "seat_index",
]