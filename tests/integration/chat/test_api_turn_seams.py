"""Semantic API seams measured with the installed SDK and a local model."""

import asyncio
from typing import Any

import pytest
from agents import Agent, function_tool
from agents.items import ModelResponse
from agents.models.interface import Model
from agents.usage import Usage
from openai.types.responses import (
    Response,
    ResponseCompletedEvent,
    ResponseFunctionToolCall,
    ResponseOutputMessage,
    ResponseOutputText,
    ResponseTextDeltaEvent,
)

from swarm.core.turn_seam import TurnSeam, install_turn_seam, reset_turn_seam, run_with_turn_seam


class StreamingModel(Model):
    def __init__(self, *, calls=None, entered=None, finish=None):
        self.calls = calls or []
        self.entered = entered
        self.finish = finish
        self.inputs = []
        self.generations = 0
        self.nonstream_generations = 0

    async def get_response(self, *args, **kwargs):
        self.nonstream_generations += 1
        return self.response(kwargs["input"] if "input" in kwargs else args[1])

    def response(self, input):
        self.generations += 1
        self.inputs.append(list(input))
        output = self.calls if self.generations == 1 and self.calls else [
            ResponseOutputMessage(
                id="answer", role="assistant", type="message", status="completed",
                content=[ResponseOutputText(type="output_text", text="done", annotations=[])],
            )
        ]
        return ModelResponse(output=output, usage=Usage(), response_id="response")

    async def stream_response(self, *args, **kwargs):
        response = self.response(args[1])
        yield ResponseTextDeltaEvent(
            type="response.output_text.delta", delta="working", item_id="answer",
            output_index=0, content_index=0, sequence_number=1, logprobs=[],
        )
        if self.entered:
            self.entered.set()
        if self.finish:
            await self.finish.wait()
        yield ResponseCompletedEvent(
            type="response.completed", sequence_number=2,
            response=Response.model_construct(
                id=response.response_id, output=response.output, usage=None,
            ),
        )


def call(id="call_one", name="work"):
    return ResponseFunctionToolCall(
        type="function_call", call_id=id, name=name, arguments="{}",
    )


@pytest.mark.asyncio
async def test_queued_api_run_reads_semantic_stream_completion():
    entered, finish = asyncio.Event(), asyncio.Event()
    waiting = 0
    model = StreamingModel(entered=entered, finish=finish)
    token = install_turn_seam(TurnSeam(asyncio.Event(), lambda: waiting))
    task = asyncio.create_task(run_with_turn_seam(Agent(name="seat", model=model), "first", stream=True))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        waiting = 1
        assert not task.done()
        finish.set()
        result = await asyncio.wait_for(task, 2)
        assert result.final_output == "done"
        assert model.nonstream_generations == 0
        assert model.generations == 1
    finally:
        finish.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        reset_turn_seam(token)


@pytest.mark.asyncio
async def test_tool_result_saved_before_queued_turn_can_continue():
    entered, finish = asyncio.Event(), asyncio.Event()
    waiting = 0
    saved = []
    model = StreamingModel(calls=[call()])

    async def work():
        entered.set()
        await finish.wait()
        return "actual tool result"

    async def persist(turns):
        saved.extend(turns)

    cancel = asyncio.Event()
    token = install_turn_seam(TurnSeam(cancel, lambda: waiting, persist))
    task = asyncio.create_task(run_with_turn_seam(
        Agent(name="worker", model=model, tools=[function_tool(work)]), "first", stream=True,
    ))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        waiting = 1
        finish.set()
        assert await asyncio.wait_for(task, 2) is None
        assert model.generations == 1
        assert cancel.is_set()
        assert [row["role"] for row in saved] == ["assistant", "tool"]
        assert saved[0]["tool_calls"][0]["id"] == saved[1]["tool_call_id"] == "call_one"
        assert saved[1]["content"] == "actual tool result"
        assert saved[1]["produced_by"] == "worker"
    finally:
        finish.set()
        if not task.done():task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        reset_turn_seam(token)


@pytest.mark.asyncio
async def test_generation_end_prevents_not_yet_started_tools():
    entered, finish = asyncio.Event(), asyncio.Event()
    waiting = 0
    invocations = []
    model = StreamingModel(calls=[call()], entered=entered, finish=finish)

    async def work():
        invocations.append(True)
        return "too late"

    token = install_turn_seam(TurnSeam(asyncio.Event(), lambda: waiting))
    task = asyncio.create_task(run_with_turn_seam(
        Agent(name="worker", model=model, tools=[function_tool(work)]), "first", stream=True,
    ))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        waiting = 1
        finish.set()
        assert await asyncio.wait_for(task, 2) is None
        assert invocations == []
        assert model.generations == 1
    finally:
        finish.set()
        if not task.done():task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        reset_turn_seam(token)


@pytest.mark.asyncio
async def test_parallel_tools_finish_without_abandoning_sibling():
    entered = [asyncio.Event(), asyncio.Event()]
    finish = [asyncio.Event(), asyncio.Event()]
    completed = []
    waiting = 0
    saved = []
    model = StreamingModel(calls=[call("call_one", "first"), call("call_two", "second")])

    async def first():
        entered[0].set()
        await finish[0].wait()
        completed.append("first")
        return "one"

    async def second():
        entered[1].set()
        await finish[1].wait()
        completed.append("second")
        return "two"

    async def persist(turns):saved.extend(turns)

    token = install_turn_seam(TurnSeam(asyncio.Event(), lambda: waiting, persist))
    task = asyncio.create_task(run_with_turn_seam(
        Agent(name="worker", model=model, tools=[function_tool(first), function_tool(second)]),
        "first", stream=True,
    ))
    try:
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in entered)), 2)
        waiting = 1
        finish[0].set()
        for _ in range(10):await asyncio.sleep(0)
        assert completed == ["first"]
        assert not task.done()
        finish[1].set()
        assert await asyncio.wait_for(task, 2) is None
        assert completed == ["first", "second"]
        assert [row["content"] for row in saved if row["role"] == "tool"] == ["one", "two"]
        assert model.generations == 1
    finally:
        for event in finish:event.set()
        if not task.done():task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        reset_turn_seam(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("timeout", [None, 0.1])
async def test_disconnect_and_timeout_cleanup_background_sdk_tasks(timeout):
    entered, cleaned = asyncio.Event(), asyncio.Event()
    hold = asyncio.Event()
    model = StreamingModel(calls=[call()])

    async def work():
        entered.set()
        try:await hold.wait()
        finally:cleaned.set()
        return "never"

    token = install_turn_seam(TurnSeam(asyncio.Event()))
    task = asyncio.create_task(run_with_turn_seam(
        Agent(name="worker", model=model, tools=[function_tool(work)]), "first", stream=True,
        timeout=timeout,
    ))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        if timeout is None:task.cancel()
        with pytest.raises(asyncio.CancelledError if timeout is None else TimeoutError):
            await asyncio.wait_for(task, 2)
        assert cleaned.is_set()
        assert model.generations == 1
    finally:
        hold.set()
        if not task.done():task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        reset_turn_seam(token)


@pytest.mark.asyncio
async def test_nonstreaming_run_ignores_queue_without_changing_client_path():
    model = StreamingModel(calls=[call()])
    invocations=[]

    async def work():
        invocations.append(True)
        return "result"

    cancel=asyncio.Event()
    token=install_turn_seam(TurnSeam(cancel, lambda: 1))
    try:
        result=await run_with_turn_seam(
            Agent(name="worker",model=model,tools=[function_tool(work)]), "first", stream=False,
        )
    finally:reset_turn_seam(token)
    assert result.final_output == "done"
    assert model.nonstream_generations == model.generations == 2
    assert invocations == [True]
    assert not cancel.is_set()


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_consumer_saves_tool_then_queued_user_once_and_resumes_context(test_user):
    import json
    from unittest.mock import AsyncMock, patch

    from channels.db import database_sync_to_async

    from swarm.consumers import DjangoChatConsumer
    from swarm.core.chat_db import turn_from_row
    from swarm.core.chat_store import _normalize_messages
    from swarm.core.kind_bases import ApiKindBase
    from swarm.core.time_awareness import TIMEZONE_CONTEXT_PREFIX
    from swarm.models import ChatMessage

    entered, finish = asyncio.Event(), asyncio.Event()
    models = [StreamingModel(calls=[call()]), StreamingModel(), StreamingModel()]
    available=list(models)

    async def work():
        entered.set()
        await finish.wait()
        return "canonical result"

    class ApiFixture(ApiKindBase):
        def __init__(self):
            self.blueprint_id="chatbot"
            self._params={}
            self._config={}

        def create_starting_agent(self, mcp_servers=None):
            return Agent(name="worker", model=available.pop(0), tools=[function_tool(work)])

    socket=DjangoChatConsumer()
    socket.base_send=AsyncMock()
    socket.user=test_user
    socket.scope={"user":test_user}
    socket.conversation_id="api-seam-transcript"
    socket.default_blueprint="chatbot"
    socket.active_agent="chatbot"
    socket.messages=[]
    socket.ui_events=[]

    @database_sync_to_async
    def rows():
        return [turn_from_row(row) for row in ChatMessage.objects.filter(
            conversation__conversation_id=socket.conversation_id,
            conversation__student=test_user,
        ).order_by("timestamp","id")]

    async def send(message):
        await socket.receive(json.dumps({"message":message,"blueprint":"chatbot"}))

    tasks=[]
    try:
        with patch.object(socket,"send",new_callable=AsyncMock), patch(
            "swarm.views.utils.get_blueprint_instance",new_callable=AsyncMock,return_value=ApiFixture(),
        ), patch("swarm.consumers.render_to_string",return_value="partial"):
            tasks.append(asyncio.create_task(send("alpha")))
            await asyncio.wait_for(entered.wait(), 3)
            tasks.extend([asyncio.create_task(send("beta")),asyncio.create_task(send("gamma"))])
            async def queued():
                while len(socket._waiting_chat_turns.get("chatbot",())) < 2:
                    await asyncio.sleep(0)
            await asyncio.wait_for(queued(), 3)
            assert len(socket._waiting_chat_turns.get("chatbot",())) == 2
            finish.set()
            await asyncio.wait_for(asyncio.gather(*tasks), 5)
        persisted=await rows()
        assert [(row["role"],row["content"]) for row in persisted] == [
            ("user","alpha"),("assistant",""),("tool","canonical result"),
            ("user","beta"),("assistant","done"),("user","gamma"),("assistant","done"),
        ]
        assert persisted[1]["tool_calls"][0]["id"] == persisted[2]["tool_call_id"] == "call_one"
        assert _normalize_messages(persisted)[2]["tool_call_id"] == "call_one"
        # The resumed model input is the open tool chain plus the timezone
        # system row prepare_turn_messages inserts. The pre-awareness shape
        # (one leading untyped row) is the regression, so it is not accepted.
        items = models[1].inputs[0]
        assert [item.get("type") for item in items] == [
            None, None, "function_call", "function_call_output", None,
        ]
        assert items[0]["role"] == "system"
        assert str(items[0]["content"]).startswith(TIMEZONE_CONTEXT_PREFIX)
        assert items[1]["role"] == "user" and str(items[1]["content"]).endswith("alpha")
        assert items[3]["call_id"] == "call_one"
        assert items[3]["output"] == "canonical result"
        assert items[4]["role"] == "user" and str(items[4]["content"]).endswith("beta")
        assert [row["content"] for row in persisted if row["role"]=="user"] == ["alpha","beta","gamma"]
        assert [model.generations for model in models] == [1,1,1]
        assert not socket._waiting_chat_turns
    finally:
        finish.set()
        for task in tasks:
            if not task.done():task.cancel()
        await asyncio.gather(*tasks,return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol", ["responses", "chat-completions"])
async def test_real_protocol_adapters_request_stream_and_preserve_tool_output(protocol):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from agents.models.openai_responses import OpenAIResponsesModel
    from openai.types.chat import ChatCompletionChunk

    entered, finish = asyncio.Event(), asyncio.Event()
    waiting=0
    saved=[]

    async def stream():
        if protocol == "responses":
            yield ResponseCompletedEvent(
                type="response.completed", sequence_number=1,
                response=Response.model_construct(id="response", output=[call()], usage=None),
            )
        else:
            yield ChatCompletionChunk(
                id="chunk",created=0,model="fixture",object="chat.completion.chunk",
                choices=[{"index":0,"finish_reason":"tool_calls","delta":{
                    "role":"assistant","tool_calls":[{
                        "index":0,"id":"call_one","type":"function",
                        "function":{"name":"work","arguments":"{}"},
                    }],
                }}],
            )

    create=AsyncMock(side_effect=lambda **kwargs:stream())
    client=SimpleNamespace(
        base_url="fixture",responses=SimpleNamespace(create=create),
        chat=SimpleNamespace(completions=SimpleNamespace(create=create)),
    )
    model=(OpenAIResponsesModel if protocol == "responses" else OpenAIChatCompletionsModel)(
        model="fixture",openai_client=client,
    )

    async def work():
        entered.set()
        await finish.wait()
        return "protocol result"

    async def persist(turns):saved.extend(turns)

    token=install_turn_seam(TurnSeam(asyncio.Event(),lambda:waiting,persist))
    task=asyncio.create_task(run_with_turn_seam(
        Agent(name="worker",model=model,tools=[function_tool(work)]), "first",stream=True,
    ))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        waiting=1
        finish.set()
        assert await asyncio.wait_for(task, 2) is None
        assert create.await_count == 1
        assert create.call_args.kwargs["stream"] is True
        assert saved[1]["content"] == "protocol result"
        assert saved[1]["tool_call_id"] == "call_one"
    finally:
        finish.set()
        if not task.done():task.cancel()
        await asyncio.gather(task,return_exceptions=True)
        reset_turn_seam(token)
