"""OS dispatch: ``engineer@rig`` builds, ``skeptic@rig`` decides, and the build
is withheld until the skeptic passes.

The question this module exists to answer
-----------------------------------------
``role@rig`` (:mod:`swarm.core.rig_addresses`) could resolve and
:mod:`swarm.core.gate_dispatch` could route, but nothing dispatched work to a
*named role*. An operator handing OS a task still wrote the brief by hand, and a
hand-written brief has no review step in it.

The pairing is only worth having if the two roles **disagree**, which means the
skeptic must be able to stop the engineer. So this module states the order
explicitly:

1. The **engineer** runs first. Its output is **staged, never delivered** — it
   is written to the pair record as ``staged`` and no caller sees it.
2. The **skeptic** then reviews, with the prompt and the staged output in its
   context, and finishes via ``submit_skeptic_verdict``.
3. **pass** → the staged output is *released*. This is the only path by which
   engineer's work reaches a caller.
4. **fail** → findings go back to the **engineer** (it is the one receiving the
   verdict), the previously staged output is **discarded** and never released,
   and the attempt counter advances.
5. Retries exhausted, the skeptic unreachable, or the skeptic resolved
   ambiguously → the pair **escalates to the operator** and still releases
   nothing.

So: the engineer's work lands **after** the skeptic's verdict, never before, and
a fail **withholds** it. There is no path in this module that returns the
engineer's output without a `submit_skeptic_verdict(pass)` — see
:meth:`PairRecord.releasable`, which is the single predicate every consumer
goes through, and ``tests/unit/test_persona_dispatch_1955.py`` which asserts
that removing the pass check makes it fail.

Ambiguity escalates
-------------------
A rig with two ``skeptic`` seats resolves to ``ambiguous_role`` from
:mod:`swarm.core.rig_addresses`, and this module refuses to pick one. Picking
between two skeptics is choosing which reviewer to trust, which is the operator's
decision and not a call this code should make by iteration order. That case
fails closed into :data:`ERROR_AMBIGUOUS_ROLE` and the pair escalates, matching
:data:`swarm.core.gate_dispatch.FAIL_CLOSED_ERRORS`. The four ``role@rig`` error
codes are surfaced verbatim — this module adds none of its own and rewrites
none of them.

An absent persona is not the same as an ambiguous one
------------------------------------------------------
No ``engineer`` in the rig means OS did not dispatch — the caller runs its own
way and nothing is withheld (:data:`ERROR_NO_ENGINEER`, fail *open*, no block).
No ``skeptic`` in the rig means a review was **expected and cannot happen**, so
the staged work stays withheld and escalates (:data:`ERROR_NO_SKEPTIC`). Both are
distinguishable in the record, which is the point: "nobody reviewed this" must not
read the same as "nothing was needed".

Configuration
-------------
Two numbers are policy, so they are named configuration rather than constants in
a call site, resolved environment → ``swarm_config.json`` → default through
:func:`swarm.core.delegation_registry.setting_number`:

* :func:`review_retries` — findings handed back to the engineer before giving
  up. Default **2**, which is the ceiling ``docs/AGENT_ROLES.md`` already states
  for the skeptic retry loop; matching it means this path cannot exceed the
  documented bound, and a pair that runs out is escalated rather than looping.
* :func:`max_in_flight_pairs` — pairs in review per rig at once. Default **2**,
  matching :func:`swarm.core.delegation_registry.max_background_children`, so a
  pair's two legs fit inside the concurrency budget the registry already caps
  rather than competing with it.

The cap bounds concurrency, not admission: a pair over the cap is a durable
``queued`` record the operator can see and cancel, never a refusal.
"""

from __future__ import annotations

import logging
import re
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from swarm.core.agent_roles import ROLE_ENGINEER, ROLE_SKEPTIC
from swarm.core.classifier_verdict import SKEPTIC_VERDICT_TOOL
from swarm.core.persona_tools import (
    GrantedTools,
    ToolGrant,
    UnknownGrantTool,
    grants_differ,
    resolve_grant,
    select_tools,
)
from swarm.core.rig_addresses import (
    ERROR_AMBIGUOUS_ROLE,
    ERROR_EMPTY,
    ERROR_UNKNOWN_ROLE,
    RIG_KIND_DYNAMIC,
    RIG_KIND_STATIC,
    ResolvedRigAddress,
    RigCatalog,
    format_rig_address,
    resolve_rig_address,
)

logger = logging.getLogger(__name__)

# The caller sits in no rig, so there is no rig to hold a persona at all. This
# is deliberately distinct from both absent-role codes below: a seat that is in
# no rig cannot be reported as "the rig lacks an engineer", because it has no rig
# to lack one. Matches :data:`swarm.core.gate_dispatch.ERROR_NO_RIG`.
ERROR_NO_RIG = "no_rig"
# The caller's rig holds no engineer, so OS did not dispatch and there is nothing
# to withhold. The caller keeps its own behaviour.
ERROR_NO_ENGINEER = "no_engineer"
# The rig holds no skeptic. A review was expected and cannot happen.
ERROR_NO_SKEPTIC = "no_skeptic"
# A persona resolved to a seat, but there is no invocable handle for it.
ERROR_NOT_BOUND = "persona_not_bound"
# A grant named a tool the catalogue does not have.
ERROR_GRANT_UNKNOWN = "grant_unknown_tool"

#: Resolver failures that mean *a persona was expected here and exactly one
#: could not be asked*. These fail closed into an escalation. Everything else —
#: no rig, no engineer — is the documented fail-open path.
FAIL_CLOSED_ERRORS = frozenset(
    {ERROR_AMBIGUOUS_ROLE, ERROR_UNKNOWN_ROLE, ERROR_NO_SKEPTIC, ERROR_NOT_BOUND, ERROR_GRANT_UNKNOWN}
)

#: ``pdis_<hex>``, restricted charset for the same reason as ``dleg_<hex>``: a
#: caller-supplied id must never be able to traverse out of the store dir.
_HANDLE_RE = re.compile(r"^pdis_[A-Za-z0-9]{8,64}$")

ENV_PAIRS_DIR = "SWARM_PERSONA_PAIRS_DIR"
ENV_REVIEW_RETRIES = "SWARM_PERSONA_REVIEW_RETRIES"
ENV_MAX_INFLIGHT = "SWARM_PERSONA_MAX_INFLIGHT_PAIRS"

#: Times the engineer's findings are handed back before the pair escalates.
#:
#: Default **2**. ``docs/AGENT_ROLES.md`` states the skeptic retry loop as
#: "max 2 retries", so this is the number the documentation already promises an
#: operator; adopting anything else here would make the shipped code and the
#: shipped docs disagree about the same loop. A third failure is not a review
#: that will come out differently, it is a task that is wrong in a way this pair
#: cannot fix, so the pair escalates with its record intact and an operator can
#: widen the bound or re-issue deliberately.
DEFAULT_REVIEW_RETRIES = 2

#: Pairs in review per rig at once.
#:
#: Default **2**, and the reason is arithmetic rather than taste: a pair is two
#: legs (engineer, then skeptic), and
#: :func:`swarm.core.delegation_registry.max_background_children` already caps a
#: parent at **2** concurrent legs. Setting the pair cap equal to the leg cap
#: means one in-review pair cannot starve an unrelated consult, and a second pair
#: is exactly the "two specialists side by side" shape the leg cap was sized
#: for. A cap of 1 would serialise review behind implementation; a cap above 2
#: buys nothing, because the leg cap underneath would then queue the skeptic
#: half of every extra pair anyway — paying a wider bound with no added
#: concurrency.
DEFAULT_MAX_INFLIGHT_PAIRS = 2

PAIR_STAGED = "staged"
PAIR_REVIEWING = "reviewing"
PAIR_RELEASED = "released"
PAIR_ESCALATED = "escalated"


def _setting(env: str, config: dict[str, Any] | None, key: str, default: float) -> float:
    """Environment, then ``swarm_config.json``, then default."""
    from swarm.core.delegation_registry import setting_number

    return setting_number(env, config, key, default)


def review_retries(config: dict[str, Any] | None = None) -> int:
    """Findings handed back to the engineer before escalation. Named configuration."""
    return int(_setting(ENV_REVIEW_RETRIES, config, "persona_review_retries", DEFAULT_REVIEW_RETRIES))


def max_in_flight_pairs(config: dict[str, Any] | None = None) -> int:
    """Pairs in review per rig at once. Named configuration."""
    return int(_setting(ENV_MAX_INFLIGHT, config, "persona_max_inflight_pairs", DEFAULT_MAX_INFLIGHT_PAIRS))


def new_pair_handle() -> str:
    return f"pdis_{uuid.uuid4().hex[:16]}"


def engineer_address(rig: Any) -> str:
    """Render the engineer address for *rig* (``engineer@<rig>``)."""
    return format_rig_address(ROLE_ENGINEER, rig)


def skeptic_address(rig: Any) -> str:
    """Render the skeptic address for *rig* (``skeptic@<rig>``)."""
    return format_rig_address(ROLE_SKEPTIC, rig)


# --------------------------------------------------------------------------
# Grants
# --------------------------------------------------------------------------


def skeptic_grant(catalogue: Any = None) -> ToolGrant:
    """The skeptic's declared policy: deny-all, then re-allow the reads.

    ``mandatory`` is :data:`SKEPTIC_VERDICT_TOOL` alone. A persona that cannot
    state its verdict is not a persona (``docs/AGENT_ROLES.md``; REQ-108), and
    the nudge-then-fail-closed path in
    :func:`swarm.core.classifier_verdict.run_classifier_until_verdict` only
    makes that recoverable, not free — so the one tool it needs is re-allowed
    unconditionally and everything else is opt-in.

    Read-only names may stand in for an explicit list when *catalogue* is
    supplied, so a reviewer can see the read set resolved on their own
    installation. It stays off by default, because a prefix match is an
    operator decision, not a boundary.
    """
    return ToolGrant(
        persona=ROLE_SKEPTIC,
        allow=read_only_set(catalogue),
        mandatory=frozenset({SKEPTIC_VERDICT_TOOL}),
        allow_read_only=catalogue is not None,
    )


def read_only_set(catalogue: Any) -> frozenset[str]:
    """Read-only names present in *catalogue* (empty when none supplied)."""
    from swarm.core.persona_tools import read_only_tool_names

    return read_only_tool_names(catalogue) if catalogue is not None else frozenset()


def engineer_grant(catalogue: Any = None) -> ToolGrant:
    """The engineer's declared policy: deny-all, then re-allow everything it has.

    Written the same way as the skeptic's — from the deny-all rule outward —
    so the two are comparable. The engineer implements, so its re-allow list is
    the full catalogue rather than the read subset. The point of spelling it
    this way is that the *difference* between the two personas is a difference in
    one allow-list, which is exactly what :func:`resolve_grant` computes.
    """
    from swarm.core.persona_tools import catalog_names

    return ToolGrant(
        persona=ROLE_ENGINEER,
        allow=frozenset(catalog_names(catalogue)) if catalogue is not None else frozenset(),
        mandatory=frozenset(),
    )


# --------------------------------------------------------------------------
# Persona resolution
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class PersonaSeat:
    """One resolved persona seat, or the honest reason there is not one."""

    address: str = ""
    role: str = ""
    seat_id: str = ""
    seat: Any = None
    rig: str | None = None
    rig_kind: str | None = None
    error: str | None = None
    #: The code :mod:`swarm.core.rig_addresses` returned, verbatim.
    #:
    #: Kept separately from ``error`` so the role-specific absent code
    #: (:data:`ERROR_NO_ENGINEER` / :data:`ERROR_NO_SKEPTIC`) can say what the
    #: *dispatch* should do without rewriting what the *resolver* said. A rig
    #: with no skeptic is ``unknown_role`` to the resolver and ``no_skeptic`` to
    #: the caller, and both readings are true; collapsing them would lose one.
    upstream_error: str | None = None
    message: str = ""

    @property
    def resolved(self) -> bool:
        """True when exactly one seat was found and is invocable."""
        return self.seat is not None

    @property
    def absent(self) -> bool:
        """True when the rig simply holds no seat with this role."""
        return self.upstream_error == ERROR_UNKNOWN_ROLE

    @property
    def expected(self) -> bool:
        """True when a persona was expected and could not be consulted cleanly."""
        return self.error in FAIL_CLOSED_ERRORS

    @property
    def ambiguous(self) -> bool:
        return self.upstream_error == ERROR_AMBIGUOUS_ROLE

    def as_dict(self) -> dict[str, Any]:
        return {
            "address": self.address,
            "role": self.role,
            "seat_id": self.seat_id,
            "rig": self.rig,
            "rig_kind": self.rig_kind,
            "resolved": self.resolved,
            "absent": self.absent,
            "expected": self.expected,
            "error": self.error,
            "upstream_error": self.upstream_error,
            "message": self.message,
        }


SeatLoader = Callable[[str], Any]


def _seat_rig(catalog: RigCatalog, seat_id: str) -> Any:
    """The rig *seat_id* sits in, static (team blueprint) first. Mirrors
    :func:`swarm.core.rig_addresses.rig_for_agent`'s precedence so the two
    cannot drift; ``tests/core/test_gate_dispatch.py`` pins that pairing."""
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


def _catalogs(*, seats: Any, rosters: Any, sections: Any, catalog: RigCatalog | None) -> list[RigCatalog]:
    """Catalogs to try, richest first. Same precedence as
    :func:`swarm.core.gate_dispatch._catalogs` — stores know membership and
    roster roles, seat rows are the only source of a Section member's role.

    Both catalogs are built from the roles the canonical owner has ruled on, so
    ``role@rig`` cannot answer with a role the seat's own record has removed. The
    projection and its reasons live at the gate seam, which owns them; this is the
    same lazy import :func:`swarm.core.persona_dispatch.resolve_persona` already
    uses for ``seat_index``.
    """
    from swarm.core.gate_dispatch import canonical_role_rosters, canonical_role_seats
    from swarm.core.rig_addresses import build_rig_catalog

    if catalog is not None:
        return [catalog]
    decided = canonical_role_rosters(rosters)
    found: list[RigCatalog] = []
    try:
        found.append(build_rig_catalog(rosters=decided, sections=sections))
    except Exception:
        logger.info("persona rig catalog from stores unavailable", exc_info=True)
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
            logger.info("persona rig catalog from seat rows unavailable", exc_info=True)
    return found


def _persona_may_run(seat_id: str, *, held: bool = False) -> bool:
    """Unproven and tombstoned seats do not run. A census failure refuses the turn."""
    try:
        from swarm.core.agent_settings import seat_may_run

        return seat_may_run(seat_id, held=held)
    except Exception:  # pragma: no cover
        logger.info("persona seat invocation unreadable for %s", seat_id, exc_info=True)
        return False


def resolve_persona(
    caller_seat: Any,
    role: str,
    *,
    seats: Any = None,
    seat_loader: SeatLoader | None = None,
    rosters: Any = None,
    sections: Any = None,
    catalog: RigCatalog | None = None,
    absent_error: str = ERROR_UNKNOWN_ROLE,
) -> PersonaSeat:
    """Find the *role* seat in the rig *caller_seat* sits in.

    Never raises and never guesses. An absent persona reports *absent_error*
    (which decides fail-open vs fail-closed for the caller), an ambiguous one
    reports ``ambiguous_role`` from :mod:`swarm.core.rig_addresses` unchanged,
    and a resolved-but-uninvocable one reports :data:`ERROR_NOT_BOUND`.
    """
    ident = str(caller_seat or "").strip()
    if not ident:
        return PersonaSeat(
            address="",
            role=role,
            error=ERROR_EMPTY,
            message="No caller seat id; no persona dispatch applies.",
        )

    catalogs = _catalogs(seats=seats, rosters=rosters, sections=sections, catalog=catalog)
    if not catalogs:
        return PersonaSeat(
            address="",
            role=role,
            error=absent_error,
            message="Rig catalog unavailable; no persona applies.",
        )

    rig = None
    resolved: ResolvedRigAddress | None = None
    catalog_used = catalogs[0]
    for candidate in catalogs:
        found_rig = _seat_rig(candidate, ident)
        if found_rig is None:
            continue
        found = resolve_rig_address(format_rig_address(role, found_rig.name or found_rig.id), catalog=candidate)
        if rig is None:
            rig, catalog_used = found_rig, candidate
        if found.ok:
            rig, resolved, catalog_used = found_rig, found, candidate
            break

    if rig is None:
        # The caller is in no rig. That is :data:`ERROR_NO_RIG` and not the
        # absent-role code, because "this rig has no engineer" and "this seat
        # is not in a rig" are different facts and only one of them is about a
        # rig's contents. Same split as :mod:`swarm.core.gate_dispatch`.
        return PersonaSeat(
            address="",
            role=role,
            error=ERROR_NO_RIG,
            upstream_error=ERROR_NO_RIG,
            message=f"Seat {ident!r} is in no rig, so no rig holds a {role!r} for it.",
        )

    address = format_rig_address(role, rig.name or rig.id)
    if resolved is None:
        resolved = resolve_rig_address(address, catalog=catalog_used)
    rig_label = rig.name or rig.id
    if not resolved.ok:
        # ``unknown_role`` is the rig simply having no such seat. The caller
        # maps it: absent for the engineer (nothing to withhold), fail-closed
        # for the skeptic (a review that cannot happen). The resolver's own code
        # is kept on ``upstream_error`` so nothing is rewritten away.
        upstream = resolved.error or ERROR_UNKNOWN_ROLE
        return PersonaSeat(
            address=address,
            role=role,
            rig=rig_label,
            rig_kind=rig.kind,
            error=absent_error if upstream == ERROR_UNKNOWN_ROLE else upstream,
            upstream_error=upstream,
            message=resolved.message,
        )

    seat_id = resolved.agent_id
    held = seat_loader is not None
    if not held:
        from swarm.core.gate_dispatch import seat_index

        held = seat_id in seat_index(seats)
    if not _persona_may_run(seat_id, held=held):
        return PersonaSeat(
            address=address,
            role=role,
            rig=rig_label,
            rig_kind=rig.kind,
            seat_id=seat_id,
            error=ERROR_NOT_BOUND,
            message=(
                f"{role} seat {seat_id!r} resolved in rig {rig_label!r} but is not an "
                "invocable seat, so no dispatch can reach it."
            ),
        )
    handle = None
    if seat_loader is not None:
        try:
            handle = seat_loader(seat_id)
        except Exception:
            logger.info("%s seat loader failed for %s", role, seat_id, exc_info=True)
    if handle is None:
        from swarm.core.gate_dispatch import seat_index

        handle = seat_index(seats).get(seat_id)
    if handle is None:
        return PersonaSeat(
            address=address,
            role=role,
            rig=rig_label,
            rig_kind=rig.kind,
            seat_id=seat_id,
            error=ERROR_NOT_BOUND,
            message=(
                f"{role} seat {seat_id!r} resolved in rig {rig_label!r} but has no "
                "invocable handle, so no dispatch can reach it."
            ),
        )

    return PersonaSeat(
        address=address,
        role=role,
        seat_id=seat_id,
        seat=handle,
        rig=rig_label,
        rig_kind=rig.kind,
        message=f"{role} for rig {rig_label!r} is seat {seat_id!r}.",
    )


# --------------------------------------------------------------------------
# The pair record
# --------------------------------------------------------------------------


@dataclass
class PairRecord:
    """One engineer/skeptic pair: the durable record behind a handle.

    The staged output lives here and is released only by
    :meth:`release`. Nothing else hands it out, which is what makes the
    skeptic's verdict load-bearing rather than recorded.
    """

    handle: str = ""
    rig: str = ""
    prompt: str = ""
    status: str = PAIR_STAGED
    engineer_id: str = ""
    engineer_address: str = ""
    engineer_leg: str = ""
    skeptic_id: str = ""
    skeptic_address: str = ""
    skeptic_leg: str = ""
    #: The engineer's finished-but-unreleased output. Cleared on fail.
    staged: str = ""
    #: Findings handed back to the engineer, newest last.
    findings: list[str] = field(default_factory=list)
    verdict: str = ""
    verdict_reason: str = ""
    error: str | None = None
    message: str = ""
    attempts: int = 0
    retries: int = 0
    config: dict[str, Any] = field(default_factory=dict)
    created_at: float = 0.0
    updated_at: float = 0.0

    @property
    def passed(self) -> bool:
        """True only on a recorded ``submit_skeptic_verdict(pass)``."""
        return self.verdict == "pass"

    @property
    def releasable(self) -> bool:
        """The single predicate that lets engineer's work out.

        A released pair is one whose skeptic returned ``pass`` **and** which is
        not holding an escalation. Every caller goes through this, so there is
        no path that hands over staged work without a pass behind it.
        """
        return self.passed and self.status == PAIR_RELEASED

    @property
    def withheld(self) -> bool:
        """True when work exists but is being held back from the caller."""
        return bool(self.staged) and not self.releasable

    def as_dict(self) -> dict[str, Any]:
        return {
            "handle": self.handle,
            "rig": self.rig,
            "prompt": self.prompt,
            "status": self.status,
            "engineer_id": self.engineer_id,
            "engineer_address": self.engineer_address,
            "engineer_leg": self.engineer_leg,
            "skeptic_id": self.skeptic_id,
            "skeptic_address": self.skeptic_address,
            "skeptic_leg": self.skeptic_leg,
            "staged": self.staged,
            "findings": list(self.findings),
            "verdict": self.verdict,
            "verdict_reason": self.verdict_reason,
            "error": self.error,
            "message": self.message,
            "attempts": self.attempts,
            "retries": self.retries,
            "releasable": self.releasable,
            "withheld": self.withheld,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "PairRecord":
        return cls(
            handle=str(raw.get("handle") or ""),
            rig=str(raw.get("rig") or ""),
            prompt=str(raw.get("prompt") or ""),
            status=str(raw.get("status") or PAIR_STAGED),
            engineer_id=str(raw.get("engineer_id") or ""),
            engineer_address=str(raw.get("engineer_address") or ""),
            engineer_leg=str(raw.get("engineer_leg") or ""),
            skeptic_id=str(raw.get("skeptic_id") or ""),
            skeptic_address=str(raw.get("skeptic_address") or ""),
            skeptic_leg=str(raw.get("skeptic_leg") or ""),
            staged=str(raw.get("staged") or ""),
            findings=[str(f) for f in (raw.get("findings") or [])],
            verdict=str(raw.get("verdict") or ""),
            verdict_reason=str(raw.get("verdict_reason") or ""),
            error=raw.get("error"),
            message=str(raw.get("message") or ""),
            attempts=int(raw.get("attempts") or 0),
            retries=int(raw.get("retries") or 0),
            config=dict(raw.get("config") or {}),
            created_at=float(raw.get("created_at") or 0.0),
            updated_at=float(raw.get("updated_at") or 0.0),
        )


class PairStore:
    """One JSON file per pair handle, written temp-then-rename."""

    def __init__(self, base_dir: Path | None = None) -> None:
        self._dir = base_dir or _store_dir()

    @property
    def base_dir(self) -> Path:
        return self._dir

    def path_for(self, handle: str) -> Path | None:
        if not _HANDLE_RE.match(str(handle or "")):
            return None
        return self._dir / f"{handle}.json"

    def save(self, record: PairRecord) -> bool:
        path = self.path_for(record.handle)
        if path is None:
            return False
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
            try:
                with open(fd, "w") as stream:
                    import json

                    json.dump(record.as_dict(), stream, default=str)
                import os

                os.replace(tmp, path)
            except Exception:
                import contextlib

                with contextlib.suppress(OSError):
                    import os

                    os.unlink(tmp)
                raise
        except OSError:
            logger.warning("Persona pair %s could not be persisted", record.handle, exc_info=True)
            return False
        return True

    def load(self, handle: str) -> PairRecord | None:
        import json

        path = self.path_for(handle)
        if path is None or not path.is_file():
            return None
        try:
            with open(path) as stream:
                raw = json.load(stream)
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(raw, dict):
            return None
        return PairRecord.from_dict(raw)

    def iter_all(self) -> list[PairRecord]:
        import json

        if not self._dir.is_dir():
            return []
        found: list[PairRecord] = []
        for path in sorted(self._dir.glob("pdis_*.json")):
            try:
                with open(path) as stream:
                    raw = json.load(stream)
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(raw, dict):
                found.append(PairRecord.from_dict(raw))
        return found


def _store_dir() -> Path:
    import os

    env = os.environ.get(ENV_PAIRS_DIR)
    if env:
        return Path(env)
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "swarm" / "persona_pairs"


# --------------------------------------------------------------------------
# Construction: the grant becomes an agent, narrowly, once
# --------------------------------------------------------------------------

#: The skeptic's persona prompt. Says what the role is for and — the part that
#: matters — that it reviews work it did not write. The narrower tool set is
#: enforced by the grant, not by this text; the text is here so the model does
#: not spend its budget wondering why it has no write tool.
SKEPTIC_PERSONA_INSTRUCTIONS = (
    "You are a skeptic on a delivery pair. You are given the original task and "
    "the engineer's finished output. Decide whether the task was actually "
    "accomplished.\n"
    "You are reviewing work you did not write, and you cannot modify it — you "
    "can only read and judge. Do not try to fix anything; say what is wrong.\n"
    "On fail, write findings the engineer can act on: what is wrong and what "
    "would make it right. On pass, stop; do not pad the verdict.\n"
    "You MUST call `submit_skeptic_verdict` to finish. A reply without that "
    "tool call is recorded as a fail."
)

#: The engineer's persona prompt. Names the pairing so the model knows a review
#: is coming and that findings will come back to it.
ENGINEER_PERSONA_INSTRUCTIONS = (
    "You are the engineer on a delivery pair. Implement the task you are given "
    "and report what you changed.\n"
    "Your work is reviewed by a skeptic before it is handed on. A skeptic that "
    "fails your work returns its findings to you, so do the task as asked rather "
    "than optimising for a single attempt."
)


def build_persona_agent(
    *,
    persona: str,
    catalogue: Any,
    grant: ToolGrant | None = None,
    instructions: str = "",
    model: Any = None,
    name: str = "",
    factory: Callable[..., Any] | None = None,
) -> tuple[Any, GrantedTools]:
    """Construct a persona agent whose tool list *is* its resolved grant.

    This is where "narrow at construction" stops being a claim and becomes a
    line of code. The grant is resolved against *catalogue* first, the
    constructor is then handed exactly the selected tools, and the agent that
    comes out has no others. There is no second step in which something is
    taken away — which is what a runtime mutator would be, and why there is
    none.

    *factory* defaults to the openai-agents ``Agent`` and is injectable so a
    test can observe the constructor's arguments without building a real agent.
    Returns the agent and the resolved grant, because a caller that cannot see
    what was denied cannot tell a narrow agent from an unbuilt one.
    """
    declared = (
        grant
        if grant is not None
        else (skeptic_grant(catalogue) if persona == ROLE_SKEPTIC else engineer_grant(catalogue))
    )
    resolved = resolve_grant(declared, catalogue)
    tools = select_tools(catalogue, resolved.granted)

    if factory is None:
        from agents import Agent as factory  # noqa: PLC0415 — optional dependency

    payload = {
        "name": name or persona,
        "instructions": instructions
        or (
            SKEPTIC_PERSONA_INSTRUCTIONS
            if persona == ROLE_SKEPTIC
            else ENGINEER_PERSONA_INSTRUCTIONS
        ),
        "tools": tools,
    }
    if model is not None:
        payload["model"] = model
    agent = factory(**payload)

    if persona == ROLE_SKEPTIC:
        # Materialise the one granted tool the catalogue does not carry: the
        # verdict tool, which :func:`swarm.core.classifier_verdict.
        # attach_classifier_tools` owns and adds to the agent's tool list.
        #
        # This is an *addition* of a tool the grant already names, not a
        # removal. It is the only thing here that touches ``agent.tools`` after
        # construction, and it is why the grant's ``mandatory`` set exists: a
        # skeptic without its verdict tool is not a skeptic, and the runtime
        # cannot be asked to narrow a set it does not own.
        from swarm.core.classifier_verdict import attach_classifier_tools

        attach_classifier_tools(agent, ROLE_SKEPTIC)

    logger.info(
        "persona %s built with %d granted tool(s); denied: %s",
        persona,
        len(resolved.granted),
        ", ".join(resolved.denied) or "none",
    )
    return agent, resolved


# --------------------------------------------------------------------------
# Dispatch
# --------------------------------------------------------------------------


@dataclass
class PersonaDispatch:
    """What OS resolved for one dispatch request, before anything runs.

    ``engineer`` absent means OS does not dispatch at all
    (:data:`ERROR_NO_ENGINEER`): the caller runs its own way and nothing is
    withheld. ``skeptic`` expected-but-unresolved means a review cannot happen,
    so nothing is released either — see the module docstring.

    Mutable, unlike the frozen value objects it holds, because
    :meth:`PersonaDispatcher.resolve` fills the two grants in once both personas
    are known. Making it frozen to protect the parts that were already correct
    would mean a second code path for the case where resolution fails partway.
    """

    handle: str = ""
    rig: str = ""
    engineer: PersonaSeat = field(default_factory=PersonaSeat)
    skeptic: PersonaSeat = field(default_factory=PersonaSeat)
    engineer_grant: GrantedTools = field(default_factory=GrantedTools)
    skeptic_grant: GrantedTools = field(default_factory=GrantedTools)
    error: str | None = None
    message: str = ""

    @property
    def dispatchable(self) -> bool:
        """True when a pair can run: one engineer, one skeptic, distinct grants."""
        return self.engineer.resolved and self.skeptic.resolved and self.error is None

    @property
    def narrowed(self) -> bool:
        """True when the skeptic's grant is genuinely narrower than the engineer's.

        A skeptic whose resolved grant equals the engineer's is not a reviewer,
        so this is checked rather than assumed.
        """
        return grants_differ(self.engineer_grant, self.skeptic_grant)

    @property
    def withheld_reason(self) -> str | None:
        """Why the engineer's work would stay withheld, or ``None`` if dispatchable."""
        if self.dispatchable and self.narrowed:
            return None
        if not self.dispatchable:
            return self.error or self.engineer.error or self.skeptic.error
        return "skeptic grant is not narrower than the engineer's"

    def as_dict(self) -> dict[str, Any]:
        return {
            "handle": self.handle,
            "rig": self.rig,
            "dispatchable": self.dispatchable,
            "narrowed": self.narrowed,
            "withheld_reason": self.withheld_reason,
            "error": self.error,
            "message": self.message,
            "engineer": self.engineer.as_dict(),
            "skeptic": self.skeptic.as_dict(),
            "engineer_grant": self.engineer_grant.as_dict(),
            "skeptic_grant": self.skeptic_grant.as_dict(),
        }


class PersonaDispatcher:
    """Process-wide persona pair store.

    Process-level for the same reason :mod:`swarm.core.delegation_registry` is:
    a review that dies with the turn has done nothing, so the record outlives it.
    """

    def __init__(self, *, store: PairStore | None = None, clock: Callable[[], float] | None = None) -> None:
        self._store = store or PairStore()
        self._clock = clock or time.time
        self._lock = threading.RLock()
        self._config: dict[str, Any] | None = None

    def configure(self, config: dict[str, Any] | None) -> None:
        self._config = config if isinstance(config, dict) else None

    @property
    def store(self) -> PairStore:
        return self._store

    # -- resolution ------------------------------------------------------

    def resolve(
        self,
        caller_seat: Any,
        *,
        seats: Any = None,
        seat_loader: SeatLoader | None = None,
        rosters: Any = None,
        sections: Any = None,
        catalog: RigCatalog | None = None,
        catalogue: Any = None,
    ) -> PersonaDispatch:
        """Resolve ``engineer@rig`` and ``skeptic@rig`` for *caller_seat*.

        *catalogue* is the tool catalogue both persona grants are resolved
        against, so the narrowing is computed here rather than asserted
        elsewhere.
        """
        engineer = resolve_persona(
            caller_seat,
            ROLE_ENGINEER,
            seats=seats,
            seat_loader=seat_loader,
            rosters=rosters,
            sections=sections,
            catalog=catalog,
            absent_error=ERROR_NO_ENGINEER,
        )
        skeptic = resolve_persona(
            caller_seat,
            ROLE_SKEPTIC,
            seats=seats,
            seat_loader=seat_loader,
            rosters=rosters,
            sections=sections,
            catalog=catalog,
            absent_error=ERROR_NO_SKEPTIC,
        )
        dispatch = PersonaDispatch(
            handle=new_pair_handle(),
            rig=engineer.rig or skeptic.rig or "",
            engineer=engineer,
            skeptic=skeptic,
        )
        if not engineer.resolved:
            dispatch.error = engineer.error
            dispatch.message = engineer.message
            return dispatch
        if not skeptic.resolved:
            # Ambiguity lands here and stays visible as ``ambiguous_role``.
            dispatch.error = skeptic.error
            dispatch.message = skeptic.message
            return dispatch
        try:
            dispatch.engineer_grant = resolve_grant(engineer_grant(catalogue), catalogue)
            dispatch.skeptic_grant = resolve_grant(skeptic_grant(catalogue), catalogue)
        except UnknownGrantTool as exc:
            dispatch.error = ERROR_GRANT_UNKNOWN
            dispatch.message = str(exc)
            return dispatch
        return dispatch

    # -- the gated flow --------------------------------------------------

    def dispatch(
        self,
        *,
        prompt: str,
        run_engineer: Callable[[str], str],
        review: Callable[[str, str], Any],
        caller_seat: Any,
        seats: Any = None,
        seat_loader: SeatLoader | None = None,
        rosters: Any = None,
        sections: Any = None,
        catalog: RigCatalog | None = None,
        catalogue: Any = None,
        dispatch: PersonaDispatch | None = None,
    ) -> PairRecord:
        """Run the pair and return its record.

        *run_engineer* is ``(prompt) -> text``; the engineer's output is staged,
        never returned. *review* is ``(prompt, staged_output) -> verdict`` and is
        the only thing that can release the staged work.

        This is synchronous on purpose — it is the shape the caller of a
        dispatch has, and the durability lives in the record rather than in a
        background thread. A caller that cannot block should stage the pair via
        :meth:`stage` and settle it later with :meth:`review_pair`, which is the
        same code path with the wait in a different place.
        """
        resolved = dispatch or self.resolve(
            caller_seat,
            seats=seats,
            seat_loader=seat_loader,
            rosters=rosters,
            sections=sections,
            catalog=catalog,
            catalogue=catalogue,
        )
        record = self.stage(prompt, dispatch=resolved)
        output = run_engineer(record.prompt)
        record = self.stage_output(record.handle, output)
        return self.review_pair(record.handle, review)

    def stage(self, prompt: str, *, dispatch: PersonaDispatch) -> PairRecord:
        """Create the durable pair record, already carrying both addresses."""
        record = PairRecord(
            handle=dispatch.handle or new_pair_handle(),
            rig=dispatch.rig,
            prompt=str(prompt or ""),
            status=PAIR_STAGED,
            engineer_id=dispatch.engineer.seat_id,
            engineer_address=dispatch.engineer.address,
            skeptic_id=dispatch.skeptic.seat_id,
            skeptic_address=dispatch.skeptic.address,
            error=dispatch.error,
            created_at=self._clock(),
            updated_at=self._clock(),
            config={
                "review_retries": review_retries(self._config),
                "max_in_flight_pairs": max_in_flight_pairs(self._config),
            },
        )
        if not dispatch.dispatchable:
            # No pass is coming, so nothing is ever released. The reason travels
            # with the record rather than being raised at a call site.
            record.status = PAIR_ESCALATED
            record.message = dispatch.withheld_reason or dispatch.message
            record.error = dispatch.error
        self._save(record)
        return record

    def stage_output(self, handle: str, output: str) -> PairRecord:
        """Record the engineer's finished work as **staged**, not delivered."""
        record = self._require(handle)
        if record.status == PAIR_ESCALATED:
            return record
        record.staged = str(output or "")
        record.status = PAIR_STAGED
        record.attempts += 1
        self._save(record)
        return record

    def review_pair(self, handle: str, review: Callable[[str, str], Any]) -> PairRecord:
        """Ask the skeptic, then release or withhold on its verdict.

        This is the gate. ``pass`` releases the staged output; ``fail``
        discards it and hands the findings back to the engineer; a
        fail-closed resolution escalates with nothing released.
        """
        record = self._require(handle)
        if record.status == PAIR_ESCALATED:
            return record
        record.status = PAIR_REVIEWING
        self._save(record)

        verdict, reason = _normalise_verdict(review(record.prompt, record.staged))
        record.verdict = verdict
        record.verdict_reason = reason

        if verdict == "pass":
            # The only branch that opens the gate.
            record.status = PAIR_RELEASED
            self._save(record)
            return record

        # fail, or a review that never produced a verdict: withhold.
        findings = reason or "the skeptic recorded no reason"
        record.findings.append(findings)
        # Discard the work that failed review. It is not released now and it is
        # not available for a later release either — a retry must produce new
        # work, which is the whole difference between a review that gates and one
        # that annotates.
        record.staged = ""
        record.verdict = ""
        record.verdict_reason = ""
        ceiling = int(record.config.get("review_retries") or review_retries(self._config))
        # ``retries`` counts attempts the engineer was *sent back for*, so it is
        # incremented before the ceiling is consulted. The failing review that
        # trips the ceiling is the (ceiling)th attempt, and the pair must say it
        # spent exactly the configured budget rather than one less — otherwise a
        # record that escalated at its ceiling and one that escalated early are
        # indistinguishable from the outside.
        record.retries += 1
        if record.retries >= ceiling:
            record.status = PAIR_ESCALATED
            record.error = (
                f"skeptic withheld the work after {record.retries} attempt(s); "
                f"retry ceiling is {ceiling}"
            )
        else:
            record.status = PAIR_STAGED
        self._save(record)
        return record

    def retry(self, handle: str, run_engineer: Callable[[str], str]) -> PairRecord:
        """Hand the findings back to the engineer for another attempt.

        The engineer *receives* the verdict, so the retry prompt carries it.
        This is the receiving half of the pairing.
        """
        record = self._require(handle)
        if record.status == PAIR_ESCALATED:
            return record
        findings = "\n".join(f"- {item}" for item in record.findings)
        prompt = (
            f"{record.prompt}\n\nA skeptic withheld the previous attempt. "
            f"Findings:\n{findings}\n\nAddress the findings. Do not re-argue them."
        )
        record.prompt = prompt
        output = run_engineer(prompt)
        return self.stage_output(handle, output)

    # -- reads -----------------------------------------------------------

    def get(self, handle: str) -> PairRecord | None:
        """Read a pair by handle. ``None`` when there is no such handle."""
        key = str(handle or "").strip()
        if not _HANDLE_RE.match(key):
            return None
        return self._store.load(key)

    def in_flight(self, rig: str) -> list[PairRecord]:
        """Pairs for *rig* that have not settled, newest first.

        What :func:`max_in_flight_pairs` bounds. Admission is never refused on
        the cap — an over-cap pair is a durable record here, visible and
        cancellable, which is the distinction the delegation registry makes and
        the one that keeps this from reintroducing a silent refusal.
        """
        wanted = str(rig or "")
        cap = max_in_flight_pairs(self._config)
        everything = [
            record
            for record in self._store.iter_all()
            if record.status in {PAIR_STAGED, PAIR_REVIEWING}
            and (not wanted or record.rig == wanted)
        ]
        # Sorted newest-first *before* the cap, so the cap keeps the newest pairs
        # running rather than whichever happened to be written first. That is a
        # policy choice, not a detail: under load the work an operator just asked
        # for is the work they are watching.
        everything.sort(key=lambda record: record.created_at, reverse=True)
        if len(everything) <= cap:
            return everything
        over = everything[:cap]
        logger.info(
            "Persona pairs for rig %r: %d in flight, cap %d; %d further pair(s) "
            "are queued as durable records rather than refused",
            wanted,
            len(over),
            cap,
            len(everything) - cap,
        )
        return over

    def release(self, handle: str) -> str | None:
        """The staged work, **only** when a skeptic passed it.

        Returns ``None`` whenever the answer is withheld, so a caller cannot
        reach the engineer's output by forgetting to check a flag.
        """
        record = self.get(handle)
        if record is None or not record.releasable:
            return None
        return record.staged or None

    def escalation(self, handle: str) -> dict[str, Any] | None:
        """The operator-facing escalation for a withheld pair, or ``None``."""
        record = self.get(handle)
        if record is None or record.status != PAIR_ESCALATED:
            return None
        return {
            "handle": record.handle,
            "rig": record.rig,
            "engineer": record.engineer_address or record.engineer_id,
            "skeptic": record.skeptic_address or record.skeptic_id,
            "verdict": record.verdict or "",
            "findings": list(record.findings),
            "error": record.error or record.message or "",
            "attempts": record.attempts,
            "retries": record.retries,
            "withheld": True,
        }

    def escalate(self, handle: str, reason: str) -> PairRecord | None:
        """Move a pair to escalation with a stated reason. Nothing is released.

        Used when the flow cannot reach a verdict at all — an engineer leg that
        never landed, a resolver that failed partway. The pair still has no
        verdict behind it, so the same rule applies: withheld.
        """
        record = self.get(handle)
        if record is None or record.status == PAIR_ESCALATED:
            return record
        record.status = PAIR_ESCALATED
        record.staged = ""
        record.error = str(reason or "escalated")
        self._save(record)
        return record

    def cancel(self, handle: str) -> bool:
        """Stop a pair. Withheld work is not released by a cancellation."""
        record = self.get(handle)
        if record is None or record.status == PAIR_ESCALATED:
            return False
        record.status = PAIR_ESCALATED
        record.staged = ""
        record.error = "cancelled by the operator"
        self._save(record)
        return True

    # -- internals -------------------------------------------------------

    def _save(self, record: PairRecord) -> None:
        record.updated_at = self._clock()
        self._store.save(record)

    def _require(self, handle: str) -> PairRecord:
        record = self.get(handle)
        if record is None:
            raise KeyError(f"No persona pair with handle {handle!r}.")
        return record


def _normalise_verdict(raw: Any) -> tuple[str, str]:
    """Coerce *review*'s return into ``(pass|fail, reason)``.

    Accepts a mapping, a :class:`~swarm.core.classifier_verdict.ClassifierTurnResult`
    ``payload``, or a bare string. Anything that is not an affirmative verdict
    is a **fail**: a review that could not state its verdict is not a pass, and
    defaulting to pass would make the whole gate decorative.
    """
    if raw is None:
        return "fail", "the skeptic returned no verdict"
    if isinstance(raw, bool):
        return ("pass", "") if raw else ("fail", "the skeptic returned no reason")
    if isinstance(raw, str):
        text = raw.strip()
        lowered = text.lower()
        if lowered in {"pass", "passed", "ok", "yes"}:
            return "pass", ""
        return "fail", text or "the skeptic recorded no reason"
    payload = raw
    if hasattr(raw, "payload") and getattr(raw, "payload", None) is not None:
        payload = raw.payload
    if isinstance(payload, str):
        return _normalise_verdict(payload)
    if isinstance(payload, dict):
        verdict = str(payload.get("verdict") or payload.get("accomplished") or "").strip().lower()
        reason = str(payload.get("reason") or payload.get("findings") or "")
        if verdict in {"pass", "passed", "yes", "ok", "true", "accomplished"}:
            return "pass", reason
        return "fail", reason or payload.get("error") or "the skeptic withheld the work"
    return "fail", "the skeptic returned an unreadable verdict"


_dispatcher: PersonaDispatcher | None = None
_dispatcher_lock = threading.Lock()


def personas() -> PersonaDispatcher:
    """The process-wide dispatcher. One per process."""
    global _dispatcher
    with _dispatcher_lock:
        if _dispatcher is None:
            _dispatcher = PersonaDispatcher()
        return _dispatcher


def _reset_dispatcher() -> None:
    """Drop the singleton. Test seam."""
    global _dispatcher
    with _dispatcher_lock:
        _dispatcher = None


__all__ = [
    "DEFAULT_MAX_INFLIGHT_PAIRS",
    "DEFAULT_REVIEW_RETRIES",
    "ENGINEER_PERSONA_INSTRUCTIONS",
    "ERROR_GRANT_UNKNOWN",
    "ERROR_NO_ENGINEER",
    "ERROR_NO_SKEPTIC",
    "ERROR_NOT_BOUND",
    "ERROR_NO_RIG",
    "ENV_MAX_INFLIGHT",
    "ENV_PAIRS_DIR",
    "ENV_REVIEW_RETRIES",
    "FAIL_CLOSED_ERRORS",
    "PAIR_ESCALATED",
    "PAIR_RELEASED",
    "PAIR_REVIEWING",
    "PAIR_STAGED",
    "SKEPTIC_PERSONA_INSTRUCTIONS",
    "PairRecord",
    "PairStore",
    "PersonaDispatch",
    "PersonaDispatcher",
    "PersonaSeat",
    "build_persona_agent",
    "engineer_address",
    "engineer_grant",
    "max_in_flight_pairs",
    "new_pair_handle",
    "personas",
    "resolve_persona",
    "review_retries",
    "skeptic_address",
    "skeptic_grant",
]
