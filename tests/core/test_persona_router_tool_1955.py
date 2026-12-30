"""The persona-pair tool on the router: the wiring, not just the module.

:mod:`swarm.core.persona_dispatch` and
:mod:`swarm.core.persona_tools` are pinned by their own suites, against injected
catalogues. This module drives the thing an operator or an agent actually
reaches — the router's ``dispatch_to_persona_pair`` tool — because the wiring is
where a gate can be built correctly and then not connected to anything.

What is asserted here:

* the tool exists and is on the router agent,
* a **pass** returns the engineer's output to the caller,
* a **fail** returns an escalation and *not* the engineer's output, and the
  output never appears anywhere in the reply,
* the skeptic's narrowed tool set is what gates, not a flag,
* two skeptics escalate instead of picking one,
* a persona pair is reachable by handle after the turn, because a review that
  dies with the turn has done nothing.

Hermetic: a real ``AgentRouterBlueprint`` with the model client stubbed, and a
fake rig injected through the seat/catalogue seams. No network, no Django
settings beyond the test profile.
"""

from __future__ import annotations

import json
import threading
from typing import Any

import pytest

from swarm.core.agent_roles import ROLE_ENGINEER, ROLE_SKEPTIC
from swarm.core.persona_dispatch import personas

#: Named configuration, spelled here so this module collects against the
#: pre-fix tree and each test fails on its own assertion rather than an import
#: error that says nothing about the contract.
ENV_PAIRS = "SWARM_PERSONA_PAIRS_DIR"
ENV_DELEGS = "SWARM_DELEGATIONS_DIR"
ENV_INLINE_WAIT = "SWARM_DELEGATION_INLINE_WAIT_S"
ENV_RETRIES = "SWARM_PERSONA_REVIEW_RETRIES"

#: Everything a test opens, so teardown can wind children down. A child thread
#: left running past its test reaches the real network client after the
#: monkeypatch is undone and fails whichever test runs next.
_GATES: list[threading.Event] = []
_HANDLES: list[str] = []


@pytest.fixture(autouse=True)
def clean_process(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_PAIRS, str(tmp_path / "pairs"))
    monkeypatch.setenv(ENV_DELEGS, str(tmp_path / "delegations"))
    monkeypatch.delenv(ENV_INLINE_WAIT, raising=False)
    monkeypatch.delenv(ENV_RETRIES, raising=False)
    from swarm.core import delegation_registry as dr
    from swarm.core import persona_dispatch as pd

    dr._reset_registry()
    pd._reset_dispatcher()
    _GATES.clear()
    _HANDLES.clear()
    yield
    for gate in _GATES:
        gate.set()
    for handle in _HANDLES:
        dr.delegations().resolve(handle, wait=5.0)
    dr._reset_registry()
    pd._reset_dispatcher()
    _GATES.clear()
    _HANDLES.clear()


class EngineerSeat:
    """An engineer seat that reports what it was asked to build."""

    def __init__(self, ident: str = "impl", reply: str = "wrote the migration") -> None:
        self.id = ident
        self.name = ident
        self.role = ROLE_ENGINEER
        self.reply = reply
        self.tools: list[object] = []
        self.seen: list[str] = []

    def run(self, task: str) -> str:
        self.seen.append(task)
        return self.reply


class SkepticSeat:
    """A skeptic seat that answers through the real verdict tool."""

    def __init__(self, ident: str = "rev", *, verdict: str = "pass", reason: str = "") -> None:
        self.id = ident
        self.name = ident
        self.role = ROLE_SKEPTIC
        self.verdict = verdict
        self.reason = reason
        self.tools: list[object] = []
        self.seen: list[str] = []

    def classify(self, message: str):
        from swarm.core.classifier_verdict import parse_skeptic_tool_args, submit_skeptic_verdict

        self.seen.append(message)
        if self.verdict is None:
            # Prose only: no verdict tool call, so the runtime's
            # nudge-then-fail-closed path owns the outcome.
            return {"failed_closed": True, "verdict": "fail", "reason": ""}
        submit_skeptic_verdict(verdict=self.verdict, reason=self.reason)
        return parse_skeptic_tool_args(verdict=self.verdict, reason=self.reason)


@pytest.fixture
def router(monkeypatch):
    """A real router with its model client stubbed out."""
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-hermetic")
    monkeypatch.setenv("LITELLM_BASE_URL", "https://example.invalid/router/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "sk-test-litellm-hermetic")
    monkeypatch.setenv("LITELLM_MODEL", "fixture-persona-model")
    from swarm.blueprints.agent_router import AgentRouterBlueprint

    bp = AgentRouterBlueprint()
    bp.set_params({"routing_strategy": "router", "target_agent": "router"})
    return bp


#: A team roster whose members carry the two roles. The rig's *name* is what
#: ``role@rig`` renders with, so the assertions read `engineer@Factory` rather
#: than the roster id.
ROSTER = {
    "factory": {
        "id": "factory",
        "name": "Factory",
        "blueprint_id": "factory-rsi",
        "members": [
            {"id": "router", "kind": "api", "role": "default"},
            {"id": "impl", "kind": "api", "role": ROLE_ENGINEER},
            {"id": "rev", "kind": "api", "role": ROLE_SKEPTIC},
        ],
        "wires": {"handoff": True, "as_tool": True},
    }
}

EMPTY_SECTIONS = {"schema": 1, "sections": [], "membership": {}}

CATALOGUE = [
    "read_file",
    "search_repo",
    "write_file",
    "delete_path",
    "run_shell",
]


def roster_with(*members: tuple[str, str]) -> dict:
    """A roster holding *members* as ``(seat_id, role)``."""
    return {
        "factory": {
            "id": "factory",
            "name": "Factory",
            "blueprint_id": "factory-rsi",
            "members": [{"id": rid, "kind": "api", "role": role} for rid, role in members],
            "wires": {"handoff": True, "as_tool": True},
        }
    }


class Rig:
    """A fixed rig for the router: seats, roster, and tool catalogue.

    Held as one mutable object so a test can change the roster (add a second
    skeptic, drop the skeptic) and have both the router's seams pick it up,
    instead of re-monkeypatching three separate lambdas per test.
    """

    def __init__(self) -> None:
        self.seats: dict[str, Any] = {
            "router": Caller(),
            "impl": EngineerSeat(),
            "rev": SkepticSeat(),
        }
        self.rosters = roster_with(
            ("router", "default"), ("impl", ROLE_ENGINEER), ("rev", ROLE_SKEPTIC)
        )
        self.catalogue = list(CATALOGUE)

    def set_members(self, *members: tuple[str, str]) -> None:
        self.rosters = roster_with(*members)

    def add_seat(self, seat: Any, role: str) -> None:
        self.seats[seat.id] = seat
        current = list(self.rosters["factory"]["members"])
        current.append({"id": seat.id, "kind": "api", "role": role})
        self.rosters["factory"]["members"] = current

    def drop_seat(self, seat_id: str) -> None:
        self.seats.pop(seat_id, None)
        self.rosters["factory"]["members"] = [
            member
            for member in self.rosters["factory"]["members"]
            if member["id"] != seat_id
        ]

    @property
    def engineer(self) -> "EngineerSeat":
        return self.seats["impl"]

    @property
    def skeptic(self) -> "SkepticSeat":
        return self.seats["rev"]


class Caller:
    """The seat that dispatches. Default role, so it needs no persona of its own."""

    def __init__(self) -> None:
        self.id = "router"
        self.name = "router"
        self.role = "default"
        self.tools: list[object] = []


def stub_model_client(monkeypatch) -> None:
    """Route the persona seats through :class:`EngineerSeat` / :class:`SkepticSeat`.

    At the same seam the real runtime uses, so no test here can reach a network.
    """
    import agents

    def _run_sync(starting_agent, input, **kwargs):
        if getattr(starting_agent, "role", "") == ROLE_ENGINEER:
            return starting_agent.run(str(input))
        return starting_agent.classify(str(input))

    monkeypatch.setattr(agents.Runner, "run_sync", staticmethod(_run_sync))


@pytest.fixture
def wired(router, monkeypatch):
    """A router whose rig holds exactly one engineer and one skeptic.

    Injects a fixed rig so the test is about the tool's behaviour and not about
    whatever blueprints and sections happen to be installed on the machine
    running it.
    """
    rig = Rig()
    monkeypatch.setattr(router, "_persona_seats", lambda: dict(rig.seats), raising=False)
    monkeypatch.setattr(
        router, "_persona_catalogue", lambda seat_id="": list(rig.catalogue), raising=False
    )
    monkeypatch.setattr(
        router, "_persona_rig_context", lambda: (rig.rosters, EMPTY_SECTIONS), raising=False
    )
    stub_model_client(monkeypatch)
    return router, rig


def dispatch_tool(router):
    """The exact callable the router registers as ``dispatch_to_persona_pair``."""
    return router._create_persona_dispatch_tool()


# --------------------------------------------------------------------------
# The wiring exists
# --------------------------------------------------------------------------


def test_the_persona_pair_tool_is_registered_on_the_router(router):
    """A module nobody calls is a label on a thread."""
    assert "dispatch_to_persona_pair" in router._tools, (
        "the persona-pair tool was not registered on the router"
    )
    router_agent = getattr(router, "_router_agent", None)
    names = [getattr(t, "name", t) for t in (getattr(router_agent, "tools", None) or [])]
    assert "dispatch_to_persona_pair" in names, (
        "the persona-pair tool is registered but not offered to the router agent"
    )


def test_the_tool_is_not_offered_to_every_specialist_seat(router):
    """A seat that could review itself would be reviewing its own work."""
    router_agent = getattr(router, "_router_agent", None)
    router_names = {getattr(t, "name", t) for t in (getattr(router_agent, "tools", None) or [])}
    assert "dispatch_to_persona_pair" in router_names, (
        "the router agent itself was not offered the tool, so nothing can dispatch"
    )
    for agent_id, agent in router._agents.items():
        if agent_id == "router" or agent is router_agent:
            continue
        seat_names = {getattr(t, "name", t) for t in (getattr(agent, "tools", None) or [])}
        assert "dispatch_to_persona_pair" not in seat_names, (
            f"specialist seat {agent_id!r} was offered the persona-pair tool; "
            "dispatching a review of a rig is an orchestration act"
        )
        assert "delegation_status" in seat_names or not seat_names, (
            f"specialist seat {agent_id!r} lost its delegation lifecycle tools"
        )


def test_resolve_reports_the_pair_without_running_anything(wired):
    """The consumer seam: an operator can ask who would review, and with what."""
    router, rig = wired
    payload = router.resolve_persona_dispatch("router")

    assert payload["dispatchable"] is True
    assert payload["engineer"]["address"].startswith(f"{ROLE_ENGINEER}@")
    assert payload["skeptic"]["address"].startswith(f"{ROLE_SKEPTIC}@")
    assert payload["narrowed"] is True
    assert "write_file" in payload["skeptic_grant"]["denied"], (
        "the reported narrowing did not deny a write tool to the skeptic"
    )
    assert "write_file" in payload["engineer_grant"]["granted"]
    # Nothing ran.
    assert not rig.engineer.seen
    assert not rig.skeptic.seen
    # And it is serialisable, so the UI status frame can carry it.
    assert json.loads(json.dumps(payload))["dispatchable"] is True


# --------------------------------------------------------------------------
# The gate, through the tool
# --------------------------------------------------------------------------


def test_a_pass_returns_the_engineers_output(wired):
    router, rig = wired
    reply = dispatch_tool(router)("ship the migration")
    assert "wrote the migration" in reply
    assert "WITHHELD" not in reply
    assert rig.engineer.seen == ["ship the migration"], (
        "the engineer was not given the task verbatim; OS is supposed to dispatch "
        "the work, not rewrite it into a brief"
    )


def test_a_fail_returns_findings_and_never_the_engineers_output(wired):
    """The load-bearing case, through the surface a caller actually uses."""
    router, rig = wired
    rig.skeptic.verdict = "fail"
    rig.skeptic.reason = "the migration has no rollback"
    rig.engineer.reply = "SUPERSECRET_UNREVIEWED_WORK"

    reply = dispatch_tool(router)("ship the migration")

    assert "WITHHELD" in reply, (
        f"the caller was not told the work was withheld; reply was {reply!r}"
    )
    assert "the migration has no rollback" in reply, "the findings were dropped"
    assert "SUPERSECRET_UNREVIEWED_WORK" not in reply, (
        "the engineer's output was returned to the caller despite a failing skeptic"
    )
    # And it is not sitting in the record either, waiting to be read.
    record = personas().get(_handle_in())
    assert record is not None
    assert record.staged == "", (
        "the withheld attempt was kept in the record; a later release could fish it out"
    )


def test_a_fail_names_the_pair_handle_so_the_work_stays_reachable(wired):
    """A handle nobody can read is a log line. A withheld answer must not be a dead end."""
    router, rig = wired
    rig.skeptic.verdict = "fail"
    rig.skeptic.reason = "needs a rollback plan"

    reply = dispatch_tool(router)("ship the migration")
    handle = _handle_in()
    assert handle in reply, (
        "the escalation carried no handle, so the operator could not inspect the pair"
    )

    # The operator can read the pair back.
    status = dispatch_tool(router)("", handle=handle)
    assert "WITHHELD" in status
    assert "needs a rollback plan" in status


def test_the_skeptics_narrowed_tools_are_what_gates(wired):
    """Not a flag: the skeptic genuinely cannot reach a write tool.

    Proves the gate is built on the narrowing rather than on a boolean. If the
    skeptic had the engineer's tool set, it could have fixed the migration and
    passed it, and the whole pairing would be a formality.
    """
    router, rig = wired
    # Through the router's own resolution path, so the rig context is the one
    # the tool would use.
    dispatch = router._resolve_personas("router")

    skeptic_tools = set(dispatch.skeptic_grant.granted)
    engineer_tools = set(dispatch.engineer_grant.granted)
    assert "write_file" in engineer_tools, (
        "the engineer was not offered the write tool, so the narrowing is "
        "measuring nothing"
    )
    assert "write_file" not in skeptic_tools
    assert "read_file" in skeptic_tools, "the skeptic cannot review anything"
    assert dispatch.narrowed is True


def test_two_skeptics_escalate_and_the_tool_says_so(wired):
    router, rig = wired
    rig.add_seat(SkepticSeat("rev_b", verdict="pass"), ROLE_SKEPTIC)

    reply = dispatch_tool(router)("ship the migration")

    assert "ambiguous_role" in reply, (
        f"the caller was not told the reviewer was ambiguous; reply was {reply!r}"
    )
    assert "wrote the migration" not in reply, (
        "work was delivered with two skeptics in the rig and no way to choose one"
    )
    assert not rig.engineer.seen, (
        "the engineer ran even though the dispatch could not be made unambiguously"
    )


def test_a_rig_with_no_skeptic_dispatches_nothing(wired):
    router, rig = wired
    rig.drop_seat("rev")

    reply = dispatch_tool(router)("ship the migration")

    assert "no_skeptic" in reply, (
        f"the caller was not told the rig has no skeptic; reply was {reply!r}"
    )
    assert not rig.engineer.seen, (
        "the engineer ran in a rig where no review could have happened"
    )
    assert "wrote the migration" not in reply


def test_a_hollow_dispatch_is_refused_rather_than_run(wired):
    router, rig = wired
    reply = dispatch_tool(router)("   ")
    assert "Nothing to dispatch" in reply
    assert not rig.engineer.seen


def test_an_empty_task_never_reaches_the_engineer(wired):
    """A persona cannot review a prompt that does not exist."""
    router, rig = wired
    dispatch_tool(router)("")
    assert not rig.engineer.seen
    assert not rig.skeptic.seen


def test_an_unknown_pair_handle_is_refused_rather_than_invented(wired):
    router, _rig = wired
    reply = dispatch_tool(router)("", handle="pdis_nope_nope_nope")
    assert "No persona pair" in reply


# --------------------------------------------------------------------------
# Durability
# --------------------------------------------------------------------------


def test_a_pair_is_readable_after_the_turn_that_started_it(wired):
    """The record is written before the verdict, and survives the process."""
    router, rig = wired
    rig.skeptic.verdict = "fail"
    rig.skeptic.reason = "not enough test coverage"

    dispatch_tool(router)("ship the migration")
    handle = _handle_in()

    # A new dispatcher over the same directory is what a worker restart looks
    # like from the pair's point of view.
    from swarm.core.persona_dispatch import PersonaDispatcher, PairStore

    reborn = PersonaDispatcher(store=PairStore(personas().store.base_dir))
    record = reborn.get(handle)
    assert record is not None, "the pair did not survive the turn"
    assert record.engineer_address.startswith(f"{ROLE_ENGINEER}@")
    assert record.skeptic_address.startswith(f"{ROLE_SKEPTIC}@")
    assert "not enough test coverage" in "\n".join(record.findings)
    assert reborn.release(handle) is None, (
        "a restarted process released work the skeptic had failed"
    )


def test_the_record_is_on_disk_before_the_verdict_lands(wired):
    router, rig = wired
    rig.skeptic.verdict = "fail"
    dispatch_tool(router)("ship the migration")
    handle = _handle_in()

    path = personas().store.path_for(handle)
    assert path is not None and path.is_file()
    raw = json.loads(path.read_text())
    assert raw["engineer_address"].startswith(f"{ROLE_ENGINEER}@")
    assert raw["skeptic_address"].startswith(f"{ROLE_SKEPTIC}@")
    assert raw["status"] in {"staged", "reviewing", "escalated"}


# --------------------------------------------------------------------------
# Configuration the operator can see
# --------------------------------------------------------------------------


def test_the_tool_honours_a_configured_retry_ceiling(wired, monkeypatch):
    """A ceiling of 1 escalates on the first fail; the default would not."""
    router, rig = wired
    monkeypatch.setenv(ENV_RETRIES, "1")
    rig.skeptic.verdict = "fail"
    rig.skeptic.reason = "no rollback"

    reply = dispatch_tool(router)("ship the migration")
    handle = _handle_in()
    record = personas().get(handle)

    assert record.retries == 1, (
        f"the configured ceiling of 1 was not honoured (retries={record.retries})"
    )
    assert record.status == "escalated"
    assert "WITHHELD" in reply


def test_the_default_ceiling_is_two_and_is_not_hardcoded_at_the_call_site():
    """`docs/AGENT_ROLES.md` states the skeptic retry loop as max 2."""
    from swarm.core.persona_dispatch import DEFAULT_REVIEW_RETRIES, review_retries

    assert DEFAULT_REVIEW_RETRIES == 2
    assert review_retries() == 2, (
        "the default moved away from the bound the documentation promises"
    )


def test_the_in_flight_cap_is_visible_configuration_too():
    from swarm.core.persona_dispatch import DEFAULT_MAX_INFLIGHT_PAIRS, max_in_flight_pairs

    assert DEFAULT_MAX_INFLIGHT_PAIRS == 2
    assert max_in_flight_pairs() == 2
    # Equal to the delegation registry's leg cap, which is the arithmetic
    # behind the number.
    from swarm.core.delegation_registry import DEFAULT_MAX_CHILDREN

    assert DEFAULT_MAX_INFLIGHT_PAIRS == DEFAULT_MAX_CHILDREN


# --------------------------------------------------------------------------
# Not regressed
# --------------------------------------------------------------------------


def test_the_persona_tool_sits_alongside_the_delegation_lifecycle_tools(router):
    """Adding a dispatch must not displace the consult tools."""
    for name in ("delegation_status", "cancel_delegation"):
        assert name in router._tools, f"{name} was lost when persona dispatch was added"
    for agent_id in ("researcher", "writer", "analyst", "coder"):
        assert f"consult_{agent_id}" in router._tools


def test_durable_delegation_still_hands_back_a_handle(router, monkeypatch):
    """#1944's contract is untouched by this work."""
    import agents

    gate = threading.Event()
    _GATES.append(gate)
    seen: list[str] = []

    def _slow(starting_agent, input, **kwargs):
        seen.append(str(input))
        assert gate.wait(15), "gate closed with the child still running"
        return "the answer"

    monkeypatch.setattr(agents.Runner, "run_sync", staticmethod(_slow))
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    reply = router._create_agent_delegation_tool("researcher", router._agents["researcher"])(
        "a question that outlives the turn"
    )
    assert "dleg_" in reply, f"a slow consult lost its handle: {reply!r}"
    handle = reply.split("handle ", 1)[1].split('"')[0].split(".")[0].strip()
    _HANDLES.append(handle)

    # Open the gate and poll the way an agent would. The lookup tool is a read
    # and does not block by design, so the wait here is on the child.
    gate.set()
    text = router._create_delegation_lookup_tool()(handle)
    for _ in range(500):
        if "is running" not in text and "is queued" not in text:
            break
        threading.Event().wait(0.01)
        text = router._create_delegation_lookup_tool()(handle)
    assert "the answer" in text, f"the slow consult never resolved: {text!r}"


@pytest.fixture
def sectioned(router, monkeypatch):
    """A router whose rig is a sidepane Section rather than a team roster.

    Sections are the *dynamic* rig family, and their roles live on the seat rows
    while their membership lives in the section store — two halves. A resolution
    path that reads only one of them finds a rig with nobody in it, so this
    fixture exists to prove the router reads both.
    """
    rig = Rig()
    rig.rosters = {}  # no static rig at all
    monkeypatch.setattr(router, "_persona_seats", lambda: dict(rig.seats), raising=False)
    monkeypatch.setattr(
        router, "_persona_catalogue", lambda seat_id="": list(rig.catalogue), raising=False
    )
    monkeypatch.setattr(
        router,
        "_persona_rig_context",
        lambda: (
            {},
            {
                "schema": 1,
                "sections": [{"id": "sec_local", "name": "local"}],
                "membership": {sid: "sec_local" for sid in rig.seats},
            },
        ),
        raising=False,
    )
    stub_model_client(monkeypatch)
    return router, rig


def test_the_router_reads_the_live_rig_stores(router, monkeypatch, tmp_path):
    """`_persona_rig_context` really reads rosters and sections off disk.

    Every other test in this module injects the rig through that seam, which
    leaves the seam itself unproven — and a seam that quietly returned ``None``
    for both stores would leave the module looking green while no rig could ever
    resolve in a real process. This writes both stores to ``tmp_path`` and reads
    them back through the real loaders.
    """
    roster_file = tmp_path / "team_rosters.json"
    roster_file.write_text(json.dumps(ROSTER), encoding="utf-8")
    monkeypatch.setattr(
        "swarm.core.team_rosters.team_rosters_path", lambda: roster_file, raising=False
    )
    # The roster loader memoises process-wide, and another test in this suite
    # has already populated it. Reading the file is what is under test, so the
    # cache is cleared rather than allowed to answer instead.
    monkeypatch.setattr("swarm.core.team_rosters._roster_registry", None, raising=False)
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "sections.json"))

    rosters, sections = router._persona_rig_context()
    assert rosters, "the roster store was not read; no static rig could ever resolve"
    assert "factory" in rosters
    assert sections is not None
    assert sections.get("sections") == [], "an absent section store must read as empty"


def test_an_unreadable_rig_store_means_no_persona_rather_than_a_crash(router, monkeypatch, tmp_path):
    """A store that cannot be read is the documented default, not a new block.

    Same rule as :func:`swarm.core.gate_dispatch.live_gate_session_params`: best
    effort, and no persona applies. Asserted because "fail closed on a store
    error" would be a new way to block every dispatch on a machine with a
    corrupt file.
    """
    monkeypatch.setattr(
        "swarm.core.team_rosters.load_team_rosters",
        lambda: (_ for _ in ()).throw(OSError("corrupt")),
        raising=False,
    )
    monkeypatch.setattr(
        "swarm.core.agent_sections.load_sections",
        lambda: (_ for _ in ()).throw(OSError("corrupt")),
        raising=False,
    )

    rosters, sections = router._persona_rig_context()
    assert rosters is None
    assert sections is None

    dispatch = router._resolve_personas("router")
    assert dispatch.dispatchable is False
    assert dispatch.error, "an unreadable store must name why no persona applies"


def test_a_section_rig_dispatches_through_the_router(sectioned):
    """The dynamic rig family reaches the tool, not just the module."""
    router, rig = sectioned
    dispatch = router._resolve_personas("router")

    assert dispatch.rig == "local", (
        f"the section rig resolved as {dispatch.rig!r}; the router is not reading "
        "the section store"
    )
    assert dispatch.engineer.seat_id == "impl"
    assert dispatch.skeptic.seat_id == "rev"

    reply = dispatch_tool(router)("ship the migration")
    assert "wrote the migration" in reply
    assert rig.skeptic.seen, "the skeptic never ran in a section rig"


def _handle_in() -> str:
    """The single pair handle these tests produce, read off the store."""
    records = personas().store.iter_all()
    assert records, "no persona pair was recorded; the tool never staged anything"
    assert len(records) == 1, f"expected one pair, found {len(records)}: {records}"
    handle = records[0].handle
    assert handle.startswith("pdis_"), f"malformed handle {handle!r}"
    return handle
