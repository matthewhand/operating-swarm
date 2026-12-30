"""Durable role wiring — the stored shape of a consumer -> provider edge map.

A role (``suggestions``, ``skeptic``, ``gate``, …) is a badge on the provider
agent, but it only does work once other agents are wired to consume it. That
wiring is the value this module defines::

    {"charles": {"suggestions": ["codey", "stewie"]}}

The browser used to keep it in ``localStorage`` under ``swarm_role_consumers``,
which meant a wiring configured on one machine was invisible to every other
browser and nothing on the server could see it. It now lives in the
``UserPreference`` JSON bag under :data:`ROLE_ASSIGNMENTS_KEY`, the same place
the other durable per-operator UI knobs live (``rail_sections``, ``theme``, …).

**Scope: storage plus two named readers, and nothing else.** No run here decides
whether a wiring is *used* when a turn is dispatched, and this module still
imports no Django: it owns the stored shape, not the store. Two owners outside
this file now read the map, and both are narrow:

* :func:`swarm.core.pr_review_routine.skeptic_providers` resolves the one seat
  assigned ``skeptic`` for a PR-review gate.
* :func:`swarm.core.suggestions.suggestions_sources` resolves which seats may
  answer one consumer's suggestion chips.

Turn routing for every other role still consults nothing here.

**An empty consumer list is a disconnect, not an omission.** ``{"seat":
{"suggestions": []}}`` means the operator unwired that edge, and it is stored and
read as such. Dropping it would make "unwired" and "never wired" the same stored
fact, which is the one distinction a disconnect has to survive: an edge erased on
write cannot be observed, so no reader can tell the operator apart from a seat
that was never configured. Self-wiring normalizes to the same shape — an agent
consuming its own role connects to nothing — which is why it is kept as an empty
list rather than refused.

Two readers, deliberately different:

* :func:`validate_role_assignments` is the **writer**. It raises
  :class:`RoleAssignmentError` on anything it cannot store, naming the offending
  edge. A typo'd role or a misspelled field is an error, never a silent no-op —
  a wire-up that quietly does nothing is the failure mode this is here to avoid.
* :func:`normalize_role_assignments` is the **reader**. It never raises: a
  corrupt or hand-edited row must not be able to wedge the whole preferences
  row, so it keeps the well-formed edges and drops the rest. It is *always*
  paired with :func:`role_assignment_problems`, and the preferences payload
  publishes both — because "nothing wired" and "the read failed" are different
  states and a caller must be able to tell them apart. Reading a damaged row as
  an empty map is the same class of bug as a notice-mode fallback resolving the
  wrong way: the system looks configured when it is not.

The role vocabulary is not defined here. Canonical roles come from
:data:`swarm.core.agent_roles.CANONICAL_ROLES` and operator-registered custom
roles from the same ``ROLE_REGISTRY``; aliases are accepted on write and
canonicalized so one role cannot be filed under two spellings.
"""

from __future__ import annotations

from typing import Any

from swarm.core.agent_roles import ROLE_ALIASES, ROLE_REGISTRY

#: Preferences-bag key. Mirrored by the frontend as ``role_assignments``.
ROLE_ASSIGNMENTS_KEY = "role_assignments"

#: Derived-only field in the GET payload: why the stored value is not clean.
#: Never stored — a *read* is allowed to report damage it cannot repair.
ROLE_ASSIGNMENTS_PROBLEMS_KEY = "role_assignments_problems"

# Bounds. The wiring map is one JSON blob in one column, not a table, so it
# needs a ceiling a request cannot blow past.
MAX_PROVIDERS = 500
MAX_CONSUMERS_PER_EDGE = 200
MAX_PROVIDER_ID_LEN = 255

EMPTY_ROLE_ASSIGNMENTS: dict[str, dict[str, list[str]]] = {}


class RoleAssignmentError(ValueError):
    """One reason a submitted wiring map cannot be stored.

    The message is the caller-facing 400 text, so it names the offending edge
    rather than saying "invalid input".
    """


def known_role(role: str) -> str | None:
    """Canonical id for `role` if it is in the role registry, else ``None``.

    Aliases resolve (``cos`` -> ``chief_of_staff``) so a UI that offers an
    alias spelling files the edge under one name. Anything else — including a
    near-miss typo — is not a role, and is rejected rather than defaulted to
    ``default``: ``rig_addresses`` resolves honestly and never guesses, and a
    wiring map is the same kind of address.
    """
    key = str(role or "").strip().lower().replace(" ", "_").replace("-", "_")
    if not key:
        return None
    if key in ROLE_REGISTRY:
        return key
    return ROLE_ALIASES.get(key)


def _clean_provider_id(provider: Any) -> str | None:
    if not isinstance(provider, str):
        return None
    trimmed = provider.strip()
    if not trimmed or len(trimmed) > MAX_PROVIDER_ID_LEN:
        return None
    return trimmed


def _clean_consumers(raw: Any) -> tuple[list[str] | None, str | None]:
    """Return ``(consumer_ids, problem)`` — exactly one of the two is set."""
    if not isinstance(raw, list):
        return None, "must be a list of agent ids"
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            return None, "must be a list of agent ids"
        trimmed = item.strip()
        if not trimmed:
            return None, "must be a list of non-blank agent ids"
        if len(trimmed) > MAX_PROVIDER_ID_LEN:
            return None, f"consumer id longer than {MAX_PROVIDER_ID_LEN} characters"
        if trimmed in seen:
            continue
        seen.add(trimmed)
        out.append(trimmed)
    if len(out) > MAX_CONSUMERS_PER_EDGE:
        return None, f"more than {MAX_CONSUMERS_PER_EDGE} consumers on one edge"
    return out, None


def validate_role_assignments(raw: Any) -> dict[str, dict[str, list[str]]]:
    """Return the storable wiring map, or raise :class:`RoleAssignmentError`.

    Rejected outright, never ignored:

    * a payload that is not an object,
    * a provider id that is not a non-blank string within :data:`MAX_PROVIDER_ID_LEN`,
    * a role outside the role registry (aliases are canonicalized, not refused),
    * a consumer list that is not a list of non-blank strings,
    * a map with more than :data:`MAX_PROVIDERS` providers.

    Self-wiring is *normalized* away rather than rejected: an agent consuming
    its own role is a property of the edge, not a malformed request, and the
    existing store has always dropped it.
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise RoleAssignmentError(
            f"{ROLE_ASSIGNMENTS_KEY} must be an object of provider id -> role -> consumer ids."
        )
    if len(raw) > MAX_PROVIDERS:
        raise RoleAssignmentError(
            f"{ROLE_ASSIGNMENTS_KEY} has {len(raw)} providers; the limit is {MAX_PROVIDERS}."
        )
    out: dict[str, dict[str, list[str]]] = {}
    for provider, roles in raw.items():
        provider_id = _clean_provider_id(provider)
        if provider_id is None:
            raise RoleAssignmentError(
                f"{ROLE_ASSIGNMENTS_KEY} has an unusable provider id: {provider!r}."
            )
        if not isinstance(roles, dict):
            raise RoleAssignmentError(
                f"{ROLE_ASSIGNMENTS_KEY}[{provider_id!r}] must be an object of role -> consumer ids."
            )
        role_map: dict[str, list[str]] = {}
        for role, consumers in roles.items():
            canonical = known_role(role)
            if canonical is None:
                raise RoleAssignmentError(
                    f"{ROLE_ASSIGNMENTS_KEY}[{provider_id!r}][{role!r}] is not a known role."
                )
            ids, problem = _clean_consumers(consumers)
            if problem is not None:
                raise RoleAssignmentError(
                    f"{ROLE_ASSIGNMENTS_KEY}[{provider_id!r}][{canonical!r}] {problem}."
                )
            kept = [ident for ident in ids or [] if ident != provider_id]
            # An explicitly empty consumer list is a *disconnect*, not an
            # omission, so it is stored. See the module docstring.
            role_map[canonical] = kept
        if role_map:
            out[provider_id] = role_map
    return out


def role_assignment_problems(raw: Any) -> list[str]:
    """Every reason `raw` is not a clean wiring map. Empty when it is.

    Two passes rather than a ``(value, problems)`` tuple so the reader keeps the
    shape every other normalizer in this package has, and so the payload can
    report damage for a value it also normalized.
    """
    if raw is None:
        return []
    if not isinstance(raw, dict):
        return [f"{ROLE_ASSIGNMENTS_KEY} is not an object."]
    problems: list[str] = []
    if len(raw) > MAX_PROVIDERS:
        problems.append(
            f"{ROLE_ASSIGNMENTS_KEY} has {len(raw)} providers; the limit is {MAX_PROVIDERS}."
        )
    for provider, roles in raw.items():
        provider_id = _clean_provider_id(provider)
        if provider_id is None:
            problems.append(f"unusable provider id: {provider!r}.")
            continue
        if not isinstance(roles, dict):
            problems.append(f"{provider_id}: not an object of role -> consumer ids.")
            continue
        for role, consumers in roles.items():
            canonical = known_role(role)
            if canonical is None:
                problems.append(f"{provider_id}[{role!r}]: not a known role.")
                continue
            ids, problem = _clean_consumers(consumers)
            if problem is not None:
                problems.append(f"{provider_id}[{canonical}]: {problem}.")
    return problems


def normalize_role_assignments(raw: Any) -> dict[str, dict[str, list[str]]]:
    """Best-effort wiring map: keep the well-formed edges, drop the rest.

    Never raises — a corrupt client payload must not wedge the preferences row,
    exactly as ``normalize_rail_sections`` does for the sidepane layout. Pair it
    with :func:`role_assignment_problems` so the drop is reported rather than
    silent.
    """
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, list[str]]] = {}
    for provider, roles in raw.items():
        provider_id = _clean_provider_id(provider)
        if provider_id is None or not isinstance(roles, dict):
            continue
        role_map: dict[str, list[str]] = {}
        for role, consumers in roles.items():
            canonical = known_role(role)
            if canonical is None:
                continue
            ids, problem = _clean_consumers(consumers)
            if problem is not None:
                # ``[]`` is not a problem: it is the disconnect, and it is
                # reported by neither ``validate`` nor ``normalize``.
                continue
            kept = [ident for ident in ids if ident != provider_id]
            # Same rule as the writer: a stored empty list is the disconnect.
            role_map[canonical] = kept
        if role_map:
            out[provider_id] = role_map
    return out


__all__ = [
    "EMPTY_ROLE_ASSIGNMENTS",
    "MAX_CONSUMERS_PER_EDGE",
    "MAX_PROVIDERS",
    "MAX_PROVIDER_ID_LEN",
    "ROLE_ASSIGNMENTS_KEY",
    "ROLE_ASSIGNMENTS_PROBLEMS_KEY",
    "RoleAssignmentError",
    "known_role",
    "normalize_role_assignments",
    "role_assignment_problems",
    "validate_role_assignments",
]
