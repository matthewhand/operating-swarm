"""sdlc_handoff runs the graph it builds.

The blueprint used to build a real openai-agents graph in ``_build_agents`` and
then answer turns with a bare ``AsyncOpenAI(...).chat.completions.create``: no
``Runner.run``, so the SDK never walked the topology, no ``on_handoff`` ever
fired, and the two variants differed only in the text a status verb printed.

These tests are about the *mechanism*, not the wording. Each one drives ``run()``
and inspects what the SDK was handed — which seat the turn started from, and
which seats it reached by transfer — with ``openai.AsyncOpenAI`` patched at the
source so a flat provider call could not slip past unnoticed.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from swarm.blueprints.common.unavailable_seat import NO_MODEL_TURN_LEAD
from swarm.blueprints.sdlc_handoff.blueprint_sdlc_handoff import SdlcHandoffBlueprint
from swarm.core.handoff_graph import (
    AS_TOOL_CHANNEL,
    HANDOFF_CHANNEL,
    PIPELINE_GRAPH_ID,
    SKEPTIC_LOOP_GRAPH_ID,
    graph_to_json,
    normalize_graph,
)

MODULE = "swarm.blueprints.sdlc_handoff.blueprint_sdlc_handoff"


# --------------------------------------------------------------------------
# Harness
# --------------------------------------------------------------------------


async def _collect(gen):
    return [c async for c in gen]


def _final(chunks):
    for c in chunks:
        msgs = c.get("messages") if isinstance(c, dict) else None
        if msgs and msgs[0].get("content"):
            return msgs[0]["content"]
    return None


async def _ask(bp, content, params=None):
    if params:
        merged = dict(bp._params)
        merged.update(params)
        bp.set_params(merged)
    return _final(await _collect(bp.run([{"role": "user", "content": content}])))


def _profile_config(variant: str = "pipeline"):
    return {
        "llm": {
            "local": {
                "provider": "openai",
                "model": "auxiliary",
                "base_url": "http://198.51.100.30:8000/v1",
                "api_key": "test-key",
            }
        },
        "settings": {"default_llm_profile": "local"},
        "sdlc_handoff": {"variant": variant},
    }


class _FakeCompletions:
    """A direct provider call. This seat must never make one, so it refuses."""

    calls: list[dict[str, Any]] = []

    async def create(self, **kwargs):
        type(self).calls.append(kwargs)
        raise AssertionError(
            "sdlc_handoff called the provider directly instead of running its graph"
        )


class _FakeClient:
    """Constructed by the shared model plumbing; never asked for a completion."""

    completions = _FakeCompletions()
    built: list[dict[str, Any]] = []

    def __init__(self, **kwargs):
        type(self).built.append(kwargs)


class _FakeRunner:
    """Records the turn the SDK was asked to run, then answers it.

    ``follow`` is the queue of seats control should move to. A hop is only taken
    when the graph *declares* it from the seat currently holding control, so a
    blueprint that ignored its topology and hard-coded an order could not fake a
    passing transfer.
    """

    follow: list[str] = []
    output: str = "the last seat's answer"
    starts: list[str] = []
    transfers: list[tuple[str, str]] = []
    models: list[Any] = []
    inputs: list[Any] = []
    max_turns: list[int | None] = []

    @classmethod
    def reset(cls, *, follow=(), output="the last seat's answer"):
        cls.follow = [str(hop) for hop in follow]
        cls.output = output
        cls.starts = []
        cls.transfers = []
        cls.models = []
        cls.inputs = []
        cls.max_turns = []

    @classmethod
    async def run(cls, starting_agent, *args, **kwargs):
        current_agent = starting_agent
        current = str(getattr(current_agent, "name", None))
        cls.starts.append(current)
        cls.models.append(getattr(current_agent, "model", None))
        cls.max_turns.append(kwargs.get("max_turns"))
        cls.inputs.append(args[0] if args else kwargs.get("input"))
        while cls.follow:
            graph = _FAKE_GRAPH.get(current)
            declared = graph.outgoing(current, channel=HANDOFF_CHANNEL) if graph else ()
            nxt = cls.follow[0]
            if nxt not in declared:
                # A transfer the graph does not declare cannot happen, and saying
                # so is the point: this is the graph's constraint, not the test's.
                break
            cls.follow.pop(0)
            cls.transfers.append((current, nxt))
            if not _FAKE_AGENTS and _CURRENT_BP:
                _agents_of(_CURRENT_BP[0])
            target = _FAKE_AGENTS.get(nxt)
            # What the SDK does on a transfer, in the order it does it
            # (``agents/_run_impl.py``): fire the source agent's ``on_handoff``
            # with the callee, then hand control over. Without this the fake would
            # move seats in silence and any announcement wiring would look absent
            # for the wrong reason.
            await _fire_handoff(current_agent, target)
            current_agent = target if target is not None else current_agent
            current = nxt
        return type("_Result", (), {"final_output": cls.output, "last_agent": None})()


async def _fire_handoff(source_agent, target_agent) -> None:
    """Call ``on_handoff`` the way the SDK does, and tolerate its absence."""
    if source_agent is None or target_agent is None:
        return
    hooks = getattr(source_agent, "hooks", None)
    hook = getattr(hooks, "on_handoff", None)
    if hook is None:
        return
    from agents.run_context import RunContextWrapper

    try:
        await hook(RunContextWrapper(context=None), agent=target_agent, source=source_agent)
    except Exception:
        # An announcement must never be the reason a turn fails, so the SDK-side
        # call is as forgiving as the production one.
        pass


#: ``seat -> graph`` so the fake SDK walks the real declared edges rather than a
#: sequence the test wrote out by hand.
_FAKE_GRAPH: dict[str, Any] = {}

#: ``seat -> Agent``, so the fake can hand the callee to ``on_handoff`` the way the
#: SDK does rather than only recording a name.
_FAKE_AGENTS: dict[str, Any] = {}


def _topology(bp) -> dict[str, Any]:
    graph = bp.graph()
    _FAKE_GRAPH.clear()
    for node in graph.nodes:
        _FAKE_GRAPH[node.id] = graph
    return _FAKE_GRAPH


#: The blueprint under test, so the fake can reach the built seat objects at the
#: moment it needs a callee. They are built lazily inside ``run()``, so the fake
#: cannot have captured them any earlier.
_CURRENT_BP: list[Any] = []


def _agents_of(bp) -> dict[str, Any]:
    """The built seat objects, so the fake can pass a real callee to the hook."""
    _FAKE_AGENTS.clear()
    _FAKE_AGENTS.update(bp._build_agents())
    return _FAKE_AGENTS


def _install(monkeypatch, *, follow=(), **runner_kwargs):
    _FakeRunner.reset(follow=follow, **runner_kwargs)
    _FakeCompletions.calls = []
    _FakeClient.built = []
    monkeypatch.setattr(f"{MODULE}.Runner", _FakeRunner)
    # Patched at the source, not on the blueprint module: the blueprint must not
    # import a provider client at all, and this catches a late reintroduction
    # wherever the symbol is resolved from.
    monkeypatch.setattr("openai.AsyncOpenAI", _FakeClient)
    return _FakeRunner


def _blueprint(variant: str = "pipeline") -> SdlcHandoffBlueprint:
    bp = SdlcHandoffBlueprint(config=_profile_config(variant))
    _topology(bp)
    _CURRENT_BP.clear()
    _CURRENT_BP.append(bp)
    return bp


def _walk(graph) -> list[str]:
    """The seats control moves to, one hop at a time, following declared edges."""
    hops: list[str] = []
    seen = {graph.entry}
    current = graph.entry
    while True:
        outgoing = graph.outgoing(current, channel=HANDOFF_CHANNEL)
        if not outgoing:
            return hops
        nxt = outgoing[0]
        # Stop at the first revisit: a circular variant would otherwise loop.
        if nxt in seen:
            return hops
        seen.add(nxt)
        hops.append(nxt)
        current = nxt


#: What each variant's transfer log must be. A collapsed pair would share one.
_EXPECTED_WALKS = {
    "pipeline": [("ba", "engineer"), ("engineer", "tester")],
    "skeptic_loop": [
        ("ba", "engineer"),
        ("engineer", "tester"),
        ("tester", "skeptic"),
    ],
}


# --------------------------------------------------------------------------
# 1. The turn starts at the graph's entry seat and runs through the SDK
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_chat_turn_runs_through_the_sdk_from_the_entry_node(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch)
    bp = _blueprint()

    out = await _ask(bp, "write the story for login")

    # No provider call was made directly, and the turn started where the graph says.
    assert _FakeCompletions.calls == []
    assert runner.starts == [bp.graph().entry]
    assert out == runner.output


@pytest.mark.asyncio
async def test_the_turn_walks_the_declared_topology(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch, follow=["engineer", "tester"])
    bp = _blueprint()
    entry = bp.graph().entry

    await _ask(bp, "go")

    assert runner.starts == [entry]
    assert runner.transfers == [("ba", "engineer"), ("engineer", "tester")]


@pytest.mark.asyncio
async def test_a_transfer_needs_a_declared_edge_not_just_a_request(monkeypatch):
    """A seat the graph does not hand off to is never reached by a transfer."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch, follow=["tester"])
    bp = _blueprint()

    await _ask(bp, "go")

    # `ba` declares ba -> engineer only; asking for tester must not reach it.
    assert runner.starts == ["ba"]
    assert runner.transfers == []


@pytest.mark.asyncio
async def test_a_targeted_seat_starts_the_turn_but_does_not_pick_the_path(monkeypatch):
    """``params.target`` chooses the first seat; the topology chooses the rest."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch, follow=["engineer"])
    bp = _blueprint()

    await _ask(bp, "go", params={"target": "tester"})

    assert runner.starts == ["tester"]
    # tester has no declared hop, so the run cannot wander to engineer.
    assert runner.transfers == []


@pytest.mark.asyncio
async def test_an_unknown_target_falls_back_to_the_entry_seat(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch)
    bp = _blueprint()

    await _ask(bp, "go", params={"target": "not-a-seat"})

    assert runner.starts == [bp.graph().entry]


@pytest.mark.asyncio
async def test_an_as_tool_edge_is_not_a_transfer(monkeypatch):
    """The silent channel stays silent: an ``as_tool`` edge moves no control."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch, follow=["tester"])
    bp = _blueprint()
    graph = bp.graph()

    # Same seats, but the entry seat's only hop is an as_tool edge.
    raw = json.loads(json.dumps(graph_to_json(graph)))
    for edge in raw["edges"]:
        if edge["from"] == graph.entry:
            edge["channel"] = AS_TOOL_CHANNEL
    only_tools = normalize_graph(raw)
    monkeypatch.setattr(bp, "graph", lambda: only_tools)
    bp._agents = {}
    _topology(bp)

    out = await _ask(bp, "consult someone")

    assert runner.starts == [only_tools.entry]
    assert runner.transfers == []
    assert out == runner.output


@pytest.mark.asyncio
async def test_every_seat_in_the_graph_runs_on_the_same_model(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch)
    bp = _blueprint()

    await _ask(bp, "go")

    agents = bp._build_agents()
    for seat, agent in agents.items():
        assert getattr(agent, "model", None) is not None, seat
        assert getattr(agent, "model", None) is runner.models[0], seat


@pytest.mark.asyncio
async def test_the_turn_text_is_the_request_not_a_flattened_script(monkeypatch):
    """The seats carry the sequence, so the input cannot smuggle one in."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch)
    bp = _blueprint()
    prompt = "unique-handoff-graph-input-probe"

    await _ask(bp, prompt)

    assert runner.inputs == [prompt]


@pytest.mark.asyncio
async def test_sequencing_lives_in_the_seat_instructions_read_off_the_graph(monkeypatch):
    """A variant cannot bypass the topology with a hard-coded order."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install(monkeypatch)
    bp = _blueprint()
    graph = bp.graph()
    entry = graph.entry

    await _ask(bp, "anything")

    prompt = bp._seat_instructions(entry)
    for target in graph.outgoing(entry, channel=HANDOFF_CHANNEL):
        assert target in prompt
    # A seat the entry does not hand off to is never promised as a destination.
    for seat in graph.node_ids():
        if seat not in graph.outgoing(entry, channel=HANDOFF_CHANNEL):
            assert f"hand off only to: {seat}" not in prompt


# --------------------------------------------------------------------------
# 2. The variants are behaviourally distinct
# --------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("variant", "graph_id"),
    [("pipeline", PIPELINE_GRAPH_ID), ("skeptic_loop", SKEPTIC_LOOP_GRAPH_ID)],
)
async def test_each_variant_walks_its_own_topology(monkeypatch, variant, graph_id):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    runner = _install(monkeypatch, follow=_walk(_blueprint(variant).graph()))
    bp = _blueprint(variant)
    graph = bp.graph()
    assert graph.id == graph_id
    _topology(bp)

    await _ask(bp, "walk")

    assert runner.transfers == _EXPECTED_WALKS[variant]


@pytest.mark.asyncio
async def test_the_variants_declare_different_hops(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install(monkeypatch)
    pipeline = _blueprint("pipeline").graph()
    loop = _blueprint("skeptic_loop").graph()
    assert pipeline.node_ids() != loop.node_ids()
    assert pipeline.outgoing("tester", channel=HANDOFF_CHANNEL) == ()
    assert set(loop.outgoing("tester", channel=HANDOFF_CHANNEL)) == {"skeptic"}


# --------------------------------------------------------------------------
# 3. The `graph` verb stays a report, and says it is one
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_graph_verb_reports_without_running_a_turn(monkeypatch):
    monkeypatch.setenv("SWARM_TEST_MODE", "1")
    runner = _install(monkeypatch)
    bp = _blueprint()

    out = await _ask(bp, "graph")

    assert "ba -> engineer" in out
    assert "ba -> tester" not in out
    assert "CLI and remote" in out
    assert runner.starts == [], "a report must not run a turn"
    assert "report" in out.lower()


# --------------------------------------------------------------------------
# 3b. A transfer announces in chat — the announced channel, not the silent one
# --------------------------------------------------------------------------


def _session_recorder(agent_id: str = "sdlc-handoff"):
    """A ``SafetySession`` whose ``emit_fn`` collects the frames a turn puts out."""
    from swarm.core.safety import SafetySession

    frames: list[dict[str, Any]] = []
    session = SafetySession(
        agent_id=agent_id,
        channel="api",
        emit_fn=frames.append,
    )
    return session, frames


async def _run_inside_session(bp, content):
    """Drive a turn with a safety session installed, and hand back the frames."""
    from swarm.core.safety import install_safety_session, reset_safety_session

    session, frames = _session_recorder()
    token = install_safety_session(session)
    try:
        out = await _ask(bp, content)
    finally:
        reset_safety_session(token)
    return out, frames


def _handoff_frames(frames: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The ``handoff`` frames, read off the wire payload the client parses."""
    return [frame for frame in frames if frame.get("type") == "handoff"]


@pytest.mark.asyncio
async def test_a_real_transfer_announces_in_chat(monkeypatch):
    """The transfer has to be *said*, not just happen.

    ``on_handoff`` is the only producer of the chat notice, and it fires for an
    agent that carries the turn-phase hooks. A blueprint that runs the graph
    without them moves control between seats in silence — the seats transfer and
    the transcript shows nothing, which is the failure the announce-side frame
    exists to prevent.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install(monkeypatch, follow=["engineer"])
    bp = _blueprint()

    _out, frames = await _run_inside_session(bp, "go")

    announcements = _handoff_frames(frames)
    assert announcements, f"the transfer announced nothing: {frames}"
    assert announcements[0]["from_agent"] == "ba"
    assert announcements[0]["to_agent"] == "engineer"
    assert announcements[0]["text"] == "handoff: ba \u2192 engineer"


@pytest.mark.asyncio
async def test_an_as_tool_subtask_announces_nothing(monkeypatch):
    """The silent channel stays silent: no notice, and no assistant row either.

    The two channels reach the same hooks object. If announcing were keyed on
    "some transfer happened" rather than on ``on_handoff``, a consulted peer
    would start speaking in chat — which is exactly what doctrine clause 2
    forbids.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install(monkeypatch, follow=[])
    bp = _blueprint()
    graph = bp.graph()
    raw = json.loads(json.dumps(graph_to_json(graph)))
    for edge in raw["edges"]:
        if edge["from"] == graph.entry:
            edge["channel"] = AS_TOOL_CHANNEL
    only_tools = normalize_graph(raw)
    monkeypatch.setattr(bp, "graph", lambda: only_tools)
    bp._agents = {}
    _topology(bp)

    _out, frames = await _run_inside_session(bp, "consult someone")

    assert _handoff_frames(frames) == [], frames


@pytest.mark.asyncio
async def test_every_seat_in_the_graph_carries_the_announce_hooks(monkeypatch):
    """The callee announces on its way in, so it needs the hooks too.

    ``on_handoff`` fires on the *source* agent's hooks, but a seat reached by a
    transfer is the next source: without hooks on every seat the chain announces
    its first hop and then goes quiet.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install(monkeypatch)
    bp = _blueprint()

    await _ask(bp, "go")

    from swarm.core.turn_phase import ToolPhaseHooks

    for seat, agent in bp._build_agents().items():
        assert isinstance(getattr(agent, "hooks", None), ToolPhaseHooks), seat


# --------------------------------------------------------------------------
# 4. Error handling keeps its honesty
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_model_that_will_not_answer_names_the_failure(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)

    class _BoomRunner(_FakeRunner):
        @classmethod
        async def run(cls, starting_agent, *args, **kwargs):
            raise RuntimeError("connection refused")

    _FakeCompletions.calls = []
    monkeypatch.setattr(f"{MODULE}.Runner", _BoomRunner)
    monkeypatch.setattr("openai.AsyncOpenAI", _FakeClient)
    bp = _blueprint()
    probe = "unique-graph-run-unreachable"

    out = await _ask(bp, probe)

    assert out is not None and out.startswith(NO_MODEL_TURN_LEAD)
    assert "connection refused" in out
    assert probe not in out


@pytest.mark.asyncio
async def test_a_run_that_produces_no_answer_names_the_failure(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install(monkeypatch, output="")
    bp = _blueprint()
    probe = "unique-graph-run-empty"

    out = await _ask(bp, probe)

    assert out is not None and out.startswith(NO_MODEL_TURN_LEAD)
    assert probe not in out


@pytest.mark.asyncio
async def test_a_graph_that_will_not_load_names_the_failure(monkeypatch):
    monkeypatch.setenv("SWARM_TEST_MODE", "1")
    _install(monkeypatch)
    bp = _blueprint()

    def _boom():
        raise ValueError("no such example graph")

    monkeypatch.setattr(bp, "graph", _boom)
    out = await _ask(bp, "graph")

    assert "could not load example graph" in out
    assert "no such example graph" in out


@pytest.mark.asyncio
async def test_no_profile_still_named_rather_than_echoing(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    for name in ("LITELLM_MODEL", "DEFAULT_LLM", "OPENAI_MODEL"):
        monkeypatch.delenv(name, raising=False)
    _install(monkeypatch)
    bp = SdlcHandoffBlueprint(config={"llm": {}, "sdlc_handoff": {"variant": "pipeline"}})
    _topology(bp)
    probe = "unique-graph-run-no-profile"

    out = await _ask(bp, probe)

    assert out is not None and out.startswith(NO_MODEL_TURN_LEAD)
    assert probe not in out


@pytest.mark.asyncio
async def test_the_saved_profile_reaches_the_sdk_model(monkeypatch):
    """Model-selection plumbing has to survive the move to ``Runner.run``."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install(monkeypatch)
    bp = _blueprint()

    await _ask(bp, "hello")

    model = bp._build_agents()["ba"].model
    assert getattr(model, "model", None) == "auxiliary"
    # And the client the model was built from carries the profile's base URL.
    assert any(
        "198.51.100.30" in str(kwargs.get("base_url", "")) for kwargs in _FakeClient.built
    )
