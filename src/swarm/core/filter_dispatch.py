"""#1743 — route a turn to the ``filter_in`` / ``filter_out`` seat of its own rig.

``role@rig`` addressing already resolves honestly
(:mod:`swarm.core.rig_addresses`): a seat's role resolves to exactly one seat
inside that seat's rig, and an unknown rig, an unknown role, or a role matching
two seats is a distinct error code rather than a guess. :mod:`swarm.core.gate_dispatch`
is the existing caller for ``gate``. This module is the same caller for the two
filter seats, and it is a sibling rather than a fork: the catalog assembly, the
seat-index shape, the rig precedence and the handle lookup are the functions
``gate_dispatch`` already exposes, used as they are.

Absent is not unresolved
------------------------
``no_rig`` / ``unknown_role`` means the rig has **no filter seat at all**:
nothing was ever asked to judge anything, so the turn proceeds exactly as it did
before this module existed. That is the documented default and it is what keeps
an install with no filter seats — which is every install that has not configured
one — byte-for-byte unchanged.

``ambiguous_role`` and ``filter_not_bound`` mean a filter **was** expected here
and could not be consulted unambiguously. Those now match ``gate`` and fail
closed (A-124): the rig declared a filter seat, so passing the turn through would
report a filtered rig while nothing judged the text. The reversal is the single
constant :data:`swarm.core.filter_verdict.FAIL_CLOSED_WHEN_CONFIGURED` — an
unresolvable filter produces no verdict either way, so the resolver itself did
not change.

Asking the seat, and what it is asked
-------------------------------------
An explicit decision backend answers after the seat resolves unambiguously.
Without one, the seat is asked through the **existing classifier seam**
(:func:`swarm.core.classifier_verdict.run_classifier_until_verdict`). A filter
seat therefore works as a real agent turn or a configured service/LLM gate,
without a second invocation protocol or a fallback after failure. The text under
judgement is injected as a classification prompt carrying the rig's policy
(ADR-010 **mode B**: caller context plus the thing being judged), never the
filter seat's private configure thread.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable, Mapping
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from swarm.core.agent_roles import ROLE_FILTER_IN, ROLE_FILTER_OUT
from swarm.core.filter_verdict import (
    CODE_INVALID_CONFIG,
    CODE_NOT_CONSULTABLE,
    CODE_SEAT_UNANSWERED,
    FILTER_OUT_ROLE,
    FILTER_SIGNAL_OFF,
    STATUS_NO_ACTION,
    FilterConfigError,
    FilterVerdict,
    decide_filter,
    public_filter_config,
    resolve_filter_config,
    validate_allow,
)
from swarm.core.gate_dispatch import (
    _catalogs as _gate_catalogs,
)
from swarm.core.gate_dispatch import (
    _seat_rig as _gate_seat_rig,
)
from swarm.core.gate_dispatch import (
    seat_index,
)
from swarm.core.rig_addresses import (
    ERROR_AMBIGUOUS_ROLE,
    ERROR_EMPTY,
    ERROR_UNKNOWN_ROLE,
    RigCatalog,
    RigRef,
    format_rig_address,
    resolve_rig_address,
)

logger = logging.getLogger(__name__)

#: A filter seat resolved, but there is no invocable handle for it.
ERROR_FILTER_NOT_BOUND = "filter_not_bound"

#: Resolver errors that mean "a filter was expected here and we could not ask
#: exactly one of them". They resolve to no verdict; whether that withholds the
#: turn is :data:`swarm.core.filter_verdict.FAIL_CLOSED_WHEN_CONFIGURED`'s call
#: (A-124 — it withholds, because the rig declared the seat).
UNRESOLVED_ERRORS = frozenset({ERROR_AMBIGUOUS_ROLE, ERROR_FILTER_NOT_BOUND})

FILTER_ROLES: tuple[str, ...] = (ROLE_FILTER_IN, ROLE_FILTER_OUT)

SeatLoader = Callable[[str], Any]


def filter_address(role: str, rig: Any) -> str:
    """Render the filter address for *rig* (``filter_in@<rig>``)."""
    return format_rig_address(role, rig)


@dataclass(frozen=True)
class FilterDispatch:
    """Where one filter seat is, and what to do without one."""

    role: str
    address: str = ""
    rig: str | None = None
    rig_kind: str | None = None
    filter_id: str = ""
    seat: Any = None
    error: str | None = None
    message: str = ""

    @property
    def wired(self) -> bool:
        """True when exactly one filter seat was found and is invocable."""
        return self.seat is not None

    @property
    def expected(self) -> bool:
        """True when a filter was expected but could not be consulted cleanly."""
        return self.error in UNRESOLVED_ERRORS

    @property
    def absent(self) -> bool:
        """True when this rig simply has no such filter seat."""
        return self.error in {ERROR_EMPTY, "no_rig", ERROR_UNKNOWN_ROLE}

    def as_dict(self) -> dict[str, Any]:
        return {
            "role": self.role,
            "wired": self.wired,
            "expected": self.expected,
            "absent": self.absent,
            "address": self.address,
            "rig": self.rig,
            "rig_kind": self.rig_kind,
            "filter_id": self.filter_id,
            "error": self.error,
            "message": self.message,
        }


def _filter_may_run(seat_id: str, *, held: bool = False) -> bool:
    """Unproven and tombstoned seats do not run. A census failure refuses the turn."""
    try:
        from swarm.core.agent_settings import seat_may_run

        return seat_may_run(seat_id, held=held)
    except Exception:  # pragma: no cover
        logger.info("filter seat invocation unreadable for %s", seat_id, exc_info=True)
        return False


def resolve_filter(
    role: str,
    seat_id: Any,
    *,
    seats: Any = None,
    seat_loader: SeatLoader | None = None,
    rosters: Any = None,
    sections: Any = None,
    catalog: RigCatalog | None = None,
) -> FilterDispatch:
    """Find the ``role`` seat for the rig *seat_id* sits in.

    Never raises and never guesses: an absent filter reports ``no_rig`` /
    ``unknown_role`` (no filter applies, the pre-existing behaviour) and an
    unresolvable one reports ``ambiguous_role`` / :data:`ERROR_FILTER_NOT_BOUND`.
    """
    if role not in FILTER_ROLES:
        return FilterDispatch(
            role=role,
            error=ERROR_EMPTY,
            message=f"Not a filter role: {role!r}.",
        )
    ident = str(seat_id or "").strip()
    if not ident:
        return FilterDispatch(
            role=role,
            error=ERROR_EMPTY,
            message="No seat id for this turn; no filter applies.",
        )

    catalogs = _gate_catalogs(seats=seats, rosters=rosters, sections=sections, catalog=catalog)
    if not catalogs:
        return FilterDispatch(
            role=role, error="no_rig", message="Rig catalog unavailable; no filter applies."
        )

    # Same two-catalog pass as gate_dispatch: a store-derived catalog may not
    # know a Section member's role, so the seat-row catalog is tried too and the
    # first that both places the caller in a rig and resolves exactly one filter
    # seat there wins.
    rig: RigRef | None = None
    resolved = None
    catalog_used = catalogs[0]
    for candidate in catalogs:
        found_rig = _gate_seat_rig(candidate, ident)
        if found_rig is None:
            continue
        found = resolve_rig_address(
            filter_address(role, found_rig.name or found_rig.id), catalog=candidate
        )
        if rig is None:
            rig, catalog_used = found_rig, candidate
        if found.ok:
            rig, resolved, catalog_used = found_rig, found, candidate
            break

    if rig is None:
        return FilterDispatch(
            role=role,
            error="no_rig",
            message=f"Seat {ident!r} is in no rig, so no rig holds a {role} for it.",
        )

    address = filter_address(role, rig.name or rig.id)
    if resolved is None:
        resolved = resolve_rig_address(address, catalog=catalog_used)
    rig_label = rig.name or rig.id
    if not resolved.ok:
        return FilterDispatch(
            role=role,
            address=address,
            rig=rig_label,
            rig_kind=rig.kind,
            error=resolved.error or ERROR_UNKNOWN_ROLE,
            message=resolved.message,
        )

    filter_id = resolved.agent_id
    if not _filter_may_run(filter_id, held=filter_id in seat_index(seats)):
        return FilterDispatch(
            role=role,
            address=address,
            rig=rig_label,
            rig_kind=rig.kind,
            filter_id=filter_id,
            error=ERROR_FILTER_NOT_BOUND,
            message=(
                f"Filter seat {filter_id!r} resolved in rig {rig_label!r} but is not an "
                "invocable seat, so no verdict can be requested."
            ),
        )
    seat = _bind_filter(filter_id, seats=seats, seat_loader=seat_loader)
    if seat is None:
        return FilterDispatch(
            role=role,
            address=address,
            rig=rig_label,
            rig_kind=rig.kind,
            filter_id=filter_id,
            error=ERROR_FILTER_NOT_BOUND,
            message=(
                f"Filter seat {filter_id!r} resolved in rig {rig_label!r} but has no "
                "invocable handle, so no verdict can be requested."
            ),
        )
    return FilterDispatch(
        role=role,
        address=address,
        rig=rig_label,
        rig_kind=rig.kind,
        filter_id=filter_id,
        seat=seat,
        message=f"{role} for rig {rig_label!r} is seat {filter_id!r}.",
    )


def _bind_filter(filter_id: str, *, seats: Any, seat_loader: SeatLoader | None) -> Any:
    """An invocable handle for *filter_id*, or ``None``.

    The handle lookup is :func:`swarm.core.gate_dispatch.seat_index`, the same
    index ``gate`` binds through, because the seat shapes are the same and a
    second index would be a second answer to "what is invocable here".
    """
    if seat_loader is not None:
        try:
            seat = seat_loader(filter_id)
        except Exception:
            logger.info("filter seat loader failed for %s", filter_id, exc_info=True)
        else:
            if seat is not None:
                return seat
    return seat_index(seats).get(filter_id)


def turn_filter_seats(blueprint_instance: Any) -> Any:
    """The invocable seats a rig's filter seat can be driven through this turn.

    **One answer, and it is the one the sibling ``gate`` role already uses.**
    :func:`swarm.core.gate_dispatch.build_gate_session` is called by the same
    turn-assembly engine with ``agents=getattr(blueprint_instance, "agents",
    None)``, so the ``gate`` seat of a rig resolves through the blueprint's own
    seat map. A filter that resolved its handle from anything else would be a
    second index of "what is invocable here", and the two could disagree about
    the same rig — one role reachable, the other inert, from one declaration.

    Reading it off the instance is also the only source that exists at the point
    the gate runs. The rig stores (:func:`live_filter_dispatch`) hold
    *membership* — they can say a rig has a ``filter_in`` seat — but membership
    is not an invocable handle, and a caller with no instance has nothing to
    offer. A caller that passes ``None`` therefore resolves ``filter_not_bound``,
    which fails the turn closed while the rig declares that seat (A-124) rather
    than guessing one.

    ``None`` and ``{}`` both mean "this harness has no team map", which is the
    shape of a single-agent blueprint; callers must not have to tell those apart.
    """
    return getattr(blueprint_instance, "agents", None)


def live_filter_dispatch(
    role: str,
    seat_id: Any,
    *,
    seats: Any = None,
) -> FilterDispatch:
    """:func:`resolve_filter` against the live rig stores.

    The consumer's per-turn seam. Store reads are best-effort and a store that
    cannot be read means no filter applies, which is the pre-existing behaviour
    and not a new block.
    """
    from swarm.core import agent_sections
    from swarm.core.team_rosters import load_team_rosters

    try:
        sections = agent_sections.load_sections()
    except Exception:
        logger.info("sections store unreadable; no filter applies", exc_info=True)
        sections = None
    try:
        rosters = load_team_rosters()
    except Exception:
        logger.info("roster store unreadable; no filter applies", exc_info=True)
        rosters = None
    return resolve_filter(
        role, seat_id, seats=seats, rosters=rosters, sections=sections
    )


def _policy_text(params: Mapping[str, Any] | None, role: str) -> str:
    """The rig's policy for this filter, from the turn's own params.

    Read from the params the turn already carries rather than a new store: the
    composer's policy input is the operator's own text, and a second store for
    it would be a second source of truth for the same sentence.
    """
    if not isinstance(params, Mapping):
        return ""
    for key in (f"{role}_policy", "filter_policy", "policy"):
        value = params.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _subject_text(messages: Any, role: str) -> str:
    """The text under judgement from the turn's canonical messages."""
    rows = [m for m in (messages or []) if isinstance(m, Mapping)]
    if role == FILTER_OUT_ROLE:
        for row in reversed(rows):
            if row.get("role") == "assistant":
                return str(row.get("content") or "")
        return ""
    for row in reversed(rows):
        if row.get("role") == "user":
            return str(row.get("content") or "")
    return ""


async def live_filter_seat_answer(role: str, subject: str, policy: str) -> Any:
    """Drive the rig's filter *seat* as a classifier turn and return its verdict.

    Reuses the existing classifier seam rather than a second invocation
    protocol: ``attach_classifier_tools`` + ``run_classifier_until_verdict`` are
    exactly what :func:`swarm.core.safety._invoke_safety_agent` uses for
    ``safety``, with the filter's own registered spec supplying the verdict tool
    name and close line.

    The prompt carries the rig policy and the text under judgement together
    (ADR-010 **mode B**) and never the filter seat's private configure thread.
    Returns the seat's structured payload, or ``None`` when it never called its
    verdict tool — which the strict gate turns into no action rather than into
    a guessed boolean.
    """
    from swarm.core.classifier_verdict import (
        attach_classifier_tools,
        run_classifier_until_verdict,
    )

    seat = _CURRENT_FILTER_SEAT.get()
    if seat is None:
        return None
    attach_classifier_tools(seat, role)
    result = run_classifier_until_verdict(
        agent=seat,
        prompt=filter_prompt(role, subject, policy),
        role=role,
        invoke_fn=_CURRENT_FILTER_INVOKE.get() or None,
    )
    if not getattr(result, "accepted", False):
        return None
    return getattr(result, "payload", None)


def filter_prompt(role: str, subject: str, policy: str = "") -> str:
    """The classification prompt a filter seat is asked, as its own turn."""
    lines = [
        (
            "A user prompt is waiting to be sent to the main model of this rig."
            if role == ROLE_FILTER_IN
            else "An assistant reply is waiting to be shown to the operator and stored."
        )
    ]
    text = str(policy or "").strip()
    if text:
        lines.append(f"Rig policy:\n{text}")
    lines.append(f"Text under judgement:\n{str(subject or '').strip()}")
    return "\n\n".join(lines)


#: The seat a ``check_filter`` call is currently deciding about, so the live
#: answer helper is a plain callable rather than a closure built per turn. Turn
#: scoped, and reset in the ``finally`` of the caller that installs it — a stale
#: pointer would ask the wrong rig's filter.
_CURRENT_FILTER_SEAT: ContextVar[Any] = ContextVar("swarm_current_filter_seat", default=None)
_CURRENT_FILTER_INVOKE: ContextVar[Any] = ContextVar("swarm_current_filter_invoke", default=None)


class bound_filter_seat:  # noqa: N801 - a context manager, not a class of state
    """Bind *seat* (and an optional ``invoke_fn``) for one filter decision."""

    def __init__(self, seat: Any, invoke_fn: Any = None) -> None:
        self._seat = seat
        self._invoke = invoke_fn
        self._tokens: list[tuple[ContextVar[Any], Any]] = []

    def __enter__(self) -> Any:
        self._tokens.append((_CURRENT_FILTER_SEAT, _CURRENT_FILTER_SEAT.set(self._seat)))
        self._tokens.append((_CURRENT_FILTER_INVOKE, _CURRENT_FILTER_INVOKE.set(self._invoke)))
        return self._seat

    def __exit__(self, *exc: Any) -> bool:
        for var, token in reversed(self._tokens):
            var.reset(token)
        self._tokens.clear()
        return False


async def check_filter(
    role: str,
    *,
    seat_id: Any,
    messages: Any = None,
    params: Mapping[str, Any] | None = None,
    seats: Any = None,
    env: Mapping[str, str] | None = None,
    dispatch: FilterDispatch | None = None,
    service_call: Any = None,
    llm_answer: Any = None,
    seat_answer: Callable[[str, str, str], Any] | None = None,
) -> FilterVerdict:
    """Ask the rig's filter seat whether *text* may proceed, and report the answer.

    Three ways to get a verdict, in a fixed order, none of which is a fallback
    after a failure:

    1. the **explicit configured backend** — ``service`` (System1 categorizer)
       or ``llm`` (structured boolean), after the rig resolves unambiguously;
    2. a **bound filter seat** that can actually answer when no backend is
       selected (``seat_answer`` — the live classifier turn, or a test double);
    3. **no action**, with a reason, for every other case.

    Nothing here raises for a backend or seat failure: the caller gets a
    :class:`~swarm.core.filter_verdict.FilterVerdict` whose ``allow`` is
    ``None``, which is how a refusal stays distinguishable from a decision.
    """
    started_facts: dict[str, Any] = {}
    if role not in FILTER_ROLES:
        return FilterVerdict(
            role=role,
            status=STATUS_NO_ACTION,
            allow=None,
            code=CODE_INVALID_CONFIG,
            reason=f"unknown filter role {role!r}",
        )

    subject = _subject_text(messages, role)
    policy = _policy_text(params, role)

    found = dispatch if dispatch is not None else live_filter_dispatch(role, seat_id, seats=seats)
    if found.expected:
        # A filter was expected here and could not be consulted unambiguously —
        # two filter seats in one rig, or a resolved seat with no invocable
        # handle. Recorded, never guessed through, and deliberately **not**
        # handed to the configured backend: asking the service instead would
        # answer with a filter the operator did not put in this rig.
        logger.info(
            "%s unresolved for %s: %s (%s)", role, seat_id, found.error, found.message
        )
        return FilterVerdict(
            role=role,
            status=STATUS_NO_ACTION,
            allow=None,
            code=CODE_NOT_CONSULTABLE,
            # "no action was taken" was true while A-125 covered this case and is
            # false now: a rig that declares a filter this transport cannot
            # consult withholds the turn (A-124). The code, not the sentence, is
            # what callers branch on, and the sentence reaches the transcript.
            reason=f"{role} is configured for this rig but could not be consulted ({found.error})",
            facts={"dispatch_error": found.error},
        )
    try:
        config = resolve_filter_config(role, env=env)
    except FilterConfigError as exc:
        return FilterVerdict(
            role=role,
            status=STATUS_NO_ACTION,
            allow=None,
            code=CODE_INVALID_CONFIG,
            reason=f"{role} is misconfigured: {exc}",
            facts=started_facts,
        )
    if config.get("signal") == FILTER_SIGNAL_OFF and found.wired and seat_answer is not None:
        try:
            raw = await seat_answer(role, subject, policy)
        except Exception as exc:  # noqa: BLE001 - a seat that fails withholds (A-124)
            logger.info("%s seat failed: %s", role, type(exc).__name__)
            return FilterVerdict(
                role=role,
                status=STATUS_NO_ACTION,
                allow=None,
                code=CODE_SEAT_UNANSWERED,
                reason=f"the {role} seat did not answer ({type(exc).__name__})",
                facts={**started_facts, "seat_error": type(exc).__name__},
            )
        return validate_allow(
            raw,
            role=role,
            started=time.monotonic(),
            signal="filter_seat",
            facts={**started_facts, "filter_id": found.filter_id},
        )

    return await decide_filter(
        role,
        subject,
        policy,
        config,
        service_call=service_call,
        llm_answer=llm_answer,
    )


def filter_config_for_reading(role: str, *, env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """The read-only projection of a filter's configuration (no address)."""
    return public_filter_config(role, env=env)


__all__ = [
    "ERROR_FILTER_NOT_BOUND",
    "FILTER_ROLES",
    "FilterDispatch",
    "UNRESOLVED_ERRORS",
    "bound_filter_seat",
    "check_filter",
    "filter_address",
    "filter_config_for_reading",
    "filter_prompt",
    "live_filter_dispatch",
    "live_filter_seat_answer",
    "resolve_filter",
    "turn_filter_seats",
]
