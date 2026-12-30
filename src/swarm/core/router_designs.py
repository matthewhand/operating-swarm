"""Persist custom Agent Router designs (personality, openai-agents swarm, CLI).

Stored as JSON under the user config dir. Built-in router ids cannot be
overwritten. These records are metadata for the live router, not executed
Python blueprints.
"""

from __future__ import annotations

import json
import logging
import os
import re
from pathlib import Path
from typing import Any

from swarm.core.paths import get_user_config_dir_for_swarm

logger = logging.getLogger(__name__)

KINDS = ("personality", "swarm", "cli", "remote", "api")
RESERVED_IDS = frozenset({"researcher", "writer", "analyst", "coder", "router", "consensus"})

_SLUG_RE = re.compile(r"[^a-z0-9]+")


def designs_path() -> Path:
    override = os.environ.get("SWARM_ROUTER_DESIGNS")
    if override:
        return Path(override)
    return get_user_config_dir_for_swarm() / "router_designs.json"


def slugify(name: str) -> str:
    slug = _SLUG_RE.sub("-", (name or "").strip().lower()).strip("-")
    return slug or "agent"


def load_designs() -> list[dict[str, Any]]:
    path = designs_path()
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    agents = data.get("agents") if isinstance(data, dict) else None
    if not isinstance(agents, list):
        return []
    return [a for a in agents if isinstance(a, dict) and a.get("agent_id")]


# seat→design lookups run per turn; designs change rarely and only via
# upsert/delete, so a tiny (path, mtime)-keyed cache keeps the resolver cheap
# without ever serving a stale design after a write or an env reroute.
_designs_cache: tuple[str, float, list[dict[str, Any]]] | None = None


def _designs_cached() -> list[dict[str, Any]]:
    global _designs_cache
    path = designs_path()
    try:
        key = (str(path), path.stat().st_mtime)
    except OSError:
        return []
    if _designs_cache is None or _designs_cache[:2] != key:
        _designs_cache = (*key, load_designs())
    return _designs_cache[2]


def _find_design(agent_id: str) -> dict[str, Any] | None:
    """The design row for ``agent_id`` (mtime-cached), or None."""
    raw = (agent_id or "").strip()
    if not raw:
        return None
    for spec in _designs_cached():
        if spec.get("agent_id") == raw:
            return spec
    return None


def designed_agent_kind(agent_id: str) -> str | None:
    """Kind of the designed agent ``agent_id`` ('personality'/'cli'/…), or None.

    the chat-turn resolver needs to know whether an incoming seat id
    is a designer-created agent without a full designs load per request.
    """
    spec = _find_design(agent_id)
    kind = str(spec.get("kind") or "").strip().lower() if spec else ""
    return kind or None


def designed_seat_params(agent_id: str) -> dict[str, str]:
    """Params routing a turn at a designed (non-CLI) seat to its runner.

    Personality, swarm, and remote designs run through the ``agent_router``
    blueprint with a direct target (their Agent objects are bound there by
    ``_attach_designed``; a remote design then dispatches to
    ``_run_remote_agent``). CLI designs are remapped by the CLI catalog
    instead and need no params. Non-designs get ``{}``.
    """
    kind = designed_agent_kind(agent_id)
    if kind in ("personality", "swarm", "remote"):
        return {"target_agent": agent_id.strip(), "routing_strategy": "direct"}
    return {}


def save_designs(agents: list[dict[str, Any]]) -> None:
    path = designs_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"agents": agents}, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def designs_write_lock() -> Any:
    """The advisory lock guarding this store's read-modify-write.

    This store is one JSON list and **every** writer rewrites all of it:
    :func:`upsert_design`, :func:`delete_design` and
    ``swarm.core.agent_mcp._mirror_to_design``. Without a critical section two of
    them interleave read-then-write and one seat's row is lost — and, worse for
    the canonical-role work, a compensating ``save_designs`` of an earlier
    snapshot would erase an unrelated seat committed in between.

    The mechanism is the **existing** one:
    :func:`swarm.core.role_cardinality.settings_role_lock` is already a
    parameterized ``fcntl.flock`` on a sibling ``.role-lock`` file, and the role
    work reuses it for the settings store. Pointing it at the designs path adds a
    second *instance*, not a second mechanism, and no new lock file convention.

    **Reads do not take it.** :func:`load_designs` already tolerates a missing or
    half-written file, and locking reads would invert the lock order:
    :func:`upsert_design` holds designs-then-settings, so anything that took
    settings-then-designs could deadlock. Writers only, consistently ordered
    designs-before-settings.

    Limit, stated because it is not removable here: the design row and the
    canonical role row are **two files**, so this lock cannot make the pair
    atomic. What it does guarantee is that no *other* design writer interleaves
    between the write and its compensation, which is the loss that was actually
    reachable.
    """
    from swarm.core.role_cardinality import settings_role_lock

    return settings_role_lock(str(designs_path()))


def validate_design(raw: dict[str, Any]) -> dict[str, Any]:
    """Normalize and validate a design payload. Raises ValueError on bad input."""
    kind = str(raw.get("kind") or "").strip().lower()
    if kind not in KINDS:
        raise ValueError(
            "kind must be 'api' (LiteLLM / openai-agents; add personas for a swarm), "
            "'personality' (one openai-agents voice), "
            "'swarm' (openai-agents coordinator + specialists), "
            "'cli' (installed agentic CLI), "
            "or 'remote' (Hermes / OpenMausBot / Rakazo / OpenAI-compatible team)."
        )
    name = str(raw.get("name") or "").strip()
    if not name:
        raise ValueError("name is required")
    agent_id = str(raw.get("agent_id") or slugify(name)).strip().lower()
    agent_id = slugify(agent_id)
    if agent_id in RESERVED_IDS:
        raise ValueError(f"agent_id {agent_id!r} is reserved")
    if len(agent_id) > 48:
        raise ValueError("agent_id is too long")

    personas = _normalize_personas(raw.get("personas"))
    if kind in ("api", "personality", "swarm"):
        if kind == "swarm" or len(personas) >= 2:
            if len(personas) < 2:
                raise ValueError("swarm agents need at least two personas")
            kind = "swarm"
        else:
            kind = "personality"

    spec: dict[str, Any] = {
        "agent_id": agent_id,
        "name": name[:80],
        "kind": kind,
        "agent_type": _agent_type_for(kind),
        "specialty": str(raw.get("specialty") or "").strip()[:160],
        "description": str(raw.get("description") or "").strip()[:400],
        "instructions": str(raw.get("instructions") or "").strip()[:8000],
        "color": _safe_color(raw.get("color")),
        "icon": (str(raw.get("icon") or "🤖").strip() or "🤖")[:4],
        "group": _group_for(kind, raw.get("group")),
        "type": "specialist" if kind != "swarm" else "orchestrator",
    }
    # ``role`` and ``model`` are seat fields the router already reads back
    # (``DesignedAgent.metadata`` -> ``GET /v1/agents/`` and
    # ``RouterEnginesMixin._run_cli_agent``). Silently dropping them here made
    # the documented create/upsert path the one place an operator *could not*
    # seed a badge or pin a harness model, which is the opposite of what the
    # endpoint is for. Both are normalized by their existing owners rather than
    # by a second rule here:
    #
    # * ``role`` -> :func:`swarm.core.agent_profile.normalize_profile_role`, the
    #   durable role store's validator (canonical ids, aliases, unknown slugs
    #   rejected), so a design and a profile write cannot disagree.
    # * ``model`` -> the seat-kind branch below, which validates it in the
    #   model namespace that already answers "may this id run on this seat".
    if raw.get("role") is not None:
        from swarm.core.agent_profile import normalize_profile_role

        role = normalize_profile_role(raw.get("role"))
        if role:
            _gate_design_role(agent_id, role, kind)
            spec["role"] = role
    if kind == "remote":
        from swarm.core.remote_teams import FRAMEWORKS, normalize_framework

        framework = normalize_framework(str(raw.get("framework") or spec["agent_id"])) or ""
        base_url = str(raw.get("base_url") or "").strip()
        model = str(raw.get("model") or "default").strip() or "default"
        if not framework and not base_url:
            raise ValueError(
                "remote teams need a framework (hermes, openmausbot, rakazo, herdr, dsh) or a base_url"
            )
        if framework and framework in FRAMEWORKS:
            meta = FRAMEWORKS[framework]
            spec["name"] = spec["name"] or meta["name"]
            spec["color"] = spec["color"] if raw.get("color") else meta["color"]
            spec["icon"] = spec["icon"] if raw.get("icon") else meta["icon"]
            if not spec["specialty"]:
                spec["specialty"] = meta["specialty"]
            if not spec["description"]:
                spec["description"] = meta["description"]
            spec["agent_id"] = spec["agent_id"] if raw.get("agent_id") else framework
        spec["framework"] = framework or spec["agent_id"]
        spec["base_url"] = base_url
        spec["model"] = model[:80]
        spec["target"] = str(raw.get("target") or "").strip()[:64]
        spec["transport"] = "herdr" if spec["framework"] == "herdr" else "http"
        if spec["framework"] == "dsh" and not spec.get("base_url"):
            spec["base_url"] = "http://127.0.0.1:3080/v1"
        spec["group"] = "remote"
        spec["type"] = "specialist"
        if not spec["specialty"]:
            spec["specialty"] = "Remote host"
    elif kind == "cli":
        from swarm.core.cli_catalog import catalog_entry, catalog_names

        cli = str(raw.get("cli") or "").strip().lower()
        if not cli:
            raise ValueError("cli agents need a CLI name (grok, claude, gemini, …)")
        if not catalog_entry(cli):
            known = ", ".join(catalog_names())
            raise ValueError(
                f"cli must be a catalog CLI ({known}). "
                "OpenMausBot / Rakazo / Hermes are remote teams, not CLIs."
            )
        spec["cli"] = cli
        if not spec["specialty"]:
            spec["specialty"] = f"{cli} CLI"
        # A CLI seat's model is the harness model its argv runs. An id that is
        # not in this CLI's namespace is refused here, at create time, instead
        # of being stored and then quietly rewritten or dropped on the turn.
        requested_model = str(raw.get("model") or "").strip()
        if requested_model:
            spec["model"] = _validate_cli_model(cli, requested_model)
    elif kind == "swarm":
        spec["personas"] = personas
        if not spec["specialty"]:
            spec["specialty"] = "openai-agents swarm"
        if not spec["instructions"]:
            names = ", ".join(p["name"] for p in personas)
            spec["instructions"] = (
                f"You coordinate a swarm of openai-agents personas: {names}. "
                "Delegate to the specialist who should own each part of the task, "
                "then return one combined answer."
            )
    else:
        if not spec["instructions"]:
            raise ValueError("personality agents need instructions")
        if not spec["specialty"]:
            spec["specialty"] = "single personality"
    if not spec["description"]:
        spec["description"] = spec["specialty"]
    from swarm.core.agent_mcp import mcp_fields_from_raw

    mcp = mcp_fields_from_raw(raw, kind=kind)
    if mcp:
        spec.update(mcp)
    return spec


def upsert_design(raw: dict[str, Any]) -> dict[str, Any]:
    spec = validate_design(raw)
    # One critical section for the whole create: the read, this call's write, the
    # role seed, and that seed's compensation. Holding designs-then-settings for
    # the duration is a fixed order (see `designs_write_lock`), so no other design
    # writer can interleave - which is what makes the compensation below safe
    # without restoring a snapshot that has since become wrong.
    with designs_write_lock():
        previous = load_designs()
        replaced = next(
            (a for a in previous if a.get("agent_id") == spec["agent_id"]),
            None,
        )
        agents = [a for a in previous if a.get("agent_id") != spec["agent_id"]]
        agents.append(spec)
        save_designs(agents)
        # Before the mcp/remote overlay writes, and compensating on any failure.
        # Those two are side effects of a seat that exists; the role is the seat's
        # identity, so it is decided while the only thing written is the design
        # row this call can still take back.
        try:
            _seed_canonical_seat_role(spec)
        except Exception:
            # Every seed failure aborts the create truthfully: a role the gates
            # refuse must not become a 201 that resolves from a declaration, and
            # an unavailable store must not leave a seat whose role was never
            # validated - the legacy compatibility this entry preserves is a
            # *read* of an install that predates the canonical owner, not a
            # licence to answer 201 for a write that did not happen. The delta
            # removed is **this call's row only**: `replaced` goes back for a
            # re-save, and an unrelated seat committed by another writer is left
            # alone.
            save_designs(_designs_without(spec["agent_id"], replaced))
            raise

    # The external MCP / remote overlay side effects run here, **after** the
    # design critical section is released - the only place they can run at
    # all. `register_mcp` -> `update_mcp` -> `_mirror_to_design` writes this
    # same designs store, and `_mirror_to_design` takes `designs_write_lock`
    # itself. `settings_role_lock` is `fcntl.flock` on a freshly opened
    # descriptor and is **not reentrant**: a second acquire from the same
    # process blocks for good, and a blocked `flock` raises nothing, so no
    # `except` here could have caught it. Measured, not inferred: an
    # MCP-enabled create never returned until this move (bounded real-call
    # repro under a parent timeout; the durable regression is
    # `test_an_mcp_enabled_create_completes_and_keeps_its_mcp_config`).
    #
    # Moving them weakens nothing, and this is **not** one atomic transaction
    # over the create plus every overlay. What is serialized: this call's design
    # write, the role seed and that seed's compensation, under this store's lock;
    # the mirror's own read-modify-write, separately, under a fresh acquisition
    # after this section is released; and the remote overlay, best-effort. So an
    # MCP-enabled create is three ordered steps, not one commit - and the step
    # that cannot be taken while the lock is held is exactly the one that would
    # deadlock. The seed runs before the overlays, so a create whose role was
    # refused never registers MCP config for a seat that does not exist. Failure
    # semantics are the pre-lock ones: an MCP registration failure propagates to
    # the caller, the remote overlay stays best-effort.
    if spec.get("mcp_mode") or spec.get("mcp_tools"):
        from swarm.core.agent_mcp import register_mcp

        register_mcp(
            spec["agent_id"],
            mode=spec.get("mcp_mode") or "all",
            mcp_servers=spec.get("mcp_servers"),
            mcp_tools=spec.get("mcp_tools"),
        )
    if spec.get("kind") == "remote" and (spec.get("base_url") or spec.get("target")):
        try:
            from swarm.core.remote_teams import persist_remote_overlay

            persist_remote_overlay(spec)
        except Exception:
            pass
    return spec


def _designs_without(agent_id: str, replaced: dict[str, Any] | None) -> list[dict[str, Any]]:
    """The current design list with *this call's* row undone — nothing else.

    Deliberately **not** ``save_designs(previous)``. That snapshot was taken
    before the seed ran, so replaying it would also erase every seat another
    writer committed in between, which is the same lost update in the
    compensation path. This re-reads and edits one entry, so an unrelated seat
    survives.
    """
    kept = [a for a in load_designs() if a.get("agent_id") != agent_id]
    if replaced is not None:
        kept.append(replaced)
    return kept


def _seed_canonical_seat_role(spec: dict[str, Any]) -> bool:
    """Write a designed seat's role into the one canonical owner. Seed only.

    A created seat's role is a real runtime role, so it belongs in the store the
    rail, the resolver and role cardinality all read — not only in this
    declaration. ``upsert_design`` therefore writes it through
    ``agent_settings``, which is also where the write lock and the kind /
    singleton / retirement gates already live, instead of growing a second
    role writer here.

    **Only while the seat has never decided.** ``seat_role_decision`` answers
    ``None`` for a seat with no recorded decision, and that is the one state in
    which the declaration may still seed it. So:

    * a brand-new seat gets the role it was created with, decided durably;
    * re-saving the same design changes nothing, because the decision now exists;
    * a role the operator later cleared in the AgentEditor is **not** undone by a
      unrelated design edit — the seat keeps its clear and the old design role
      never reappears.

    **No failure is absorbed here.** Every error propagates to
    :func:`upsert_design`, which undoes this call's design row and re-raises, so
    a create is either fully done or not done at all. That includes a role a
    gate refused — retired (#1762), already held by another seat, or one this
    seat kind may not carry — which arrives as
    :class:`~swarm.core.agent_settings.RoleSeedRefused`, and includes an
    unavailable store. The reason is not tidiness: "the role passed every gate"
    is only true once the gates have actually run, so a failure **before** them
    (an unreadable store, a lock that could not be taken) says nothing about the
    role. Letting such a create stand would activate a seat whose declared role
    was never validated — the same two-owner split this seeding removes, reached
    by declining to look. The compatibility this preserves is a **read** of an
    install created before the canonical owner existed
    (:func:`agent_settings.canonical_seat_role_for`), not a silent degradation of
    a write.
    """
    role = str(spec.get("role") or "").strip()
    if not role:
        return False
    agent_id = str(spec.get("agent_id") or "").strip()
    if not agent_id:
        return False
    from swarm.core.agent_settings import seed_seat_role

    return seed_seat_role(agent_id, role)


def delete_design(agent_id: str) -> bool:
    # Same critical section as the other two writers of this store, so a delete
    # cannot land between an upsert's write and its compensation.
    with designs_write_lock():
        agents = load_designs()
        kept = [a for a in agents if a.get("agent_id") != agent_id]
        if len(kept) == len(agents):
            return False
        save_designs(kept)
    return True


def _safe_color(value: Any) -> str:
    text = str(value or "").strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", text):
        return text.lower()
    return "#6366f1"


def _agent_type_for(kind: str) -> str:
    from swarm.core.agent_types import agent_type_for_kind

    return agent_type_for_kind(kind)


def _gate_design_role(agent_id: str, role: str, kind: str) -> None:
    """Refuse a design role the durable role write would also refuse.

    A designer-created seat's role is a **durable** role, so creating one is a
    role write like any other. #1762 closed the last route by which a retired
    role could be newly assigned and #853/#1706 own the seat-kind rule; routing
    this write past them would reopen both through a different door. The pure
    rules in :mod:`swarm.core.roles.registry` and the incumbent readers in
    :mod:`swarm.core.role_cardinality` are asked here, never restated.

    *kind* is the kind this create is making. :func:`role_seat_kind_for` cannot
    know it — the seat does not exist yet — so without the hint a brand-new
    ``kind: cli`` design would answer "api seat" and be allowed the roles only
    an API seat may carry.

    Ordering matches :func:`swarm.core.agent_settings._reject_incapable_role`:
    the seat-kind reason is the more specific one and comes first.
    """
    from swarm.core.role_cardinality import (
        reject_duplicate_singleton_role,
        reject_retired_role_assignment,
    )
    from swarm.core.roles.registry import role_seat_kind_for, validate_role_for_kind

    kind_error = validate_role_for_kind(role, role_seat_kind_for(agent_id, explicit=kind))
    if kind_error:
        raise ValueError(kind_error)
    for reject in (reject_retired_role_assignment, reject_duplicate_singleton_role):
        error = reject(role, agent_id)
        if error:
            raise ValueError(error)


def _validate_cli_model(cli: str, model: str) -> str:
    """This CLI may run *model*. Raises ValueError naming the legal ids.

    The answer comes from :mod:`swarm.core.model_namespace`, the one module that
    decides offerability for a seat kind, so a design write cannot introduce a
    model id the model picker would refuse — and the message quotes the ids the
    operator can actually choose.
    """
    from swarm.blueprints.common.cli_fusion_support import _configured_cli_model
    from swarm.core.cli_catalog import CLI_MODELS
    from swarm.core.model_namespace import model_valid_for_provider

    text = model.strip()
    if len(text) > 120:
        raise ValueError("model is too long (max 120).")
    if model_valid_for_provider("cli", cli, text):
        return text
    # Quote what the operator could pick instead: this CLI's published presets,
    # plus whatever this installation already has configured for it.
    legal = [str(m) for m in (CLI_MODELS.get(cli) or [])]
    try:
        from swarm.core.config_loader import load_config

        entry = ((load_config() or {}).get("cli_agents") or {}).get(cli) or {}
        found = _configured_cli_model(cli, list(entry.get("cmd") or []))
        if found:
            legal.append(str(found))
    except Exception:  # pragma: no cover - a config read must not block a create
        pass
    legal = legal[:12]
    known = ", ".join(legal) if legal else "none published for this CLI"
    raise ValueError(
        f"{model!r} is not a model the {cli} CLI can run. "
        f"Models this seat may use: {known}. "
        "Leave the field empty to keep the configured CLI model."
    )


def _group_for(kind: str, group: Any) -> str:
    allowed = {"specialists", "tools", "orchestration", "remote"}
    g = str(group or "").strip().lower()
    if g in allowed:
        return g
    if kind == "cli":
        return "tools"
    if kind == "swarm":
        return "orchestration"
    if kind == "remote":
        return "remote"
    return "specialists"


def _normalize_personas(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        instructions = str(item.get("instructions") or "").strip()
        if not name or not instructions:
            continue
        out.append({"name": name[:60], "instructions": instructions[:4000]})
    return out
