"""A single-active turn announces the participant it is actually running.

Mode B is defined as: *"Only **one** participant is active at a time. Only the
**relevant** agent responds… Only that agent is **animated** in the sidepane and
top pane (not the whole roster)."* The runtime picks a participant; the client
never hears about it, so the animation is driven by where the operator happened
to point the composer.

``turn_started`` / ``turn_finished`` carry the *seat* ``agent_id``, which for a
team chat is the blueprint — often empty, because the SPA sends no ``blueprint``
for a team send. The seat graph knows which node it started and which node
answered, but put it on the chunk ``meta``, where only the final frame could see
it. By the time a client learned the answer, the whole turn was over and there
was nothing left to animate.

The announcement belongs **at the start of the participant's own run**, which is
the SDK's ``on_start`` hook: it fires before that agent's first model call, so
the correct face is animating while the first token is still being generated
rather than snapping into place after the last one. It is also what makes a
mid-run handoff announce the *new* participant without a second mechanism — the
callee starts a run, so its ``on_start`` is the announcement.

One WS frame field, per the issue, and it rides the existing session
``emit_fn`` exactly as ``tool_status`` and ``handoff`` do. Not a parallel event
stream.
"""

from __future__ import annotations

import json
from contextlib import contextmanager
from typing import Any, Iterator

import pytest
from agents import Agent
from agents.lifecycle import AgentHooksBase

from swarm.core.safety import (
    CHANNEL_API,
    CHANNEL_CLI,
    CHANNEL_REMOTE,
    SafetySession,
    current_safety_session,
    install_safety_session,
    reset_safety_session,
)
from swarm.core.turn_phase import attach_turn_phase_hooks


class Recorder:
    """A session ``emit_fn`` that keeps every frame it was handed."""

    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []

    def __call__(self, payload: dict[str, Any]) -> None:
        self.frames.append(payload)

    def of_type(self, type_: str) -> list[dict[str, Any]]:
        return [f for f in self.frames if f.get("type") == type_]


class _Ctx:
    """Stands in for the SDK's ``RunContextWrapper``; these hooks never read it."""


@contextmanager
def recording_session(
    *, agent_id: str = "sdlc_handoff", channel: str = CHANNEL_API
) -> Iterator[Recorder]:
    """Install a recording session for the block, and put the old one back.

    The safety session is a ``ContextVar``, so leaving one installed leaks into
    every later test — a failure that reads as a bug in the announcement rather
    than in the test, which is why the pair is spelled once here.
    """
    recorder = Recorder()
    token = install_safety_session(
        SafetySession(agent_id=agent_id, channel=channel, emit_fn=recorder)
    )
    try:
        yield recorder
    finally:
        reset_safety_session(token)


@contextmanager
def no_session() -> Iterator[None]:
    """The announcement path with no session installed at all."""
    token = install_safety_session(None)
    try:
        assert current_safety_session() is None
        yield
    finally:
        reset_safety_session(token)

#: The keys the SPA's ``parseToolJsonFrame`` reads off a ``seat_running`` frame.
#: Reproduced rather than imported so this file pins the cross-language contract:
#: if the parser's field names change, this list is what must change with it.
CLIENT_SEAT_RUNNING_FIELDS = frozenset({"type", "seat_id", "agent_id"})


# --------------------------------------------------------------------------
# the announcement itself
# --------------------------------------------------------------------------


async def test_the_participant_is_announced_with_its_node_id():
    """The frame names the graph node id — the id the rail row and header resolve."""
    with recording_session(agent_id="sdlc_handoff") as recorder:
        agent = Agent(name="ba")
        await attach_turn_phase_hooks(agent).hooks.on_start(_Ctx(), agent)

        announced = recorder.of_type("seat_running")

    assert len(announced) == 1
    frame = announced[0]
    assert frame["type"] == "seat_running"
    assert frame["seat_id"] == "ba"
    assert CLIENT_SEAT_RUNNING_FIELDS <= set(frame)
    # The seat the turn was opened on rides separately, so a client can tell
    # "the graph ran ba" from "the operator is on sdlc_handoff".
    assert frame["agent_id"] == "sdlc_handoff"


async def test_the_announcement_precedes_any_token():
    """Exactly one frame from ``on_start``, which the SDK calls before generation.

    The SDK gathers ``on_start`` *ahead of* the first model call, so a
    participant announced there is announced with its first token still in
    flight. What is asserted here is that the announcement rides that hook and
    fires once — a lifecycle hook is the only place that can satisfy REQ 3.
    """
    with recording_session() as recorder:
        agent = Agent(name="ba")
        # Attaching twice must reuse the same hooks, so a single frame proves it
        # came from the one hook the SDK invokes before generation rather than
        # from a second installation.
        attach_turn_phase_hooks(agent)
        agent = attach_turn_phase_hooks(agent)
        await agent.hooks.on_start(_Ctx(), agent)

        assert [f["type"] for f in recorder.frames] == ["seat_running"]


async def test_a_callee_announces_itself_so_a_mid_run_handoff_names_the_new_speaker():
    """The callee's own ``on_start`` is the announcement; no second mechanism.

    A seat graph hands off mid-run. The frame for the incoming participant comes
    from the same hook the entry participant used, which is what keeps REQ 4 —
    report, do not change — true by construction: nothing here influences which
    agent runs.
    """
    with recording_session() as recorder:
        builder = attach_turn_phase_hooks(Agent(name="ba"))
        tester = attach_turn_phase_hooks(Agent(name="tester"))
        await builder.hooks.on_start(_Ctx(), builder)
        # SDK order: the source announces the transfer, then the callee starts
        # its own run — which is what announces it.
        await builder.hooks.on_handoff(_Ctx(), agent=tester, source=builder)
        await tester.hooks.on_start(_Ctx(), tester)

        running = [f["seat_id"] for f in recorder.of_type("seat_running")]
        handoffs = recorder.of_type("handoff")

    assert running == ["ba", "tester"]
    # The handoff notice is unchanged and still says who took over.
    assert len(handoffs) == 1
    assert handoffs[0]["to_agent"] == "tester"
    assert handoffs[0]["from_agent"] == "ba"


async def test_an_agent_with_no_name_announces_nothing():
    """A stand-in with no name must not produce a frame naming a blank seat.

    The rail resolves a row by id; an empty id matches nothing, and a frame
    carrying one reads as "the runtime chose the empty seat", which is worse
    than silence.
    """
    class Nameless:
        name = ""

    with recording_session() as recorder:
        agent = Nameless()
        attach_turn_phase_hooks(agent)
        await agent.hooks.on_start(_Ctx(), agent)

        assert recorder.of_type("seat_running") == []


async def test_no_session_means_no_frame_and_no_failure():
    """No safety session, no emit fn: announcing nothing must not raise.

    An announcement is chrome. It can never be the reason a turn fails.
    """
    agent = Agent(name="ba")
    with no_session():
        await attach_turn_phase_hooks(agent).hooks.on_start(_Ctx(), agent)

    # A session whose emit_fn is absent is the same case one layer down.
    recorder = Recorder()
    from swarm.core.safety import install_safety_session, reset_safety_session

    token = install_safety_session(
        SafetySession(agent_id="seat", channel=CHANNEL_API, emit_fn=None)
    )
    try:
        await agent.hooks.on_start(_Ctx(), agent)
    finally:
        reset_safety_session(token)

    assert recorder.frames == []


@pytest.mark.parametrize("channel", [CHANNEL_API, CHANNEL_CLI, CHANNEL_REMOTE])
async def test_the_announcement_is_not_gated_on_the_approval_channel(channel):
    """The channel decides *approval*, not *liveness*.

    A CLI or remote seat that runs the SDK gets the same announcement as an API
    seat. Gating on ``uses_swarm_approval`` would report a participant for some
    seats and not others for a reason that has nothing to do with who answered.
    """
    with recording_session(agent_id="seat", channel=channel) as recorder:
        agent = Agent(name="ba")
        await attach_turn_phase_hooks(agent).hooks.on_start(_Ctx(), agent)

        assert [f["seat_id"] for f in recorder.of_type("seat_running")] == ["ba"]


async def test_the_announced_seat_is_the_graph_node_id_not_a_seat_alias():
    """``ba`` is the node id; ``chief`` would animate a seat the runtime never ran."""
    with recording_session(agent_id="demo-sdlc-pipeline") as recorder:
        agent = Agent(name="ba")
        await attach_turn_phase_hooks(agent).hooks.on_start(_Ctx(), agent)

        frame = recorder.of_type("seat_running")[0]

    assert frame["seat_id"] == "ba"
    # The team seat the operator opened is carried separately.
    assert frame["agent_id"] == "demo-sdlc-pipeline"
    assert frame["seat_id"] != frame["agent_id"]


async def test_a_frame_is_json_serialisable_unchanged():
    """The frame crosses the socket, so it must survive a round trip."""
    with recording_session() as recorder:
        agent = Agent(name="ba")
        await attach_turn_phase_hooks(agent).hooks.on_start(_Ctx(), agent)
        frame = recorder.of_type("seat_running")[0]

        wire = json.loads(json.dumps(frame))

    assert wire == frame


# --------------------------------------------------------------------------
# it does not change which participant runs
# --------------------------------------------------------------------------


async def test_announcing_does_not_change_the_agent_or_its_wiring():
    """REQ 4: reporting, not selection.

    The hooks observe the agent the SDK handed them and hand it straight back. An
    announcement that reordered or rewired anything would be a selection change
    wearing a reporting hat.
    """
    agent = Agent(name="ba", instructions="do the thing")
    with recording_session():
        agent = attach_turn_phase_hooks(agent)
        await agent.hooks.on_start(_Ctx(), agent)

    assert agent.name == "ba"
    assert agent.instructions == "do the thing"
    assert agent.handoffs == []
    assert agent.tools == []


async def test_an_existing_hook_is_chained_and_still_runs():
    """A blueprint that installed its own hooks keeps them.

    ``attach_turn_phase_hooks`` chains rather than replaces, so announcing a
    participant cannot silence a blueprint's own lifecycle hook — which would be
    a behavioural change smuggled in behind a reporting change.
    """
    seen: list[str] = []

    class Existing(AgentHooksBase):
        async def on_start(self, context: Any, agent: Any) -> None:
            seen.append("existing")

    with recording_session() as recorder:
        agent = Agent(name="ba")
        agent.hooks = Existing()
        await attach_turn_phase_hooks(agent).hooks.on_start(_Ctx(), agent)

        assert seen == ["existing"]
        assert [f["seat_id"] for f in recorder.of_type("seat_running")] == ["ba"]


async def test_attach_is_idempotent_so_one_run_announces_once():
    with recording_session() as recorder:
        agent = Agent(name="ba")
        attach_turn_phase_hooks(agent)
        agent = attach_turn_phase_hooks(agent)
        await agent.hooks.on_start(_Ctx(), agent)
        frames = [f["type"] for f in recorder.frames]

    assert frames == ["seat_running"]


# --------------------------------------------------------------------------
# the tool-phase surface is untouched
# --------------------------------------------------------------------------


async def test_announcing_a_participant_emits_no_tool_row():
    """``on_start`` announcing a participant must not produce a tool frame.

    A ``tool_status`` frame from a lifecycle hook would put a phantom tool call
    on the transcript with a name nobody called.
    """
    with recording_session() as recorder:
        agent = Agent(name="ba")
        await attach_turn_phase_hooks(agent).hooks.on_start(_Ctx(), agent)

        assert recorder.of_type("tool_status") == []
        assert [f["type"] for f in recorder.frames] == ["seat_running"]