"""Which ids name a seat, from the stores the rail already lists.

``GET /v1/agents/`` is built by ``AgentRouterBlueprint.load_designed_agents``
from designed rows, blueprint discovery, the CLI catalog and configured
remotes — not from ``agent_settings.json``. A roster member that lives only in
one of those sources is a real seat. This module reads those same accessors.
It does not import a view, and it does not invent a second catalog.

A source that did not finish is not evidence the seat was removed. A positive
blueprint tombstone is. Callers that only have a partial list must keep the
membership row and refuse the invocation instead of rewriting the roster.
"""

from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import dataclass

from swarm.core.chat_store import normalize_agent_id

logger = logging.getLogger(__name__)

_CACHE: tuple[float, "SeatCensus"] | None = None
_CACHE_TTL_S = 5.0


@dataclass(frozen=True)
class SeatCensus:
    """One pass over the rail's seat sources.

    ``present`` is ids a finished source listed. ``tombstoned`` is a positive
    deletion and wins over every list. The ``*_complete`` flags are false when
    that source raised or, for a remote, when a configured probe did not get an
    answer. An incomplete flag never adds ids and never authorises a deletion.
    """

    present: frozenset[str]
    tombstoned: frozenset[str]
    settings_unreadable: bool
    cli_complete: bool
    remote_complete: bool
    blueprint_complete: bool
    designs_complete: bool
    library_complete: bool

    def retains(self, agent_id: str, *, kind: str | None = None) -> bool:
        """Whether a roster projection may keep this member.

        True when the id is a known seat, when the settings store cannot be
        read, or when the source that could still name this kind did not
        finish. False for a tombstone and for a finished census that never
        listed the id.
        """
        ident = normalize_agent_id(agent_id)
        if not ident:
            return False
        if ident in self.tombstoned:
            return False
        if ident in self.present:
            return True
        if self.settings_unreadable:
            return True
        key = str(kind or "").strip().lower()
        if key == "cli" and not self.cli_complete:
            return True
        if key == "remote" and not self.remote_complete:
            return True
        if key in {"api", "blueprint", "personality", "team"} and not self.blueprint_complete:
            return True
        if key in {"api", "personality", "cli", "remote"} and not self.designs_complete:
            return True
        if key in {"api", "blueprint", "personality", "team", "cli"} and not self.library_complete:
            return True
        return False

    def invocable(self, agent_id: str) -> bool:
        """Whether a turn may run this id.

        Membership can stay while a probe is unfinished or the settings store
        cannot be read. Running needs a positive listing from a source that
        finished. A tombstone, a finished miss, an unfinished probe and an
        unreadable settings store are the same answer here: the invocation
        cannot resolve a seat, so it does not run. :meth:`retains` is the only
        place an unreadable store keeps a roster row.
        """
        ident = normalize_agent_id(agent_id)
        if not ident or ident in self.tombstoned:
            return False
        return ident in self.present


def reset_seat_census_cache() -> None:
    """Drop the short-lived census. Tests patch sources and need a fresh read."""
    global _CACHE
    _CACHE = None


def load_seat_census() -> SeatCensus:
    """The current census. Cached briefly outside pytest so a roster walk does
    not rediscover blueprints or probe remotes once per member.
    """
    global _CACHE
    if os.getenv("PYTEST_CURRENT_TEST"):
        return _build_census()
    now = time.monotonic()
    if _CACHE is not None and now - _CACHE[0] < _CACHE_TTL_S:
        return _CACHE[1]
    census = _build_census()
    _CACHE = (time.monotonic(), census)
    return census


def _build_census() -> SeatCensus:
    present: set[str] = set()
    settings_ids, settings_unreadable = _settings_ids()
    present |= settings_ids
    design_ids, designs_complete = _design_ids()
    present |= design_ids
    library_ids, library_complete = _library_ids()
    present |= library_ids
    cli_ids, cli_complete = _cli_ids()
    present |= cli_ids
    remote_ids, remote_complete = _remote_ids()
    present |= remote_ids
    blueprint_ids, blueprint_complete = _blueprint_ids()
    present |= blueprint_ids
    try:
        from swarm.core.support_agent import SUPPORT_AGENT_ID

        present.add(normalize_agent_id(SUPPORT_AGENT_ID))
    except Exception:
        logger.info("support seat id unreadable", exc_info=True)
    tombstoned = _tombstones()
    # An alias is the same seat as its target. Tombstoning either spelling
    # removes both, and a live target keeps its alias spelling addressable.
    present |= _alias_spellings(present - tombstoned)
    tombstoned |= _alias_spellings(tombstoned)
    present -= tombstoned
    return SeatCensus(
        present=frozenset(ident for ident in present if ident),
        tombstoned=frozenset(ident for ident in tombstoned if ident),
        settings_unreadable=settings_unreadable,
        cli_complete=cli_complete,
        remote_complete=remote_complete,
        blueprint_complete=blueprint_complete,
        designs_complete=designs_complete,
        library_complete=library_complete,
    )


def _alias_spellings(ids: set[str]) -> set[str]:
    """CLI and blueprint alias spellings for ids already in *ids*.

    The alias is not a second seat. Both spellings stay when either is listed,
    so a roster row that stored the alias is the same member as the canonical id.
    """
    extra: set[str] = set()
    try:
        from swarm.core.cli_remote import CLI_ALIASES
    except Exception:
        logger.info("cli aliases unreadable", exc_info=True)
        CLI_ALIASES = {}
    for alias, canonical in CLI_ALIASES.items():
        spellings = {alias, canonical, f"{alias}_agent", f"{canonical}_agent"}
        if ids.intersection(normalize_agent_id(item) for item in spellings):
            extra.update(normalize_agent_id(item) for item in spellings)
    try:
        from swarm.core.blueprint_discovery import BLUEPRINT_ALIASES
    except Exception:
        logger.info("blueprint aliases unreadable", exc_info=True)
        BLUEPRINT_ALIASES = {}
    for alias, target in BLUEPRINT_ALIASES.items():
        left, right = normalize_agent_id(alias), normalize_agent_id(target)
        if left in ids or right in ids:
            extra.add(left)
            extra.add(right)
    return {item for item in extra if item}


def _settings_ids() -> tuple[set[str], bool]:
    """Ids in the settings store, and whether that store could not be read.

    A missing, unreadable or malformed store is unreadable — the same fail-open
    ``seat_exists`` already used. A readable map that lacks an id is a finished
    negative for *this* source only.
    """
    from swarm.core.agent_settings import settings_path

    path = settings_path()
    if not path.is_file():
        return set(), True
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        logger.info("agent settings unreadable at %s", path, exc_info=True)
        return set(), True
    if not isinstance(data, dict):
        return set(), True
    agents = data.get("agents")
    if not isinstance(agents, dict):
        return set(), True
    return {normalize_agent_id(key) for key in agents if normalize_agent_id(key)}, False


def _design_ids() -> tuple[set[str], bool]:
    from swarm.core.router_designs import designs_path

    path = designs_path()
    if not path.is_file():
        return set(), True
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        logger.info("design store unreadable at %s", path, exc_info=True)
        return set(), False
    rows = data.get("agents") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return set(), False
    ids = set()
    for row in rows:
        if isinstance(row, dict):
            ident = normalize_agent_id(str(row.get("agent_id") or ""))
            if ident:
                ids.add(ident)
    return ids, True


def _library_ids() -> tuple[set[str], bool]:
    """Custom and installed blueprint-library ids. The file is the one the
    library view persists; this reads it directly so core does not import the view.
    """
    from swarm.core.paths import get_user_config_dir_for_swarm

    path = get_user_config_dir_for_swarm() / "blueprint_library.json"
    if not path.is_file():
        return set(), True
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        logger.info("blueprint library unreadable at %s", path, exc_info=True)
        return set(), False
    if not isinstance(data, dict):
        return set(), False
    ids: set[str] = set()
    for row in data.get("custom") or []:
        if isinstance(row, dict):
            ident = normalize_agent_id(str(row.get("id") or row.get("name") or ""))
            if ident:
                ids.add(ident)
    installed = data.get("installed")
    if isinstance(installed, list):
        for item in installed:
            ident = normalize_agent_id(str(item or ""))
            if ident:
                ids.add(ident)
    return ids, True


def _cli_ids() -> tuple[set[str], bool]:
    from swarm.core.cli_catalog import configured_cli_names, discover_host_clis, listed_cli_specs
    from swarm.core.llm_task_routing import load_swarm_config

    ids: set[str] = set()
    complete = True
    for spec in listed_cli_specs():
        ident = normalize_agent_id(str(spec.get("agent_id") or ""))
        if ident:
            ids.add(ident)
    try:
        cfg = load_swarm_config()
    except Exception:
        logger.info("swarm config unreadable for cli seats", exc_info=True)
        cfg = {}
        complete = False
    if not isinstance(cfg, dict):
        cfg = {}
        complete = False
    try:
        configured = configured_cli_names(cfg)
    except Exception:
        logger.info("configured cli names unreadable", exc_info=True)
        configured = []
        complete = False
    for name in configured:
        ident = normalize_agent_id(name)
        if ident:
            ids.add(ident)
            ids.add(normalize_agent_id(f"{name}_agent"))
    try:
        discovered = discover_host_clis()
    except Exception:
        logger.info("cli path discovery failed", exc_info=True)
        complete = False
    else:
        for name in discovered:
            ident = normalize_agent_id(name)
            if ident:
                ids.add(ident)
                ids.add(normalize_agent_id(f"{name}_agent"))
    return ids, complete


def _remote_ids() -> tuple[set[str], bool]:
    from swarm.core.llm_task_routing import load_swarm_config
    from swarm.core.remote_teams import listed_remote_specs

    try:
        cfg = load_swarm_config()
    except Exception:
        logger.info("swarm config unreadable for remote seats", exc_info=True)
        cfg = {}
    if not isinstance(cfg, dict):
        cfg = {}
    try:
        parents = listed_remote_specs(cfg, expand=False)
    except Exception:
        logger.info("remote catalog unreadable", exc_info=True)
        return set(), False
    ids: set[str] = set()
    complete = True
    for spec in parents:
        if not isinstance(spec, dict):
            continue
        ident = normalize_agent_id(str(spec.get("agent_id") or ""))
        if ident:
            ids.add(ident)
        children = _probe_remote_children(spec)
        if children is None:
            complete = False
            continue
        ids.update(children)
    return ids, complete


def _probe_remote_children(spec: dict) -> list[str] | None:
    """Child ids from one configured remote, or None if the probe did not finish.

    None means "do not delete members of this remote". An empty list means the
    probe finished and saw no children. Tests skip the network unless they opt in.
    """
    framework = str(spec.get("framework") or spec.get("agent_id") or "")
    transport = str(spec.get("transport") or "")
    base_url = str(spec.get("base_url") or "")
    needs_probe = bool(base_url) or framework == "herdr" or transport == "herdr"
    if not needs_probe:
        return []
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("SWARM_SEAT_CENSUS_PROBE") != "1":
        return None
    from swarm.core.remote_teams import remote_child_id

    if framework == "herdr" or transport == "herdr":
        from swarm.core.remote_teams import herdr_bin, herdr_list_agents

        if herdr_bin() is None:
            return []
        try:
            live = herdr_list_agents()
        except Exception:
            logger.info("herdr discovery did not finish", exc_info=True)
            return None
        found: list[str] = []
        for row in live:
            if not isinstance(row, dict):
                continue
            pane = str(row.get("pane_id") or "").strip()
            if pane:
                found.append(normalize_agent_id(remote_child_id(framework or "herdr", pane)))
        return [item for item in found if item]
    return _http_child_ids(base_url, framework)


def _http_child_ids(base_url: str, framework: str) -> list[str] | None:
    from swarm.core.remote_teams import (
        _DISCOVERY_PATHS,
        _DISCOVERY_PATHS_DEFAULT,
        _http_get_json,
        origin_from_base_url,
        parse_remote_catalog,
        remote_child_id,
    )

    try:
        origin = origin_from_base_url(base_url)
    except ValueError:
        return []
    paths = _DISCOVERY_PATHS.get(framework) or _DISCOVERY_PATHS_DEFAULT
    saw_answer = False
    members: list[dict] = []
    for path in paths:
        try:
            body = _http_get_json(origin + path, framework=framework)
        except Exception:
            continue
        saw_answer = True
        members = parse_remote_catalog(body)
        if members:
            break
    if not saw_answer:
        return None
    return [
        normalize_agent_id(remote_child_id(framework, str(row.get("id") or "")))
        for row in members
        if str(row.get("id") or "").strip()
    ]


def _blueprint_ids() -> tuple[set[str], bool]:
    try:
        from swarm.core.blueprint_discovery import discover_all_blueprints
        from swarm.settings import BLUEPRINT_DIRECTORY, BLUEPRINT_EXTRA_DIRS

        found = discover_all_blueprints(
            BLUEPRINT_DIRECTORY, list(BLUEPRINT_EXTRA_DIRS or [])
        )
    except Exception:
        logger.info("blueprint discovery did not finish", exc_info=True)
        return set(), False
    if not isinstance(found, dict):
        return set(), False
    return {normalize_agent_id(key) for key in found if normalize_agent_id(key)}, True


def _tombstones() -> set[str]:
    try:
        from swarm.core.blueprint_source import tombstoned_ids

        return {normalize_agent_id(item) for item in tombstoned_ids() if normalize_agent_id(item)}
    except Exception:
        logger.info("blueprint tombstones unreadable", exc_info=True)
        return set()
