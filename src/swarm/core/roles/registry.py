"""Role registry (REQ-852) — one source of truth for role metadata.

``ROLE_REGISTRY`` maps canonical role ids to ``Role`` instances. The parallel
tables that used to live in ``agent_roles.py`` (badges, CSS classes, aliases,
mechanisms, allow-all) now **derive** from the registry; ``agent_roles.py``
re-exports them for backward compatibility so existing imports keep working.

Adding a role = one class + one ``@register_role`` entry. No FE table edits:
the FE hydrates from ``/v1/roles/`` (which serves ``describe()``) with the
hardcoded map as offline fallback only.
"""

from __future__ import annotations

from typing import Any

from swarm.core.roles.base import Role

__all__ = [
    "ABSORBED_ROLE_IDS",
    "API_ONLY_ROLE_IDS",
    "RETIRED_ROLE_IDS",
    "ROLE_REGISTRY",
    "SINGLETON_ROLE_IDS",
    "is_retired_role",
    "is_singleton_role",
    "register_role",
    "resolve_role_identity",
    "unregister_role",
    "get_role",
    "all_roles",
    "SUPPORT_ROLE_SEAT_KINDS",
    "SUPPORT_ROLE_KIND_ERROR",
    "ROLE_CHAT_ROW_PREFIX",
    "TEAM_CHAT_ROLE_INCAPABLE_SEAT_KINDS",
    "TEAM_CHAT_ROLE_KIND_ERROR",
    "validate_role_for_kind",
    "validate_role_cardinality",
    "role_seat_kind_for",
]

ROLE_REGISTRY: dict[str, Role] = {}


def register_role[RoleT: (Role, type[Role])](role_cls: RoleT) -> RoleT:
    """Register a ``Role`` instance or subclass under its ``id``.

    Usable as a class decorator — returns *role_cls* unchanged so the
    decorated name stays bound to the class.
    """
    candidate: Role | type[Role] = role_cls
    instance = candidate() if isinstance(candidate, type) else candidate
    if not instance.id:
        raise ValueError("Role subclass must set id")
    ROLE_REGISTRY[instance.id] = instance
    return role_cls


def unregister_role(role_id: str) -> Role | None:
    """Unregister a role by *role_id*, returning the removed Role or None."""
    return ROLE_REGISTRY.pop(role_id, None)


def get_role(role_id: str) -> Role | None:
    """Registered role for *role_id*, or ``None`` when unknown."""
    return ROLE_REGISTRY.get(role_id)


def all_roles() -> list[Role]:
    """Registered roles in canonical (registry insertion) order."""
    return list(ROLE_REGISTRY.values())


# the support role leans on structured function-calling / tool hooks
# that only API-kind seats have, so other kinds cannot carry it.
SUPPORT_ROLE_SEAT_KINDS = frozenset({"api", "blueprint"})

SUPPORT_ROLE_KIND_ERROR = "Support role is exclusively available to API agents."

#: Roles that lean on the same swarm-side machinery Support does, so the same
#: seat-kind restriction applies. Declared as a set of ids rather than another
#: ``role == "support"`` branch in :func:`validate_role_for_kind` so adding an
#: API-only role is one entry here and not a second copy of the rule.
#:
#: ``primary`` belongs here because it *absorbs* Support's lifecycle/create/
#: inbox tooling — a seat that cannot run swarm-side tool hooks cannot own
#: that tooling, whatever its badge says.
API_ONLY_ROLE_IDS = frozenset({"support", "primary"})

#: Roles at most **one seat** may hold, anywhere in the install.
#:
#: ``primary`` is the day-to-day hub: one inbox of operator intent and one
#: place that decides what to surface. Two of them is not a busier hub, it is
#: an ambiguous one — and ``role@rig`` resolution would report
#: ``ambiguous_role`` on every ask. See :func:`validate_role_cardinality` for
#: where the rule is decided and :mod:`swarm.core.role_cardinality` for the
#: store readers that enforce it on the write.
SINGLETON_ROLE_IDS = frozenset({"primary"})

#: Roles superseded by another role. They stay **registered** so an install
#: that already holds one keeps resolving its badge, its lifecycle tools and
#: its stored assignments, but they are no longer offered for new assignment.
#: Removing them from the registry instead would silently re-label every seat
#: that still carries one, which is a migration nobody asked for here.
#:
#: **Retired is not the same fact as absorbed.** This set answers one question
#: only — "may this still be assigned?" — and it says nothing about whether the
#: role still exists as a role. What a retired role became, and *in which sense*,
#: is :data:`ABSORBED_ROLE_IDS`; a role can be listed here and still be its own
#: role for identity, cardinality and ``role@rig``.
RETIRED_ROLE_IDS = frozenset({"support", "chief_of_staff"})

#: Retired role id -> the role whose **identity** it absorbed.
#:
#: An alias is not a synonym: it is a second name for a role that already
#: exists. So wherever identity is *compared* the two names have to be one
#: value first, or the promise above that a retired role keeps resolving is
#: false at the one place a second holder can be created —
#: :func:`validate_role_cardinality` accepts a seat storing ``support`` and a
#: second seat holding ``primary``, so the install holds two seats the registry
#: says are one role and which one a hub address reaches depends on the spelling
#: that was typed.
#:
#: **Declared once, here.** The SPA reads a served copy of this map
#: (``webui/frontend/src/lib/roleAbsorbedRoles.json``), ``agentRoles.ts``
#: resolves through the same entries, and ``tests/core/test_primary_role_2057.py``
#: fails when the copy and this map disagree — so neither side keeps a list of
#: its own and neither can drift without turning a test red.
#:
#: ``chief_of_staff`` is **deliberately absent**, and that absence is the point.
#: CoS retired for the same reason Support did, but it only ever *shared*
#: Primary's machinery — the API-only seat-kind rule in
#: :data:`API_ONLY_ROLE_IDS`, the lifecycle and topology tools, badge resolution.
#: Sharing machinery is not identity: a CoS seat is not the hub, and putting it
#: in this map would make it one, inherit Primary's singleton, and answer
#: ``primary@rig`` as though an install had two hubs.
ABSORBED_ROLE_IDS: dict[str, str] = {"support": "primary"}


def _role_key(value: Any) -> str:
    """Canonical role id for *value*, or the normalized key when unknown.

    An alias has to resolve, not just a canonical id: the store and the API
    both accept ``os_bot`` / ``cos`` / ``helper``, and a gate that compared
    only against ``SINGLETON_ROLE_IDS`` would let every alias spelling walk
    straight past it. Resolution walks the registered roles' own ``aliases``
    tuples rather than importing :mod:`swarm.core.agent_roles`, which imports
    this module — that would be a cycle.
    """
    key = str(value or "").strip().lower().replace(" ", "_").replace("-", "_")
    if not key or key in ROLE_REGISTRY:
        return key
    for role_id, role in ROLE_REGISTRY.items():
        aliases = {str(alias).strip().lower() for alias in getattr(role, "aliases", ()) or ()}
        if key in aliases:
            return role_id
    return key


def resolve_role_identity(value: Any) -> str:
    """The role id *value* denotes, for every identity comparison.

    :func:`_role_key` answers "which registered role is this spelling of?"; this
    answers the next question — "and which role is that role, today?" — which is
    what :data:`ABSORBED_ROLE_IDS` records. It is **read-time** resolution: a seat
    keeps the spelling it was assigned, and nothing here rewrites what is stored.

    Resolve before comparing identity, never after. A comparison over stored
    spellings lets a seat holding the retired ``support`` and a seat holding
    ``primary`` both pass a uniqueness check while the registry says they are one
    role: two seats, one role, and no refusal at the write that created the
    second one.

    Aliases first, then absorption, then the fixed point: absorption is a map, so
    a chain is possible, and a cycle must terminate rather than hang a settings
    write that is only trying to decide whether to refuse it.
    """
    key = _role_key(value)
    seen: set[str] = set()
    while key in ABSORBED_ROLE_IDS and key not in seen:
        seen.add(key)
        key = _role_key(ABSORBED_ROLE_IDS[key])
    return key


def is_retired_role(role: Any) -> bool:
    """True when *role* is superseded and must not be newly assigned."""
    return _role_key(role) in RETIRED_ROLE_IDS


def is_singleton_role(role: Any) -> bool:
    """True when at most one seat may hold *role*.

    Resolved through :func:`resolve_role_identity` first, because a singleton
    role's retired spelling is the same role: ``support`` was a rename of
    ``primary``, so ``support`` is a singleton and a support seat is an
    incumbent. Comparing the canonical id only would let exactly the pair the
    registry calls one role pass a check whose whole subject is uniqueness.
    """
    return resolve_role_identity(role) in SINGLETON_ROLE_IDS


def validate_role_cardinality(
    role: Any,
    *,
    assignee_id: Any,
    holders: Any = (),
) -> str | None:
    """Return an error message when *role* would break singleton cardinality.

    **This is the one place role cardinality is decided**, for the same reason
    :func:`validate_role_for_kind` owns seat-kind validity: the store-backed
    write and the editor's suppression must ask the same question or one of
    them will advertise a configuration the server refuses.

    Pure on purpose. ``holders`` is the incumbent set the caller already read
    from the durable store — a mapping of seat id to that seat's role as
    stored. The module never reads a store itself, so this stays decidable in
    a unit test and so a caller can hold its own lock across the read *and*
    the write without a half-checked answer leaking out.

    **Both sides are resolved before they are compared.** An incumbent stored
    under an alias spelling (``os_bot``) or under a spelling the role has since
    absorbed (``support``) is still an incumbent, so the pair a comparison over
    raw strings would call different is one role here — which is the difference
    between refusing the second ``primary`` and quietly writing a second seat
    holding a role the registry says only one seat may hold.

    ``holders`` is keyed by seat id; **the assignee is excluded by id**, not by
    role, because re-saving an unrelated field on the seat that already holds
    the role is not a second assignment. A caller that cannot exclude the
    assignee must not pass its own id here — the honest answer for "I do not
    know who else holds it" is a refusal, which is why there is no
    ``holders=None`` "assume nobody holds it" mode.
    """
    key = resolve_role_identity(role)
    if not key or key == "default" or key not in SINGLETON_ROLE_IDS:
        return None
    assignee = str(assignee_id or "").strip()
    for seat_id, held in dict(holders or {}).items():
        if str(seat_id or "").strip() == assignee:
            continue
        if resolve_role_identity(held) == key:
            label = _role_display_name(key)
            return (
                f"{label} is a singleton role: seat {str(seat_id).strip()!r} already "
                f"holds it. Clear it there before assigning {label} here."
            )
    return None


def retired_role_assignment_error(role: Any) -> str:
    """The one piece of copy that explains a refused retired-role assignment.

    Four things have to be in it, because each one is a question an operator
    would otherwise have to ask the tracker: which role this is (the badge, not
    the slug), that it is **retired** rather than merely invalid, what absorbed
    it, and what to do instead — including the fact that a seat which already
    carries it is left alone.
    """
    key = _role_key(role)
    label = _role_display_name(key)
    return (
        f"{label} is a retired role, absorbed by Primary. Assign Primary instead. "
        f"A seat that already carries {label} keeps it until that role is cleared there."
    )


def validate_retired_role_assignment(
    role: Any,
    *,
    assignee_id: Any,
    holders: Any = (),
) -> str | None:
    """Return an error message when *role* would be a NEW retired-role assignment.

    **This is the one place retirement is enforced on a durable write**, for the
    same reason :func:`validate_role_for_kind` owns seat-kind validity and
    :func:`validate_role_cardinality` owns singleton cardinality: the picker, the
    settings API and any future writer must ask the same question, or one of them
    will offer a configuration the store refuses.

    :data:`RETIRED_ROLE_IDS` documents *why* a retired role stays registered — so
    an install that already holds one keeps resolving its badge, its wiring and
    its lifecycle tools. What was missing is the other half: nothing stopped a
    **new** assignment, so a settings write of ``{"role": "support"}`` still
    created the next Support seat the hub consolidation exists to end (#1762).

    **"The seat already holds it" is the whole behaviour**, and it is decided by
    id: a no-op re-save of the role a seat already carries is not a new
    assignment — the browser synthesises a starter Support seat client-side, and
    an ordinary save of that seat has to keep working — while every other seat is
    refused, however it spells the role. ``holders`` is the incumbent map the
    caller already read (``role_holders()``), exactly as for
    :func:`validate_role_cardinality`; both sides resolve through
    :func:`_role_key`, so ``helper`` is Support and an incumbent stored under an
    alias spelling is still an incumbent.

    Clearing is never gated here: an empty or absent role *removes* an
    assignment, and that is how an operator retires a legacy seat.
    """
    key = _role_key(role)
    if not key or key not in RETIRED_ROLE_IDS:
        return None
    assignee = str(assignee_id or "").strip()
    for seat_id, held in dict(holders or {}).items():
        if str(seat_id or "").strip() == assignee and _role_key(held) == key:
            return None
    return retired_role_assignment_error(key)


def _role_display_name(role_id: str) -> str:
    """Operator-facing word for a role id — the badge when there is one."""
    role = ROLE_REGISTRY.get(role_id)
    if role is None:
        return role_id
    return str(getattr(role, "badge", None) or getattr(role, "label", None) or role_id)

# D.14/D.15/D.16 — a team roster and a dedicated chat session own no
# role of their own, so no role may be written onto either.
#
# ``team`` is a routing ``SeatKind`` (``core.seat_kind``). ``chat`` is NOT: a
# dedicated chat is a *session* over an existing seat, and it is named by the
# rail's own ``chat:<agentId>:<sessionId>`` row id (``lib/railChatRows.ts``) —
# the same prefix the SPA already uses. It is listed here so the role rule can
# name it without a second identity system, and so a chat write is rejected
# rather than silently ignored.
TEAM_CHAT_ROLE_INCAPABLE_SEAT_KINDS = frozenset({"team", "chat"})

TEAM_CHAT_ROLE_KIND_ERROR = (
    "Teams and chat sessions cannot be assigned a role. "
    "A role belongs to an individual agent seat; open the team or chat's "
    "owning agent to set one."
)

#: The rail row prefix that marks a dedicated chat session. Mirrors
#: ``RAIL_CHAT_ROW_PREFIX`` in ``webui/frontend/src/lib/railChatRows.ts``.
ROLE_CHAT_ROW_PREFIX = "chat:"


def role_seat_kind_for(agent_id: Any, *, explicit: str | None = None) -> str:
    """The seat kind *for role purposes* that *agent_id* addresses.

    This is a **classifier**, not the rule: it exists so every caller asks
    the same question ("what kind of thing is being written?") and then hands
    the answer to :func:`validate_role_for_kind`, which is the only place the
    answer becomes a rejection. Adding a call site must never mean writing a
    second copy of the rule.

    Resolution order:

    * a ``chat:`` row id → ``chat`` (a dedicated chat session, §C)
    * otherwise the routing seat kind (``core.seat_kind``), which already
      peels ``blueprint:`` and understands ``team:`` / ``cli:`` / remote ids.

    An explicit kind is only a *tie-break* among the routing seat kinds, and
    never for ``team``/``chat``: those two are identities carried by the ID
    itself, so honouring an explicit hint for them would let a caller label a
    plain api seat as a team (suppressing a field that should show) or a real
    team as an api seat (advertising a role the write would then be refused
    for). The routing classifier wins, so the two answers cannot disagree.
    """
    raw = str(agent_id or "").strip().lower()
    while raw.startswith("blueprint:"):
        raw = raw[len("blueprint:") :]
    if raw.startswith(ROLE_CHAT_ROW_PREFIX):
        return "chat"
    from swarm.core.seat_kind import normalize_seat_kind, seat_kind_for_agent

    routed = seat_kind_for_agent(agent_id, explicit=None)
    if routed in TEAM_CHAT_ROLE_INCAPABLE_SEAT_KINDS:
        return routed
    if explicit:
        normalized = normalize_seat_kind(explicit)
        if normalized and normalized not in TEAM_CHAT_ROLE_INCAPABLE_SEAT_KINDS:
            return normalized
    return routed


def validate_role_for_kind(role: str, seat_kind: str | None) -> str | None:
    """Return an error message when *role* cannot sit on *seat_kind*, else None.

    **This is the one place role validity is decided.** Both halves of
    §D route through it so an API rejection and an editor suppression cannot
    disagree:

    * :data:`API_ONLY_ROLE_IDS` — the roles that lean on the structured
      function-calling / tool hooks only API-kind seats have (`support`,
      `primary`). Every other canonical or custom role is unrestricted. Named
      as a set so adding one is an entry there rather than another
      `role == "x"` branch here, and resolved through :func:`_role_key` so an
      alias spelling is restricted too — `helper` is Support and `osbot` is
      Primary, and neither may slip past on the spelling.
    * D.16 — a ``team`` or ``chat`` seat kind carries no role at all, so
      anything but ``default`` is rejected.

    Unknown kinds fall through to the restriction checks so a missing kind
    cannot smuggle a support seat; ``default`` — and an absent/empty value,
    which *clears* a role rather than assigning one — is always valid.
    """
    normalized = _role_key(role)
    if not normalized or normalized == "default":
        return None
    seat = str(seat_kind or "").strip().lower()
    if seat in TEAM_CHAT_ROLE_INCAPABLE_SEAT_KINDS:
        return TEAM_CHAT_ROLE_KIND_ERROR
    if normalized not in API_ONLY_ROLE_IDS:
        return None
    if seat in SUPPORT_ROLE_SEAT_KINDS:
        return None
    if normalized == "support":
        return SUPPORT_ROLE_KIND_ERROR
    return f"{_role_display_name(normalized)} is exclusively available to API agents."
