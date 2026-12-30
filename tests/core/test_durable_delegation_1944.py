"""Durable background delegation in the agent router — the contract.

The defect this pins: a delegated consult that outlived the tool call's
8-second wait used to return the string ``"Error consulting X: timed out
after 8s"`` into the parent's context, and the ``with`` block around the
thread pool then tore the child down mid-flight. The work was paid for,
killed, and left behind no record, no handle, and nothing inspectable —
silent work loss. A parent could not tell a slow child from a dead one.

The property under test is the *observable contract*, not the mechanism:

* a delegation past the wait is still reachable **by its handle**;
* that handle still resolves **after the originating turn has completed**,
  which is the part a fire-and-forget placeholder cannot fake;
* cancelling a handle actually cancels the leg and leaves nothing running;
* an interrupted turn does not orphan children that keep spending.

Every test here drives the real ``consult_*`` closure the router hands to
``function_tool``, and reads the handle back through the real
``delegation_status`` / ``cancel_delegation`` tools — the same surface an
agent has. Nothing asserts that a thread was started, and nothing reaches
into the registry's internals; the registry's own mechanics (the concurrency
cap, the resume ceiling) are covered in
``test_delegation_registry_1944.py``.

The registry is imported *inside* the fixture rather than at module scope on
purpose: with the old source in place these tests must each fail with a real
assertion, not a collection error that says nothing about the contract.

``_relay_prompt`` ordering and ``role@rig``'s four ambiguity codes are pinned
here too, because the delegation rewrite sits in the same module and must not
quietly trade one guarantee for another.
"""

from __future__ import annotations

import asyncio
import threading
import time

import agents
import pytest

from swarm.blueprints.agent_router import AgentRouterBlueprint
from swarm.core.rig_addresses import (
    ERROR_AMBIGUOUS_ROLE,
    ERROR_EMPTY,
    ERROR_UNKNOWN_RIG,
    ERROR_UNKNOWN_ROLE,
)
from swarm.core.team_roster_executor import _relay_prompt

#: Named configuration, spelled here rather than imported so this module
#: collects against the pre-fix tree and each test fails on its own assertion.
ENV_DIR = "SWARM_DELEGATIONS_DIR"
ENV_INLINE_WAIT = "SWARM_DELEGATION_INLINE_WAIT_S"

#: Every gate a test opens and every handle it collected, so teardown can
#: wind the children down. A child thread left running past its test body is
#: a leak that shows up as cross-test pollution — and one that reaches
#: ``Runner.run_sync`` after the monkeypatch is undone, so it fails against
#: the real network client inside whichever test runs next.
_GATES: list[threading.Event] = []
_HANDLES: list[str] = []


@pytest.fixture(autouse=True)
def fresh_registry(tmp_path, monkeypatch):
    """Point the durable store at tmp_path and drop the process singleton.

    The singleton is what lets a consult outlive a turn, so every test has to
    start from a clean one or handles leak between tests.
    """
    store = tmp_path / "delegations"
    monkeypatch.setenv(ENV_DIR, str(store))
    monkeypatch.delenv(ENV_INLINE_WAIT, raising=False)
    from swarm.core import delegation_registry as dr

    dr._reset_registry()
    _GATES.clear()
    _HANDLES.clear()
    yield store
    for gate in _GATES:
        gate.set()
    for handle in _HANDLES:
        dr.delegations().resolve(handle, wait=5.0)
    dr._reset_registry()
    _GATES.clear()
    _HANDLES.clear()


@pytest.fixture
def router(monkeypatch):
    """A real router. Host-independent: the key is a placeholder."""
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-hermetic")
    monkeypatch.setenv("LITELLM_BASE_URL", "https://example.invalid/router/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "sk-test-litellm-hermetic")
    monkeypatch.setenv("LITELLM_MODEL", "fixture-router-model")
    bp = AgentRouterBlueprint()
    bp.set_params({"routing_strategy": "router", "target_agent": "router"})
    return bp


def consult(router: AgentRouterBlueprint, agent_id: str = "researcher"):
    """The exact callable the router registers as ``consult_<agent_id>``."""
    return router._create_agent_delegation_tool(agent_id, router._agents[agent_id])


def read_handle(router: AgentRouterBlueprint, handle: str) -> str:
    """Collect a delegation the way an agent would: through the status tool."""
    return router._create_delegation_lookup_tool()(handle)


def await_handle(router: AgentRouterBlueprint, handle: str, timeout: float = 15.0) -> str:
    """Poll the status tool until the leg settles, as an agent would.

    ``delegation_status`` is a read and does not block, which is deliberate:
    the turn is not held open by a lookup. Polling here waits on the child's
    own completion, not on any registry mechanism.
    """
    deadline = time.monotonic() + timeout
    text = read_handle(router, handle)
    while "is running" in text or "is queued" in text:
        if time.monotonic() >= deadline:
            raise AssertionError(f"{handle} never settled; last read: {text!r}")
        time.sleep(0.01)
        text = read_handle(router, handle)
    return text


def stop_handle(router: AgentRouterBlueprint, handle: str) -> str:
    return router._create_delegation_cancel_tool()(handle)


def slow_child(monkeypatch, gate: threading.Event, reply: str = "the answer"):
    """Make every delegated ``Runner.run_sync`` block until *gate* opens."""
    calls: list[str] = []
    _GATES.append(gate)

    def _run_sync(starting_agent, input, **kwargs):
        calls.append(str(input))
        if not gate.wait(15):
            raise AssertionError(
                f"the test gate for {input!r} closed without a child finishing"
            )
        return reply

    monkeypatch.setattr(agents.Runner, "run_sync", staticmethod(_run_sync))
    return calls


def handle_in(text: str) -> str:
    """Pull the delegation handle out of what the parent was told."""
    if "handle " not in text:
        raise AssertionError(f"no delegation handle in the parent's reply: {text!r}")
    handle = text.split("handle ", 1)[1].split('"')[0].split(".")[0].strip()
    assert handle.startswith("dleg_"), f"malformed handle {handle!r} in {text!r}"
    _HANDLES.append(handle)
    return handle


def stub_router_run(monkeypatch, router: AgentRouterBlueprint, out: dict):
    """Make the parent turn consult, then answer."""

    async def _fake_router_run(starting_agent, input, **kwargs):
        out["told"] = consult(router)("a question that outlives the turn")
        return type("R", (), {"final_output": "parent moved on"})()

    monkeypatch.setattr(agents.Runner, "run", staticmethod(_fake_router_run))


# --------------------------------------------------------------------------
# The defect: a delegation past the wait is a handle, not a lost string
# --------------------------------------------------------------------------


def test_a_consult_past_the_wait_returns_a_handle_rather_than_an_error_string(
    router, monkeypatch
):
    """The headline contract, through the real ``consult_*`` closure.

    The old code made this impossible twice over: it returned an *error
    string* naming a timeout, and it destroyed the pool on the way out. Both
    halves are asserted, because a fix that only removed the error wording
    would still be work loss.
    """
    gate = threading.Event()
    slow_child(monkeypatch, gate, reply="eventually true")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    told = consult(router)("what is the capital of a slow question?")

    assert "timed out" not in told, (
        "a slow child must not be reported as a timeout — the parent is told "
        f"the work is finished when it is not: {told!r}"
    )
    assert "Error consulting" not in told, (
        f"a still-running consult is not an error: {told!r}"
    )
    handle = handle_in(told)

    gate.set()
    collected = await_handle(router, handle)
    assert collected == "Response from Researcher: eventually true", (
        f"the work the parent was told was still running never became "
        f"collectable: {collected!r}"
    )


def test_a_fast_consult_still_returns_its_reply_inline(router, monkeypatch):
    """The common case must not regress into "go look up a handle"."""
    monkeypatch.setattr(
        agents.Runner,
        "run_sync",
        staticmethod(lambda starting_agent, input, **kw: "answered straight away"),
    )
    told = consult(router)("quick question")
    assert told.startswith("Response from Researcher: answered straight away"), (
        f"a consult that lands inside the wait still answers inline: {told!r}"
    )


def test_the_answer_is_resolvable_after_the_originating_turn_has_completed(
    router, monkeypatch
):
    """A handle that dies with the turn has done nothing.

    Driven through the real ``blueprint.run()`` turn, then the turn and its
    blueprint are dropped before the answer is read — and read by a *new*
    router, which is what a later turn actually has. Only a process-wide
    record plus a process-wide worker can satisfy this.
    """
    gate = threading.Event()
    slow_child(monkeypatch, gate, reply="the work outlived its turn")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")
    told: dict[str, str] = {}
    stub_router_run(monkeypatch, router, told)

    async def _drive(bp=router):
        async for _chunk in bp.run([{"role": "user", "content": "delegate this"}]):
            pass

    asyncio.run(_drive())
    handle = handle_in(told["told"])
    turn_id = router._turn_id

    # The turn is over. Drop the turn and the blueprint that ran it.
    del router

    mid = read_handle(AgentRouterBlueprint(), handle)
    assert "is running" in mid or "is queued" in mid, (
        f"work did not outlive turn {turn_id}: {mid!r}"
    )

    gate.set()
    later = await_handle(AgentRouterBlueprint(), handle)
    assert later == "Response from Researcher: the work outlived its turn", (
        f"{handle} was not collectable after its turn ended: {later!r}"
    )


def test_the_record_is_written_to_disk_before_the_child_finishes(
    router, monkeypatch, fresh_registry
):
    """A handle with no file behind it is a promise the process cannot keep."""
    gate = threading.Event()
    slow_child(monkeypatch, gate, reply="durable answer")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    told = consult(router)("persist me")
    handle = handle_in(told)

    path = fresh_registry / f"{handle}.json"
    assert path.is_file(), (
        f"no durable record for {handle} at {path} while the child was still "
        f"running — a handle that only lives in memory cannot survive anything"
    )
    # The record is durable *while the child runs*, not only after it lands.
    # The gate is released by the autouse teardown.
    assert registry_says_running(router, handle), (
        f"{handle} was not running when its record was already on disk"
    )


def registry_says_running(router: AgentRouterBlueprint, handle: str) -> bool:
    text = read_handle(router, handle)
    return "is running" in text or "is queued" in text


def test_cancelling_a_handle_actually_stops_the_leg(router, monkeypatch):
    """Cancel means stop, and the leg settles rather than lingering."""
    gate = threading.Event()
    calls = slow_child(monkeypatch, gate, reply="unwanted")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    handle = handle_in(consult(router)("never mind then"))
    assert calls == ["never mind then"], "the child never started, so cancel proved nothing"
    assert stop_handle(router, handle) == f"Cancelled delegation {handle}."

    gate.set()
    after = read_handle(router, handle)
    assert "was cancelled" in after, (
        f"a cancelled leg is still reporting work: {after!r}"
    )
    assert "unwanted" not in after, "a cancelled leg delivered its answer anyway"

    # A second cancel is honest about having nothing to do.
    assert "already cancelled" in stop_handle(router, handle)


def test_a_parent_interrupt_reaches_the_legs_that_turn_started(
    router, monkeypatch
):
    """Stop on the parent must not leave children spending unattended."""
    gate = threading.Event()
    calls = slow_child(monkeypatch, gate, reply="unattended")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")
    told: dict[str, str] = {}
    stub_router_run(monkeypatch, router, told)

    async def _interrupt():
        gen = router.run([{"role": "user", "content": "delegate"}])
        # Pull the first chunk, leaving the generator suspended at its yield —
        # exactly the state a client disconnect leaves behind.
        async for _chunk in gen:
            break
        await gen.aclose()

    asyncio.run(_interrupt())
    handle = handle_in(told["told"])
    gate.set()

    after = await_handle(router, handle)
    assert "was cancelled" in after, (
        f"an interrupted parent orphaned its leg: {handle} reports {after!r}"
    )
    assert "unattended" not in after, "an orphaned leg kept spending and delivered"
    assert calls == ["a question that outlives the turn"]


def test_a_turn_that_finishes_normally_leaves_its_leg_running(
    router, monkeypatch
):
    """The complement, and the one a ``finally``-based fix would break.

    Durability means a finished turn leaves its consults alone. Cancelling on
    normal exhaustion would have made the handle a lie.
    """
    gate = threading.Event()
    slow_child(monkeypatch, gate, reply="finished its turn first")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")
    told: dict[str, str] = {}
    stub_router_run(monkeypatch, router, told)

    async def _drive():
        async for _chunk in router.run([{"role": "user", "content": "delegate"}]):
            pass

    asyncio.run(_drive())
    handle = handle_in(told["told"])

    mid = read_handle(router, handle)
    assert "is running" in mid or "is queued" in mid, (
        f"a turn that ended cleanly cancelled its own background work "
        f"({handle} reports {mid!r})"
    )
    gate.set()
    assert await_handle(router, handle) == (
        "Response from Researcher: finished its turn first"
    )


def test_an_unknown_handle_is_refused_rather_than_invented(router):
    """Reads must not fabricate. A miss has to read as a miss."""
    assert "No delegation with handle" in read_handle(router, "dleg_deadbeef")
    assert "No delegation with handle" in stop_handle(router, "dleg_deadbeef")
    # And a malformed id is refused the same way, never treated as a path.
    assert "No delegation with handle" in read_handle(router, "../../etc/passwd")


# --------------------------------------------------------------------------
# Do not regress
# --------------------------------------------------------------------------


def test_sequential_roster_relay_ordering_survives():
    """``_relay_prompt`` is what makes roster order load-bearing.

    The delegation rewrite sat in the same fan-out module, so the relay
    contract is pinned here rather than left to a sibling test file.
    """
    assert _relay_prompt("the operator prompt", []) == "the operator prompt"
    relayed = _relay_prompt("the operator prompt", ["- A: first", "- B: second"])
    assert "the operator prompt" in relayed
    assert relayed.index("first") < relayed.index("second"), (
        "replies must reach the next member in the order they were produced: "
        f"{relayed!r}"
    )


def test_role_at_rig_keeps_its_four_distinct_ambiguity_codes():
    """``role@rig`` addressing stays strictly more informative than a bare id.

    Four failures, four codes — collapsing any pair would make an honest error
    indistinguishable from a wrong guess.
    """
    codes = {ERROR_EMPTY, ERROR_UNKNOWN_RIG, ERROR_UNKNOWN_ROLE, ERROR_AMBIGUOUS_ROLE}
    assert len(codes) == 4, f"the four addressing failures are not distinct: {codes!r}"


def test_the_status_and_cancel_tools_are_reachable_from_every_seat(router):
    """A handle nobody can read or stop is a log line, not a contract.

    Scoped to the seats that can *start* a delegation — the router's own
    personas, which are the ones the consult tools are attached to. Designed
    CLI/remote seats are wired by their own engine and never carried a
    ``consult_*`` tool to begin with.
    """
    for name in ("delegation_status", "cancel_delegation"):
        assert name in router._tools, f"{name} is not registered"
    for agent_id, agent in router._agents.items():
        tool_names = {getattr(t, "name", "") for t in getattr(agent, "tools", [])}
        if not any(n.startswith("consult_") for n in tool_names):
            continue
        for name in ("delegation_status", "cancel_delegation"):
            assert name in tool_names, (
                f"{agent_id} can start a delegation but cannot {name}"
            )
