"""Roster membership follows the rail's seat sources, not settings alone.

A discovered CLI or remote seat is often absent from ``agent_settings.json``.
Treating that miss as deletion dropped real members. These tests pin both
sides: a listed CLI survives a settings miss and a failed path probe; a
finished census that never listed the id, and a blueprint tombstone, cannot
be invoked. The caller's roster object is never rewritten.

``rig_addresses`` is not the owner of this decision. The byte check in
``test_roster_ghost_seat_1743`` still guards that file.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from swarm.core import agent_settings, seat_catalog
from swarm.core.filter_dispatch import ERROR_FILTER_NOT_BOUND, resolve_filter
from swarm.core.gate_dispatch import canonical_role_rosters
from swarm.core.rig_addresses import ERROR_AMBIGUOUS_ROLE, ERROR_UNKNOWN_ROLE, resolve_rig_address

ROLE_FILTER_IN = "filter_in"
ROLE_ENGINEER = "engineer"
CLI_MEMBER = "pi"
GHOST = "never-a-seat"
REMOTE_CHILD = "paperclip--gone"

SECTIONS = {"schema": 1, "sections": [], "membership": {}}


@pytest.fixture
def store(tmp_path, monkeypatch):
    path = tmp_path / "agent_settings.json"
    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(path))
    agent_settings.reset_agent_settings_cache()
    seat_catalog.reset_seat_census_cache()
    yield path
    agent_settings.reset_agent_settings_cache()
    seat_catalog.reset_seat_census_cache()


def _write_store(path: Path, ids: dict[str, str]) -> None:
    path.write_text(
        json.dumps(
            {
                "schema": 1,
                "agents": {seat: {"profile": {"role": role}} for seat, role in ids.items()},
            }
        ),
        encoding="utf-8",
    )
    agent_settings.reset_agent_settings_cache()
    seat_catalog.reset_seat_census_cache()


def _roster(*members: dict) -> dict:
    return {
        "swarm": {
            "id": "swarm",
            "name": "swarm",
            "blueprint_id": "swarm-bp",
            "members": list(members),
            "wires": {"handoff": True, "as_tool": True},
        }
    }


def _member(seat_id: str, role: str, kind: str) -> dict:
    return {"id": seat_id, "kind": kind, "role": role}


def _catalog(rosters: dict):
    from swarm.core.gate_dispatch import _catalogs

    return _catalogs(seats=None, rosters=rosters, sections=SECTIONS, catalog=None)[0]


def test_a_catalog_cli_survives_a_settings_miss_and_an_empty_path_probe(store, monkeypatch):
    """The measured failure: ``pi`` is a sidebar CLI and not a settings row.

    An empty PATH probe is a finished discovery that did not list ``pi``. The
    sidebar catalog still does, so the member stays and resolves.
    """
    _write_store(store, {"real-seat": ROLE_ENGINEER})
    monkeypatch.setattr("swarm.core.cli_catalog.discover_host_clis", lambda: [])
    monkeypatch.setattr(seat_catalog, "_tombstones", lambda: set())
    rosters = _roster(
        _member(CLI_MEMBER, ROLE_FILTER_IN, "cli"),
        _member("real-seat", ROLE_ENGINEER, "api"),
    )
    original_ids = [row["id"] for row in rosters["swarm"]["members"]]

    projected = canonical_role_rosters(rosters)

    assert [row["id"] for row in rosters["swarm"]["members"]] == original_ids
    assert CLI_MEMBER in {row["id"] for row in projected["swarm"]["members"]}
    resolved = resolve_rig_address(f"{ROLE_FILTER_IN}@swarm", catalog=_catalog(rosters))
    assert resolved.ok is True, resolved.message
    assert resolved.agent_id == CLI_MEMBER
    assert agent_settings.seat_may_run(CLI_MEMBER) is True


def test_the_cli_source_is_load_bearing(store, monkeypatch):
    """Without the CLI catalog, the same settings miss drops ``pi``.

    If this stays green while ``_cli_ids`` returns nothing, the survival test
    is not measuring the catalog source.
    """
    _write_store(store, {"real-seat": ROLE_ENGINEER})
    monkeypatch.setattr(seat_catalog, "_cli_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_design_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_library_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_blueprint_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_remote_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_tombstones", lambda: set())

    assert agent_settings.seat_exists(CLI_MEMBER, kind="cli") is False


def test_a_failed_path_probe_keeps_a_cli_member_but_will_not_run_it(store, monkeypatch):
    """Transient discovery loss is not a deletion, and it is not an invocation."""
    _write_store(store, {})

    def _boom():
        raise OSError("path probe failed")

    monkeypatch.setattr("swarm.core.cli_catalog.discover_host_clis", _boom)
    monkeypatch.setattr("swarm.core.cli_catalog.listed_cli_specs", lambda: [])
    monkeypatch.setattr(seat_catalog, "_design_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_library_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_blueprint_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_remote_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_tombstones", lambda: set())
    seat_id = "host-only-cli"
    rosters = _roster(_member(seat_id, ROLE_FILTER_IN, "cli"))
    snapshot = json.dumps(rosters)

    projected = canonical_role_rosters(rosters)
    resolved = resolve_rig_address(f"{ROLE_FILTER_IN}@swarm", catalog=_catalog(rosters))
    dispatched = resolve_filter(
        ROLE_FILTER_IN,
        seat_id,
        seats={seat_id: {"id": seat_id}},
        rosters=rosters,
        sections=SECTIONS,
    )

    assert json.dumps(rosters) == snapshot
    assert seat_id in {row["id"] for row in projected["swarm"]["members"]}
    assert resolved.ok is True, resolved.message
    assert resolved.agent_id == seat_id
    assert dispatched.wired is False
    assert dispatched.error == ERROR_FILTER_NOT_BOUND
    assert agent_settings.seat_may_run(seat_id) is False


def test_a_finished_miss_cannot_execute(store, monkeypatch):
    """A complete census that never listed the id is not an active seat."""
    _write_store(store, {"real-seat": ROLE_ENGINEER})
    monkeypatch.setattr("swarm.core.cli_catalog.discover_host_clis", lambda: [])
    monkeypatch.setattr("swarm.core.cli_catalog.listed_cli_specs", lambda: [])
    monkeypatch.setattr(seat_catalog, "_design_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_library_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_blueprint_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_remote_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_tombstones", lambda: set())
    rosters = _roster(
        _member(GHOST, ROLE_FILTER_IN, "cli"),
        _member("real-seat", ROLE_ENGINEER, "api"),
    )

    resolved = resolve_rig_address(f"{ROLE_FILTER_IN}@swarm", catalog=_catalog(rosters))
    dispatched = resolve_filter(
        ROLE_FILTER_IN,
        "real-seat",
        seats={GHOST: {"id": GHOST}, "real-seat": {"id": "real-seat"}},
        rosters=rosters,
        sections=SECTIONS,
    )

    assert resolved.ok is False
    assert resolved.error == ERROR_UNKNOWN_ROLE
    assert dispatched.absent is True
    assert dispatched.filter_id != GHOST
    assert agent_settings.seat_may_run(GHOST) is False
    assert agent_settings.seat_may_run(GHOST, held=True) is False


def test_a_tombstone_removes_a_listed_cli(store, monkeypatch):
    """A positive tombstone beats the catalog list."""
    _write_store(store, {})
    monkeypatch.setattr(seat_catalog, "_tombstones", lambda: {CLI_MEMBER})
    rosters = _roster(_member(CLI_MEMBER, ROLE_FILTER_IN, "cli"))

    resolved = resolve_rig_address(f"{ROLE_FILTER_IN}@swarm", catalog=_catalog(rosters))

    assert resolved.ok is False
    assert resolved.agent_id == ""
    assert agent_settings.seat_may_run(CLI_MEMBER) is False


def test_a_remote_child_survives_an_unfinished_probe_and_a_finished_miss_does_not(
    store, monkeypatch
):
    _write_store(store, {})
    monkeypatch.setattr(seat_catalog, "_cli_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_design_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_library_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_blueprint_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_tombstones", lambda: set())
    monkeypatch.setattr(seat_catalog, "_remote_ids", lambda: (set(), False))
    kept = _roster(_member(REMOTE_CHILD, ROLE_FILTER_IN, "remote"))
    assert REMOTE_CHILD in {
        row["id"] for row in canonical_role_rosters(kept)["swarm"]["members"]
    }
    assert agent_settings.seat_may_run(REMOTE_CHILD) is False

    monkeypatch.setattr(seat_catalog, "_remote_ids", lambda: (set(), True))
    seat_catalog.reset_seat_census_cache()
    gone = _roster(_member(REMOTE_CHILD, ROLE_FILTER_IN, "remote"))
    resolved = resolve_rig_address(f"{ROLE_FILTER_IN}@swarm", catalog=_catalog(gone))
    assert resolved.ok is False
    assert resolved.error == ERROR_UNKNOWN_ROLE


def test_two_holders_of_one_role_are_still_ambiguous(store):
    _write_store(store, {"left": ROLE_ENGINEER, "right": ROLE_ENGINEER})
    rosters = _roster(
        _member("left", ROLE_ENGINEER, "api"),
        _member("right", ROLE_ENGINEER, "api"),
    )

    resolved = resolve_rig_address(f"{ROLE_ENGINEER}@swarm", catalog=_catalog(rosters))

    assert resolved.ok is False
    assert resolved.error == ERROR_AMBIGUOUS_ROLE


def test_projection_does_not_rewrite_the_callers_roster_when_it_drops_a_ghost(
    store, monkeypatch
):
    _write_store(store, {"real-seat": ROLE_ENGINEER})
    monkeypatch.setattr("swarm.core.cli_catalog.discover_host_clis", lambda: [])
    monkeypatch.setattr("swarm.core.cli_catalog.listed_cli_specs", lambda: [])
    monkeypatch.setattr(seat_catalog, "_design_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_library_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_blueprint_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_remote_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_tombstones", lambda: set())
    rosters = _roster(
        _member(GHOST, ROLE_FILTER_IN, "cli"),
        _member("real-seat", ROLE_ENGINEER, "api"),
    )
    before = json.dumps(rosters)

    projected = canonical_role_rosters(rosters)

    assert json.dumps(rosters) == before
    assert GHOST not in {row["id"] for row in projected["swarm"]["members"]}
    assert "real-seat" in {row["id"] for row in projected["swarm"]["members"]}


def test_an_unreadable_settings_store_keeps_the_row_and_refuses_the_ghost(store, monkeypatch):
    """A missing settings file used to make every id invocable.

    Retention still keeps the roster row. A ghost that no finished source
    listed cannot run. A CLI the catalog did list still can, which is what
    shows the refusal is the missing listing and not a blanket outage.
    """
    # The fixture points at a file that was never written. That is the
    # unreadable-store case: a missing file, not a second deletion.
    assert not store.exists()
    monkeypatch.setattr(seat_catalog, "_cli_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_design_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_library_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_blueprint_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_remote_ids", lambda: (set(), True))
    monkeypatch.setattr(seat_catalog, "_tombstones", lambda: set())
    seat_catalog.reset_seat_census_cache()

    assert agent_settings.seat_exists(GHOST, kind="cli") is True
    assert agent_settings.seat_may_run(GHOST) is False
    # A handle the process already holds survives the outage. A roster string does not.
    assert agent_settings.seat_may_run(GHOST, held=True) is True

    monkeypatch.setattr(seat_catalog, "_cli_ids", lambda: ({CLI_MEMBER}, True))
    seat_catalog.reset_seat_census_cache()
    assert agent_settings.seat_may_run(CLI_MEMBER) is True
    assert agent_settings.seat_may_run(GHOST) is False


def test_a_census_that_raises_keeps_membership_and_refuses_the_turn(monkeypatch):
    """The invocation seam fails closed when the census itself cannot be read."""

    def _boom(*_args, **_kwargs):
        raise RuntimeError("census down")

    monkeypatch.setattr(seat_catalog, "load_seat_census", _boom)
    assert agent_settings.seat_exists("named-seat", kind="api") is True
    assert agent_settings.seat_may_run("named-seat") is False
