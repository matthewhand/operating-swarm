"""#1743 D7: a roster ghost seat must not resolve on the store-derived catalog.

A Team Blueprint roster and the agent store are two durable files, and deleting a
seat does not remove its roster member row. :func:`_catalogs` tries the
**store-derived** catalog first (it is the one production reaches), and
:func:`swarm.core.rig_addresses._rows_from_stores` materialises every roster
member id at face value. So a member id the seat store never had still resolves:
``filter_in@swarm`` reports ``ok=True`` for a seat no turn can invoke.

The discriminator cannot be the ``seats`` argument. That is the *invocable subset
for the turn in flight* (``resolve_gate``'s own docstring), so "absent from
``seats``" means "not needed this turn", not "does not exist" — filtering on it
deletes real members. The fix asks a **positive existence** question of the
canonical owner instead, and drops a member only when the store positively says
the seat is gone.

No live store, no network, no Django database: the store is a throwaway JSON file
and the anti-vacuity case monkeypatches the predicate itself.
"""

from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path

import pytest

from swarm.core import agent_settings
from swarm.core.filter_dispatch import resolve_filter
from swarm.core.gate_dispatch import _catalogs
from swarm.core.rig_addresses import ERROR_UNKNOWN_ROLE, resolve_rig_address

ROLE_FILTER_IN = "filter_in"
ROLE_ENGINEER = "engineer"
GHOST = "ghost-filter-in"
REAL = "real-seat"

ROSTERS = {
    "swarm": {
        "id": "swarm",
        "name": "swarm",
        "blueprint_id": "swarm-bp",
        "members": [
            {"id": GHOST, "kind": "api", "role": ROLE_FILTER_IN},
            {"id": REAL, "kind": "api", "role": ROLE_ENGINEER},
        ],
        "wires": {"handoff": True, "as_tool": True},
    }
}

SECTIONS = {"schema": 1, "sections": [], "membership": {}}


@pytest.fixture
def store(tmp_path, monkeypatch):
    """A disposable canonical store path; no host store is consulted."""
    path = tmp_path / "agent_settings.json"
    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(path))
    agent_settings.reset_agent_settings_cache()
    yield path
    agent_settings.reset_agent_settings_cache()


def _write_store(path: Path, ids: dict[str, str]) -> None:
    """Write the seat rows the canonical store would hold (id -> role)."""
    path.write_text(
        json.dumps(
            {
                "schema": 1,
                "agents": {
                    seat: {"profile": {"role": role}} for seat, role in ids.items()
                },
            }
        ),
        encoding="utf-8",
    )
    agent_settings.reset_agent_settings_cache()


def _store_catalog():
    """The store-derived catalog ``_catalogs`` builds first — production's path."""
    return _catalogs(seats=None, rosters=ROSTERS, sections=SECTIONS, catalog=None)[0]


def test_the_store_derived_catalog_does_not_invent_a_ghost_seat(store):
    """The original failure: a roster id the store lacks must not resolve."""
    _write_store(store, {REAL: ROLE_ENGINEER})

    catalog = _store_catalog()
    found = resolve_rig_address(f"{ROLE_FILTER_IN}@swarm", catalog=catalog)

    assert found.ok is False, "a ghost roster member resolved as if it existed"
    assert found.error == ERROR_UNKNOWN_ROLE, found.error
    assert found.agent_id == ""


def test_the_filter_seat_is_absent_not_a_bound_ghost(store):
    """The filter seam names absence rather than binding the ghost handle."""
    _write_store(store, {REAL: ROLE_ENGINEER})

    dispatched = resolve_filter(
        ROLE_FILTER_IN,
        REAL,
        seats={REAL: {"id": REAL, "role": ROLE_ENGINEER}},
        rosters=ROSTERS,
        sections=SECTIONS,
    )

    assert dispatched.absent is True, dispatched.as_dict()
    assert dispatched.wired is False
    assert dispatched.filter_id != GHOST


def test_a_real_roster_member_still_resolves(store):
    """The control: real members are untouched, and existence follows the store."""
    _write_store(store, {REAL: ROLE_ENGINEER})
    assert resolve_rig_address(f"{ROLE_ENGINEER}@swarm", catalog=_store_catalog()).agent_id == REAL

    # The ghost resolves only once the store positively says it exists.
    _write_store(store, {REAL: ROLE_ENGINEER, GHOST: ROLE_FILTER_IN})
    resolved = resolve_rig_address(f"{ROLE_FILTER_IN}@swarm", catalog=_store_catalog())
    assert resolved.ok is True, resolved.message
    assert resolved.agent_id == GHOST


def test_the_guard_is_load_bearing(store, monkeypatch):
    """Anti-vacuity: disable the predicate and the ghost comes back.

    If this passes, the first test's assertion was measuring the guard and not
    some incidental property of the fixture.
    """
    _write_store(store, {REAL: ROLE_ENGINEER})
    monkeypatch.setattr(agent_settings, "seat_exists", lambda _agent_id, **_kwargs: True)

    resolved = resolve_rig_address(f"{ROLE_FILTER_IN}@swarm", catalog=_store_catalog())

    assert resolved.agent_id == GHOST, (
        "the ghost did not resolve even with the existence predicate disabled; "
        "the first test is vacuous"
    )


def test_both_catalog_seams_drop_the_same_ghost(store):
    """The mirrored seams must not disagree about which members exist."""
    from swarm.core.gate_dispatch import _catalogs as gate_catalogs
    from swarm.core.persona_dispatch import _catalogs as persona_catalogs

    _write_store(store, {REAL: ROLE_ENGINEER})
    gate = gate_catalogs(seats=None, rosters=ROSTERS, sections=SECTIONS, catalog=None)
    persona = persona_catalogs(seats=None, rosters=ROSTERS, sections=SECTIONS, catalog=None)

    assert len(gate) == len(persona) == 1
    assert dict(gate[0].agents) == dict(persona[0].agents)
    assert GHOST not in gate[0].agents
    assert REAL in gate[0].agents


def test_rig_addresses_is_byte_identical_to_main():
    """The resolver is the boundary; this leaf must not have modified it."""
    here = Path(__file__).resolve().parents[2] / "src/swarm/core/rig_addresses.py"
    main = subprocess.run(
        ["git", "show", "origin/main:src/swarm/core/rig_addresses.py"],
        check=True,
        capture_output=True,
    ).stdout
    def _lf(data: bytes) -> bytes:
        return data.replace(b"\r\n", b"\n")

    assert hashlib.sha256(_lf(here.read_bytes())).digest() == hashlib.sha256(_lf(main)).digest(), (
        "src/swarm/core/rig_addresses.py differs from origin/main"
    )
