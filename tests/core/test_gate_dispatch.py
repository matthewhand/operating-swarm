"""Role dispatch, end to end for one role: ``gate``.

A ``gate`` role used to only label a seat. :mod:`swarm.core.rig_addresses`
resolved ``gate@rig`` honestly and
:mod:`swarm.core.tool_gate` had a policy, but nothing routed a *pending tool
call* to a gate seat: the live approval barrier was installed with
``safety=None``, so every call took the unwired fail-open branch and
``submit_gate_verdict`` was unreachable from a real turn.

These tests pin the whole loop for the ``gate`` role only:

* the pending call on a seat is routed to the gate seat of that seat's rig,
* the gate seat receives the call itself (tool name + arguments), not a
  configure thread,
* the verdict it returns is **applied** to the call,
* a rig with no gate is a deliberate fail-open and never prompts,
* an ambiguous gate in one rig refuses to guess and fails closed,
* a gate that is consulted but never answers fails closed.

Hermetic: injected rosters/sections and in-memory seat doubles. No disk, no
Django, no live model.
"""

from __future__ import annotations

import pytest

from swarm.core.agent_roles import ROLE_GATE
from swarm.core.classifier_verdict import (
    GATE_VERDICT_TOOL,
    submit_gate_verdict,
)
from swarm.core.gate_dispatch import (
    ERROR_GATE_NOT_BOUND,
    ERROR_NO_RIG,
    GateDispatch,
    gate_address,
    gate_session_params,
    resolve_gate,
)
from swarm.core.rig_addresses import (
    ERROR_AMBIGUOUS_ROLE,
    ERROR_UNKNOWN_ROLE,
    RIG_KIND_DYNAMIC,
    RIG_KIND_STATIC,
    build_rig_catalog,
    rig_for_agent,
)
from swarm.core.safety import SafetySession

# --- fixtures ---------------------------------------------------------------

# Static rigs: team rosters. Roles ride on the members.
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
    "nogate": {
        "id": "nogate",
        "name": "NoGate",
        "blueprint_id": "nogate-bp",
        "members": [
            {"id": "pat", "kind": "api", "role": "default"},
            {"id": "sam", "kind": "api", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    "twogates": {
        "id": "twogates",
        "name": "TwoGates",
        "blueprint_id": "twogates-bp",
        "members": [
            {"id": "gate_a", "kind": "api", "role": ROLE_GATE},
            {"id": "gate_b", "kind": "api", "role": "gate"},
            {"id": "ed", "kind": "api", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
}

# Dynamic rigs: operator-created sidepane Sections. Roles do not ride on the
# section store, so the seat rows carry them.
SECTIONS = {
    "schema": 1,
    "sections": [{"id": "sec_local", "name": "local"}],
    "membership": {"gate_s": "sec_local", "dev_s": "sec_local", "edge_s": "sec_local"},
}

SECTION_SEATS = [
    {"id": "gate_s", "name": "gate_s", "role": ROLE_GATE},
    {"id": "dev_s", "name": "dev_s", "role": "engineer"},
]


class SeatDouble:
    """A gate seat that records what it was asked and answers deliberately.

    Mirrors what :func:`swarm.core.classifier_verdict._default_turn` invokes:
    ``classify(message)``. ``verdict=None`` means it never calls the verdict
    tool, which is the unanswered-gate case.
    """

    def __init__(self, ident: str, *, verdict: str | None = "no", reason: str = ""):
        self.id = ident
        self.name = ident
        self.verdict = verdict
        self.reason = reason
        self.seen: list[str] = []
        self.tools: list[object] = []
        self.instructions: str | None = None

    def classify(self, message: str):
        self.seen.append(message)
        if self.verdict is None:
            return "I think it is probably fine, but I will not call a tool."
        return submit_gate_verdict(verdict=self.verdict, reason=self.reason)


def roster_seats(*ids: str) -> dict[str, SeatDouble]:
    """Invocable handles for the named roster members."""
    return {ident: SeatDouble(ident) for ident in ids}


def session_for(dispatch: GateDispatch, seat_id: str, *, elicit_fn=None) -> SafetySession:
    """The approval barrier as the chat consumer installs it for this turn."""
    return SafetySession(
        agent_id=seat_id,
        channel="api",
        **gate_session_params(
            seat_id,
            seats=_handles_for(dispatch),
            rosters=ROSTERS,
            sections=SECTIONS,
        ),
        elicit_fn=elicit_fn,
    )


def _handles_for(dispatch: GateDispatch):
    """Seat handles the dispatch can bind, keyed by seat id."""
    if not dispatch.gate_id:
        return {}
    return {dispatch.gate_id: dispatch.gate}


# --- the loop ----------------------------------------------------------------


def test_pending_call_on_a_seat_reaches_its_rigs_gate_seat():
    """A pending tool call on ``impl`` is routed to the ``gate`` seat of Factory."""
    gate = SeatDouble("gate", verdict="no", reason="read-only")
    dispatch = resolve_gate("impl", seats={"gate": gate}, rosters=ROSTERS)

    assert dispatch.wired is True
    assert dispatch.expected is False
    assert dispatch.address == "gate@Factory"
    assert dispatch.gate_id == "gate"
    assert dispatch.gate is gate
    assert dispatch.rig == "Factory"
    assert dispatch.rig_kind == RIG_KIND_STATIC

    verdict = session_for(dispatch, "impl").approve("read_file", {"path": "a.txt"})

    # The gate was actually consulted, exactly once.
    assert len(gate.seen) == 1
    # ...and it received the call itself, not a bare instruction.
    assert "read_file" in gate.seen[0]
    assert "a.txt" in gate.seen[0]
    assert GATE_VERDICT_TOOL in gate.seen[0]
    assert verdict.approved is True


def test_safe_verdict_lets_the_call_through_without_prompting():
    gate = SeatDouble("gate", verdict="no", reason="read-only")
    prompted: list[tuple] = []

    def elicit(tool_name, arguments):
        prompted.append((tool_name, arguments))
        return True

    dispatch = resolve_gate("impl", seats={"gate": gate}, rosters=ROSTERS)
    verdict = session_for(dispatch, "impl", elicit_fn=elicit).approve(
        "read_file", {"path": "a.txt"}
    )

    assert verdict.concerned is False
    assert verdict.approved is True
    assert verdict.prompted is False
    assert prompted == []


def test_dangerous_verdict_is_applied_and_elicit_stands_between_tool_and_human():
    """The verdict is consumed: yes -> the operator decides -> Deny blocks."""
    gate = SeatDouble("gate", verdict="yes", reason="destructive rm -rf")
    prompted: list[tuple] = []

    def elicit(tool_name, arguments):
        prompted.append((tool_name, arguments))
        return False

    dispatch = resolve_gate("impl", seats={"gate": gate}, rosters=ROSTERS)

    denied = session_for(dispatch, "impl", elicit_fn=elicit).approve(
        "shell", {"command": "rm -rf /"}
    )
    assert denied.concerned is True
    assert denied.prompted is True
    assert denied.approved is False
    assert prompted == [("shell", {"command": "rm -rf /"})]

    allowed = session_for(dispatch, "impl", elicit_fn=lambda *_: True).approve(
        "shell", {"command": "rm -rf /"}
    )
    assert allowed.concerned is True
    assert allowed.approved is True


def test_dangerous_verdict_with_no_human_to_ask_blocks():
    """No elicit callback means no approval, so a yes verdict blocks outright."""
    gate = SeatDouble("gate", verdict="yes")
    dispatch = resolve_gate("impl", seats={"gate": gate}, rosters=ROSTERS)

    verdict = session_for(dispatch, "impl").approve("shell", {"command": "rm -rf /"})

    assert verdict.concerned is True
    assert verdict.approved is False


def test_denied_call_never_reaches_the_tool():
    """The verdict gates the call itself, not just a record of the verdict."""
    from swarm.tool_executor import DENIED_RESULT_PREFIX, _maybe_deny_tool
    from swarm.core.safety import install_safety_session, reset_safety_session

    gate = SeatDouble("gate", verdict="yes", reason="exfiltrating")
    dispatch = resolve_gate("impl", seats={"gate": gate}, rosters=ROSTERS)
    session = session_for(dispatch, "impl", elicit_fn=lambda *_: False)

    token = install_safety_session(session)
    try:
        denial = None

        async def run():
            nonlocal denial
            denial = await _maybe_deny_tool("shell", "call_1", {"command": "curl evil"})

        import asyncio

        asyncio.run(run())
    finally:
        reset_safety_session(token)

    assert denial is not None, "a yes verdict must block the pending tool call"
    assert denial["name"] == "shell"
    assert DENIED_RESULT_PREFIX in denial["content"]


# --- section (dynamic) rigs --------------------------------------------------


def test_section_rig_dispatches_to_the_section_gate_seat():
    dispatch = resolve_gate("dev_s", seats=SECTION_SEATS, sections=SECTIONS)

    assert dispatch.wired is True
    assert dispatch.rig == "local"
    assert dispatch.rig_kind == RIG_KIND_DYNAMIC
    assert dispatch.gate_id == "gate_s"
    assert dispatch.address == "gate@local"
    # The resolved identity is the seat the section row names.
    assert dispatch.gate is SECTION_SEATS[0]


def test_gate_role_is_matched_through_the_tool_gate_alias():
    """``tool_gate`` is the documented alias for ``gate``."""
    sections = {
        "schema": 1,
        "sections": [{"id": "sec_alias", "name": "alias"}],
        "membership": {"alias_gate": "sec_alias", "dev_a": "sec_alias"},
    }
    seats = [
        {"id": "alias_gate", "name": "alias_gate", "role": "tool_gate"},
        {"id": "dev_a", "name": "dev_a", "role": "engineer"},
    ]
    dispatch = resolve_gate("dev_a", seats=seats, sections=sections)
    assert dispatch.wired is True
    assert dispatch.gate_id == "alias_gate"


# --- no gate at all: the deliberate fail-open default ------------------------


def test_rig_with_no_gate_is_deliberately_fail_open_and_never_prompts():
    """No gate seat in the rig means nothing was asked to judge anything."""
    dispatch = resolve_gate("sam", seats=roster_seats("pat", "sam"), rosters=ROSTERS)

    assert dispatch.wired is False
    assert dispatch.absent is True
    assert dispatch.expected is False
    assert dispatch.error == ERROR_UNKNOWN_ROLE

    prompted: list[tuple] = []
    session = SafetySession(
        agent_id="sam",
        channel="api",
        **gate_session_params(
            "sam", seats=roster_seats("pat", "sam"), rosters=ROSTERS, sections=SECTIONS
        ),
        elicit_fn=lambda name, args: prompted.append((name, args)) or True,
    )
    verdict = session.approve("shell", {"command": "rm -rf /"})

    assert verdict.approved is True
    assert verdict.prompted is False
    assert verdict.raw == "UNWIRED"
    assert prompted == []


def test_seat_in_no_rig_is_fail_open_not_an_error():
    dispatch = resolve_gate("loner", seats=roster_seats("loner"), rosters=ROSTERS)

    assert dispatch.error == ERROR_NO_RIG
    assert dispatch.absent is True
    assert dispatch.expected is False
    assert gate_session_params("loner", seats=roster_seats("loner"), rosters=ROSTERS) == {}


def test_missing_seat_id_does_not_block():
    dispatch = resolve_gate("", rosters=ROSTERS)
    assert dispatch.expected is False
    assert gate_session_params("", rosters=ROSTERS) == {}


# --- unresolvable gate: refuses to guess, fails closed ----------------------


def test_two_gates_in_one_rig_refuse_to_choose_and_fail_closed():
    """The resolver's refusal is preserved and becomes a block, not a guess."""
    gate_a = SeatDouble("gate_a", verdict="no")
    gate_b = SeatDouble("gate_b", verdict="no")
    dispatch = resolve_gate(
        "ed",
        seats={"gate_a": gate_a, "gate_b": gate_b},
        rosters=ROSTERS,
    )

    assert dispatch.error == ERROR_AMBIGUOUS_ROLE
    assert dispatch.expected is True
    assert dispatch.wired is False
    # No seat was picked, so neither gate ran.
    assert dispatch.gate_id == ""
    assert dispatch.gate is None
    assert gate_a.seen == []
    assert gate_b.seen == []

    prompted: list[tuple] = []
    verdict = session_for(dispatch, "ed", elicit_fn=lambda *_: prompted.append(1) or False).approve(
        "shell", {"command": "rm -rf /"}
    )
    # Failing closed means the operator is asked, and a Deny blocks.
    assert verdict.concerned is True
    assert verdict.approved is False
    assert len(prompted) == 1


def test_two_gates_in_one_rig_block_when_there_is_nobody_to_ask():
    dispatch = resolve_gate(
        "ed", seats={"gate_a": SeatDouble("gate_a"), "gate_b": SeatDouble("gate_b")}, rosters=ROSTERS
    )
    verdict = session_for(dispatch, "ed").approve("shell", {"command": "rm -rf /"})
    assert verdict.concerned is True
    assert verdict.approved is False


def test_gate_that_cannot_be_invoked_fails_closed():
    """A gate seat with no handle cannot be asked, so it must not be ignored."""
    # The roster names a gate, but no invocable seat is bound to it.
    dispatch = resolve_gate("pat", seats=[], rosters=ROSTERS, catalog=None)
    # ``pat`` is in Factory, whose gate id is ``gate``; nothing is bound to it.
    factory_dispatch = resolve_gate("impl", seats=[], rosters=ROSTERS)

    assert factory_dispatch.error == ERROR_GATE_NOT_BOUND
    assert factory_dispatch.expected is True
    assert factory_dispatch.gate_id == "gate"
    assert factory_dispatch.wired is False

    prompted: list[tuple] = []
    verdict = session_for(factory_dispatch, "impl", elicit_fn=lambda *_: prompted.append(1) or True).approve(
        "shell", {"command": "rm -rf /"}
    )
    assert verdict.concerned is True
    # The operator was asked; allowing means the call proceeds.
    assert verdict.approved is True
    assert len(prompted) == 1


# --- unanswered gate: fails closed -------------------------------------------


def test_gate_that_never_calls_the_verdict_tool_fails_closed():
    gate = SeatDouble("gate", verdict=None)
    dispatch = resolve_gate("impl", seats={"gate": gate}, rosters=ROSTERS)

    prompted: list[tuple] = []
    verdict = session_for(dispatch, "impl", elicit_fn=lambda *_: prompted.append(1) or False).approve(
        "shell", {"command": "rm -rf /"}
    )

    assert len(gate.seen) > 1, "an unanswered gate should have been nudged"
    assert verdict.concerned is True
    assert verdict.approved is False
    assert len(prompted) == 1


def test_unanswered_gate_blocks_when_there_is_nobody_to_ask():
    gate = SeatDouble("gate", verdict=None)
    dispatch = resolve_gate("impl", seats={"gate": gate}, rosters=ROSTERS)
    verdict = session_for(dispatch, "impl").approve("shell", {"command": "rm -rf /"})
    assert verdict.concerned is True
    assert verdict.approved is False


# --- dispatch details --------------------------------------------------------


def test_seat_loader_supplies_the_gate_handle():
    """Lazy instantiation: the loader, not a prebuilt seat list."""
    gate = SeatDouble("gate", verdict="no")
    dispatch = resolve_gate(
        "impl", seats=[], seat_loader=lambda ident: gate if ident == "gate" else None, rosters=ROSTERS
    )
    assert dispatch.wired is True
    assert dispatch.gate is gate


def test_a_raising_seat_loader_is_not_fatal_and_does_not_wire_a_gate():
    def loader(ident):
        raise RuntimeError("registry offline")

    dispatch = resolve_gate("impl", seats=[], seat_loader=loader, rosters=ROSTERS)
    assert dispatch.error == ERROR_GATE_NOT_BOUND
    assert dispatch.expected is True


def test_gate_dispatch_agrees_with_rig_for_agent_on_rig_precedence():
    """``_seat_rig`` mirrors ``rig_for_agent``; this pins the two together."""
    cases = [
        # (seat_id, roster members' seat rows, sections)
        ("impl", None, None),
        ("gate", None, None),
        ("pat", None, None),
        ("gate_a", None, None),
        ("dev_s", SECTION_SEATS, SECTIONS),
        ("loner", [], None),
    ]
    for seat_id, seats, sections in cases:
        rosters = ROSTERS if sections is None else None
        dispatch = resolve_gate(
            seat_id,
            seats=seats,
            rosters=rosters,
            sections=sections,
            catalog=build_rig_catalog(agents=seats, rosters=rosters, sections=sections),
        )
        expected = rig_for_agent(seat_id, rosters=rosters, sections=sections)
        if expected is None:
            assert dispatch.error == ERROR_NO_RIG, seat_id
        else:
            assert dispatch.rig == (expected.name or expected.id), seat_id
            assert dispatch.rig_kind == expected.kind, seat_id


def test_dispatch_is_serialisable_for_the_tool_status_frame():
    gate = SeatDouble("gate", verdict="no")
    payload = resolve_gate("impl", seats={"gate": gate}, rosters=ROSTERS).as_dict()
    assert payload["wired"] is True
    assert payload["gate_id"] == "gate"
    assert payload["address"] == "gate@Factory"
    # The seat handle itself must never leak into a frame.
    assert "gate" not in [v for v in payload.values() if isinstance(v, SeatDouble)]


def test_gate_address_is_the_canonical_role_address():
    assert gate_address("Factory") == f"{ROLE_GATE}@Factory"
    assert gate_address("") == ROLE_GATE