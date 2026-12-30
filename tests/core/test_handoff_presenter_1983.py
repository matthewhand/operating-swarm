"""#1983 — a handoff moves the user-facing speaker. A subtask does not.

#1983 asks for the discriminator the doctrine states: after a handoff the
**callee** becomes the user-facing speaker (its avatar, its animation, its
Running card); a peer invoked with ``Agent.as_tool`` is a silent subtask and must
not. Before this, no transcript row carried a speaker at all, so the pointer could
not move and the answer could not be recorded anywhere.

The mechanism is two fields, deliberately not one:

``produced_by``
    which seat's turn wrote this text. Provenance.
``speaker_agent_id``
    which seat the operator is addressed by. Presentation. The conversation's own
    seat unless a handoff moved it.

They coincide after a handoff and differ everywhere else, which is why they are
two columns: one field would have to be one of the two and would be wrong for the
other.

**Where the discriminator comes from.** It is not a flag this code sets.
openai-agents 0.3.3 routes a handoff edge through ``AgentHooksBase.on_handoff``
(``agents/_run_impl.py:970-982``) and an ``Agent.as_tool`` invocation through
``on_tool_start``. Only ``on_handoff`` moves the pointer, so a silent subtask has
no callback that could move it. The tests drive the real ``Runner`` over a real
two-agent graph -- one that hands off, one that calls a peer as a tool -- and assert
the pointer against what the SDK itself did. A real handoff edge firing is the
thing under test, not a stand-in for it.

**Every test asserts both directions.** The doctrine here is a negative -- "a
subtask must NOT become the speaker" -- and a negative assertion alone is
vacuously true on a build with no pointer at all. The ``as_tool`` test therefore
runs a real handoff in the same turn scope: same hooks, same pointer, two runs,
opposite outcomes. That is the only shape in which the negative means something.

Assertions are on the stored row, the emitted frame and the SDK's own record.
None is on source text.
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from agents import Agent, Runner, handoff
from agents.items import ModelResponse
from agents.models.interface import Model
from agents.usage import Usage
from django.contrib.auth import get_user_model
from openai.types.responses import (
    ResponseFunctionToolCall,
    ResponseOutputMessage,
    ResponseOutputText,
)

from swarm.core.chat_db import turn_from_row
from swarm.core.chat_repository import append_message
from swarm.core.safety import (
    CHANNEL_API,
    SafetySession,
    install_safety_session,
    reset_safety_session,
)
from swarm.core.speaker_attribution import (
    current_presenter,
    install_presenter,
    moved_presenter,
    reset_presenter,
)
from swarm.core.thread_load import public_message
from swarm.core.turn_phase import ToolPhaseHooks, attach_turn_phase_hooks
from swarm.models import ChatConversation, ChatMessage

SEAT = "chatbot"
CALLEE = "engineer"
CID = "presenter-1983"


@pytest.fixture
def user(db):
    return get_user_model().objects.create_user(username="presenter-op", password="pw")


@pytest.fixture(autouse=True)
def _isolate_chat_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))


def _rows() -> list[ChatMessage]:
    return list(
        ChatMessage.objects.filter(conversation__conversation_id=CID).order_by(
            "timestamp", "id"
        )
    )


def _answer(text: str) -> list[Any]:
    return [
        ResponseOutputMessage(
            id="msg_1",
            type="message",
            role="assistant",
            status="completed",
            content=[ResponseOutputText(annotations=[], text=text, type="output_text")],
        )
    ]


def _usage() -> Usage:
    return Usage(requests=1, input_tokens=1, output_tokens=1, total_tokens=2)


async def _peer_query(question: str) -> str:
    """A subtask tool. Invoked, answers, and is not a speaker."""
    return f"subtask heard {question}"


class _HandoffModel(Model):
    """Entry seat asks for a transfer, then the callee answers.

    Two responses, so the SDK walks the edge itself: a handoff is expressed as a
    call to the transfer tool the SDK generates for ``Agent.handoffs``.
    """

    def __init__(self) -> None:
        self.calls = 0

    async def get_response(
        self,
        system_instructions,  # noqa: ARG002
        input,  # noqa: ARG002
        model_settings,  # noqa: ARG002
        tools,  # noqa: ARG002
        output_schema,  # noqa: ARG002
        handoffs,
        tracing,  # noqa: ARG002
        previous_response_id,  # noqa: ARG002
        conversation_id,  # noqa: ARG002
        prompt,  # noqa: ARG002
    ) -> ModelResponse:
        self.calls += 1
        if self.calls == 1:
            assert handoffs, "the entry seat declared no handoff, so nothing can transfer"
            return ModelResponse(
                output=[
                    ResponseFunctionToolCall(
                        call_id="call_transfer",
                        name=handoffs[0].tool_name,
                        arguments="{}",
                        type="function_call",
                    )
                ],
                response_id="resp_handoff",
                usage=_usage(),
            )
        return ModelResponse(
            output=_answer("the callee's answer"), response_id="resp_final", usage=_usage()
        )

    async def stream_response(self, *args, **kwargs):  # pragma: no cover
        raise NotImplementedError


class _AnsweringModel(Model):
    """A seat that simply answers. The callee of a handoff does exactly this."""

    async def get_response(
        self,
        system_instructions,  # noqa: ARG002
        input,  # noqa: ARG002
        model_settings,  # noqa: ARG002
        tools,  # noqa: ARG002
        output_schema,  # noqa: ARG002
        handoffs,  # noqa: ARG002
        tracing,  # noqa: ARG002
        previous_response_id,  # noqa: ARG002
        conversation_id,  # noqa: ARG002
        prompt,  # noqa: ARG002
    ) -> ModelResponse:
        return ModelResponse(
            output=_answer("the callee's answer"),
            response_id="resp_callee",
            usage=_usage(),
        )

    async def stream_response(self, *args, **kwargs):  # pragma: no cover
        raise NotImplementedError


class _SubtaskModel(Model):
    """Entry seat calls a peer as a tool, then answers itself.

    ``as_tool`` produces an ordinary function call, so the SDK routes it through
    ``on_tool_start`` and there is no ``on_handoff`` anywhere in the run.
    """

    def __init__(self) -> None:
        self.calls = 0

    async def get_response(
        self,
        system_instructions,  # noqa: ARG002
        input,  # noqa: ARG002
        model_settings,  # noqa: ARG002
        tools,  # noqa: ARG002
        output_schema,  # noqa: ARG002
        handoffs,  # noqa: ARG002
        tracing,  # noqa: ARG002
        previous_response_id,  # noqa: ARG002
        conversation_id,  # noqa: ARG002
        prompt,  # noqa: ARG002
    ) -> ModelResponse:
        self.calls += 1
        if self.calls == 1:
            names = [getattr(t, "name", "") for t in tools]
            assert "ask_peer" in names, f"the peer tool was not wired: {names}"
            return ModelResponse(
                output=[
                    ResponseFunctionToolCall(
                        call_id="call_subtask",
                        name="ask_peer",
                        arguments='{"question": "scope?"}',
                        type="function_call",
                    )
                ],
                response_id="resp_tool",
                usage=_usage(),
            )
        return ModelResponse(
            output=_answer("the caller's own answer"),
            response_id="resp_final",
            usage=_usage(),
        )

    async def stream_response(self, *args, **kwargs):  # pragma: no cover
        raise NotImplementedError


class _Recorder:
    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []

    async def __call__(self, payload: dict[str, Any]) -> None:
        self.frames.append(payload)


def _graph(*, as_tool: bool):
    callee = Agent(name=CALLEE, model=_AnsweringModel())
    if as_tool:
        return Agent(
            name=SEAT,
            model=_SubtaskModel(),
            instructions="probe",
            tools=[callee.as_tool(tool_name="ask_peer", tool_description="ask the peer")],
        )
    return Agent(
        name=SEAT,
        model=_HandoffModel(),
        instructions="probe",
        handoffs=[handoff(callee)],
    )


async def _run(agent: Agent) -> tuple[Any, _Recorder]:
    """Drive a real ``Runner.run`` with the production hooks attached.

    The safety session is scoped here; the presenter pointer is **not**. It is
    per-turn state the caller has to be able to read while the run is over and the
    pointer is still live -- scoping it here would reset it in a ``finally``
    before any assertion could see it, which is precisely the bug this shape
    avoids.
    """
    attach_turn_phase_hooks(agent)
    recorder = _Recorder()
    token = install_safety_session(
        SafetySession(agent_id=SEAT, channel=CHANNEL_API, emit_fn=recorder)
    )
    try:
        return await Runner.run(agent, "go"), recorder
    finally:
        reset_safety_session(token)


def _handoff_frames(recorder: _Recorder) -> list[dict[str, Any]]:
    return [f for f in recorder.frames if f.get("type") == "handoff"]


# --- 1. the discriminator, on a real SDK graph -----------------------------


async def test_a_real_handoff_moves_the_presenter_to_the_callee():
    """The SDK performed the transfer; the callee is now the speaker."""
    speaker = install_presenter()
    try:
        result, recorder = await _run(_graph(as_tool=False))

        # The SDK agrees it transferred, and says who answered.
        assert _handoff_frames(recorder), "no handoff frame: the edge never fired"
        frame = _handoff_frames(recorder)[0]
        assert frame["from_agent"] == SEAT
        assert frame["to_agent"] == CALLEE
        assert result.last_agent.name == CALLEE, (
            "the SDK's own record of who answered disagrees with the frame, so "
            "this run is not the handoff it claims to be"
        )

        assert moved_presenter() == CALLEE, (
            "control transferred but the presenter pointer did not move"
        )
        assert current_presenter(SEAT) == CALLEE, (
            "the presenter still resolves to the seat the operator opened"
        )
    finally:
        reset_presenter(speaker)


async def test_a_real_as_tool_subtask_leaves_the_presenter_where_it_was():
    """The other half of the doctrine, and the harder one to get right.

    A subtask *did* run and *did* answer -- it is in the transcript as a tool
    result. It must still not become the speaker, because nothing transferred.
    """
    speaker = install_presenter()
    try:
        result, recorder = await _run(_graph(as_tool=True))

        assert not _handoff_frames(recorder), (
            "an as_tool subtask announced a handoff; the two channels have "
            "opposite doctrine and must not share a frame"
        )
        assert result.last_agent.name == SEAT, (
            "the SDK says the caller answered, so the caller is the speaker"
        )
        # The subtask really did run, and really did answer -- silence is not the
        # mechanism, the absence of a transfer is.
        assert any(f.get("type") == "tool_status" for f in recorder.frames), (
            "the subtask produced no frame at all, so this test would pass for "
            "the wrong reason if the tool had not been wired"
        )

        assert moved_presenter() == "", "a subtask moved the speaker pointer"
        assert current_presenter(SEAT) == SEAT, (
            "a subtask took over as the user-facing speaker"
        )

        # The control leg, in the SAME turn scope: same hooks, same pointer, a
        # real handoff edge. Run as an A/B rather than as two separate tests,
        # because the doctrine is a negative -- "a subtask must not speak" is
        # vacuously true on a build with no pointer at all, and the only way to
        # make it mean something is to show the mechanism does move when a
        # transfer really happens.
        transferred, _ = await _run(_graph(as_tool=False))
        assert transferred.last_agent.name == CALLEE, "the control run did not transfer"
        assert moved_presenter() == CALLEE, (
            "a real handoff did not move the pointer, so the assertions above "
            "prove nothing: they would hold for a mechanism that never fires"
        )
    finally:
        reset_presenter(speaker)


# --- 2. the pointer is per-turn, or the next row is wrong ------------------


async def test_the_pointer_does_not_outlive_the_turn():
    """A serialised consumer runs consecutive turns in one task.

    Without the install, a turn that handed off would leave its callee speaking
    into the next turn's first row -- and the next row would look, on reload, like
    the callee had answered a question it was never asked.
    """
    speaker = install_presenter()
    try:
        result, _ = await _run(_graph(as_tool=False))
        assert result.last_agent.name == CALLEE
        assert moved_presenter() == CALLEE
    finally:
        reset_presenter(speaker)

    # The next turn on the same socket starts clean. Install-with-a-fresh-holder
    # rather than reset-with-a-token: the holder is what survives the SDK's
    # per-task context copies, so swapping it is the only thing that guarantees
    # turn N+1 cannot see turn N's callee.
    fresh = install_presenter()
    try:
        assert moved_presenter() == "", "a fresh turn inherited the previous callee"
        assert current_presenter(SEAT) == SEAT
    finally:
        reset_presenter(fresh)


async def test_an_unnameable_handoff_does_not_move_the_pointer():
    """Silence is the answer when the runtime cannot say who took over.

    A handoff with a blank callee has not told us who is speaking. Moving the
    pointer to the previous speaker would be a guess; moving it to ``""`` would
    claim a speaker that does not exist. Leaving it is the only honest answer.

    Driven through ``ToolPhaseHooks.on_handoff`` -- the real callback the SDK
    invokes -- rather than the pointer helper, and with a *named* callee through
    the same callback asserted first. A negative half with no positive anchor is
    vacuously true on a build with no pointer, and would let a hook that never
    moves anything pass.
    """
    hooks = ToolPhaseHooks()

    class _Named:
        name = CALLEE

    class _Unnamed:
        name = "   "

    class _Source:
        name = SEAT

    token = install_presenter()
    try:
        await hooks.on_handoff(object(), _Named(), _Source())
        assert moved_presenter() == CALLEE, (
            "a named handoff through the real hook did not move the pointer"
        )

        # A second, unnameable transfer neither erases the known one nor invents
        # a new one.
        await hooks.on_handoff(object(), _Unnamed(), _Source())
        assert moved_presenter() == CALLEE, (
            "an unnameable callee moved the speaker to a seat nobody named"
        )

        # And from a clean pointer, an unnameable transfer moves nothing at all.
        reset_presenter(token)
        fresh = install_presenter()
        try:
            await hooks.on_handoff(object(), _Unnamed(), _Source())
            assert moved_presenter() == "", "an unnameable callee was recorded as the speaker"
            assert current_presenter(SEAT) == SEAT
        finally:
            reset_presenter(fresh)
    finally:
        reset_presenter(token)


# --- 3. the pointer reaches the row, and survives a reload ------------------


@pytest.mark.django_db
def test_a_row_records_the_presenter_a_handoff_moved_to(user):
    """The pointer has to land on the row, not stay in a ContextVar.

    A row whose presenter is only ever in memory is indistinguishable on reload
    from a row with no presenter at all, which is the pre-fix state.
    """
    token = install_presenter()
    try:
        from swarm.core.speaker_attribution import note_presenter

        note_presenter(CALLEE)
        append_message(
            user,
            SEAT,
            CID,
            {
                "role": "assistant",
                "content": "the callee's answer",
                "speaker_agent_id": current_presenter(SEAT),
                "produced_by": CALLEE,
            },
        )
    finally:
        reset_presenter(token)

    row = _rows()[0]
    assert row.speaker_agent_id == CALLEE
    # The seat the operator opened is recorded on the conversation, so a reader
    # can tell which of the two this row answers to.
    assert ChatConversation.objects.get(conversation_id=CID).agent_id == SEAT

    reloaded = turn_from_row(row)
    assert reloaded["speaker_agent_id"] == CALLEE
    assert public_message(reloaded)["speaker_agent_id"] == CALLEE


@pytest.mark.django_db
def test_a_row_with_no_presenter_projects_no_key(user):
    """Paired with the case above, so it cannot pass vacuously.

    Legacy rows, and rows written by a socket that could not name its seat, are
    blank. The key must be absent rather than ``""``, because the substitution a
    reader makes when it finds ``""`` is the seat it already has open.
    """
    append_message(
        user, SEAT, CID, {"role": "assistant", "content": "named", "speaker_agent_id": CALLEE}
    )
    append_message(user, SEAT, CID, {"role": "assistant", "content": "blank"})

    named, blank = turn_from_row(_rows()[0]), turn_from_row(_rows()[1])
    assert public_message(named).get("speaker_agent_id") == CALLEE
    assert "speaker_agent_id" not in blank
    assert "speaker_agent_id" not in public_message(blank)


# --- 4. producer and presenter are different questions --------------------


@pytest.mark.django_db
def test_a_presenter_may_be_recorded_with_no_producer_and_vice_versa(user):
    """The two columns are independent, which is the whole reason they are two.

    The seat that answered need not have written the text (a seat graph answers as
    a node), and the seat that wrote it need not be presenting (an aggregator
    writes an aggregate). If the two were coupled, one of these rows would be
    impossible to record honestly.
    """
    append_message(
        user,
        SEAT,
        CID,
        {"role": "assistant", "content": "a", "speaker_agent_id": CALLEE, "produced_by": ""},
    )
    append_message(
        user,
        SEAT,
        CID,
        {"role": "assistant", "content": "b", "speaker_agent_id": SEAT, "produced_by": CALLEE},
    )

    presenter_only, producer_only = _rows()
    assert (presenter_only.speaker_agent_id, presenter_only.produced_by) == (CALLEE, "")
    assert (producer_only.speaker_agent_id, producer_only.produced_by) == (SEAT, CALLEE)


# --- 5. the frame carries the same presenter the row records ---------------


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_the_final_frame_and_the_row_agree_on_the_presenter(user, monkeypatch):
    """Live and hydrated must agree, or the transcript changes its mind on reload.

    A handoff fires mid-run, so the value on the frame and on the row can only
    match if one resolved value reached both.
    """
    from swarm.consumers import DjangoChatConsumer

    consumer = DjangoChatConsumer()
    consumer.scope = {"user": user, "url_route": {"kwargs": {"conversation_id": CID}}}
    consumer.user = user
    consumer.conversation_id = CID
    consumer.messages = []
    consumer.ui_events = []
    consumer.default_blueprint = SEAT
    consumer.active_agent = SEAT

    sent: list[str] = []

    async def _send(text_data=None, **_kwargs):
        sent.append(text_data or "")

    monkeypatch.setattr(consumer, "send", _send)
    monkeypatch.setattr(
        "swarm.chat.stubs_mixin.R._oob_append_html",
        lambda div, text: f'<div hx-swap-oob="beforeend:#{div}">{text}</div>',
    )

    class _Blueprints:
        capabilities: dict = {}

        def set_params(self, params):
            self._params = dict(params or {})

        async def run(self, messages, **_kwargs):
            # A real transfer, performed inside the run the way the SDK does it.
            # Not the pointer helper pasted in here: the pointer has to be live
            # while the responder is streaming, and that is the property.
            graph = _graph(as_tool=False)
            attach_turn_phase_hooks(graph)
            await Runner.run(graph, "go")
            yield {
                "messages": [{"role": "assistant", "content": "the callee's answer"}],
                "final": True,
            }

    async def _instance(*_args, **_kwargs):
        return _Blueprints()

    monkeypatch.setattr(
        "swarm.views.utils.get_blueprint_instance", _instance, raising=False
    )

    await consumer.respond_with_blueprint(SEAT, "message-response-1", params={})

    row = _rows()[0]
    assert row.speaker_agent_id == CALLEE, "the row did not record the callee as its speaker"
    # The ladder: a transfer really happened, so the callee produced it too.
    assert row.produced_by == CALLEE

    attributed = [frame for frame in sent if "data-speaker-agent-id" in frame]
    assert len(attributed) == 1, f"expected one attributed final frame, got {len(attributed)}"
    assert f'data-speaker-agent-id="{CALLEE}"' in attributed[0]


def test_the_final_partial_omits_an_unrecorded_presenter():
    """Absent, not blank -- the same rule as the producer, for the same reason."""
    from django.template.loader import render_to_string

    template = "websocket_partials/final_system_message.html"
    context = {"contents_div_id": "message-response-1", "message": "hi"}

    named = render_to_string(template, {**context, "speaker_agent_id": CALLEE})
    unnamed = render_to_string(template, {**context, "speaker_agent_id": ""})

    assert f'data-speaker-agent-id="{CALLEE}"' in named, (
        "the final partial cannot carry a named presenter"
    )
    assert "data-speaker-agent-id" not in unnamed, (
        "an unrecorded presenter renders a present-and-empty attribute, which a "
        "reader resolves into the seat it already has open"
    )


# --- 6. the announce frame and the row tell the same story ------------------


async def test_the_handoff_frame_and_the_pointer_agree_on_both_names():
    """The frame already carried ``from_agent``/``to_agent``; the pointer must name
    the same callee.

    Two sources for one fact is exactly the situation where they drift, and a
    drift would show an announcement naming one agent next to a row whose avatar
    is another's.
    """
    speaker = install_presenter()
    try:
        result, recorder = await _run(_graph(as_tool=False))
        frame = _handoff_frames(recorder)[0]

        payload = json.loads(json.dumps(frame))
        assert payload["to_agent"] == frame["to_agent"]
        assert moved_presenter() == payload["to_agent"] == result.last_agent.name
        assert frame["from_agent"] != moved_presenter(), (
            "the pointer landed on the caller, which would leave the operator "
            "talking to an agent that already handed off"
        )
    finally:
        reset_presenter(speaker)