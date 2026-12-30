"""First-class agent roles for rail look and team wiring.

Canonical roles:

* ``default`` / ``none`` — ordinary worker (no badge)
* ``support`` — Support seat (REQ-7). Teal badge. **Retired**, and *absorbed*
  by ``primary`` in the identity sense: a seat carrying it is the hub, so
  ``ABSORBED_ROLE_IDS`` resolves it before cardinality.
* ``primary`` — the one day-to-day operator seat, OS Bot, ``primary@rig``.
  Singleton: one seat may hold it. Replaces the retired Support / CoS hub.
* ``gate`` — tool-call classifier (alias ``tool_gate``). Amber badge.
* ``skeptic`` — post-run reviewer. Violet badge.
* ``chief_of_staff`` — talks to any team (aliases ``cos``, ``chief``).
  Ice-steel badge. **Retired**, and it *shares* Primary's lifecycle and
  topology machinery — but it is **not** absorbed in the identity sense: it
  stays its own role, is not a singleton, and resolves as a CoS. Absorbing it
  would make a CoS seat answer as the hub.
* ``engineer`` — implementer seat (software-dev / Chatty). Slate badge.
* ``suggestions`` — quick-select chips after a turn (REQ-85). Sage badge.

Sidepane class names (reuse these; do not invent a parallel set):

* ``os-agent-role-badge`` is the only role colour (chip + ``os-agent-role-<role>``)
* ``data-role="<role>"`` may appear on the row for identification
* Rows have no role fill, left-border accent, or outline (REQ-67)

REQ-852: this module is now the **compatibility shim** for the roles
package (``swarm.core.roles``). The ``Role`` base class, ``ROLE_REGISTRY``,
and per-role classes live there; the tables below **derive** from the
registry at import time. Every public name is re-exported here so existing
``from swarm.core.agent_roles import ...`` call sites (15+ core modules and
tests that grep for that import line) keep working unchanged.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from swarm.core.roles import adapters as _adapters  # noqa: F401  (populate registry)
from swarm.core.roles.base import ROLE_CSS_CLASS_PREFIX

# the single role-validity decision point, re-exported so call sites
# (and their tests) keep importing from this hub like every other role name.
from swarm.core.roles.registry import (  # noqa: F401  (re-export)
    ABSORBED_ROLE_IDS,
    API_ONLY_ROLE_IDS,
    RETIRED_ROLE_IDS,
    ROLE_REGISTRY,
    SINGLETON_ROLE_IDS,
    SUPPORT_ROLE_KIND_ERROR,
    SUPPORT_ROLE_SEAT_KINDS,
    TEAM_CHAT_ROLE_INCAPABLE_SEAT_KINDS,
    TEAM_CHAT_ROLE_KIND_ERROR,
    is_retired_role,
    is_singleton_role,
    resolve_role_identity,
    role_seat_kind_for,
    validate_role_cardinality,
    validate_role_for_kind,
)

logger = logging.getLogger(__name__)

ROLE_DEFAULT = "default"
ROLE_ADMIN = "admin"
ROLE_PRIMARY = "primary"
ROLE_SUPPORT = "support"
ROLE_GATE = "gate"
ROLE_BELAY = "gate"
ROLE_SKEPTIC = "skeptic"
ROLE_ADVISOR = "advisor"
ROLE_CHIEF_OF_STAFF = "chief_of_staff"
ROLE_ENGINEER = "engineer"
ROLE_SUGGESTIONS = "suggestions"
#: #1743 boolean filter seats. Underscored on purpose: ``normalize_agent_role``
#: folds ``-`` to ``_`` *before* the registry lookup, so a hyphenated canonical
#: id is a key normalisation can never produce and would silently degrade to
#: ``default``. The hyphen spellings are published as aliases instead.
ROLE_FILTER_IN = "filter_in"
ROLE_FILTER_OUT = "filter_out"

# User-facing / config aliases → canonical role. Derived from the registry's
# per-role ``aliases`` tuples (single source of truth).
ROLE_ALIASES: dict[str, str] = {
    alias: role_id
    for role_id, role in ROLE_REGISTRY.items()
    for alias in role.aliases
}

CANONICAL_ROLES: tuple[str, ...] = tuple(ROLE_REGISTRY)

#: Canonical roles a seat may still be *given*. A retired role keeps resolving
#: (so an existing assignment keeps its badge and its wiring) but is not
#: offered for a new one — which is what stops the picker and the API from
#: creating the next CoS / Support the hub consolidation exists to end.
ASSIGNABLE_ROLES: tuple[str, ...] = tuple(
    role_id for role_id in CANONICAL_ROLES if role_id not in RETIRED_ROLE_IDS
)

ROLE_BADGE_LABELS: dict[str, str] = {
    role_id: (role.badge or "") for role_id, role in ROLE_REGISTRY.items()
}

WORKFLOW_HANDOFF = "handoff"
WORKFLOW_AS_TOOL = "as_tool"
WORKFLOW_ALIASES: dict[str, str] = {
    "handoff": WORKFLOW_HANDOFF,
    "handoffs": WORKFLOW_HANDOFF,
    "as_tool": WORKFLOW_AS_TOOL,
    "as-tool": WORKFLOW_AS_TOOL,
    "astool": WORKFLOW_AS_TOOL,
}
CANONICAL_WORKFLOWS: tuple[str, ...] = (WORKFLOW_HANDOFF, WORKFLOW_AS_TOOL)

# WebUI-as-blueprint leftovers (deleted django_chat). REQ-75 pickers
# still refuse a webui kind if a leftover row appears.
WEBUI_BLUEPRINT_IDS = frozenset({"django_chat"})
WEBUI_KINDS = frozenset({"webui", "django_chat", "webpage", "django-chat"})

# CSS contract for the AGENTS sidepane badge (Django + SPA). REQ-67: not on the row.
# ROLE_CSS_CLASS_PREFIX is re-exported from roles.base (imported above).
ROLE_CSS_CLASSES: dict[str, str] = {
    role_id: f"{ROLE_CSS_CLASS_PREFIX}{role_id}" for role_id in CANONICAL_ROLES
}

ROLE_MECHANISMS: dict[str, str] = {
    role_id: getattr(role, "mechanism", "none")
    for role_id, role in ROLE_REGISTRY.items()
}

ROLE_MECHANISM_DETAILS: dict[str, str] = {
    role_id: getattr(role, "mechanism_detail", "")
    for role_id, role in ROLE_REGISTRY.items()
}

ROLE_ALLOW_ALL: dict[str, bool] = {
    role_id: bool(getattr(role, "allowed_everywhere", False))
    for role_id, role in ROLE_REGISTRY.items()
}

__all__ = [
    "ABSORBED_ROLE_IDS",
    "API_ONLY_ROLE_IDS",
    "ASSIGNABLE_ROLES",
    "RETIRED_ROLE_IDS",
    "ROLE_DEFAULT",
    "ROLE_PRIMARY",
    "ROLE_SUPPORT",
    "ROLE_GATE",
    "ROLE_BELAY",
    "ROLE_SKEPTIC",
    "ROLE_ADVISOR",
    "ROLE_CHIEF_OF_STAFF",
    "ROLE_ENGINEER",
    "ROLE_SUGGESTIONS",
    "ROLE_FILTER_IN",
    "ROLE_FILTER_OUT",
    "ROLE_ALIASES",
    "CANONICAL_ROLES",
    "ROLE_BADGE_LABELS",
    "WORKFLOW_HANDOFF",
    "WORKFLOW_AS_TOOL",
    "WORKFLOW_ALIASES",
    "CANONICAL_WORKFLOWS",
    "WEBUI_BLUEPRINT_IDS",
    "WEBUI_KINDS",
    "ROLE_CSS_CLASS_PREFIX",
    "ROLE_CSS_CLASSES",
    "ROLE_MECHANISMS",
    "ROLE_MECHANISM_DETAILS",
    "ROLE_ALLOW_ALL",
    "role_aliases_for",
    "get_canonical_role_descriptors",
    "get_all_role_descriptors",
    "normalize_agent_role",
    "normalize_workflow",
    "is_webui_blueprint",
    "apply_blueprint_role",
    "is_chief_of_staff",
    "is_belay_role",
    "can_manage_agent_lifecycle",
    "can_manage_topology",
    "can_review_agent_sessions",
    "seat_role_for_wiring",
    "validate_role_for_kind",
    "validate_role_cardinality",
    "is_retired_role",
    "is_singleton_role",
    "resolve_role_identity",
    "is_primary_role",
    "role_seat_kind_for",
    "SINGLETON_ROLE_IDS",
    "SUPPORT_ROLE_SEAT_KINDS",
    "SUPPORT_ROLE_KIND_ERROR",
    "TEAM_CHAT_ROLE_INCAPABLE_SEAT_KINDS",
    "TEAM_CHAT_ROLE_KIND_ERROR",
    "role_css_class",
    "role_badge_label",
    "role_from_agent",
    "attach_role",
    "find_role_agent",
    "find_role_name",
    "normalize_roster",
    "blueprint_role_fields",
    "ModeBPayload",
    "is_mode_b_payload",
    "parse_mode_b_payload",
    "ROLE_REGISTRY",
]


def role_aliases_for(role: str) -> list[str]:
    """Return all configured aliases that resolve to the given canonical role."""
    canonical = normalize_agent_role(role)
    return [alias for alias, target in ROLE_ALIASES.items() if target == canonical]


def get_canonical_role_descriptors() -> list[dict[str, Any]]:
    """Return serialized descriptors for all canonical roles for /v1/roles/."""
    return [
        {
            "name": role,
            "label": role_badge_label(role),
            "aliases": role_aliases_for(role),
            "allow_all": ROLE_ALLOW_ALL.get(role, False),
            "mechanism": ROLE_MECHANISMS.get(role, "none"),
            "mechanism_detail": ROLE_MECHANISM_DETAILS.get(role, ""),
            "css_class": role_css_class(role),
        }
        for role in CANONICAL_ROLES
    ]


def get_all_role_descriptors() -> list[dict[str, Any]]:
    """Return serialized descriptors for all registered roles (canonical + custom)."""
    descriptors = get_canonical_role_descriptors()
    seen = {d["name"] for d in descriptors}
    for role_id, role in ROLE_REGISTRY.items():
        if role_id not in seen:
            descriptors.append(role.describe())
            seen.add(role_id)
    return descriptors


def normalize_agent_role(value: Any) -> str:
    """Map a free-text / alias role to a canonical or registered custom visual/wiring role.

    Unknown values become ``default`` so they never accidentally enable
    gate, skeptic, or chief-of-staff wiring. ``none`` is an alias of
    ``default`` (no badge).
    """
    if value is None:
        return ROLE_DEFAULT
    key = str(value).strip().lower().replace(" ", "_").replace("-", "_")
    if not key:
        return ROLE_DEFAULT
    if key in ROLE_ALIASES:
        return ROLE_ALIASES[key]
    if key in ROLE_REGISTRY:
        return key
    return ROLE_DEFAULT


def normalize_workflow(value: Any) -> str | None:
    """Map a blueprint workflow hint to ``handoff`` / ``as_tool``, or ``None``.

    v1 is metadata only — not a new orchestration engine.
    """
    if value is None:
        return None
    key = str(value).strip().lower().replace(" ", "_")
    if not key:
        return None
    return WORKFLOW_ALIASES.get(key)


def is_webui_blueprint(blueprint_id: Any = None, meta: dict[str, Any] | None = None) -> bool:
    """True when a catalog row is a leftover webui/django-chat recipe.

    Pickers must not offer a webui kind (REQ-75). ``django_chat`` is
    already gone; this helper still classifies leftovers.
    """
    bid = str(blueprint_id or "").strip().lower().replace("-", "_")
    if bid in WEBUI_BLUEPRINT_IDS:
        return True
    meta = meta or {}
    kind = str(meta.get("kind") or "").strip().lower().replace("-", "_")
    if kind in WEBUI_KINDS:
        return True
    if meta.get("urls_module") or meta.get("url_prefix"):
        return True
    return False


def apply_blueprint_role(
    blueprint_role: Any,
    *,
    current_role: Any = None,
    role_overridden: bool = False,
) -> str:
    """Apply a blueprint default role unless the agent editor overrode it.

    Re-picking a blueprint re-applies ``blueprint_role`` when
    ``role_overridden`` is False. An explicit editor change wins.
    """
    if role_overridden:
        return normalize_agent_role(current_role)
    return normalize_agent_role(blueprint_role)


def is_chief_of_staff(role: Any) -> bool:
    """True when *role* is ``chief_of_staff`` (including ``cos`` / ``chief``)."""
    return normalize_agent_role(role) == ROLE_CHIEF_OF_STAFF


def is_primary_role(role: Any) -> bool:
    """True when *role* is the day-to-day hub (including ``os_bot`` / ``osbot``).

    Resolves through :func:`normalize_agent_role` like every other role test
    here, so an alias spelling and the canonical id answer the same question.
    """
    return normalize_agent_role(role) == ROLE_PRIMARY


def is_belay_role(role: Any) -> bool:
    """True when *role* is the safety belay/interceptor role (or legacy gate alias)."""
    return normalize_agent_role(role) == ROLE_GATE


def can_manage_agent_lifecycle(role: Any) -> bool:
    """True for Admin / Primary / Support / CoS — the roles with create/archive tools (REQ-154).

    ``primary`` is here because it *absorbed* Support's create / inbox /
    lifecycle tooling — the same job under a new name, so it keeps the
    authority its predecessor had rather than losing it on retirement.
    """
    canonical = normalize_agent_role(role)
    return canonical in (ROLE_ADMIN, ROLE_PRIMARY, ROLE_SUPPORT, ROLE_CHIEF_OF_STAFF) or is_chief_of_staff(role)


def can_manage_topology(role: Any) -> bool:
    """True for Admin / Primary / CoS — section/talk-ACL tools. Support stays lifecycle-only."""
    canonical = normalize_agent_role(role)
    return canonical == ROLE_ADMIN or canonical == ROLE_PRIMARY or is_chief_of_staff(role)


def can_review_agent_sessions(role: Any, *, explicit_allow: bool = False) -> bool:
    """True for Primary (chief-of-staff superpower), or explicitly configured seats.

    Granted by default to the Primary role only; other roles don't get it
    unless explicitly configured.
    """
    if explicit_allow:
        return True
    return is_primary_role(role)


def seat_role_for_wiring(agent_id: Any, declared: Any = None) -> str:
    """The role a seat's tool wiring, ACL and authority actually ask about.

    The authority predicates above take a role **string**, so every owner that
    attaches tools to a running turn has to produce one. Each of them used to
    build that string from the roster/design **declaration**
    (:func:`~swarm.core.team_isolation.role_of_member`, plus the blueprint's own
    metadata) and never asked the owner — which is why ``primary`` could hold the
    authority and still not receive the tooling: a Primary seat whose roster row
    said ``default``, or that sat in no roster at all, resolved to ``default``
    here and was handed no ``create_agent``, no archive tools, no section ACL and
    no mailbox-wide inbox reach.

    ``declared`` is whatever the caller already resolved, passed through unchanged
    for a seat that has never decided, so an install created before the canonical
    owner existed still wires the role it was created with. The return is a
    **canonical role id**, so a recorded clear reads as ``default`` here exactly as
    it does in the catalog — one vocabulary for one answer. A **roster-level Chief
    of Staff designation** is authority rather than a role claim —
    ``chief_of_staff_id`` names a seat without stamping its role — so it is passed
    through untouched, and a seat that both holds the designation and recorded a
    different role keeps the designation.

    A role store that cannot be read degrades to the declaration, the same honest
    default the rail badge and role addressing give. Failing closed here would
    silently strip a working seat's tools, which is a worse wrong answer than
    answering from the row the caller already had.
    """
    canonical = normalize_agent_role(declared)
    if is_chief_of_staff(canonical):
        return canonical
    seat_id = str(agent_id or "").strip()
    if not seat_id:
        return canonical
    try:
        from swarm.core.agent_settings import canonical_seat_role_for

        return normalize_agent_role(canonical_seat_role_for(seat_id, declared=declared))
    except Exception:  # pragma: no cover - a store read must not strip a seat's tools
        logger.info("canonical seat role unreadable for %s", seat_id, exc_info=True)
        return canonical


def role_css_class(role: Any) -> str:
    """Return ``os-agent-role-<canonical>`` for a role value."""
    norm = normalize_agent_role(role)
    if norm in ROLE_CSS_CLASSES:
        return ROLE_CSS_CLASSES[norm]
    role_obj = ROLE_REGISTRY.get(norm)
    if role_obj and getattr(role_obj, "css_class", None):
        return role_obj.css_class
    return f"{ROLE_CSS_CLASS_PREFIX}{norm}"


def role_badge_label(role: Any) -> str:
    """Short chip label (``CoS``, ``Gate``, …). Empty for ``default``."""
    norm = normalize_agent_role(role)
    if norm in ROLE_BADGE_LABELS:
        return ROLE_BADGE_LABELS[norm]
    role_obj = ROLE_REGISTRY.get(norm)
    if role_obj:
        return getattr(role_obj, "badge", None) or getattr(role_obj, "label", None) or norm.capitalize()
    return ""


def role_from_agent(agent: Any) -> str:
    """Read ``role`` from an openai-agents Agent, spec dict, or attribute bag."""
    if agent is None:
        return ROLE_DEFAULT
    if isinstance(agent, dict):
        return normalize_agent_role(agent.get("role"))
    return normalize_agent_role(getattr(agent, "role", None))


def attach_role(agent: Any, role: Any) -> Any:
    """Stamp a canonical ``role`` attribute on an Agent (or any object)."""
    canonical = normalize_agent_role(role)
    try:
        agent.role = canonical
    except Exception:
        pass
    return agent


def _agent_name(agent: Any, fallback: str | None = None) -> str | None:
    if isinstance(agent, dict):
        name = agent.get("name") or agent.get("id")
    else:
        name = getattr(agent, "name", None) or getattr(agent, "id", None)
    if name:
        return str(name)
    return fallback


def find_role_agent(agents: Any, role: str) -> Any | None:
    """Return the first agent/spec whose role matches *role*, or ``None``."""
    want = normalize_agent_role(role)
    if want == ROLE_DEFAULT:
        return None
    if agents is None:
        return None
    items: Iterable[tuple[str | None, Any]]
    if isinstance(agents, dict):
        items = agents.items()
    else:
        items = ((_agent_name(a), a) for a in agents)
    for _name, agent in items:
        if role_from_agent(agent) == want:
            return agent
    return None


def find_role_name(agents: Any, role: str) -> str | None:
    """Name of the first agent wired as *role*, or ``None`` if unwired."""
    agent = find_role_agent(agents, role)
    if agent is None:
        return None
    return _agent_name(agent)


def normalize_roster(agents: Any) -> list[dict[str, str]]:
    """``[{name, role}, ...]`` for API / sidepane consumers."""
    roster: list[dict[str, str]] = []
    if agents is None:
        return roster
    if isinstance(agents, dict):
        pairs = list(agents.items())
    else:
        pairs = []
        for i, item in enumerate(agents):
            if isinstance(item, str):
                pairs.append((item, {"name": item, "role": ROLE_DEFAULT}))
            else:
                pairs.append((_agent_name(item, str(i)), item))
    for name, agent in pairs:
        if not name or str(name).startswith("_"):
            continue
        roster.append({
            "name": str(name),
            "role": role_from_agent(agent),
        })
    return roster


def blueprint_role_fields(meta: dict[str, Any] | None) -> dict[str, Any]:
    """Serialize role + roster + wiring names for ``/v1/blueprints/``.

    Blueprint-level ``role`` is explicit metadata (Support / gate / CoS /
    engineer). ``none`` / missing becomes ``default`` (no badge). Member
    wiring lives on ``agents[]`` plus ``gate_agent`` / ``skeptic_agent``
    / ``suggestions_agent``. ``workflow`` is an optional handoff / as_tool
    hint (apply-on-create metadata, not a new engine).
    """
    meta = meta or {}
    raw_agents = meta.get("agents")
    roster = normalize_roster(raw_agents) if raw_agents else []
    if raw_agents and not roster and isinstance(raw_agents, list):
        roster = [
            {"name": str(item), "role": ROLE_DEFAULT}
            for item in raw_agents
            if item
        ]
    role = normalize_agent_role(meta.get("role"))
    gate = meta.get("gate_agent") or find_role_name(roster, ROLE_GATE)
    skeptic = meta.get("skeptic_agent") or find_role_name(roster, ROLE_SKEPTIC)
    cos = meta.get("chief_of_staff_agent") or find_role_name(roster, ROLE_CHIEF_OF_STAFF)
    suggestions = meta.get("suggestions_agent") or find_role_name(roster, ROLE_SUGGESTIONS)
    return {
        "role": role,
        "agents": roster,
        "gate_agent": gate,
        "skeptic_agent": skeptic,
        "chief_of_staff_agent": cos,
        "suggestions_agent": suggestions,
        "workflow": normalize_workflow(meta.get("workflow")),
    }


@dataclass
class ModeBPayload:
    """Mode B role-invocation payload per ADR-010 (REQ-191/REQ-191b).

    Mode B is used when other agents invoke a role agent via as_tool or handoff.
    Unlike Mode A (human chat with full private configure thread), Mode B uses
    strictly caller_context + latest_message.
    """

    invocation: str  # "as_tool" | "handoff"
    caller_id: str
    role: str
    latest_message: str
    caller_context: str | list[dict[str, Any]]
    callee_thread_id: str | None = None

    def __post_init__(self) -> None:
        if self.invocation not in CANONICAL_WORKFLOWS:
            norm_inv = normalize_workflow(self.invocation)
            if norm_inv:
                self.invocation = norm_inv
            else:
                raise ValueError(
                    f"Invalid invocation '{self.invocation}': must be 'as_tool' or 'handoff'"
                )
        if not self.caller_id:
            raise ValueError("caller_id is required for Mode B invocation")
        self.role = normalize_agent_role(self.role)
        if not self.latest_message:
            raise ValueError("latest_message is required for Mode B invocation")
        if not self.caller_context:
            raise ValueError("caller_context is required for Mode B invocation")

    def build_model_messages(self, system_prompt: str | None = None) -> list[dict[str, str]]:
        """Construct model context window for Mode B execution.

        Strictly per ADR-010:
        Model messages = execution prompt + caller_context + latest_message only.
        callee_thread_id is explicitly NOT loaded as model context.
        """
        messages: list[dict[str, str]] = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})

        if isinstance(self.caller_context, str):
            messages.append({
                "role": "user",
                "content": f"[Caller Context from {self.caller_id}]:\n{self.caller_context}",
            })
        elif isinstance(self.caller_context, list):
            for item in self.caller_context:
                if isinstance(item, dict) and "role" in item and "content" in item:
                    messages.append({"role": str(item["role"]), "content": str(item["content"])})
                else:
                    messages.append({"role": "user", "content": str(item)})

        messages.append({"role": "user", "content": self.latest_message})
        return messages


def is_mode_b_payload(data: Any) -> bool:
    """True when data matches the Mode B invocation payload contract."""
    if not isinstance(data, dict):
        return False
    inv = data.get("invocation")
    norm_inv = normalize_workflow(inv) if inv else None
    return (
        norm_inv in CANONICAL_WORKFLOWS
        and bool(data.get("caller_id"))
        and bool(data.get("role"))
        and bool(data.get("latest_message"))
        and bool(data.get("caller_context"))
    )


def parse_mode_b_payload(data: dict[str, Any]) -> ModeBPayload:
    """Parse and validate Mode B invocation payload dict."""
    return ModeBPayload(
        invocation=data["invocation"],
        caller_id=str(data["caller_id"]),
        role=data["role"],
        latest_message=str(data["latest_message"]),
        caller_context=data["caller_context"],
        callee_thread_id=data.get("callee_thread_id"),
    )
