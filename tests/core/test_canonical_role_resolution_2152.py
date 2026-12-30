"""#2152 follow-up: role **resolution** reads the same owner as the rail.

`agent_settings`' ``profile.role`` is the one runtime role owner. #2170 made the
rail badge and the cardinality map read it, so a role written or emptied in the
Agent Editor reaches both. Rig addressing did not follow: every row handed to
:func:`swarm.core.rig_addresses.build_rig_catalog` is catalogued under the role
that row **declares** — a designed seat's ``metadata["role"]`` (the design spec),
or a Team Blueprint member's ``role`` — and nobody asked the owner. So after
``PATCH /v1/agents/<id>/profile/ {"role": ""}``:

* the rail badge was empty and the seat was gone from ``role_holders()``, while
* ``engineer@rig`` still resolved that same seat, so the gate, the persona layer
  and the mailbox kept dispatching to the role the operator had just removed.

That is the same two-owner split #2170 removed from the rail, one layer down.

**Where the fix lives.** ``AGENTS.md`` names ``src/swarm/core/rig_addresses.py``
as the resolver that "never guesses" and says *do not modify it; ambiguity fails
closed*, so it is byte-identical to ``main`` here. The reconciliation is at the
**caller seam** instead: :func:`swarm.core.gate_dispatch._catalogs` and
:func:`swarm.core.persona_dispatch._catalogs` are the two places that assemble a
catalog from rows, and both now project those rows through
:func:`~swarm.core.agent_settings.canonical_seat_role_for` first. Membership,
ambiguity and the four error codes are the resolver's, unchanged.

Because the fix is above ``build_rig_catalog``, every case below is measured
through the **public** entry points a real consult uses —
:func:`swarm.core.persona_dispatch.resolve_persona` for ``role@rig`` and
:func:`swarm.core.gate_dispatch.resolve_gate` for ``gate@rig`` — not by calling the
catalog builder with a hand-made row.

The rows deliberately carry the **design** role rather than one manufactured from
the settings store: the previous suite built its fixture from
``get_settings(seat)["profile"]["role"]``, so the only writer of the value the
resolver reads was the store the fix is about.
"""

from __future__ import annotations

import json

import pytest
from rest_framework.test import APIClient

from swarm.core import agent_settings, role_cardinality
from swarm.core.gate_dispatch import resolve_gate
from swarm.core.persona_dispatch import resolve_persona
from swarm.core.rig_addresses import ERROR_UNKNOWN_ROLE

API_SEAT = "codey"
OTHER_SEAT = "stewie"
RIG = {"sections": [{"id": "rig", "name": "rig"}]}


@pytest.fixture(autouse=True)
def stores(tmp_path, monkeypatch):
    """Disposable settings/design/library stores plus a stubbed activity log.

    The library matters because ``role_cardinality`` reads it as a second
    declaration source; a test that let it fall through to the developer's own
    config would be asserting against another install.
    """
    settings = tmp_path / "agent_settings.json"
    designs = tmp_path / "router_designs.json"
    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(settings))
    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(designs))
    monkeypatch.setattr("swarm.core.activity_log.emit_activity", lambda **_kw: None)
    from swarm.views import blueprint_library_views

    monkeypatch.setattr(
        blueprint_library_views,
        "get_user_blueprint_library",
        lambda: {"installed": [], "custom": []},
    )
    agent_settings.reset_agent_settings_cache()
    yield settings
    agent_settings.reset_agent_settings_cache()


def _seats(**declared: str) -> dict[str, dict[str, object]]:
    """Seat rows the way production holds them: id → row, role declared.

    ``declared`` is the role each **design row** carries — the shape
    ``DesignedAgent.metadata["role"]`` and a roster member row both take.
    """
    return {
        seat: {"id": seat, "role": role, "name": seat, "sections": ["rig"]}
        for seat, role in declared.items()
    }


def _rosters(*, role: str = "engineer", seat: str = API_SEAT) -> dict[str, dict[str, object]]:
    """A Team Blueprint roster whose one member **declares** ``role``."""
    return {
        "rig": {
            "id": "rig",
            "name": "rig",
            "blueprint_id": "rig-rig",
            "members": [
                {"id": seat, "kind": "api", "role": role, "source": "blueprint:codey"}
            ],
            "wires": {"handoff": True, "as_tool": True},
        }
    }


def _persona(role: str, *, seats=None, rosters=None):
    """``role@rig`` resolved the way a delegated consult resolves it."""
    return resolve_persona(
        API_SEAT,
        role,
        seats=seats,
        rosters=rosters,
        sections=RIG,
        seat_loader=_handle,
    )


def _handle(seat_id: str) -> dict[str, str]:
    """An invocable handle for a resolved seat.

    ``resolve_persona`` reports ``persona_not_bound`` when a seat resolves but has
    no handle, so a roster-only case has to supply one. That is a property of the
    dispatch, not of role resolution, which is what these cases measure.
    """
    return {"id": seat_id, "role": "engineer"}


def _gate(*, seats=None, rosters=None):
    """``gate@rig`` resolved the way the approval barrier resolves it."""
    return resolve_gate(API_SEAT, seats=seats, rosters=rosters, sections=RIG)


# --------------------------------------------------------------------------
# the falsifier: a decision outranks the row the resolver used to read
# --------------------------------------------------------------------------


def test_an_undecided_seat_still_resolves_its_declared_role(stores):
    """The control: a seat with no recorded decision is unchanged by the fix."""
    found = _persona("engineer", seats=_seats(**{API_SEAT: "engineer"}))
    assert found.resolved, found.message
    assert found.seat_id == API_SEAT
    assert found.role == "engineer"
    assert agent_settings.seat_role_decision(API_SEAT) is None


def test_a_cleared_role_stops_resolving_at_its_declared_address(stores):
    """The original failure, and the whole point of this file.

    The design row still declares ``engineer`` and the in-memory seat still
    carries it, so before the fix ``engineer@rig`` resolved a seat the operator
    had just emptied: the gate, the persona layer and the mailbox all kept
    dispatching to the role the rail no longer showed.
    """
    agent_settings.update_profile(API_SEAT, {"role": "engineer"})
    assert _persona("engineer", seats=_seats(**{API_SEAT: "engineer"})).resolved

    agent_settings.update_profile(API_SEAT, {"role": ""})

    found = _persona("engineer", seats=_seats(**{API_SEAT: "engineer"}))
    assert not found.resolved, "a cleared seat still answers to its old role address"
    assert found.error == ERROR_UNKNOWN_ROLE, found.error
    assert found.upstream_error == ERROR_UNKNOWN_ROLE, found.upstream_error
    # "No role" in the owner's own vocabulary, and it is empty rather than a
    # hidden second role the resolver invented.
    assert agent_settings.canonical_seat_role_for(API_SEAT, declared="engineer") == ""


def test_a_changed_role_resolves_only_at_the_new_address(stores):
    """A changed role is a second owner of the truth, in the same direction."""
    agent_settings.update_profile(API_SEAT, {"role": "skeptic"})

    seats = _seats(**{API_SEAT: "engineer"})
    assert _persona("engineer", seats=seats).error == ERROR_UNKNOWN_ROLE
    found = _persona("skeptic", seats=seats)
    assert found.resolved, found.message
    assert found.seat_id == API_SEAT
    assert found.role == "skeptic"


def test_a_roster_member_role_is_a_declaration_too(stores):
    """Team Blueprint members are the second row shape, and the *first* catalog.

    ``_catalogs`` tries a store-derived catalog before seat rows, and that
    catalog reads member roles out of the roster store. Projecting only the seat
    rows would therefore leave a roster member answering to a role the operator
    had removed, on the catalog that is consulted first.
    """
    rosters = _rosters()
    assert _persona("engineer", rosters=rosters).resolved

    agent_settings.update_profile(API_SEAT, {"role": ""})

    found = _persona("engineer", rosters=rosters)
    assert not found.resolved, "a cleared roster member still answers to its role"
    assert found.error == ERROR_UNKNOWN_ROLE, found.error


def test_a_seat_object_row_is_read_through_the_owner_too(stores):
    """The production row is an **object** carrying ``.role``, not a mapping.

    The seat-row branch accepts ``(id, role)`` pairs, mappings and seat objects,
    and the seam sits above all three — a fix that only handled mappings would
    leave the real seat objects resolving the design role.
    """

    class Seat:
        def __init__(self, agent_id: str, role: str) -> None:
            self.id = agent_id
            self.role = role
            self.name = agent_id
            self.sections = ["rig"]

    agent_settings.update_profile(API_SEAT, {"role": "skeptic"})
    seats = {API_SEAT: Seat(API_SEAT, "engineer")}
    assert _persona("engineer", seats=seats).error == ERROR_UNKNOWN_ROLE
    assert _persona("skeptic", seats=seats).resolved


def test_a_pair_row_is_read_through_the_owner_too(stores):
    """The ``(id, role)`` pair shape is the third branch, and the narrowest one."""

    class Seat:
        def __init__(self, agent_id: str, role: str) -> None:
            self.id = agent_id
            self.role = role
            self.name = agent_id

    agent_settings.update_profile(API_SEAT, {"role": ""})
    # A pair names no rig, so the caller is the roster's own member and the pair
    # is what carries the declared role the roster store does not.
    found = _persona("engineer", seats=[(API_SEAT, "engineer")], rosters=_rosters(role=""))
    assert not found.resolved, "a cleared seat still answered to its pair role"
    assert found.upstream_error == ERROR_UNKNOWN_ROLE, found.upstream_error


# --------------------------------------------------------------------------
# one owner, read three ways: rail, resolution, cardinality
# --------------------------------------------------------------------------


def test_one_owner_across_rail_resolution_and_cardinality(stores):
    """The three surfaces a role touches must answer from the same record."""
    agent_settings.update_profile(API_SEAT, {"role": "primary"})
    seats = _seats(**{API_SEAT: "primary"})

    found = _persona("primary", seats=seats)
    assert found.resolved, found.message
    assert found.seat_id == API_SEAT
    assert role_cardinality.singleton_role_holder("primary") == API_SEAT

    agent_settings.update_profile(API_SEAT, {"role": ""})

    assert agent_settings.canonical_seat_role_for(API_SEAT) == ""
    assert _persona("primary", seats=seats).error == ERROR_UNKNOWN_ROLE
    assert API_SEAT not in role_cardinality.role_holders()
    assert role_cardinality.singleton_role_holder("primary") is None


def test_the_role_slot_a_clear_freed_is_reusable(stores):
    """The operator's second half of the falsifier: the old slot must be free.

    A cleared seat has to stop occupying its singleton, or the seat that comes
    next is refused for a role nobody holds any more.
    """
    agent_settings.update_profile(API_SEAT, {"role": "primary"})
    assert role_cardinality.reject_duplicate_singleton_role("primary", OTHER_SEAT)

    agent_settings.update_profile(API_SEAT, {"role": ""})

    assert role_cardinality.reject_duplicate_singleton_role("primary", OTHER_SEAT) is None
    agent_settings.update_profile(OTHER_SEAT, {"role": "primary"})
    assert role_cardinality.role_holders() == {OTHER_SEAT: "primary"}
    # And the cleared seat stays gone: the freed slot has exactly one holder,
    # and it is the new one. Before the fix the cleared seat still answered
    # `primary@rig` from its design row, so this address was ambiguous.
    seats = _seats(**{API_SEAT: "primary", OTHER_SEAT: "primary"})
    found = _persona("primary", seats=seats)
    assert found.resolved, found.message
    assert found.seat_id == OTHER_SEAT, "the cleared seat still holds its old slot"
    # The cleared seat is still *in* the rig; only its role claim went away.
    assert _persona("sweater", seats=seats).error == ERROR_UNKNOWN_ROLE


def test_an_unrelated_profile_save_keeps_both_surfaces(stores):
    """The editor writes the whole profile; the role it did not mention stands."""
    agent_settings.update_profile(API_SEAT, {"role": "engineer"})
    agent_settings.update_profile(API_SEAT, {"title": "Codey"})
    agent_settings.update_settings(API_SEAT, {"folder": "/tmp/elsewhere"})

    seats = _seats(**{API_SEAT: "engineer"})
    assert _persona("engineer", seats=seats).resolved
    assert role_cardinality.role_holders() == {API_SEAT: "engineer"}


# --------------------------------------------------------------------------
# the gate seam answers from the same owner, or the barrier asks a ghost
# --------------------------------------------------------------------------


def test_the_gate_seam_answers_from_the_same_owner(stores):
    """``gate@rig`` is a second consumer of the same catalog and the same rows.

    A cleared gate seat must stop being found by the approval barrier, or the
    barrier asks a seat the rail no longer shows while reporting it as wired.
    """
    agent_settings.update_profile(API_SEAT, {"role": "gate"})
    seats = _seats(**{API_SEAT: "gate"})
    assert _gate(seats=seats).wired
    assert _gate(seats=seats).gate_id == API_SEAT

    agent_settings.update_profile(API_SEAT, {"role": ""})

    dispatched = _gate(seats=seats)
    assert not dispatched.wired, "the barrier still reached a cleared gate seat"
    assert dispatched.gate_id == ""
    assert dispatched.absent, dispatched.as_dict()


def test_both_seams_answer_the_same_way_for_one_write(stores):
    """One clear, one answer — the two seams are not allowed to disagree.

    They build their catalogs separately, so a fix applied to only one of them
    would leave the gate asking for a persona the router can no longer see.
    """
    from swarm.core.gate_dispatch import _catalogs as gate_catalogs
    from swarm.core.persona_dispatch import _catalogs as persona_catalogs

    seats = _seats(**{API_SEAT: "engineer"})
    agent_settings.update_profile(API_SEAT, {"role": ""})

    gate_side = gate_catalogs(seats=seats, rosters=None, sections=RIG, catalog=None)
    persona_side = persona_catalogs(seats=seats, rosters=None, sections=RIG, catalog=None)
    assert len(gate_side) == len(persona_side) == 2
    for left, right in zip(gate_side, persona_side, strict=True):
        assert dict(left.agents) == dict(right.agents), "the two seams disagree"


# --------------------------------------------------------------------------
# the seam projects; it never writes, and never mutates the caller's rows
# --------------------------------------------------------------------------


def test_the_projection_does_not_mutate_the_callers_rows(stores):
    """A projection that edited in place would be a second write path.

    The caller's seat objects are the live rail rows; the seam reads the role
    owner and hands the catalog copies, so nothing the caller still holds moves.
    """
    from swarm.core.gate_dispatch import canonical_role_rosters, canonical_role_seats

    agent_settings.update_profile(API_SEAT, {"role": ""})
    seats = _seats(**{API_SEAT: "engineer"})
    rosters = _rosters()

    projected_seats = canonical_role_seats(seats)
    projected_rosters = canonical_role_rosters(rosters)

    assert seats[API_SEAT]["role"] == "engineer", "the caller's seat row was rewritten"
    assert projected_seats is not seats
    assert projected_rosters["rig"]["members"][0]["role"] == ""
    assert rosters["rig"]["members"][0]["role"] == "engineer", "the caller's roster was rewritten"


def test_the_projection_is_a_no_op_when_no_role_moved(stores):
    """Nothing decided means nothing copied — the common path allocates nothing.

    An install whose roles all come from its design rows pays nothing for the
    reconciliation, and the caller's own objects are what the catalog sees.
    """
    from swarm.core.gate_dispatch import canonical_role_rosters, canonical_role_seats

    seats = _seats(**{API_SEAT: "engineer", OTHER_SEAT: "skeptic"})
    rosters = _rosters()

    assert canonical_role_seats(seats) is seats
    assert canonical_role_rosters(rosters) is rosters
    assert canonical_role_seats(None) is None
    assert canonical_role_rosters(None) is None


# --------------------------------------------------------------------------
# reading the owner must not become writing to it
# --------------------------------------------------------------------------


def test_repeated_resolution_is_idempotent_and_writes_nothing(stores):
    """Loading must not manufacture the decision it reads, on any read.

    Three reads of a seat that has only ever had a design row: the same answer,
    and still no settings file — a resolver that seeded on read would turn the
    first build of a catalog into a durable write nobody asked for.
    """
    seats = _seats(**{API_SEAT: "engineer"})
    for _ in range(3):
        assert _persona("engineer", seats=seats).resolved
        assert agent_settings.seat_role_decision(API_SEAT) is None
    assert not stores.exists(), "resolving a seat wrote to the settings store"
    assert agent_settings.seat_role_decision(API_SEAT) is None
    # The declaration lives in the row, not in a store, so nothing durable has
    # changed: no settings row, no design row, no holders entry.
    assert role_cardinality.role_holders() == {}


def test_an_unreadable_owner_falls_back_to_the_declared_row(stores, monkeypatch):
    """A broken role store must not break addressing.

    Resolution is on the hot path of every delegated consult, so an I/O failure
    there degrades to what the row declared — the same honest default
    ``blueprint_agent_router._seat_role`` gives the rail — rather than raising
    into the caller or inventing an ``unknown_role`` for a seat that exists.
    """

    def _unreadable(_agent_id: str) -> dict:
        raise OSError("settings store is unreadable")

    monkeypatch.setattr(agent_settings, "raw_settings", _unreadable)
    found = _persona("engineer", seats=_seats(**{API_SEAT: "engineer"}))
    assert found.resolved, found.message
    assert found.seat_id == API_SEAT


def test_an_unreadable_owner_degrades_the_roster_catalog_too(stores, monkeypatch):
    """The degradation is a property of the seam, so both catalogs get it."""

    def _unreadable(_agent_id: str) -> dict:
        raise OSError("settings store is unreadable")

    monkeypatch.setattr(agent_settings, "raw_settings", _unreadable)
    found = _persona("engineer", rosters=_rosters())
    assert found.resolved, found.message
    assert found.seat_id == API_SEAT


def test_the_stored_row_is_read_unnormalised(stores):
    """A hand-edited row must not be laundered by the write path's normaliser.

    ``_record_for_disk`` writes env placeholders and drops live tokens; the role
    decision is read from the row as it is, which is why this pins the file's own
    content rather than a normalised accessor.
    """
    stores.write_text(
        json.dumps(
            {"schema": 1, "agents": {API_SEAT: {"profile": {"role": "engineer", "title": "  Codey  "}}}}
        ),
        encoding="utf-8",
    )
    agent_settings.reset_agent_settings_cache()
    assert agent_settings.seat_role_decision(API_SEAT) == "engineer"
    assert _persona("engineer", seats=_seats(**{API_SEAT: "skeptic"})).resolved


# --------------------------------------------------------------------------
# the real route, not just the function
# --------------------------------------------------------------------------


@pytest.mark.django_db
def test_the_editor_clear_is_authoritative_over_the_design_row(stores, settings):
    """PATCH through the real route, then resolve: one write, one answer.

    The defect was only ever visible from outside the function, so the proof
    goes through ``/v1/agents/<id>/profile/`` — the write an operator makes — and
    ends at the address the gate and persona layers resolve.
    """
    settings.ENABLE_API_AUTH = False
    client = APIClient()
    seats = _seats(**{API_SEAT: "engineer"})
    assigned = client.patch(f"/v1/agents/{API_SEAT}/profile/", {"role": "engineer"}, format="json")
    assert assigned.status_code == 200, assigned.content
    assert assigned.json()["profile"]["role"] == "engineer"
    assert _persona("engineer", seats=seats).resolved

    cleared = client.patch(f"/v1/agents/{API_SEAT}/profile/", {"role": ""}, format="json")
    assert cleared.status_code == 200, cleared.content
    assert cleared.json()["profile"]["role"] == ""

    assert client.get(f"/v1/agents/{API_SEAT}/profile/").json()["profile"]["role"] == ""
    assert _persona("engineer", seats=seats).error == ERROR_UNKNOWN_ROLE
    assert role_cardinality.role_holders() == {}
