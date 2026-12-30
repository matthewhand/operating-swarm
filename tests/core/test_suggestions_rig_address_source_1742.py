"""#1742 Success 2 / #1743 Success 1: a stored ``role@rig`` source reaches its seat.

The stored suggestions wiring is a map from a *provider* to the consumers it
answers, and until now the provider half was only ever read as a **seat id**.
That is why the address this issue names -- ``suggest@swarm`` -- could not be
stored honestly:

* :func:`swarm.core.suggestions.suggestions_sources` returned the stored string
  unchanged, so ``suggest@swarm`` became the "seat id";
* :func:`swarm.core.suggestions.instantiate_catalog_seat` looked for a catalog
  row *under that id* and found none, so the wired source was dropped;
* :func:`swarm.core.suggestions._wiring_allows` compared a roster seat's name
  against ``{"suggest@swarm"}``, which matches nothing, so the roster seat the
  operator was naming got **evicted** from its own target's roster.

So naming the seat the way the issue documents it silently produced **no chips**
-- and, worse, disconnected the Suggestions seat the target already had. Storing
a bare seat id is not a workaround: it is a second spelling of the same
identity, which is what this issue exists to end.

``filter_in@<rig>`` / ``filter_out@<rig>`` / ``gate@<rig>`` already resolve
through :mod:`swarm.core.rig_addresses`, so this is the same resolver applied at
the one caller that was missing it. No second topology, and
``rig_addresses.py`` is not touched.

Every assertion is on a returned value, and each has a falsifier: the same wiring
with the catalog removed must answer differently.
"""

from __future__ import annotations

from swarm.core.agent_roles import ROLE_SUGGESTIONS, normalize_agent_role
from swarm.core.rig_addresses import build_rig_catalog
from swarm.core.suggestions import (
    resolve_suggestions_agents,
    resolve_suggestions_sources,
)

CONSUMER = "charles"


def _seat(name: str, role: str = ROLE_SUGGESTIONS):
    seat = type("Seat", (), {})()
    seat.name = name
    seat.role = role
    return seat


def _catalog_row(seat_id: str, seat_name: str, role: str | None = None, answer=None):
    """One installed catalog row whose ``class_type`` builds a real seat."""
    role = role or ROLE_SUGGESTIONS

    class _Blueprint:
        metadata = {"role": role}
        builds = 0

        def __init__(self, blueprint_id: str = "", **_kwargs):
            self.blueprint_id = blueprint_id

        def create_starting_agent(self, _agents):
            type(self).builds += 1
            seat = _seat(seat_name, role)
            if answer is not None:
                seat.suggest = lambda _prompt: answer
            return seat

    return {
        seat_id: {
            "id": seat_id,
            "class_type": _Blueprint,
            "metadata": {"role": role},
        }
    }


def _roster(roster_id: str, name: str, members: list[tuple[str, str]]):
    """A team roster in the shape ``iter_normalized_rosters`` reads."""
    return {
        roster_id: {
            "id": roster_id,
            "name": name,
            "members": [
                {"id": mid, "name": mid, "kind": "cli", "role": role}
                for mid, role in members
            ],
        }
    }


def _rigs(rosters: dict, sections: dict | None = None):
    return build_rig_catalog(rosters=rosters, sections=sections or {"sections": []})


def _suggested(roster):
    return [
        seat
        for seat in roster
        if normalize_agent_role(getattr(seat, "role", "")) == ROLE_SUGGESTIONS
    ]


# --------------------------------------------------------------------------
# The seam itself: stored source string -> seat id.
# --------------------------------------------------------------------------


def test_a_bare_seat_id_resolves_to_itself_and_needs_no_rig_catalog():
    assert resolve_suggestions_sources(["codey"]) == ["codey"]


def test_a_bare_seat_id_is_returned_even_when_a_rig_is_injected():
    """A stored id must keep its exact previous meaning. Injecting a catalog
    cannot change it -- that is what makes this safe to land on a wired install.
    """
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    assert resolve_suggestions_sources(["codey"], rig_catalog=rigs) == ["codey"]


def test_a_role_at_rig_address_resolves_to_the_seat_that_holds_the_role():
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    assert resolve_suggestions_sources(["suggest@swarm"], rig_catalog=rigs) == ["codey"]


def test_the_alias_spelling_the_issue_uses_for_the_filters_resolves_too():
    """``filter-in`` / ``filter-out`` are published aliases of the underscored
    canonical ids, and this leaf has to agree with the seats those two already
    dispatch through rather than inventing its own token set.
    """
    rigs = _rigs(
        _roster(
            "swarm",
            "Swarm",
            [("gate-in", "filter_in"), ("gate-out", "filter_out")],
        )
    )
    assert resolve_suggestions_sources(["filter-in@swarm"], rig_catalog=rigs) == ["gate-in"]


def test_the_address_and_the_id_naming_one_seat_yield_it_once_in_stored_order():
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    resolved = resolve_suggestions_sources(
        ["suggest@swarm", "codey"], rig_catalog=rigs
    )
    assert resolved == ["codey"]


def test_an_unknown_rig_fails_closed_instead_of_guessing():
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    assert resolve_suggestions_sources(["suggest@nosuchrig"], rig_catalog=rigs) == []


def test_a_role_no_seat_in_that_rig_holds_fails_closed():
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    assert resolve_suggestions_sources(["skeptic@swarm"], rig_catalog=rigs) == []


def test_a_role_two_seats_in_that_rig_hold_fails_closed():
    """The ambiguity refusal the filter seats already make (A-124). Picking one
    of two Suggestions seats would be a guess reported as a wiring.
    """
    rigs = _rigs(
        _roster(
            "swarm",
            "Swarm",
            [("first", ROLE_SUGGESTIONS), ("second", ROLE_SUGGESTIONS)],
        )
    )
    assert resolve_suggestions_sources(["suggest@swarm"], rig_catalog=rigs) == []


def test_a_malformed_address_is_not_silently_read_as_a_seat_id():
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    for bad in ("@swarm", "suggest@", "@", "suggest@@swarm"):
        assert resolve_suggestions_sources([bad], rig_catalog=rigs) == [], bad


def test_one_unresolvable_source_does_not_discard_the_ones_that_do_resolve():
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    resolved = resolve_suggestions_sources(
        ["suggest@nosuchrig", "other", "suggest@swarm"], rig_catalog=rigs
    )
    assert resolved == ["other", "codey"]


# --------------------------------------------------------------------------
# The resolver: the wired source the address names is the seat that answers.
# --------------------------------------------------------------------------


def test_an_address_source_does_not_evict_the_roster_seat_it_names():
    """The regression that made the address spelling unusable: the target's own
    roster carried the Suggestions seat, the wiring named it by address, and the
    literal comparison threw the seat away.
    """
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    roster = resolve_suggestions_agents(
        CONSUMER,
        extra_agents=[_seat("codey")],
        wiring={"suggest@swarm": {"suggestions": [CONSUMER]}},
        rig_catalog=rigs,
    )
    assert [seat.name for seat in _suggested(roster)] == ["codey"]


def test_an_address_source_reaches_a_roster_seat_outside_the_target_roster():
    """The normal case the issue describes: S is a seat of the rig, not a member
    of T's team, and wiring S -> T must still reach S.
    """
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    roster = resolve_suggestions_agents(
        CONSUMER,
        catalog=_catalog_row("codey", "CodeySeat"),
        wiring={"suggest@swarm": {"suggestions": [CONSUMER]}},
        rig_catalog=rigs,
    )
    assert [seat.name for seat in _suggested(roster)] == ["CodeySeat"]


def test_the_address_and_the_id_naming_one_seat_do_not_build_it_twice():
    row = _catalog_row("codey", "RebuiltCodey")
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    roster = resolve_suggestions_agents(
        CONSUMER,
        catalog=row,
        wiring={
            "codey": {"suggestions": [CONSUMER]},
            "suggest@swarm": {"suggestions": [CONSUMER]},
        },
        rig_catalog=rigs,
    )
    assert [seat.name for seat in _suggested(roster)] == ["RebuiltCodey"]


def test_an_address_source_yields_no_chips_without_a_catalog_row_for_it():
    """Falsifier for the reach test above: the resolver names the seat, the seat
    still has to be buildable. Naming is not constructing.
    """
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    roster = resolve_suggestions_agents(
        CONSUMER,
        catalog=_catalog_row("someone-else", "SomeoneElse"),
        wiring={"suggest@swarm": {"suggestions": [CONSUMER]}},
        rig_catalog=rigs,
    )
    assert _suggested(roster) == []


def test_an_unresolvable_address_does_not_fall_back_to_the_rosters_seat():
    """Falsifier for the eviction test: the operator named a source that cannot
    be identified, so no seat answers. Leaving the roster seat to answer would
    report a wiring that is not the one stored.
    """
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    roster = resolve_suggestions_agents(
        CONSUMER,
        extra_agents=[_seat("codey")],
        wiring={"suggest@nosuchrig": {"suggestions": [CONSUMER]}},
        rig_catalog=rigs,
    )
    assert _suggested(roster) == []


def test_a_wiring_naming_only_another_consumer_is_not_about_this_one():
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    roster = resolve_suggestions_agents(
        CONSUMER,
        catalog=_catalog_row("codey", "CodeySeat"),
        wiring={"suggest@swarm": {"suggestions": ["someone-else"]}},
        rig_catalog=rigs,
    )
    assert [seat.name for seat in _suggested(roster)] == ["CodeySeat"]


def test_an_address_disconnect_still_removes_the_source_and_its_catalog_row():
    """Success 5's other half, in the address spelling: an emptied edge is the
    disconnect, so the seat the address names is not even built.
    """
    row = _catalog_row("codey", "CodeySeat")
    rigs = _rigs(_roster("swarm", "Swarm", [("codey", ROLE_SUGGESTIONS)]))
    roster = resolve_suggestions_agents(
        CONSUMER,
        extra_agents=[_seat("codey")],
        catalog=row,
        wiring={"suggest@swarm": {"suggestions": []}},
        rig_catalog=rigs,
    )
    assert _suggested(roster) == []
    assert row["codey"]["class_type"].builds == 0


def test_an_address_in_a_different_rig_cannot_reach_this_rigs_seat():
    """Two rigs on one host, both with a Suggestions seat. The address is
    qualified, so it may only name the seat inside the rig it names.
    """
    rigs = _rigs(
        {
            **_roster("swarm", "Swarm", [("mine", ROLE_SUGGESTIONS)]),
            **_roster("other-rig", "Other Rig", [("theirs", ROLE_SUGGESTIONS)]),
        }
    )
    assert resolve_suggestions_sources(["suggest@other-rig"], rig_catalog=rigs) == ["theirs"]
    roster = resolve_suggestions_agents(
        CONSUMER,
        catalog=_catalog_row("theirs", "TheirsSeat"),
        wiring={"suggest@other-rig": {"suggestions": [CONSUMER]}},
        rig_catalog=rigs,
    )
    assert [seat.name for seat in _suggested(roster)] == ["TheirsSeat"]
