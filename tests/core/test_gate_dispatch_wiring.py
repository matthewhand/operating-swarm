"""The consumer installs its rig's gate seat on the approval barrier.

This is the difference between a gate role that labels a seat and one that
judges tool calls. `respond_with_blueprint` builds the SafetySession the tool
executor consults; before this it passed no gate seat at all, so every pending
call took the unwired fail-open branch and submit_gate_verdict was unreachable
from a live turn.

Asserted behaviourally: build_gate_session binds the rig's gate seat, refuses
to guess between two, fails closed when it cannot be invoked, and adds nothing
when the rig has no gate. No source inspection.
"""

from __future__ import annotations

import pytest

from swarm.core.agent_roles import ROLE_GATE
from swarm.core.gate_dispatch import build_gate_session

# Static rig: a team roster with one gate and one worker.
ROSTERS = {
    "factory": {
        "id": "factory",
        "name": "Factory",
        "blueprint_id": "factory-rsi",
        "members": [
            {"id": "gate", "kind": "api", "role": ROLE_GATE},
            {"id": "impl", "kind": "api", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    "twogates": {
        "id": "twogates",
        "name": "TwoGates",
        "blueprint_id": "twogates-bp",
        "members": [
            {"id": "gate_a", "kind": "api", "role": ROLE_GATE},
            {"id": "gate_b", "kind": "api", "role": "tool_gate"},
            {"id": "ed", "kind": "api", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
}

SECTIONS = {
    "schema": 1,
    "sections": [{"id": "sec_local", "name": "local"}],
    "membership": {"gate_s": "sec_local", "dev_s": "sec_local"},
}

SECTION_SEATS = [
    {"id": "gate_s", "name": "gate_s", "role": ROLE_GATE},
    {"id": "dev_s", "name": "dev_s", "role": "engineer"},
]


class SeatDouble:
    """An invocable seat handle (``classify(message)`` is what the runtime calls)."""

    def __init__(self, ident: str):
        self.id = ident
        self.name = ident
        self.seen: list[str] = []

    def classify(self, message: str):
        self.seen.append(message)
        return "prose, not a verdict"


@pytest.fixture
def stores(monkeypatch):
    """Point the live rig stores at in-memory fixtures."""
    from swarm.core import agent_sections, team_rosters

    monkeypatch.setattr(agent_sections, "load_sections", lambda *a, **k: SECTIONS)
    monkeypatch.setattr(team_rosters, "load_team_rosters", lambda *a, **k: ROSTERS)
    return SECTIONS


def test_session_binds_the_gate_seat_of_the_callers_rig(stores):
    gate = SeatDouble("gate")

    session = build_gate_session("impl", agents={"gate": gate})

    assert session.safety_assigned is True
    assert session.safety is gate
    # A gate we did find must not be shadowed by the fail-closed classifier.
    assert session.classify_fn is None


def test_session_binds_the_gate_for_a_section_rig(monkeypatch):
    from swarm.core import agent_sections, team_rosters

    monkeypatch.setattr(agent_sections, "load_sections", lambda *a, **k: SECTIONS)
    monkeypatch.setattr(team_rosters, "load_team_rosters", lambda *a, **k: {})

    session = build_gate_session("dev_s", agents=SECTION_SEATS)
    assert session.safety_assigned is True
    assert session.safety["id"] == "gate_s"


def test_session_refuses_to_guess_between_two_gates(stores):
    gate_a, gate_b = SeatDouble("gate_a"), SeatDouble("gate_b")

    session = build_gate_session("ed", agents=[gate_a, gate_b])

    # Neither seat was picked, and neither was consulted.
    assert session.safety is None
    assert gate_a.seen == []
    assert gate_b.seen == []
    # Failing closed means the operator decides, so the classifier is concerning.
    assert session.classify_fn is not None
    assert session.classify_fn("shell", {"command": "rm -rf /"}) is True


def test_session_fails_closed_when_the_gate_has_no_invokable_handle(stores):
    """The roster names a gate but nothing is bound to invoke it."""
    session = build_gate_session("impl")

    assert session.safety is None
    assert session.safety_assigned is True
    assert session.classify_fn("shell", {"command": "rm -rf /"}) is True


def test_session_adds_nothing_when_the_rig_has_no_gate(monkeypatch):
    """A rig with no gate seat stays exactly as it was: unwired, never prompted."""
    from swarm.core import agent_sections, team_rosters
    from swarm.core.gate_dispatch import resolve_gate
    from swarm.core.rig_addresses import ERROR_UNKNOWN_ROLE

    nogate = {
        "plain": {
            "id": "plain",
            "name": "Plain",
            "blueprint_id": "plain-bp",
            "members": [{"id": "solo", "kind": "api", "role": "engineer"}],
            "wires": {"handoff": True, "as_tool": True},
        }
    }
    monkeypatch.setattr(agent_sections, "load_sections", lambda *a, **k: None)
    monkeypatch.setattr(team_rosters, "load_team_rosters", lambda *a, **k: nogate)

    # Genuinely no gate to find.
    assert resolve_gate("solo", rosters=nogate).error == ERROR_UNKNOWN_ROLE

    session = build_gate_session("solo")
    assert session.safety is None
    assert session.classify_fn is None
    assert session.safety_assigned is False
    # The documented default-open: approved, and the operator never asked.
    verdict = session.approve("shell", {"command": "rm -rf /"})
    assert verdict.approved is True
    assert verdict.raw == "UNWIRED"


def test_legacy_blueprint_metadata_gate_flag_still_stands(stores):
    """A blueprint declaring gate_agent with no rig gate keeps its old flag."""
    session = build_gate_session(
        "solo", metadata={"gate_agent": "legacy_gate"}
    )
    assert session.safety_assigned is True
    assert session.safety is None


def test_session_survives_an_unreadable_rig_store(stores, monkeypatch):
    """A store that blows up must not take the turn down with it."""
    from swarm.core import agent_sections

    def boom(*a, **k):
        raise OSError("store unreadable")

    gate = SeatDouble("gate")
    monkeypatch.setattr(agent_sections, "load_sections", boom)
    session = build_gate_session("impl", agents={"gate": gate})

    # Sections are unreadable, but the roster store still carries both the
    # caller and its gate, so the gate is still found and still wired.
    assert session.safety is gate
    assert session.safety_assigned is True


def test_session_survives_both_stores_being_unreadable(monkeypatch):
    """Neither rig store readable: no gate applies, and nothing crashes."""
    from swarm.core import agent_sections, team_rosters

    def boom(*a, **k):
        raise OSError("store unreadable")

    monkeypatch.setattr(agent_sections, "load_sections", boom)
    monkeypatch.setattr(team_rosters, "load_team_rosters", boom)

    session = build_gate_session("impl")
    assert session.safety is None
    assert session.classify_fn is None
    # Unwired, so the pre-existing default-open applies and nobody is asked.
    verdict = session.approve("shell", {"command": "rm -rf /"})
    assert verdict.approved is True
    assert verdict.raw == "UNWIRED"