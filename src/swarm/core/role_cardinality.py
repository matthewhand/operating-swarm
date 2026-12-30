"""Singleton-role enforcement — the durable side of "at most one Primary".

:data:`~swarm.core.roles.registry.SINGLETON_ROLE_IDS` declares *which* roles
are singletons and :func:`~swarm.core.roles.registry.validate_role_cardinality`
decides *whether a given write breaks one*. Neither of them can see the
incumbents, because the registry is a leaf: it must stay importable without
dragging the settings and library stores in behind it. This module is the
bridge — it reads the incumbent set from the stores that already hold it, and
refuses a write that would produce a second holder.

Why application code and not a database constraint
--------------------------------------------------

A ``UniqueConstraint`` is the better answer *when there is a relational row to
put it on*. There is not. A seat's role is not a column: it is
``profile.role`` inside one JSON blob per agent in ``agent_settings.json``,
and — for Add-agent seats created from a recipe — a ``role`` key on a row of
``blueprint_library.json``. The only Django model in the neighbourhood is
:class:`~swarm.models.preferences.UserPreference`, a single ``values`` JSON
column, and a unique constraint over a key inside a JSON blob needs a
generated column plus an index, i.e. a new table and a migration. Adding that
table would be a *fourth* store for "what role does this seat hold", which is
the thing that has to shrink rather than grow; the three that already exist
are being collapsed for exactly that reason. So the constraint is applied
where the write actually happens, and the rule itself lives in one pure
function both halves can ask.

What that costs, stated plainly
-------------------------------

Two requests that race can both read "nobody holds Primary" and both write.
The check is therefore only as strong as the critical section around it, so
this module exports :func:`role_write_lock` and every caller holds it across
**the read, the decision and the write** — never across the check alone. The
lock is an exclusive `filelock.FileLock` on a sibling lock file:
two threads in one process contend exactly as two worker processes do,
and it is released when the holder exits (or the process dies).
In-process ``threading.Lock`` would not cover the second case at all, and a
lock only around the check would be the "passes twice, fails once" bug this
module exists to prevent.

A contended write fails loudly rather than silently merging: the loser gets
the ordinary refusal naming the seat that won, which is the same answer a
user who tried twice in a row by hand gets.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from filelock import FileLock

from swarm.core.roles.registry import (
    SINGLETON_ROLE_IDS,
    is_retired_role,
    is_singleton_role,
    resolve_role_identity,
    validate_retired_role_assignment,
    validate_role_cardinality,
)

logger = logging.getLogger(__name__)

__all__ = [
    "LOCK_SUFFIX",
    "declared_seat_roles",
    "role_holders",
    "role_write_lock",
    "settings_role_lock",
    "singleton_role_holder",
    "reject_duplicate_singleton_role",
]

#: Suffix of the advisory lock file guarding a settings-store write.
LOCK_SUFFIX = ".role-lock"


@contextmanager
def settings_role_lock(store_path: str | os.PathLike[str]) -> Iterator[None]:
    """Hold an exclusive advisory lock for *store_path*'s read-modify-write.

    Blocking acquire with no timeout via ``filelock.FileLock`` so the same
    path works on Windows (no ``fcntl``) and on POSIX. A non-blocking
    acquire that gives up would be the "second attempt quietly succeeded"
    failure this exists to prevent.
    """
    lock_path = Path(f"{store_path}{LOCK_SUFFIX}")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with FileLock(str(lock_path)):
        yield


def _canonical(value: Any) -> str:
    """Role key in the form the registry compares."""
    return str(value or "").strip().lower().replace(" ", "_").replace("-", "_")


def _read_settings_role_decisions(path: str | os.PathLike[str]) -> dict[str, str | None]:
    """``seat id -> recorded role decision`` from an ``agent_settings.json`` on disk.

    Read straight off the filesystem rather than through ``agent_settings``'
    in-process cache: the caller holds :func:`settings_role_lock`, so the file
    on disk is the freshest answer available, and a cache entry populated by
    a writer that has not taken this lock could hide the incumbent the check
    is looking for. Same file, same shape, no second source of truth.

    The value is the **three-way** answer from
    :func:`swarm.core.agent_profile.role_decision_from_row`, so a seat that
    explicitly cleared its role is present with ``""`` and a seat that has never
    decided is absent. Returning only non-blank roles, as this reader used to, is
    precisely what let a declaration resurrect a cleared role: the cleared seat
    dropped out of the map and the design/library ``setdefault`` filled it back
    in.
    """
    from swarm.core.agent_profile import role_decision_from_row

    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    agents = raw.get("agents") if isinstance(raw, dict) else None
    if not isinstance(agents, dict):
        return {}
    out: dict[str, str | None] = {}
    for seat_id, row in agents.items():
        decision = role_decision_from_row(row)
        if decision is None:
            continue
        out[str(seat_id)] = _canonical(decision)
    return out


def _read_library_roles() -> dict[str, str]:
    """``seat id -> canonical role`` from the Add-agent blueprint library.

    Custom rail seats carry their own ``role`` field, so a recipe row that
    declares Primary is an incumbent the settings store cannot see. Reading it
    here is what makes "one OS Bot" mean one OS Bot across both stores rather
    than one per store.
    """
    try:
        from swarm.views.blueprint_library_views import get_user_blueprint_library

        library = get_user_blueprint_library() or {}
    except Exception:  # pragma: no cover - a broken library must not block a write
        logger.warning("blueprint library unreadable while checking role cardinality", exc_info=True)
        return {}
    custom = library.get("custom") if isinstance(library, dict) else None
    if not isinstance(custom, list):
        return {}
    out: dict[str, str] = {}
    for row in custom:
        if not isinstance(row, dict):
            continue
        seat_id = str(row.get("id") or "").strip()
        role = _canonical(row.get("role"))
        if seat_id and role:
            out[seat_id] = role
    return out


def _read_design_roles() -> dict[str, str]:
    """``seat id -> canonical role`` declared by the Agent Router designer store.

    ``router_designs.json`` is a **declaration**, not an owner: it holds the role a
    seat was created with, and ``upsert_design`` seeds that role into the canonical
    owner (``agent_settings`` profile.role) the first time. It is read here so a
    seat created before the canonical owner existed is still an incumbent — or
    "one OS Bot" would mean one per store, which is the split this module exists
    to prevent. Once a seat has recorded a decision this value is outranked by it,
    clear included; see :func:`role_holders`.
    """
    try:
        from swarm.core.router_designs import load_designs

        designs = load_designs()
    except Exception:  # pragma: no cover - a broken store must not block a write
        logger.warning("router designs unreadable while checking role cardinality", exc_info=True)
        return {}
    out: dict[str, str] = {}
    for row in designs:
        if not isinstance(row, dict):
            continue
        seat_id = str(row.get("agent_id") or "").strip()
        role = _canonical(row.get("role"))
        if seat_id and role:
            out[seat_id] = role
    return out


def declared_seat_roles() -> dict[str, str]:
    """``seat id -> canonical role`` for every **creation-time declaration**.

    The designer store and the Add-agent library are declarations, not owners: a
    seat's role may only come from here while that seat has never decided one.
    Reading both is what makes "one OS Bot" mean one OS Bot across every store
    rather than one per store, and it is the same map
    :func:`swarm.core.agent_settings.canonical_seat_role_for` falls back to.

    Callers that loop over a roster should read this **once** and pass the map in,
    rather than re-reading both stores per seat.
    """
    merged: dict[str, str] = dict(_read_library_roles())
    for seat_id, role in _read_design_roles().items():
        merged.setdefault(seat_id, role)
    return merged


def role_holders(*, settings_path: str | os.PathLike[str] | None = None) -> dict[str, str]:
    """Every seat that currently carries a role, from every durable store.

    ``settings_path`` defaults to the live settings file and exists so a test
    can point the reader at a fixture instead of the developer's real config.

    Precedence is one rule, applied in one place: the canonical owner's recorded
    decision wins — including a decision to hold **no** role, which removes the
    seat from this map and with it the slot the seat used to occupy. Only a seat
    with no recorded decision takes its role from a declaration. Returned values
    stay non-blank, so this map is still exactly "the seats that hold a role",
    which is what the singleton rules and the role picker ask for.
    """
    if settings_path is None:
        from swarm.core.agent_settings import settings_path as live_settings_path

        settings_path = live_settings_path()
    merged: dict[str, str] = declared_seat_roles()
    for seat_id, decided in _read_settings_role_decisions(settings_path).items():
        if decided:
            merged[seat_id] = decided
        else:
            merged.pop(seat_id, None)
    return merged


def singleton_role_holder(
    role: Any,
    *,
    exclude_agent_id: Any = None,
    settings_path: str | os.PathLike[str] | None = None,
) -> str | None:
    """Id of the seat that already holds the singleton *role*, else ``None``.

    The read side of the same question :func:`reject_duplicate_singleton_role`
    answers, for callers that want to *offer* rather than refuse — which is
    what the role picker does.

    **Identity is resolved on both sides**, through the registry's
    :func:`~swarm.core.roles.registry.resolve_role_identity`: a seat holding the
    retired ``support`` is an incumbent for ``primary`` because that is the role
    it is, and an offer the picker makes while this returns ``None`` is an offer
    the write below will refuse.
    """
    key = resolve_role_identity(role)
    if not is_singleton_role(key):
        return None
    excluded = str(exclude_agent_id or "").strip()
    for seat_id, held in sorted(role_holders(settings_path=settings_path).items()):
        if resolve_role_identity(held) != key:
            continue
        if excluded and seat_id == excluded:
            continue
        return seat_id
    return None


def reject_duplicate_singleton_role(
    role: Any,
    agent_id: Any,
    *,
    settings_path: str | os.PathLike[str] | None = None,
) -> str | None:
    """Return an error message when *role* is already held by another seat.

    ``None`` means the write is fine. Callers that write durably must hold
    :func:`settings_role_lock` (or :func:`role_write_lock`) across this call
    *and* their write — the answer here is only valid for as long as nobody
    else takes the lock.

    The role is resolved to its identity before the set is consulted, so a seat
    carrying the retired spelling of a singleton role is already its
    incumbent. Guarding on the raw key instead is what let a ``support`` seat and
    a ``primary`` seat both land.
    """
    key = resolve_role_identity(role)
    if key not in SINGLETON_ROLE_IDS:
        return None
    return validate_role_cardinality(
        key,
        assignee_id=agent_id,
        holders=role_holders(settings_path=settings_path),
    )


def reject_retired_role_assignment(
    role: Any,
    agent_id: Any,
    settings_path: str | os.PathLike[str] | None = None,
) -> str | None:
    """Return an error message when *role* would newly assign a retired role.

    The store-backed counterpart to
    :func:`~swarm.core.roles.registry.validate_retired_role_assignment`, in the
    same shape as :func:`reject_duplicate_singleton_role`: it reads the incumbent
    roles through :func:`role_holders` and hands them to the pure rule, so the
    decision is unit-testable and the caller keeps ownership of its own write.

    ``agent_id`` is the seat the write is about, and it is the exemption: a
    no-op re-save of the role that seat already holds is not a new assignment.
    No lock is required, and deliberately none is taken — the gate only ever
    *refuses*, so the worst a race can produce is one extra retired assignment
    for an operator to clear, never a corrupted store or a broken singleton.

    **Retirement is asked about the stored spelling, not the identity.** What is
    refused is a seat *taking on* ``support``; the seat that already carries it
    keeps carrying it, which is why this cannot resolve through
    :func:`resolve_role_identity` the way the singleton checks do.
    """
    key = _canonical(role)
    if not key or not is_retired_role(key):
        return None
    return validate_retired_role_assignment(
        key,
        assignee_id=agent_id,
        holders=role_holders(settings_path=settings_path),
    )


@contextmanager
def role_write_lock(store_path: str | os.PathLike[str] | None = None) -> Iterator[None]:
    """Hold the advisory lock guarding whichever store is about to be written.

    A named alias for :func:`settings_role_lock` so a caller that is not
    otherwise thinking about ``agent_settings`` reads as what it is — the
    lock around a role write — rather than reaching for a store-specific
    detail. Defaults to the live settings path.
    """
    if store_path is None:
        from swarm.core.agent_settings import settings_path as live_settings_path

        store_path = live_settings_path()
    with settings_role_lock(store_path):
        yield
