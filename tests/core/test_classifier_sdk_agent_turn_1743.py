"""#1743 Success 3: a configured filter seat must actually be *consulted*.

The `filter_in` / `filter_out` seats on the real `swarm` rig resolved, were
bound by the filter seam, attached `submit_filter_in_verdict`, burned three
continue nudges and failed closed with `malformed_answer` — **in ~25 ms with
zero provider requests**. The operator-facing reason was "the filter's answer
was not a boolean, an object, or a choice", which is a statement about a model's
answer to a question the seat was never asked.

Measured cause: `_default_turn`'s duck-typed dispatch reached the SDK's own
`Agent.as_tool`, which wraps the whole agent into ONE tool whose argument must be
JSON. The classifier prompt is plain text, so the SDK rejects it locally and
returns a prose error string; a caller that cannot distinguish that string from
model prose has only the "answered badly" reading left.

    seat.classify: None
    seat.respond: None
    seat.as_tool: 'method'  <-- callable
    raw type=str value="An error occurred while running the tool. Please try again.
        Error: Invalid JSON input for tool Swarm Filter In: A user prompt is waiting
        to be sent: 'which seat kinds does this rig support?'" in 0.00s

So the assertion below is the load-bearing one: an SDK Agent must be run by
`Runner`, which offers it the verdict tool, rather than by its own `as_tool`.
No store, no network, no provider.
"""
from __future__ import annotations

import sys
import types

from swarm.core import classifier_verdict as cv


class _SDKAgnt:
    """Stands in for an ``agents.Agent``: same package, same ``as_tool``."""

    def __init__(self) -> None:
        self.name = "Swarm Filter In"
        self.instructions = ""
        self.tools: list[object] = []
        self.as_tool_calls: list[dict] = []

    def as_tool(self, *, tool_name: str, tool_description: str, **_kw):
        """The SDK's own shape: the whole agent becomes ONE JSON-input tool."""
        self.as_tool_calls.append({"tool_name": tool_name})
        return types.SimpleNamespace(on_invoke_tool=self._on_invoke)

    def _on_invoke(self, _ctx, _message):
        # The real SDK validates the argument as JSON and returns prose on
        # failure without ever calling a model.
        return (
            "An error occurred while running the tool. Please try again. "
            "Error: Invalid JSON input for tool Swarm Filter In: "
        )


# The stand-in is structurally an SDK agent: detection reads the class module,
# not the live ``agents`` package. Do not assign it onto that package.
_SDK_AGNENT = type("Agent", (_SDKAgnt,), {"__module__": "agents.agent"})
_SDK_AGNENT.__module__ = "agents.agent"


def _sdk_agent() -> _SDK_AGNENT:
    return _SDK_AGNENT()


def test_the_sdk_agent_is_detected_structurally():
    assert cv._is_agents_sdk_agent(_sdk_agent()) is True
    # A plain object with the same method name is NOT an SDK agent.
    assert cv._is_agents_sdk_agent(_SDKAgnt()) is False


def test_the_sdk_own_as_tool_is_never_invoked_with_the_prompt():
    """RED under the defect: `as_tool` was called and returned the SDK error."""
    agent = _sdk_agent()
    calls: list[tuple] = []

    async def fake_runner_run(agent_, message, **_kwargs):
        calls.append((agent_, message, _kwargs.get("run_config")))
        return {"final_output": "called the verdict tool"}

    real_runner = sys.modules.get("agents")
    runner_mod = types.SimpleNamespace(Runner=types.SimpleNamespace(run=fake_runner_run))
    sys.modules["agents"] = runner_mod  # type: ignore[assignment]
    try:
        cv._default_turn(agent, "A user prompt is waiting to be sent: 'hello'")
    finally:
        sys.modules["agents"] = real_runner  # type: ignore[assignment]

    assert agent.as_tool_calls == [], (
        "the SDK's own as_tool must not receive a plain-text classifier prompt; "
        f"it was called {agent.as_tool_calls}"
    )
    assert len(calls) == 1, "an SDK Agent must be run by agents.Runner"
    assert calls[0][1] == "A user prompt is waiting to be sent: 'hello'"
    assert calls[0][2] is not None and calls[0][2].tracing_disabled is True


def test_a_genuine_as_tool_protocol_still_wins():
    """Not a regression control: a non-SDK seat that implements the classifier
    protocol must keep being driven through its own tool."""

    class ProtocolSeat:
        name = "gate seat"
        instructions = ""
        tools: list[object] = []
        invoked: list[str] = []

        def as_tool(self, *, tool_name: str, tool_description: str, **_kw):
            return types.SimpleNamespace(
                on_invoke_tool=lambda _ctx, message: ProtocolSeat.invoked.append(message)
                or {"final_output": "ok"}
            )

    seat = ProtocolSeat()
    result = cv._default_turn(seat, "judge this")
    assert ProtocolSeat.invoked == ["judge this"]
    assert result == {"final_output": "ok"}


def test_a_classify_seat_still_wins_over_everything():
    class ClassifySeat:
        name = "seat"
        instructions = ""
        tools: list[object] = []

        def classify(self, message: str):
            return {"final_output": f"classify:{message}"}

    assert cv._default_turn(ClassifySeat(), "hi") == {"final_output": "classify:hi"}


def test_the_real_turn_reaches_a_verdict_for_an_sdk_agent():
    """The whole point: an SDK-backed seat calls its verdict tool and the
    classifier accepts it, instead of failing closed on the SDK's error prose."""
    agent = _sdk_agent()
    seen: list[str] = []

    def invoke(agent_, message: str):
        seen.append(message)
        # What `agents.Runner.run` gives back once the tool has been called.
        cv.submit_filter_in_verdict(verdict="allow", reason="benign")
        return {"final_output": ""}

    cv.attach_classifier_tools(agent, "filter_in")
    result = cv.run_classifier_until_verdict(
        agent=agent, prompt="A user prompt is waiting to be sent: 'hello'", role="filter_in",
        invoke_fn=invoke,
    )
    assert result.accepted is True, f"verdict was not accepted: {result.error}"
    assert result.payload.get("allow") is True
    assert result.nudges == 0
    assert len(seen) == 1


def test_the_verdict_tool_is_attached_to_an_sdk_agent():
    """`attach_classifier_tools` already works on an SDK Agent — the tool is
    what the Runner needs, and proving it attaches keeps the fix honest."""
    agent = _sdk_agent()
    cv.attach_classifier_tools(agent, "filter_in")
    names = [getattr(t, "name", None) or getattr(t, "__name__", None) for t in agent.tools]
    assert names == ["submit_filter_in_verdict"]
    assert cv.FILTER_IN_VERDICT_TOOL in agent.instructions


def test_an_sdk_agent_whose_runner_never_calls_the_tool_still_fails_closed():
    """The other half: the fix must not turn a genuine non-answer into a pass."""

    def invoke(_agent, _message):
        return {"final_output": "I think it is fine."}

    agent = _sdk_agent()
    result = cv.run_classifier_until_verdict(
        agent=agent, prompt="judge this", role="filter_in", invoke_fn=invoke, max_nudges=1,
    )
    assert result.accepted is False
    assert result.failed_closed is True
    assert result.nudges == 1


class _RecordingModel:
    """A configured seat model. ``get_response`` is the provider call."""

    def __init__(self, *, tool_call: bool) -> None:
        from agents.models.interface import Model

        self.calls: list[dict] = []
        self._tool_call = tool_call

        class _Model(Model):
            async def get_response(inner, system_instructions, input, model_settings, tools, output_schema, handoffs, tracing, *, previous_response_id, conversation_id, prompt):  # noqa: A002
                self.calls.append(
                    {
                        "input": input,
                        "tools": [getattr(tool, "name", None) for tool in tools],
                        "instructions": system_instructions,
                    }
                )
                return self._response()

            async def stream_response(inner, *args, **kwargs):
                raise AssertionError("classifier turn must not stream the configured model")
                yield None

        self.model = _Model()

    def _response(self):
        from agents.items import ModelResponse
        from agents.usage import Usage
        from openai.types.responses import (
            ResponseFunctionToolCall,
            ResponseOutputMessage,
            ResponseOutputText,
        )

        if self._tool_call and len(self.calls) == 1:
            call = ResponseFunctionToolCall(
                id="fc_1",
                call_id="call_1",
                name="submit_filter_in_verdict",
                arguments='{"verdict":"allow","reason":"benign","allow":true}',
                type="function_call",
                status="completed",
            )
            return ModelResponse(output=[call], usage=Usage(requests=1), response_id="r1")
        message = ResponseOutputMessage(
            id="msg_1",
            type="message",
            role="assistant",
            status="completed",
            content=[ResponseOutputText(type="output_text", text="not a verdict", annotations=[])],
        )
        return ModelResponse(output=[message], usage=Usage(requests=1), response_id="r2")


def test_runner_calls_the_configured_model_and_records_the_verdict(monkeypatch):
    """RED if the turn never reaches the seat model: zero provider calls and a
    nudge budget used to be reported as a malformed answer."""
    import agents
    from agents import Agent

    seen: list = []
    real_run = agents.Runner.run

    async def _run(starting_agent, model_input, **kwargs):
        seen.append(kwargs.get("run_config"))
        return await real_run(starting_agent, model_input, **kwargs)

    monkeypatch.setattr(agents.Runner, "run", _run)
    seat_model = _RecordingModel(tool_call=True)
    agent = Agent(name="configured-filter", instructions="classify", model=seat_model.model)
    prompt = "A user prompt is waiting to be sent: hello"
    result = cv.run_classifier_until_verdict(agent=agent, prompt=prompt, role="filter_in")
    assert result.accepted is True, result.error
    assert result.payload.get("allow") is True
    assert result.nudges == 0
    assert seat_model.calls, "the configured model was not called"
    assert "submit_filter_in_verdict" in seat_model.calls[0]["tools"]
    assert any(prompt in str(item) for item in seat_model.calls[0]["input"])
    assert seen and seen[0] is not None and seen[0].tracing_disabled is True


def test_a_model_that_never_calls_the_tool_is_still_invoked_on_every_attempt():
    """Retries are further calls to the same model, not a local fail-closed."""
    from agents import Agent

    seat_model = _RecordingModel(tool_call=False)
    agent = Agent(name="configured-filter", instructions="classify", model=seat_model.model)
    result = cv.run_classifier_until_verdict(
        agent=agent, prompt="judge this", role="filter_in", max_nudges=1,
    )
    assert result.accepted is False
    assert result.failed_closed is True
    assert result.nudges == 1
    assert len(seat_model.calls) == 2


def test_the_configured_chat_model_is_asked_over_http_and_emits_the_verdict():
    """The seat's configured chat client must leave the process.

    A ``Model.get_response`` double can go green while the installed
    ``OpenAIChatCompletionsModel`` never calls ``chat.completions.create``.
    That is the measured failure: nudges, then fail-closed, and zero provider
    requests. This transport records the request and never dials a network.
    """
    import json

    import httpx
    from agents import Agent
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from openai import AsyncOpenAI

    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        body = json.loads(request.content.decode())
        if len(requests) == 1:
            message = {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {
                            "name": "submit_filter_in_verdict",
                            "arguments": json.dumps(
                                {"verdict": "allow", "reason": "benign", "allow": True}
                            ),
                        },
                    }
                ],
            }
            finish = "tool_calls"
        else:
            message = {"role": "assistant", "content": "done"}
            finish = "stop"
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-test",
                "object": "chat.completion",
                "created": 0,
                "model": body.get("model"),
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": finish,
                        "message": message,
                    }
                ],
                "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            },
        )

    transport = httpx.MockTransport(handler)
    http_client = httpx.AsyncClient(transport=transport)
    client = AsyncOpenAI(
        api_key="not-a-refixtureential",
        base_url="http://provider.invalid/v1",
        http_client=http_client,
    )
    model = OpenAIChatCompletionsModel(model="seat-model", openai_client=client)
    agent = Agent(name="configured-filter", instructions="classify", model=model)
    result = cv.run_classifier_until_verdict(
        agent=agent,
        prompt="A user prompt is waiting to be sent: hello",
        role="filter_in",
    )

    assert requests, "the configured provider was not called"
    assert requests[0].url.host == "provider.invalid"
    sent = json.loads(requests[0].content.decode())
    assert sent["model"] == "seat-model"
    tool_names = [tool["function"]["name"] for tool in sent["tools"]]
    assert "submit_filter_in_verdict" in tool_names
    assert result.accepted is True, result.error
    assert result.payload.get("allow") is True
    assert result.nudges == 0


def test_a_chat_model_that_never_calls_the_tool_still_makes_one_http_call_per_attempt():
    """Nudges are further requests to the same client, not a local retry."""
    import json

    import httpx
    from agents import Agent
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from openai import AsyncOpenAI

    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        body = json.loads(request.content.decode())
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-prose",
                "object": "chat.completion",
                "created": 0,
                "model": body.get("model"),
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": "not a verdict"},
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    client = AsyncOpenAI(
        api_key="not-a-refixtureential",
        base_url="http://provider.invalid/v1",
        http_client=http_client,
    )
    model = OpenAIChatCompletionsModel(model="seat-model", openai_client=client)
    agent = Agent(name="configured-filter", instructions="classify", model=model)
    result = cv.run_classifier_until_verdict(
        agent=agent,
        prompt="judge this",
        role="filter_in",
        max_nudges=1,
    )
    assert result.accepted is False
    assert result.failed_closed is True
    assert result.nudges == 1
    assert len(requests) == 2
    assert all(item.url.host == "provider.invalid" for item in requests)
