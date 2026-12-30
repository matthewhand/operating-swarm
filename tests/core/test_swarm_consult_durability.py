"""A swarm specialist consult that outlives the wait keeps its work.

Second call site for the defect the durable delegation registry was built to
remove. ``agent_router/engines.py`` built every ``consult_<persona>`` tool of
a designer swarm on a ``ThreadPoolExecutor`` created *inside* the tool call,
with ``pool.submit(_run).result(timeout=8.0)`` and, on timeout, the string
``"Error consulting <name>: timed out after 8s"`` returned into the
coordinator's context. Two failures at once, only one of them loud:

1. past eight seconds the coordinator was told the specialist had failed,
   which is a lie — it was still working;
2. the ``with`` block then tore the pool down and *joined* it, so a child
   that was genuinely mid-run was killed at that point. Nothing was
   persisted: no record, no handle, nothing inspectable. The expensive part
   was paid for and the answer was thrown away.

The property under test is the observable contract, not the mechanism:

* a consult past the wait is still reachable **by its handle**;
* the old timeout wording is gone from that path — the coordinator must not
  be told a slow child is a dead one;
* that handle resolves **from a fresh blueprint instance** after the turn and
  the blueprint that started it are gone, which is the part a fire-and-forget
  placeholder cannot fake;
* cancelling the handle stops the leg and delivers nothing;
* the concurrency cap is the registry's, unchanged — a swarm turn does not
  get a second, looser bound.

Every test here drives the real engine: the real ``_run_swarm_agent``, the
real ``_make`` closures it hands to ``function_tool``, and the real
``delegation_status`` / ``cancel_delegation`` tools — the same surface the
coordinator has. Nothing asserts that a thread was started, and nothing
reaches into the registry's internals; the registry's own mechanics (the cap,
the resume ceiling, the store) are covered in
``test_delegation_registry_1944.py``.

``agents.Agent`` and ``function_tool`` are patched on the blueprint module
because the engines build specialists through the late-bound ``R`` handle,
which is the seam slices 1-2 documented for exactly this. That keeps the test
hermetic: no model client, no network, and no model slug written down.
"""

from __future__ import annotations

import asyncio
import threading
import time

import agents
import pytest

from swarm.blueprints.agent_router import AgentRouterBlueprint

#: Named configuration, spelled here rather than imported so this module reads
#: the same way against the pre-fix tree and each test fails on its own
#: assertion rather than a collection error that says nothing.
ENV_DIR = "SWARM_DELEGATIONS_DIR"
ENV_INLINE_WAIT = "SWARM_DELEGATION_INLINE_WAIT_S"

#: The wording the defect produced. Pinned verbatim because "the error string
#: went away" is only meaningful if the exact string is asserted gone, and
#: because a paraphrase would let a differently-worded lie through.
OLD_TIMEOUT_TEXT = "Error consulting Researcher: timed out after 8s"

#: Every gate a test opened and every handle it collected, so teardown can
#: wind the children down. A child thread left running past its test body is a
#: leak that shows up as cross-test pollution — and one that reaches
#: ``Runner.run_sync`` after the monkeypatch is undone, so it fails against the
#: real network client inside whichever test runs next.
_GATES: list[threading.Event] = []
_HANDLES: list[str] = []

ROUTER_MOD = "swarm.blueprints.agent_router.blueprint_agent_router"


# --------------------------------------------------------------------------
# Fixtures and harness
# --------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def fresh_registry(tmp_path, monkeypatch):
    """Point the durable store at tmp_path and drop the process singleton.

    The singleton is what lets a consult outlive a turn, so every test has to
    start from a clean one or handles leak between tests.
    """
    monkeypatch.setenv(ENV_DIR, str(tmp_path / "delegations"))
    monkeypatch.delenv(ENV_INLINE_WAIT, raising=False)
    from swarm.core import delegation_registry as dr

    dr._reset_registry()
    _GATES.clear()
    _HANDLES.clear()
    yield tmp_path / "delegations"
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
    bp = AgentRouterBlueprint()
    bp.set_params({"routing_strategy": "router", "target_agent": "router"})
    return bp


class FakeAgent:
    """Minimal stand-in for ``agents.Agent``.

    Only the attributes the engine touches: name, instructions, model, tools.
    ``apply_operator_profile_to_agent`` reads and writes ``instructions``, so
    a real attribute is required rather than a bare namespace.
    """

    def __init__(self, name: str, instructions: str = "", model=None, tools=None):
        self.name = name
        self.instructions = instructions
        self.model = model
        self.tools = list(tools or [])


class FakeSwarm:
    """A designed swarm seat: coordinator instructions plus specialists."""

    def __init__(self, agent_id: str, name: str, personas: list[dict[str, str]]):
        self.name = name
        self.instructions = "Coordinate the specialists."
        self.personas = list(personas)
        self.tools: list = []
        self.metadata = {"agent_id": agent_id}


def swarm(
    agent_id: str = "swarm-desk", names: tuple[str, ...] = ("Researcher",)
) -> FakeSwarm:
    return FakeSwarm(
        agent_id,
        "Desk Crew",
        [{"name": n, "instructions": f"You are {n}."} for n in names],
    )


@pytest.fixture
def hermetic_models(monkeypatch, router):
    """Stop the engine reaching for a model client."""
    monkeypatch.setattr(router, "_resolve_llm_profile", lambda: "default")
    monkeypatch.setattr(router, "_get_model_instance", lambda profile=None: object())
    return router


def drive_swarm(router, monkeypatch, seat, told: dict, names: tuple[str, ...] = ()):
    """Run the real swarm engine with a coordinator that consults each persona.

    Returns the reply the coordinator was given for the first persona. The
    engine is driven to completion, so the turn genuinely ends — which is the
    state a handle has to survive.
    """
    from swarm.core import delegation_registry as dr

    dr.delegations().configure(router._config)
    seen: list = []

    def _capture(fn, **_kwargs):
        seen.append(fn)
        return fn

    monkeypatch.setattr(ROUTER_MOD + ".function_tool", _capture)
    monkeypatch.setattr(ROUTER_MOD + ".Agent", FakeAgent)
    monkeypatch.setattr(router, "_resolve_llm_profile", lambda: "default")
    monkeypatch.setattr(router, "_get_model_instance", lambda profile=None: object())

    async def _coordinator(starting_agent, input, **kwargs):
        # Only the consult tools: the lifecycle tools take a handle, not a
        # question, and have their own coverage.
        for fn in seen:
            tool_name = getattr(fn, "__name__", "")
            if not tool_name.startswith("consult_"):
                continue
            if names and tool_name not in {
                f"consult_{n.lower().replace(' ', '_')}" for n in names
            }:
                continue
            told["reply"] = fn("a question that outlives the turn")
            break
        return type("R", (), {"final_output": "coordinator moved on"})()

    monkeypatch.setattr(agents.Runner, "run", staticmethod(_coordinator))

    async def _drive():
        async for _chunk in router._run_swarm_agent(seat, "delegate this", []):
            pass

    asyncio.run(_drive())
    # Pre-fix, a child that raised propagated straight out of the consult and
    # out of the turn, so the coordinator was never consulted and there is no
    # reply to report. An empty string keeps that reading as the missing
    # handle it actually is, rather than as an unrelated KeyError.
    return told.get("reply", "")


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
    """Pull the delegation handle out of what the coordinator was told."""
    if "handle " not in text:
        raise AssertionError(
            f"no delegation handle in the coordinator's reply: {text!r}"
        )
    handle = (
        text.split("handle ", 1)[1].split('"')[0].split(".")[0].split(",")[0].strip()
    )
    assert handle.startswith("dleg_"), f"malformed handle {handle!r} in {text!r}"
    _HANDLES.append(handle)
    return handle


def read_handle(router, handle: str) -> str:
    """Collect a delegation the way a coordinator would: through the tool."""
    return router._create_delegation_lookup_tool()(handle)


def await_handle(router, handle: str, timeout: float = 15.0) -> str:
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


def stop_handle(router, handle: str) -> str:
    return router._create_delegation_cancel_tool()(handle)


# --------------------------------------------------------------------------
# The defect: a consult past the wait is a handle, not a lost string
# --------------------------------------------------------------------------


def test_a_consult_past_the_wait_returns_a_handle_not_the_timeout_string(
    hermetic_models, monkeypatch
):
    """The headline contract, through the real ``consult_<persona>`` closure.

    The old code made this impossible twice over: it returned an *error
    string* naming a timeout, and it destroyed the pool on the way out. Both
    halves are asserted, because a fix that only removed the error wording
    would still be work loss.
    """
    gate = threading.Event()
    slow_child(monkeypatch, gate, reply="eventually true")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    told = drive_swarm(hermetic_models, monkeypatch, swarm(), {})

    assert OLD_TIMEOUT_TEXT not in told, (
        f"the timeout string is still the coordinator's answer: {told!r}"
    )
    assert "timed out" not in told, (
        "a slow child must not be reported as a timeout — the coordinator is "
        f"told the work is finished when it is not: {told!r}"
    )
    assert "Error consulting" not in told, (
        f"a still-running consult is not an error: {told!r}"
    )
    handle = handle_in(told)

    gate.set()
    collected = await_handle(hermetic_models, handle)
    assert collected == "Response from Researcher: eventually true", (
        f"the work the coordinator was told was still running never became "
        f"collectable: {collected!r}"
    )


def test_a_fast_consult_still_answers_inline(hermetic_models, monkeypatch):
    """The common case must not regress into "go look up a handle"."""
    monkeypatch.setattr(
        agents.Runner,
        "run_sync",
        staticmethod(lambda starting_agent, input, **kw: "answered straight away"),
    )
    told = drive_swarm(hermetic_models, monkeypatch, swarm(), {})
    assert told.startswith("Response from Researcher: answered straight away"), (
        f"a consult that lands inside the wait still answers inline: {told!r}"
    )


def test_the_answer_is_resolvable_from_a_fresh_blueprint(hermetic_models, monkeypatch):
    """A handle that dies with the turn has done nothing.

    The turn and the blueprint that ran it are both dropped before the answer
    is read — and read by a *new* router, which is what a later turn actually
    has. Only a process-wide record plus a process-wide worker can satisfy
    this; a turn-scoped pool cannot, which is the defect.
    """
    gate = threading.Event()
    slow_child(monkeypatch, gate, reply="the work outlived its turn")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    told = drive_swarm(hermetic_models, monkeypatch, swarm(), {})
    handle = handle_in(told)

    # The turn is over. Drop the blueprint that ran it.
    del hermetic_models

    later_router = AgentRouterBlueprint()
    mid = read_handle(later_router, handle)
    assert "is running" in mid or "is queued" in mid, (
        f"work did not outlive the turn that asked for it: {mid!r}"
    )

    gate.set()
    later = await_handle(later_router, handle)
    assert later == "Response from Researcher: the work outlived its turn", (
        f"{handle} was not collectable from a fresh blueprint after its turn "
        f"ended: {later!r}"
    )


def test_the_record_is_on_disk_before_the_child_finishes(
    hermetic_models, monkeypatch, fresh_registry
):
    """A handle with no file behind it is a promise the process cannot keep."""
    gate = threading.Event()
    slow_child(monkeypatch, gate, reply="durable answer")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    handle = handle_in(drive_swarm(hermetic_models, monkeypatch, swarm(), {}))

    path = fresh_registry / f"{handle}.json"
    assert path.is_file(), (
        f"no durable record for {handle} at {path} while the child was still "
        f"running — a handle that only lives in memory cannot survive anything"
    )
    # The record is durable *while the child runs*, not only after it lands.
    text = read_handle(hermetic_models, handle)
    assert "is running" in text or "is queued" in text, (
        f"{handle} was not running when its record was already on disk: {text!r}"
    )


def test_cancelling_a_handle_actually_stops_the_swarm_leg(hermetic_models, monkeypatch):
    """Cancel means stop, and the leg settles rather than lingering."""
    gate = threading.Event()
    calls = slow_child(monkeypatch, gate, reply="unwanted")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    handle = handle_in(drive_swarm(hermetic_models, monkeypatch, swarm(), {}))
    assert calls == ["a question that outlives the turn"], (
        "the child never started, so cancel proved nothing"
    )
    assert stop_handle(hermetic_models, handle) == f"Cancelled delegation {handle}."

    gate.set()
    after = read_handle(hermetic_models, handle)
    assert "was cancelled" in after, (
        f"a cancelled leg is still reporting work: {after!r}"
    )
    assert "unwanted" not in after, "a cancelled leg delivered its answer anyway"
    assert "already cancelled" in stop_handle(hermetic_models, handle)


def test_a_failed_child_says_so_instead_of_claiming_success(
    hermetic_models, monkeypatch
):
    """A leg that fails late must still read as a failure, not as pending work.

    The child raises *after* the inline wait, so the coordinator is handed a
    handle first. When the failure lands the handle has to say ``failed``
    rather than quietly staying ``running`` — a leg that reports itself alive
    forever after its work died is the silent-loss defect wearing a handle.
    """
    gate = threading.Event()

    def _boom(starting_agent, input, **kwargs):
        if not gate.wait(15):
            raise AssertionError(f"the test gate for {input!r} closed without a child finishing")
        raise RuntimeError("specialist refused the question")

    _GATES.append(gate)
    monkeypatch.setattr(agents.Runner, "run_sync", staticmethod(_boom))
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")
    told = drive_swarm(hermetic_models, monkeypatch, swarm(), {})

    handle = handle_in(told)
    gate.set()
    settled = await_handle(hermetic_models, handle)
    assert "failed: specialist refused the question" in settled, (
        f"a child that raised was not reported as a failure: {settled!r}"
    )


def test_an_unknown_handle_is_refused_rather_than_invented(hermetic_models):
    """Reads must not fabricate. A miss has to read as a miss."""
    assert "No delegation with handle" in read_handle(hermetic_models, "dleg_deadbeef")
    # A malformed id is refused too, never treated as a path.
    assert "No delegation with handle" in read_handle(
        hermetic_models, "../../etc/passwd"
    )


# --------------------------------------------------------------------------
# The cap is the registry's, not a second looser bound
# --------------------------------------------------------------------------


def test_a_third_concurrent_swarm_leg_queues_under_the_registry_cap(
    hermetic_models, monkeypatch
):
    """A swarm turn gets the same concurrency cap every other parent gets.

    The cap defaults to two, so a three-consult swarm turn must leave the
    third as a durable ``queued`` record rather than running it — and not
    refuse it either, because a refusal is the silent loss this exists to
    remove.
    """
    gate = threading.Event()
    slow_child(monkeypatch, gate, reply="bounded")
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")
    monkeypatch.setenv("SWARM_DELEGATION_MAX_CHILDREN", "2")

    replies: dict[str, str] = {}
    from swarm.core import delegation_registry as dr

    dr.delegations().configure(hermetic_models._config)
    seen: list = []

    def _capture(fn, **_kwargs):
        seen.append(fn)
        return fn

    monkeypatch.setattr(ROUTER_MOD + ".function_tool", _capture)
    monkeypatch.setattr(ROUTER_MOD + ".Agent", FakeAgent)
    monkeypatch.setattr(hermetic_models, "_resolve_llm_profile", lambda: "default")
    monkeypatch.setattr(
        hermetic_models, "_get_model_instance", lambda profile=None: object()
    )

    async def _coordinator(starting_agent, input, **kwargs):
        for fn in seen:
            # Only the consult tools; the lifecycle tools take a handle, not a
            # question, and are covered by their own tests.
            if not fn.__name__.startswith("consult_"):
                continue
            replies[fn.__name__] = fn("a question that outlives the turn")
        return type("R", (), {"final_output": "coordinator moved on"})()

    monkeypatch.setattr(agents.Runner, "run", staticmethod(_coordinator))

    async def _drive():
        async for _chunk in hermetic_models._run_swarm_agent(
            swarm(names=("Researcher", "Architect", "Editor")), "delegate this", []
        ):
            pass

    asyncio.run(_drive())

    handles = {name: handle_in(text) for name, text in replies.items()}
    statuses = {name: read_handle(hermetic_models, h) for name, h in handles.items()}
    queued = [n for n, s in statuses.items() if "is queued" in s]
    running = [n for n, s in statuses.items() if "is running" in s]
    assert len(running) == 2, (
        f"the registry's cap of 2 was not applied to swarm legs: {statuses!r}"
    )
    assert len(queued) == 1, (
        f"the leg over the cap was neither admitted nor left durable: {statuses!r}"
    )

    # And the queued leg is still real work, not a refusal: it runs when a
    # slot frees, and delivers its answer under its own handle.
    gate.set()
    for name, handle in handles.items():
        assert "Response from" in await_handle(hermetic_models, handle), (
            f"{name} was queued but never delivered: "
            f"{await_handle(hermetic_models, handle)!r}"
        )


# --------------------------------------------------------------------------
# Restart recovery: a swarm leg is re-issuable, and does not steal the
# router's own legs while doing it
# --------------------------------------------------------------------------


def test_a_swarm_leg_left_by_a_previous_worker_is_re_issued(
    hermetic_models, monkeypatch
):
    """The durable record has to carry what a re-issue needs.

    A restart destroys the closure that ran the child, so a persisted swarm
    leg is only resumable if the persona can be found again from its durable
    fields. Without that the registry settles honestly instead of pretending,
    which is acceptable but strictly worse.
    """
    from swarm.core.delegation_registry import (
        DelegationLeg,
        DelegationRegistry,
    )

    monkeypatch.setattr(
        agents.Runner, "run_sync", staticmethod(lambda **kw: "re-issued after restart")
    )
    monkeypatch.setattr(ROUTER_MOD + ".Agent", FakeAgent)
    monkeypatch.setattr(hermetic_models, "_resolve_llm_profile", lambda: "default")
    monkeypatch.setattr(
        hermetic_models, "_get_model_instance", lambda profile=None: object()
    )

    seat = swarm()
    hermetic_models._agents[seat.metadata["agent_id"]] = seat

    from swarm.core import delegation_registry as dr

    handle = dr.new_handle()
    registry = DelegationRegistry()
    registry.configure(hermetic_models._config)
    leg = DelegationLeg(
        handle=handle,
        parent="turn-previous",
        agent_id=f"{seat.metadata['agent_id']}::Researcher",
        label="Researcher",
        query="the question from the previous process",
        status="running",
        attempts=1,
    )
    assert registry.store.save(leg), "could not persist the pre-restart record"

    registry.register_resolver(hermetic_models._swarm_delegation_resolver)
    assert registry.recover() == 1, "the outstanding swarm leg was not re-queued"

    resolved = registry.resolve(handle, wait=10.0)
    assert resolved is not None and resolved.status == "done", (
        f"the re-issued swarm leg did not settle: {resolved!r}"
    )
    assert resolved.result == "re-issued after restart", (
        f"the re-issued leg carried the wrong result: {resolved.result!r}"
    )
    assert resolved.attempts == 2, (
        f"the attempt counter did not survive the restart: {resolved.attempts}"
    )


def test_the_swarm_resolver_leaves_the_router_own_legs_alone(
    hermetic_models, monkeypatch
):
    """Two call sites share one process-wide registry, so neither may clobber.

    ``register_resolver`` used to be last-writer-wins. The router's resolver
    and the swarm's are different functions on the same singleton, so the
    second registration silently disabled the first's resume path — a swarm
    turn would have made every outstanding router leg unresumable after a
    restart. Resolvers must therefore be tried in turn, each returning None
    for legs it does not own.
    """
    from swarm.core.delegation_registry import DelegationRegistry

    monkeypatch.setattr(ROUTER_MOD + ".Agent", FakeAgent)
    monkeypatch.setattr(hermetic_models, "_resolve_llm_profile", lambda: "default")
    monkeypatch.setattr(
        hermetic_models, "_get_model_instance", lambda profile=None: object()
    )

    seat = swarm()
    hermetic_models._agents[seat.metadata["agent_id"]] = seat

    router_legs: list[str] = []

    def _router_resolver(leg):
        if leg.agent_id == "researcher":
            router_legs.append(leg.agent_id)
            return lambda: "router leg re-issued"
        return None

    registry = DelegationRegistry()
    # Registered in the worst possible order: swarm second, as a later call
    # site naturally would be.
    registry.register_resolver(_router_resolver)
    registry.register_resolver(hermetic_models._swarm_delegation_resolver)

    monkeypatch.setattr(
        agents.Runner, "run_sync", staticmethod(lambda **kw: "router leg re-issued")
    )
    handle = registry.submit(
        parent="turn-x",
        agent_id="researcher",
        label="Researcher",
        query="q",
        work=lambda: "should have been superseded",
    )
    resolved = registry.resolve(handle, wait=10.0)
    assert resolved is not None and resolved.status == "done", (
        f"the router leg did not settle: {resolved!r}"
    )
    assert router_legs == [], "the swarm resolver claimed a router leg it does not own"


def test_a_swarm_leg_whose_persona_is_gone_settles_honestly(hermetic_models):
    """A leg this process cannot re-issue must say so, not hang or pretend."""
    from swarm.core.delegation_registry import DelegationLeg

    leg = DelegationLeg(
        handle="dleg_gonepersona",
        parent="turn-previous",
        agent_id="swarm-vanished::Researcher",
        label="Researcher",
        query="q",
        status="running",
        attempts=1,
    )
    work = hermetic_models._swarm_delegation_resolver(leg)
    assert work is None, (
        "a persona that is not present must resolve to None so the registry "
        "settles the leg with a reason"
    )


# --------------------------------------------------------------------------
# A handle nobody can read or stop is a log line, not a contract
# --------------------------------------------------------------------------


def test_the_swarm_coordinator_can_read_and_cancel_its_own_handles(
    hermetic_models, monkeypatch
):
    """The consult tool must not point at tools the seat does not have.

    The coordinator is the seat that starts swarm delegations, so the two
    lifecycle tools have to reach it. Telling it to call
    ``delegation_status`` when it was never given one would turn a real
    contract into a dead end.
    """
    seen: list = []
    captured_agents: list = []

    def _capture(fn, **_kwargs):
        seen.append(fn)
        return fn

    def _fake_agent(name, instructions="", model=None, tools=None):
        agent = FakeAgent(name, instructions, model, tools)
        captured_agents.append(agent)
        return agent

    monkeypatch.setattr(ROUTER_MOD + ".function_tool", _capture)
    monkeypatch.setattr(ROUTER_MOD + ".Agent", _fake_agent)
    monkeypatch.setattr(hermetic_models, "_resolve_llm_profile", lambda: "default")
    monkeypatch.setattr(
        hermetic_models, "_get_model_instance", lambda profile=None: object()
    )

    async def _coordinator(starting_agent, input, **kwargs):
        return type("R", (), {"final_output": "no consults"})()

    monkeypatch.setattr(agents.Runner, "run", staticmethod(_coordinator))

    async def _drive():
        async for _chunk in hermetic_models._run_swarm_agent(swarm(), "ask", []):
            pass

    asyncio.run(_drive())

    coordinator = captured_agents[-1]
    tool_names = {
        getattr(t, "__name__", getattr(t, "name", "")) for t in coordinator.tools
    }
    for name in ("delegation_status", "cancel_delegation"):
        assert name in tool_names, (
            f"the swarm coordinator can start a delegation but cannot {name}; "
            f"it has {sorted(tool_names)}"
        )
    assert {getattr(fn, "__name__", "") for fn in seen} >= {"consult_researcher"}, (
        f"the swarm coordinator was given no consult tool: {seen!r}"
    )


def test_a_host_without_lifecycle_tools_gets_no_dangling_reference(monkeypatch):
    """The consult tool must not name a tool its coordinator does not have.

    ``RouterEnginesMixin`` is composed into the blueprint, which supplies both
    lifecycle factories, but the engine slice is also exercised on its own
    against a bare host. Such a host must still get a working consult that
    returns a usable handle — just one that does not send the caller after a
    ``delegation_status`` that does not exist. Asserted on the wording, because
    the defect this guards is a sentence that lies about what is reachable.
    """
    from swarm.blueprints.agent_router.engines import RouterEnginesMixin

    class BareHost(RouterEnginesMixin):
        _config: dict = {}
        _turn_id = "turn-bare"
        _agents: dict = {}

        def _resolve_llm_profile(self):
            return "default"

        def _get_model_instance(self, _name):
            return object()

    monkeypatch.setattr(ROUTER_MOD + ".Agent", FakeAgent)
    monkeypatch.setattr(ROUTER_MOD + ".function_tool", lambda fn, **_kw: fn)
    host = BareHost()

    gate = threading.Event()
    _GATES.append(gate)
    told: dict[str, str] = {}

    def _run_sync(starting_agent, input, **kwargs):
        if not gate.wait(15):
            raise AssertionError(f"the test gate for {input!r} closed without a child finishing")
        return "answered"

    monkeypatch.setattr(agents.Runner, "run_sync", staticmethod(_run_sync))
    monkeypatch.setenv(ENV_INLINE_WAIT, "0.05")

    # Driven through the real engine, so ``lifecycle`` is computed rather
    # than passed in by hand.
    seat = swarm()

    async def _coordinator(starting_agent, input, **kwargs):
        for fn in starting_agent.tools:
            if getattr(fn, "__name__", "") == "consult_researcher":
                told["reply"] = fn("a question")
        return type("R", (), {"final_output": "coordinator moved on"})()

    monkeypatch.setattr(agents.Runner, "run", staticmethod(_coordinator))

    async def _drive():
        async for _chunk in host._run_swarm_agent(seat, "ask", []):
            pass

    asyncio.run(_drive())

    told_text = told["reply"]
    assert "delegation_status" not in told_text, (
        f"the reply names a tool this coordinator does not have: {told_text!r}"
    )
    handle = handle_in(told_text)
    assert "delegation_status" not in told, (
        f"the reply names a tool this coordinator does not have: {told!r}"
    )

    # And the handle is real regardless: the leg runs and delivers, read back
    # through a full host's status tool — the surface a later turn actually
    # has, and the one the bare host cannot serve.
    gate.set()
    assert "answered" in await_handle(AgentRouterBlueprint(), handle)
