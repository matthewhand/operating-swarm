"""The seat graph announces its participant, and the announcement is its id.

``blueprint_sdlc_handoff`` builds one SDK ``Agent`` per graph node, and
``handoff_graph.build_agents`` names each agent with its **node id** — so
``Agent.name`` is exactly the id the rail row and the header already resolve.
That is why the announcement can come from the shared ``on_start`` hook instead of
a blueprint-specific mechanism: the SDK already hands the hook an object whose
name *is* the participant.

What this file pins is the consequence inside a real graph run: the entry node is
announced before anything is generated, a mid-run handoff announces the callee,
and a verb that runs no participant announces nothing.

The fake runner here fires ``on_start`` because the real SDK does
(``agents/run.py`` gathers the hook ahead of the first model call). The runner
double in ``test_sdlc_handoff_graph_run.py`` deliberately does not, so this file
is where the ordering that makes the announcement early is actually exercised.
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from agents.run_context import RunContextWrapper

from swarm.core.safety import (
    CHANNEL_API,
    SafetySession,
    install_safety_session,
    reset_safety_session,
)

MODULE = "swarm.blueprints.sdlc_handoff.blueprint_sdlc_handoff"


class Recorder:
    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []

    def __call__(self, payload: dict[str, Any]) -> None:
        self.frames.append(payload)

    def seats(self) -> list[str]:
        return [f["seat_id"] for f in self.frames if f.get("type") == "seat_running"]


@pytest.fixture
def recorder():
    rec = Recorder()
    token = install_safety_session(
        SafetySession(agent_id="sdlc_handoff", channel=CHANNEL_API, emit_fn=rec)
    )
    try:
        yield rec
    finally:
        reset_safety_session(token)


class _FakeCompletions:
    calls: list[Any] = []

    async def create(self, **kwargs):
        raise AssertionError("a flat provider call bypassed the SDK graph")


class _FakeClient:
    def __init__(self, **kwargs):
        self.chat = type("_Chat", (), {"completions": _FakeCompletions()})()


class _SdkOrderRunner:
    """A runner that fires the hooks in the order the SDK fires them.

    ``on_start`` before generation (so the announcement is early), and on a
    transfer the source's ``on_handoff`` with the callee, then the callee's own
    ``on_start`` — which is what makes the incoming participant announce itself.
    """

    follow: list[str] = []
    starts: list[str] = []

    @classmethod
    def reset(cls, *, follow=()):
        cls.follow = [str(h) for h in follow]
        cls.starts = []

    @classmethod
    async def run(cls, starting_agent, *args, **kwargs):
        del args, kwargs
        graph = _topology_of(starting_agent)
        current_agent = starting_agent
        current = str(current_agent.name)
        cls.starts.append(current)

        await _fire(current_agent, "on_start")
        while cls.follow:
            nxt = cls.follow[0]
            declared = graph.outgoing(current, channel=_HANDOFF_CHANNEL) if graph else ()
            if nxt not in declared:
                # A hop the graph does not declare cannot happen; the graph is
                # the constraint, not this test's wish list.
                break
            cls.follow.pop(0)
            target = _agents_of().get(nxt)
            await _fire(current_agent, "on_handoff", agent=target, source=current_agent)
            current_agent = target if target is not None else current_agent
            current = nxt
            if current_agent is not None:
                await _fire(current_agent, "on_start")
        return type("_Result", (), {"final_output": "an answer", "last_agent": None})()


async def _fire(owner, hook_name, **kwargs):
    """Call one lifecycle hook on ``owner``, the way the SDK does.

    ``on_start`` takes the running agent as a second positional argument
    (``on_start(context, agent)``); ``on_handoff`` takes both participants by
    keyword. That asymmetry is the SDK's, not this test's.
    """
    hooks = getattr(owner, "hooks", None)
    hook = getattr(hooks, hook_name, None)
    if hook is None:
        return
    context = RunContextWrapper(context=None)
    if hook_name == "on_start":
        await hook(context, owner)
        return
    await hook(context, **kwargs)


_HANDOFF_CHANNEL = "handoff"
_TOPOLOGY: dict[str, Any] = {}
_AGENTS: dict[str, Any] = {}


def _topology_of(agent) -> Any:
    return _TOPOLOGY.get(str(getattr(agent, "name", "")))


def _agents_of() -> dict[str, Any]:
    return _AGENTS


def _install(monkeypatch, bp, *, follow=()):
    """Patch the SDK runner and the provider, and index the real graph."""
    _SdkOrderRunner.reset(follow=follow)
    _FakeCompletions.calls = []
    graph = bp.graph()
    _TOPOLOGY.clear()
    for node in graph.nodes:
        _TOPOLOGY[node.id] = graph
    monkeypatch.setattr(f"{MODULE}.Runner", _SdkOrderRunner)
    # Patched at the source, not on the blueprint module: the blueprint must not
    # import a provider client at all, and this catches a late reintroduction
    # wherever the symbol resolves from.
    monkeypatch.setattr("openai.AsyncOpenAI", _FakeClient)
    return _SdkOrderRunner


async def _run(bp, message: str = "ship it") -> list[Any]:
    return [chunk async for chunk in bp.run([{"role": "user", "content": message}])]


def _blueprint():
    from swarm.blueprints.sdlc_handoff.blueprint_sdlc_handoff import (
        SdlcHandoffBlueprint,
    )

    return SdlcHandoffBlueprint()


# --------------------------------------------------------------------------
# the agent the hook receives is the participant
# --------------------------------------------------------------------------


def test_the_graph_node_ids_are_what_gets_announced(monkeypatch):
    """Every API node's agent carries its node id.

    Asserted on the built agents, not on the source: the whole design rests on
    ``Agent.name`` being the roster member id, and a rename on either side would
    silently turn the announcement into a display name that resolves no row.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setenv("LITELLM_MODEL", "a-model")
    monkeypatch.setenv("LITELLM_BASE_URL", "http://litellm.invalid")
    monkeypatch.setenv("LITELLM_API_KEY", "not-a-real-key")

    bp = _blueprint()
    graph = bp.graph()
    agents = bp._build_agents()

    api_nodes = [n.id for n in graph.nodes if n.kind == "api"]
    assert api_nodes, "the demo graph declares no API seats"
    for node_id in api_nodes:
        assert str(agents[node_id].name) == node_id


def test_the_announcing_hooks_are_attached_to_every_node(monkeypatch):
    """``_prepare_graph`` attaches them to all of them.

    A node that missed the hooks would run and answer with nothing on the wire —
    the original failure, one seat at a time.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setenv("LITELLM_MODEL", "a-model")
    monkeypatch.setenv("LITELLM_BASE_URL", "http://litellm.invalid")
    monkeypatch.setenv("LITELLM_API_KEY", "not-a-real-key")

    from swarm.core.turn_phase import ToolPhaseHooks

    bp = _blueprint()
    _AGENTS.clear()
    _AGENTS.update(bp._build_agents())
    start_agent, _start = bp._prepare_graph()

    assert isinstance(start_agent.hooks, ToolPhaseHooks)
    for agent in _AGENTS.values():
        assert isinstance(getattr(agent, "hooks", None), ToolPhaseHooks), agent.name


# --------------------------------------------------------------------------
# a real run announces the participant
# --------------------------------------------------------------------------


async def test_the_entry_node_is_announced_and_it_is_the_graphs_entry(
    recorder, monkeypatch
):
    """The entry node is announced, and it is ``graph.entry``.

    The runtime starts there unless the caller named a seat, so this is the
    announcement that has to happen — and it must not be the node the composer
    happened to point at, which is the defect.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setenv("LITELLM_MODEL", "a-model")
    monkeypatch.setenv("LITELLM_BASE_URL", "http://litellm.invalid")
    monkeypatch.setenv("LITELLM_API_KEY", "not-a-real-key")

    bp = _blueprint()
    _install(monkeypatch, bp)
    await _run(bp)

    entry = bp.graph().entry
    assert recorder.seats() == [entry]
    assert _SdkOrderRunner.starts == [entry]
    # The seat the operator opened rides separately and is never the participant.
    frame = recorder.frames[0]
    assert frame["agent_id"] == "sdlc_handoff"
    assert frame["seat_id"] != "sdlc_handoff"


async def test_a_targeted_seat_is_announced_instead_of_the_entry(recorder, monkeypatch):
    """``params.seat`` moves the start, and the announcement moves with it.

    Reporting follows the runtime rather than the entry default: a caller who
    names a seat gets that seat's face, not the entry's.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setenv("LITELLM_MODEL", "a-model")
    monkeypatch.setenv("LITELLM_BASE_URL", "http://litellm.invalid")
    monkeypatch.setenv("LITELLM_API_KEY", "not-a-real-key")

    bp = _blueprint()
    bp.set_params({"seat": "tester"})
    _install(monkeypatch, bp)
    await _run(bp)

    assert recorder.seats() == ["tester"]


async def test_a_mid_run_handoff_announces_the_callee(recorder, monkeypatch):
    """A transfer names the incoming participant and stands the outgoing down.

    Walks a declared edge, in the SDK's hook order, so this is the real sequence
    rather than a simulation of it.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setenv("LITELLM_MODEL", "a-model")
    monkeypatch.setenv("LITELLM_BASE_URL", "http://litellm.invalid")
    monkeypatch.setenv("LITELLM_API_KEY", "not-a-real-key")

    bp = _blueprint()
    _install(monkeypatch, bp)
    _AGENTS.clear()
    await _run(bp)
    # Late-bind the agents so the fake hands a real callee to the hook, the way
    # `test_sdlc_handoff_graph_run.py`'s double does for its own transfer test.
    entry = bp.graph().entry
    _AGENTS.clear()
    _AGENTS.update(bp._build_agents())
    _SdkOrderRunner.reset(follow=[_first_hop(bp, entry)])
    await _run(bp)

    hop = _first_hop(bp, entry)
    assert recorder.seats()[:1] == [entry]
    assert hop in recorder.seats()
    assert recorder.seats().index(hop) > recorder.seats().index(entry)
    # The transfer is still announced in chat, unchanged.
    handoffs = [f for f in recorder.frames if f.get("type") == "handoff"]
    assert [(h["from_agent"], h["to_agent"]) for h in handoffs] == [(entry, hop)]


async def test_a_graph_verb_run_announces_no_participant(recorder, monkeypatch):
    """``graph`` is a wiring report, not a turn: no participant, no announcement.

    The verb answers "what is wired", not "who answered". Announcing the entry
    node for it would claim a seat is running when nothing ran.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setenv("LITELLM_MODEL", "a-model")
    monkeypatch.setenv("LITELLM_BASE_URL", "http://litellm.invalid")
    monkeypatch.setenv("LITELLM_API_KEY", "not-a-real-key")

    bp = _blueprint()
    _install(monkeypatch, bp)
    await _run(bp, "graph")

    assert recorder.seats() == []


async def test_the_frame_survives_the_wire_round_trip(recorder, monkeypatch):
    """Every field the client reads is present and JSON-safe."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setenv("LITELLM_MODEL", "a-model")
    monkeypatch.setenv("LITELLM_BASE_URL", "http://litellm.invalid")
    monkeypatch.setenv("LITELLM_API_KEY", "not-a-real-key")

    bp = _blueprint()
    _install(monkeypatch, bp)
    await _run(bp)
    frame = next(f for f in recorder.frames if f.get("type") == "seat_running")

    wire = json.loads(json.dumps(frame))
    assert wire == frame
    assert {"type", "seat_id", "agent_id"} <= set(wire)
    assert wire["seat_id"] == bp.graph().entry


def _first_hop(bp, seat: str) -> str:
    graph = bp.graph()
    outgoing = list(graph.outgoing(seat, channel=_HANDOFF_CHANNEL))
    assert outgoing, f"the demo graph declares no handoff edge from {seat}"
    return outgoing[0]