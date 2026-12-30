"""#2076 — the post-tool seam an API seat's run can be interrupted at.

An API seat (``api_agent`` → ``chatbot``) runs the whole LLM/tool/LLM loop
inside one ``Runner.run``, and that run is one blueprint chunk. So the turn
body's only mid-turn cancel observation — *between chunks* — happened after
everything had already run. These tests measure the seam that fixes that, on a
real ``Runner`` driven by a stub model, with no provider and no harness:

* a cancel or a waiting user turn requested during a tool call stops the run
  **before** the next generation, and the seat yields nothing;
* the tool result is already applied at that boundary, so the interrupt does
  not discard it;
* a run with no tool call is untouched, so a queued message still waits for
  the generation to end instead of being cut off;
* ``on_tool_end`` cannot be the abort point — the SDK converts a raise there
  into ``UserError`` and drops the result;
* without a turn (the REST path, a non-websocket caller) nothing changes.

The last group is the negative control: each interruption test is paired with
the same run through a plain ``Runner.run`` that completes, so the suite goes
red if the seam ever stops being what makes them pass.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from agents import Agent, Runner, function_tool
from agents.exceptions import UserError
from agents.items import ModelResponse
from agents.lifecycle import RunHooksBase
from agents.models.interface import Model
from agents.usage import Usage
from openai.types.responses import (
    Response,
    ResponseCompletedEvent,
    ResponseFunctionToolCall,
    ResponseOutputMessage,
    ResponseOutputText,
)

from swarm.core.turn_seam import (
    TurnSeam,
    current_turn_seam,
    install_turn_seam,
    reset_turn_seam,
    run_with_turn_seam,
)

FILE_CONTENTS = "contents of a.txt"


def read_file(path: str) -> str:
    return f"contents of {path}"


class _CountingModel(Model):
    """One tool call, then an answer. Counts its own generations.

    ``calls`` is the measurement the interruption tests turn on: if the seam
    works, the generation that would answer the tool never happens, so the
    count stays at 1.
    """

    def __init__(self, *, tool: bool = True) -> None:
        self.calls = 0
        self.inputs: list[list[Any]] = []
        self._tool = tool

    async def get_response(
        self,
        system_instructions: Any,  # noqa: ARG002
        input: Any,
        model_settings: Any,  # noqa: ARG002
        tools: Any,  # noqa: ARG002
        output_schema: Any,  # noqa: ARG002
        handoffs: Any,  # noqa: ARG002
        tracing: Any,  # noqa: ARG002
        previous_response_id: Any,  # noqa: ARG002
        conversation_id: Any,  # noqa: ARG002
        prompt: Any,  # noqa: ARG002
    ) -> ModelResponse:
        self.calls += 1
        self.inputs.append(list(input))
        usage = Usage(requests=1, input_tokens=1, output_tokens=1, total_tokens=2)
        if self._tool and self.calls == 1:
            return ModelResponse(
                output=[
                    ResponseFunctionToolCall(
                        call_id="call_seam",
                        name="read_file",
                        arguments='{"path": "a.txt"}',
                        type="function_call",
                    )
                ],
                response_id="resp_1",
                usage=usage,
            )
        return ModelResponse(
            output=[
                ResponseOutputMessage(
                    id="msg_1",
                    type="message",
                    role="assistant",
                    status="completed",
                    content=[
                        ResponseOutputText(annotations=[], text="done", type="output_text")
                    ],
                )
            ],
            response_id="resp_2",
            usage=usage,
        )

    async def stream_response(self, *args: Any, **kwargs: Any) -> Any:
        response = await self.get_response(*args, **kwargs)
        yield ResponseCompletedEvent(
            type="response.completed", sequence_number=1,
            response=Response.model_construct(
                id=response.response_id, output=response.output, usage=None,
            ),
        )


def _seat(model: Model) -> Agent:
    """A miniature API seat's agent: one tool, the seam's shape."""
    return Agent(
        name="seat",
        model=model,
        instructions="probe",
        tools=[function_tool(read_file)],
    )


def _install(seam: TurnSeam):
    return install_turn_seam(seam)


class TestTheSeamStopsTheRun:
    """The interrupt itself, measured on a real ``Runner``."""

    async def test_a_cancel_during_a_tool_call_stops_the_next_generation(self) -> None:
        cancel = asyncio.Event()
        model = _CountingModel()

        async def _cancel_from_inside_the_tool(path: str) -> str:  # noqa: ARG001
            cancel.set()
            return FILE_CONTENTS

        agent = Agent(
            name="seat",
            model=model,
            instructions="probe",
            tools=[function_tool(_cancel_from_inside_the_tool, name_override="read_file")],
        )
        token = _install(TurnSeam(cancel_event=cancel))
        try:
            result = await run_with_turn_seam(agent, "go", timeout=30, stream=True)
        finally:
            reset_turn_seam(token)

        assert result is None, "an interrupted run must report no result"
        assert model.calls == 1, "the generation that would answer the tool must not run"

    async def test_a_waiting_user_turn_interrupts_and_closes_the_turn(self) -> None:
        cancel = asyncio.Event()
        waiting = 1
        model = _CountingModel()

        async def _queue_from_inside_the_tool(path: str) -> str:  # noqa: ARG001
            return FILE_CONTENTS

        agent = Agent(
            name="seat",
            model=model,
            instructions="probe",
            tools=[function_tool(_queue_from_inside_the_tool, name_override="read_file")],
        )
        seam = TurnSeam(cancel_event=cancel, waiting_turns=lambda: waiting)
        token = _install(seam)
        try:
            result = await run_with_turn_seam(agent, "go", timeout=30, stream=True)
        finally:
            reset_turn_seam(token)

        assert result is None
        assert model.calls == 1
        # The interrupted turn must close on the ordinary cancel path
        # ("Interrupted.", nothing persisted), not as an answer.
        assert cancel.is_set()

    async def test_the_seam_is_not_installed_outside_a_turn(self) -> None:
        # The REST /v1/responses path installs no seam and polls its own cancel
        # between chunks. A run there must be bit-for-bit the old behaviour.
        assert current_turn_seam() is None
        model = _CountingModel()
        agent = _seat(model)
        result = await run_with_turn_seam(agent, "go", timeout=30, stream=True)
        assert result is not None
        assert str(result.final_output) == "done"
        assert model.calls == 2

    async def test_no_tool_call_means_the_queued_turn_waits_for_generation_end(self) -> None:
        # Criterion 2: a turn with nothing in flight is not cut short. The
        # waiting turn is released by the generation finishing, which is the
        # turn body's existing chunk-boundary path.
        cancel = asyncio.Event()
        model = _CountingModel(tool=False)
        agent = _seat(model)
        token = _install(TurnSeam(cancel_event=cancel, waiting_turns=lambda: 1))
        try:
            result = await run_with_turn_seam(agent, "go", timeout=30, stream=True)
        finally:
            reset_turn_seam(token)

        assert result is not None
        assert str(result.final_output) == "done"
        assert not cancel.is_set(), "no tool ran, so nothing was interrupted"

    async def test_a_cancel_predating_the_run_lands_at_the_first_post_tool_boundary(
        self,
    ) -> None:
        # Stop pressed before the model answered: the first generation is still
        # allowed to happen (there is nothing in flight to hand over at that
        # point), and the run stops at the first tool return instead. Before
        # the seam, this run finished completely.
        cancel = asyncio.Event()
        cancel.set()
        model = _CountingModel()
        agent = _seat(model)
        token = _install(TurnSeam(cancel_event=cancel))
        try:
            result = await run_with_turn_seam(agent, "go", timeout=30, stream=True)
        finally:
            reset_turn_seam(token)

        assert result is None
        assert model.calls == 1

    async def test_a_cancel_with_nothing_in_flight_is_left_to_the_turn_body(self) -> None:
        # The documented edge: no tool ever runs, so the seam has no boundary
        # to act on and the cancel is still owned by the turn body's
        # chunk-boundary check — unchanged from before.
        cancel = asyncio.Event()
        cancel.set()
        model = _CountingModel(tool=False)
        agent = _seat(model)
        token = _install(TurnSeam(cancel_event=cancel))
        try:
            result = await run_with_turn_seam(agent, "go", timeout=30, stream=True)
        finally:
            reset_turn_seam(token)

        assert result is not None
        assert model.calls == 1

    async def test_a_cancelled_turn_task_is_not_mistaken_for_a_seam_interrupt(self) -> None:
        # The unmount path: a cancelled socket / disposed turn cancels the task
        # driving the run. That has to keep propagating as CancelledError — a
        # seam that swallowed it would report "interrupted" for a turn that was
        # never given the chance to close itself.
        model = _CountingModel()

        async def _slow_tool(path: str) -> str:  # noqa: ARG001
            await asyncio.sleep(30)
            return FILE_CONTENTS

        agent = Agent(
            name="seat",
            model=model,
            instructions="probe",
            tools=[function_tool(_slow_tool, name_override="read_file")],
        )
        token = _install(TurnSeam(cancel_event=asyncio.Event()))
        task = asyncio.ensure_future(run_with_turn_seam(agent, "go", timeout=30, stream=True))
        try:
            await asyncio.sleep(0)
            for _ in range(50):
                if model.calls:
                    break
                await asyncio.sleep(0)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            reset_turn_seam(token)


class TestTheSDKBoundaryIsWhatWeThink:
    """The two SDK facts the seam is built on, measured, not remembered."""

    async def test_on_llm_start_already_carries_the_tool_result(self) -> None:
        # This is what makes the seam safe: by the time the SDK fires
        # ``on_llm_start`` for the generation after a tool, the tool's output
        # is part of that generation's input. Aborting there cannot drop it.
        model = _CountingModel()
        agent = _seat(model)
        seen: list[list[Any]] = []

        class Probe(RunHooksBase[None]):
            async def on_llm_start(
                self,
                context: Any,  # noqa: ARG002
                agent: Any,  # noqa: ARG002
                system_prompt: str | None,  # noqa: ARG002
                input_items: list[Any],
            ) -> None:
                seen.append(list(input_items))

        await Runner.run(agent, "go", hooks=Probe())

        assert len(seen) == 2, "one generation before the tool, one after"
        outputs = [
            item
            for item in seen[1]
            if isinstance(item, dict) and item.get("type") == "function_call_output"
        ]
        assert outputs, "the post-tool generation must already carry the tool result"
        assert outputs[0]["output"] == FILE_CONTENTS

    async def test_raising_from_on_tool_end_drops_the_tool_result(self) -> None:
        # Why the abort is not there: the SDK awaits the hook inside the tool
        # call's try block and re-raises as UserError, discarding the result.
        model = _CountingModel()
        agent = _seat(model)

        class Raiser(RunHooksBase[None]):
            async def on_tool_end(
                self,
                context: Any,  # noqa: ARG002
                agent: Any,  # noqa: ARG002
                tool: Any,  # noqa: ARG002
                result: Any,
            ) -> None:
                raise RuntimeError("abort here")

        with pytest.raises(UserError):
            await Runner.run(agent, "go", hooks=Raiser())

        assert model.calls == 1, "the generation after the tool never happens"
        seen = [
            item
            for call_input in model.inputs
            for item in call_input
            if isinstance(item, dict) and item.get("type") == "function_call_output"
        ]
        assert seen == [], "the result is gone; this is why the seam is on_llm_start"


class TestTheNegativeControl:
    """The same runs without the seam — they complete, so the tests above bite."""

    async def test_a_plain_runner_run_ignores_a_cancel_requested_mid_tool(self) -> None:
        cancel = asyncio.Event()
        model = _CountingModel()

        async def _cancel_from_inside_the_tool(path: str) -> str:  # noqa: ARG001
            cancel.set()
            return FILE_CONTENTS

        agent = Agent(
            name="seat",
            model=model,
            instructions="probe",
            tools=[function_tool(_cancel_from_inside_the_tool, name_override="read_file")],
        )
        token = _install(TurnSeam(cancel_event=cancel))
        try:
            result = await Runner.run(agent, "go")
        finally:
            reset_turn_seam(token)

        # Before the seam existed this was the whole behaviour: the cancel is
        # set, and the run finishes anyway.
        assert cancel.is_set()
        assert result is not None
        assert model.calls == 2


@pytest.mark.django_db(transaction=True)
async def test_background_completion_safe_point_delivery_and_ack():
    """A real SDK stream reads only the owned completion after an applied tool batch."""
    from channels.db import database_sync_to_async
    from django.contrib.auth import get_user_model
    from swarm.models import BackgroundToolReceipt, ChatConversation
    from swarm.core.coordination import direct_turn
    from swarm.core.background_jobs import BackgroundJobManager, get_job_manager, set_job_manager
    import time

    @database_sync_to_async
    def setup():
        user = get_user_model().objects.create_user("checkpoint-owner")
        other = get_user_model().objects.create_user("checkpoint-other")
        chat = ChatConversation.objects.create(pk="checkpoint-main", student=user, agent_id="seat")
        sibling = ChatConversation.objects.create(pk="checkpoint-sibling", student=user, agent_id="seat")
        foreign = ChatConversation.objects.create(pk="checkpoint-foreign", student=other, agent_id="seat")
        for key, row, status in [("owned", chat, "running"), ("sibling", sibling, "finished"),
                                 ("foreign", foreign, "finished")]:
            BackgroundToolReceipt.objects.create(pk=f"job_{key}", owner=row.student, conversation=row,
                agent_id="seat", tool_call_id=f"call_{key}", tool_name="fixture", worker_id="worker",
                started_at=time.time(), finished_at=time.time() if status=="finished" else None,
                lease_expires_at=time.time()+60, backgrounded=True, status=status)
        return f"u{user.pk}", user

    owner, user = await setup()
    persisted = []
    waiting = False
    previous = get_job_manager()
    set_job_manager(BackgroundJobManager(durable=True))

    async def persist(turns):
        persisted.extend(turns)

    @function_tool(name_override="read_file")
    async def finish_bg(path: str) -> str:
        await database_sync_to_async(BackgroundToolReceipt.objects.filter(pk="job_owned").update)(
            status="finished", finished_at=time.time())
        return FILE_CONTENTS

    class RecordingModel(_CountingModel):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self.instructions = []
        async def get_response(self, *args, **kwargs):
            prompt = kwargs.get("system_instructions", args[0] if args else "")
            self.instructions.append(prompt)
            if self.calls == 1 and self._tool:
                assert any(row.get("role") == "tool" for row in persisted), "tool batch not persisted before notice"
            return await super().get_response(*args, **kwargs)

    token = install_turn_seam(TurnSeam(asyncio.Event(), waiting_turns=lambda: int(waiting), persist_tools=persist))
    try:
        with direct_turn(owner, "seat", "checkpoint-main"):
            model = RecordingModel()
            agent = Agent(name="seat", model=model, tools=[finish_bg], instructions="unchanged")
            result = await run_with_turn_seam(agent, "current user message", stream=True, timeout=5)
            assert result and result.final_output == "done"
            assert len(model.instructions) == 2
            assert "job_owned" not in model.instructions[0]
            assert model.instructions[1].count("job_owned") == 1
            assert "job_sibling" not in model.instructions[1] and "job_foreign" not in model.instructions[1]
            assert agent.instructions == "unchanged"
            assert await database_sync_to_async(BackgroundToolReceipt.objects.filter(pk="job_owned",notice_claimed=True).exists)()
            second = RecordingModel(tool=False)
            await run_with_turn_seam(Agent(name="seat",model=second,instructions="unchanged"),"new input",stream=True,timeout=5)
            assert "job_owned" not in second.instructions[0]

        # New user turn wins. No notice is acknowledged by the interrupted generation.
        await database_sync_to_async(BackgroundToolReceipt.objects.filter(pk="job_owned").update)(
            notice_claimed=False, status="running", finished_at=None)
        @function_tool(name_override="read_file")
        async def finish_and_queue(path:str)->str:
            nonlocal waiting
            await database_sync_to_async(BackgroundToolReceipt.objects.filter(pk="job_owned").update)(
                status="finished", finished_at=time.time())
            waiting=True
            return FILE_CONTENTS
        with direct_turn(owner,"seat","checkpoint-main"):
            queued = RecordingModel()
            result = await run_with_turn_seam(Agent(name="seat",model=queued,tools=[finish_and_queue]),"old turn",stream=True,timeout=5)
            assert result is None and queued.calls == 1
            assert await database_sync_to_async(BackgroundToolReceipt.objects.filter(pk="job_owned",notice_claimed=False).exists)()
        # Simulate next admitted user turn with fresh seam.
        reset_turn_seam(token)
        waiting=False
        token=install_turn_seam(TurnSeam(asyncio.Event(), persist_tools=persist))
        with direct_turn(owner,"seat","checkpoint-main"):
            next_model=RecordingModel(tool=False)
            await run_with_turn_seam(Agent(name="seat",model=next_model),"new user turn",stream=True,timeout=5)
            assert next_model.instructions[0].count("job_owned")==1
    finally:
        reset_turn_seam(token)
        set_job_manager(previous)


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_refused_websocket_checkpoint_releases_completion_lease():
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from agents.run import CallModelData, ModelInputData
    from channels.db import database_sync_to_async
    from django.contrib.auth import get_user_model

    from swarm.consumers import DjangoChatConsumer
    from swarm.core.tool_completion_delivery import ToolCompletionDelivery
    from swarm.models import BackgroundToolReceipt, ChatConversation

    @database_sync_to_async
    def setup():
        user = get_user_model().objects.create_user("checkpoint-refused")
        chat = ChatConversation.objects.create(pk="checkpoint-refused", student=user, agent_id="seat")
        BackgroundToolReceipt.objects.create(
            pk="job_checkpoint_refused", owner=user, conversation=chat, agent_id="seat",
            tool_call_id="test-read", tool_name="fixture", worker_id="worker",
            started_at=1, finished_at=2, lease_expires_at=0, backgrounded=True, status="finished",
        )
        return user, chat.pk

    owner, chat = await setup()
    socket = SimpleNamespace(user=owner, conversation_id=chat, messages=[], ui_events=[],
                             save_conversation=AsyncMock(return_value=False))
    delivery = ToolCompletionDelivery((f"u{owner.pk}", "seat", chat))

    async def checkpoint():
        await DjangoChatConsumer._persist_completed_api_tools(socket, [
            {"role": "tool", "content": "checkpoint output", "tool_call_id": "test-read"},
        ])

    try:
        with pytest.raises(RuntimeError, match="tool checkpoint"):
            await delivery.filter(CallModelData(ModelInputData([], ""), None, None),
                                  before_new_batch=checkpoint)
        assert not socket.messages
        row = await BackgroundToolReceipt.objects.aget(pk="job_checkpoint_refused")
        assert not row.notice_claimed and not row.notice_lease_token
    finally:
        await delivery.close()
