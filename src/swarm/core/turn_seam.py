"""Yield a streaming API turn at a semantic generation/tool boundary.

The SDK producer may start the next generation before its consumer reads a
queued tool-output event. Run hooks hold that boundary until the event consumer
has saved the applied results. Tool-end hooks never raise: the SDK treats such
an exception as a failed tool and discards its output.

Parallel tools already in flight finish as a batch. No sibling is abandoned to
make the next user message appear sooner. Non-streaming calls use Runner.run
unchanged; CLI and remote subprocesses do not use this mechanism.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from contextvars import ContextVar, Token
from dataclasses import dataclass
from typing import Any

from agents.lifecycle import RunHooksBase


class TurnInterrupted(Exception):
    """Private control flow at a completed SDK boundary, never a tool error."""


@dataclass(frozen=True)
class TurnSeam:
    cancel_event: asyncio.Event
    waiting_turns: Callable[[], int] = lambda: 0
    persist_tools: Callable[[list[dict[str, Any]]], Awaitable[None]] | None = None

    def interrupted(self) -> bool:
        return self.cancel_event.is_set() or self.waiting_turns() > 0

    def request_interrupt(self) -> None:
        self.cancel_event.set()


_CURRENT_SEAM: ContextVar[TurnSeam | None] = ContextVar("swarm_turn_seam", default=None)


def install_turn_seam(seam: TurnSeam | None) -> Token:
    return _CURRENT_SEAM.set(seam)


def reset_turn_seam(token: Token) -> None:
    _CURRENT_SEAM.reset(token)


def current_turn_seam() -> TurnSeam | None:
    return _CURRENT_SEAM.get()


class _SeamRunHooks(RunHooksBase[None]):
    """Synchronize the SDK producer with its semantic-event consumer."""

    def __init__(self, seam: TurnSeam, delivery=None) -> None:
        self.seam = seam
        self.delivery = delivery
        self.generation_applied = asyncio.Event()
        self.tools_applied = asyncio.Event()
        self.expected_tools: set[str] = set()
        self.completed_tools: set[str] = set()
        self.stop_generation = False
        self.persist_completed: Callable[[], Awaitable[None]] | None = None

    async def on_llm_start(self, context, agent, system_prompt, input_items) -> None:
        if self.expected_tools:
            await self.tools_applied.wait()
            if self.seam.interrupted():
                await self.persist_completed()
                self.seam.request_interrupt()
                raise TurnInterrupted("completed tool results applied")
        self.generation_applied.clear()
        self.tools_applied.clear()
        self.expected_tools.clear()
        self.completed_tools.clear()
        self.stop_generation = False

    async def on_llm_end(self, context, agent, response) -> None:
        # response.completed is already queued; wait for the consumer to read
        # it before the SDK starts any newly requested tool or handoff.
        await self.generation_applied.wait()
        if self.delivery is not None:
            await self.delivery.acknowledge()
        if self.stop_generation:
            await self.persist_completed()
            self.seam.request_interrupt()
            raise TurnInterrupted("generation completed before tool invocation")

    def generation_finished(self, response) -> None:
        self.expected_tools = {
            item.call_id for item in response.output
            if getattr(item, "type", None) == "function_call"
        }
        self.stop_generation = bool(self.expected_tools) and self.seam.interrupted()
        self.generation_applied.set()


def _completed_tool_turns(items: list[Any]) -> list[dict[str, Any]]:
    """Pair actual SDK function calls and applied outputs, excluding partial text."""
    calls = {}
    outputs = {}
    for item in items:
        raw = item.to_input_item()
        call_id = raw.get("call_id")
        if not call_id:
            continue
        if raw.get("type") == "function_call":
            calls[call_id] = (raw, getattr(item.agent, "name", ""))
        elif raw.get("type") == "function_call_output":
            outputs[call_id] = raw
    turns = []
    for call_id, (call, producer) in calls.items():
        output = outputs.get(call_id)
        if output is None:
            continue
        turns.extend([
            {"role": "assistant", "content": "", "produced_by": producer,
             "tool_calls": [{"id": call_id, "type": "function", "function": {
                 "name": call["name"], "arguments": call["arguments"],
             }}]},
            {"role": "tool", "content": str(output["output"]),
             "tool_call_id": call_id, "name": call["name"], "produced_by": producer},
        ])
    return turns


class _DeliveryRunHooks(RunHooksBase[None]):
    """Preserve ChatJob lifecycle hooks; acknowledgement needs a real response."""
    def __init__(self, delivery, previous=None):
        self.delivery = delivery
        self.previous = previous

    async def on_llm_start(self, *args):
        if self.previous is not None:
            await self.previous.on_llm_start(*args)

    async def on_llm_end(self, *args):
        if self.previous is not None:
            await self.previous.on_llm_end(*args)
        await self.delivery.acknowledge()


async def run_with_turn_seam(
    agent: Any, instruction: Any, *, timeout: float | None = None, stream: bool = False,
) -> Any:
    """Run the API SDK, with queue handover enabled only for streaming calls."""
    from agents import Runner, RunConfig
    from swarm.core.tool_completion_delivery import current_delivery
    from swarm.core.background_idle_wake import target

    delivery = current_delivery()
    if target() is not None and delivery is None:
        raise RuntimeError("Completion wake requires a durable owned outbox.")

    async def first_only_filter(data):
        # A non-seam SDK run has no durable post-tool recorder. Do not inject
        # newly completed events mid-run on that path.
        return await delivery.filter(data, allow_new=delivery.calls == 0)

    if not stream:
        from swarm.core.job_lifecycle import current_job_hooks

        hooks = current_job_hooks()
        if delivery is not None:
            hooks = _DeliveryRunHooks(delivery, hooks)
        kwargs = {"hooks": hooks} if hooks is not None else {}
        if delivery is not None:
            kwargs["run_config"] = RunConfig(call_model_input_filter=first_only_filter,
                                               tracing_disabled=target() is not None)
        try:
            run = Runner.run(agent, instruction, **kwargs)
            result = await asyncio.wait_for(run, timeout) if timeout is not None else await run
            if target() is not None:
                from swarm.core.background_idle_wake import validate_wake_response
                validate_wake_response(getattr(result,"final_output",None))
                await delivery.acknowledge(wake_final=True)
            return result
        finally:
            if delivery is not None:
                await delivery.close()

    seam = current_turn_seam()
    hooks = _SeamRunHooks(seam, delivery) if seam is not None else None
    kwargs = {}
    if hooks:
        kwargs["hooks"] = hooks
    elif delivery is not None:
        kwargs["hooks"] = _DeliveryRunHooks(delivery)

    async def safe_filter(data):
        if hooks is None:
            return await first_only_filter(data)
        if hooks.expected_tools:
            # The SDK calls this filter after assembling its input but before
            # on_llm_start. Wait for the existing stream consumer's batch seam.
            await hooks.tools_applied.wait()
            if seam.interrupted():
                return data.model_data  # on_llm_start yields to the queued user
            if seam.persist_tools is None:
                return await delivery.filter(data, allow_new=False)
            return await delivery.filter(data, before_new_batch=persist_completed)
        if seam.interrupted():
            return data.model_data
        return await delivery.filter(data)

    if delivery is not None:
        kwargs["run_config"] = RunConfig(call_model_input_filter=safe_filter)
    result = Runner.run_streamed(agent, instruction, **kwargs)
    interrupted = False
    saved_tools: set[str] = set()

    async def persist_completed():
        if seam is None or seam.persist_tools is None:
            return
        turns = _completed_tool_turns(result.new_items)
        fresh = []
        ids = set()
        for call, output in zip(turns[::2], turns[1::2]):
            call_id = output["tool_call_id"]
            if call_id not in saved_tools:
                fresh.extend([call, output])
                ids.add(call_id)
        if fresh:
            await seam.persist_tools(fresh)
            saved_tools.update(ids)

    if hooks is not None:
        hooks.persist_completed = persist_completed

    async def drain():
        nonlocal interrupted
        try:
            async with aclosing(result.stream_events()) as events:
                try:
                    async for event in events:
                        if hooks is None:
                            continue
                        if event.type == "raw_response_event" and event.data.type == "response.completed":
                            hooks.generation_finished(event.data.response)
                        elif event.type == "run_item_stream_event" and event.name in {
                            "tool_output", "handoff_occured",
                        }:
                            raw = event.item.to_input_item()
                            if raw.get("type") != "function_call_output":
                                continue
                            hooks.completed_tools.add(raw["call_id"])
                            if hooks.expected_tools <= hooks.completed_tools:
                                hooks.tools_applied.set()
                except BaseException:
                    result.cancel()
                    raise
            # stop_on_first_tool can finish without another on_llm_start.
            if hooks is not None and hooks.completed_tools and seam.interrupted():
                await persist_completed()
                seam.request_interrupt()
                interrupted = True
        except TurnInterrupted:
            interrupted = True

    task = asyncio.create_task(drain())
    try:
        done, _ = await asyncio.wait({task}, timeout=timeout)
        if not done:
            raise TimeoutError("streaming API run timed out")
        await task
    finally:
        result.cancel()
        if not task.done():
            # Cancel the producer first. The SDK's iterator waits for that
            # producer in its finally, and otherwise can hang on disconnect.
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if delivery is not None:
            await delivery.close()
    return None if interrupted else result
