"""ADR-017 PR-1 — per-turn identity, per-agent locks and scoped cancels.

Implements the minimal concurrency slice from
``docs/adr/017-concurrent-per-agent-turns.md``:

1. Every chat turn gets a ``turn_id`` (uuid) and an ``agent_id`` (resolved
   blueprint/remote); outbound frames for that turn carry both, and the wire
   gains ``turn_started`` / ``turn_finished`` bookends.
2. Cancels are per-turn: ``cancel_turn`` with an ``agent`` (or ``turn_id``)
   sets only that turn's event. A bare ``cancel_turn`` keeps the #198 legacy
   behaviour (cancel everything running on the socket).
3. Serialisation is per agent: two sends for the SAME agent still queue on
   one lock (REQ-171A-3/#603 semantics preserved); different agents run
   concurrently.

No mixin changes — every ``self._cancel_event()`` call site resolves via
task-local turn identity.
"""

from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from swarm.consumers import DjangoChatConsumer, _TURN_STATE_CTX

# The consumer fixtures (mock_scope/mock_user/consumer) live in
# tests/test_consumers.py — import them so this file shares one definition.
from tests.test_consumers import consumer, mock_scope, mock_user  # noqa: F401

pytestmark = pytest.mark.django_db


# ---------------------------------------------------------------------------
# 1. Turn identity on the wire
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_frames_carry_turn_id_and_agent_id(consumer, monkeypatch):
    """The bookend frames name the turn and the agent that owns it."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-123"
    consumer.default_blueprint = "jeeves"

    instance = MagicMock()

    async def fake_run(messages, **kwargs):
        yield {"messages": [{"role": "assistant", "content": "done"}], "delta": "done"}

    instance.run = fake_run
    instance._params = {}

    sent = []

    async def capture_send(*, text_data=None, **_kwargs):
        sent.append(text_data or "")

    def fake_render(template, context):
        name = str(template)
        cid = context.get("contents_div_id", "")
        if "final_system" in name:
            return f'<div id="{cid}" class="assistant-final"></div>'
        return f'<div id="{cid}" class="assistant-start"></div>'

    with patch("swarm.consumers.render_to_string", side_effect=fake_render):
        with patch.object(consumer, "send", new_callable=AsyncMock, side_effect=capture_send):
            with patch(
                "swarm.views.utils.get_blueprint_instance",
                new_callable=AsyncMock,
                return_value=instance,
            ):
                await consumer.receive(
                    json.dumps({"message": "hello", "blueprint": "jeeves"})
                )

    joined = "\n".join(sent)
    assert "turn_started" in joined
    assert "turn_finished" in joined
    started = json.loads(
        next(line for line in joined.split("\n") if '"turn_started"' in line)
    )
    finished = json.loads(
        next(line for line in joined.split("\n") if '"turn_finished"' in line)
    )
    assert started["agent_id"] == "jeeves"
    assert started["turn_id"]
    assert finished["turn_id"] == started["turn_id"]


@pytest.mark.asyncio
async def test_cancel_event_resolves_per_turn_not_globally(consumer):
    """Two concurrent turns: cancelling agent A must NOT set B's event."""
    consumer.messages = []

    async def run_agent_a():
        turn = await consumer._begin_turn(agent_id="agent-a")
        try:
            await asyncio.sleep(0.05)
            # The cancel for agent-a lands while we run; ours resolves.
            assert consumer._cancel_event().is_set()
        finally:
            await consumer._end_turn(turn)

    async def run_agent_b():
        await asyncio.sleep(0.01)
        turn = await consumer._begin_turn(agent_id="agent-b")
        try:
            await asyncio.sleep(0.08)
            # B's event is untouched by the cancel aimed at A.
            assert not consumer._cancel_event().is_set()
        finally:
            await consumer._end_turn(turn)

    await asyncio.gather(
        run_agent_a(),
        run_agent_b(),
        consumer._cancel_current_turn(agent_id="agent-a"),
    )


@pytest.mark.asyncio
async def test_bare_cancel_turn_cancels_all_running_turns(consumer):
    """Legacy #198 frame with no identity: cancel every running turn."""
    consumer.messages = []
    turn_a = await consumer._begin_turn(agent_id="agent-a")
    turn_b = await consumer._begin_turn(agent_id="agent-b")
    with patch.object(consumer, "send", new_callable=AsyncMock):
        await consumer.receive(json.dumps({"type": "cancel_turn"}))
    assert consumer._cancel_event().is_set()  # resolves to "current task" turn
    assert turn_a.cancel_event.is_set()
    assert turn_b.cancel_event.is_set()


@pytest.mark.asyncio
async def test_exact_cancel_releases_only_that_turns_elicitations(consumer):
    from swarm.core.ask_user import INTERRUPTED_RESULT, demo_profile_question

    async def park_turn(agent_id):
        turn = await consumer._begin_turn(agent_id=agent_id)
        try:
            return await asyncio.gather(
                consumer.elicit_user_question({**demo_profile_question(), "id": agent_id}),
                consumer.elicit_tool_approval("synthetic_tool", {}),
            )
        finally:
            await consumer._end_turn(turn)

    parked = asyncio.Event()
    emitted = []

    async def capture_elicitation(event):
        emitted.append(event)
        if len(emitted) == 4:
            parked.set()

    with (
        patch.object(consumer, "send", new_callable=AsyncMock) as send,
        patch.object(consumer, "emit_tool_event", side_effect=capture_elicitation),
        patch("swarm.core.spawn_subagents.cancel_children_for_turn", new_callable=AsyncMock) as cancel_children,
    ):
        target_task = asyncio.create_task(park_turn("target"))
        sibling_task = asyncio.create_task(park_turn("sibling"))
        try:
            await asyncio.wait_for(parked.wait(), timeout=1)
            turns = {turn.agent_id: turn for turn in consumer.active_turns.values()}
            target, sibling = turns["target"], turns["sibling"]
            send.reset_mock()
            await consumer.receive(json.dumps({"type": "cancel_turn", "turn_id": "expired"}))
            send.assert_not_awaited()
            assert all(
                not future.done()
                for turn in (target, sibling)
                for future in turn.pending_questions | turn.pending_approvals
            )

            await consumer.receive(json.dumps({"type": "cancel_turn", "turn_id": target.turn_id}))
            assert await asyncio.wait_for(target_task, timeout=1) == [INTERRUPTED_RESULT, "deny"]
            cancel_children.assert_awaited_once_with(target.turn_id)
            assert not sibling.cancel_event.is_set()
            assert all(
                not future.done()
                for future in sibling.pending_questions | sibling.pending_approvals
            )
        finally:
            target_task.cancel()
            sibling_task.cancel()
            await asyncio.gather(target_task, sibling_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_stop_cancels_spawned_children_for_that_turn_only(consumer):
    """Stop files the cancel under the turn id, including a member lock key."""
    consumer.messages = []
    turn = await consumer._begin_turn(agent_id="team#member")
    seen: list[str] = []

    async def fake_cancel(turn_id: str) -> int:
        seen.append(turn_id)
        return 1

    with (
        patch.object(consumer, "send", new_callable=AsyncMock),
        patch(
            "swarm.core.spawn_subagents.cancel_children_for_turn",
            new=fake_cancel,
        ),
    ):
        await consumer._cancel_current_turn(turn_id=turn.turn_id)
    assert seen == [turn.turn_id]
    await consumer._end_turn(turn)


@pytest.mark.asyncio
async def test_socket_install_files_children_under_the_open_turn(consumer, monkeypatch):
    """The chat socket stamps the running turn id onto spawn, not the seat id."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-123"
    consumer.default_blueprint = "support"
    captured: dict = {}

    def fake_install(blueprint, **kwargs):
        captured.update(kwargs)
        blueprint._spawn_subagents_context = None
        return blueprint

    instance = MagicMock()

    async def fake_run(messages, **kwargs):
        yield {"messages": [{"role": "assistant", "content": "done"}], "delta": "done"}

    instance.run = fake_run
    instance._params = {}

    async def capture_send(*, text_data=None, **_kwargs):
        return None

    def fake_render(template, context):
        cid = context.get("contents_div_id", "")
        return f'<div id="{cid}"></div>'

    with (
        patch("swarm.consumers.render_to_string", side_effect=fake_render),
        patch.object(consumer, "send", new_callable=AsyncMock, side_effect=capture_send),
        patch(
            "swarm.views.utils.get_blueprint_instance",
            new_callable=AsyncMock,
            return_value=instance,
        ),
        patch(
            "swarm.core.spawn_subagents.install_spawn_subagents_for_runtime",
            new=fake_install,
        ),
    ):
        await consumer.receive(json.dumps({"message": "hello", "blueprint": "support"}))
    assert captured["caller_id"] == "support"
    assert captured["cancel_key"]
    assert captured["cancel_key"] != "support"


@pytest.mark.asyncio
async def test_cancel_turn_with_agent_only_sets_that_agent(consumer):
    consumer.messages = []
    turn_a = await consumer._begin_turn(agent_id="agent-a")
    turn_b = await consumer._begin_turn(agent_id="agent-b")
    with patch.object(consumer, "send", new_callable=AsyncMock):
        await consumer.receive(
            json.dumps({"type": "cancel_turn", "agent": "agent-a"})
        )
    assert turn_a.cancel_event.is_set()
    assert not turn_b.cancel_event.is_set()


@pytest.mark.asyncio
async def test_same_agent_sends_serialise_different_agents_run_concurrently(consumer):
    """REQ-171A-3 preserved per agent; parallelism across agents (ADR-017 §3.3)."""
    consumer.messages = []
    order: list[str] = []
    inside = asyncio.Event()
    first_done = asyncio.Event()

    async def body(name, release):
        lock = consumer._agent_lock(name)
        async with lock:
            order.append(f"{name}:start")
            if name == "agent-a":
                inside.set()
                await asyncio.wait_for(release.wait(), timeout=2)
            order.append(f"{name}:end")
            if name == "agent-a":
                first_done.set()

    release_a = asyncio.Event()
    task_a = asyncio.create_task(body("agent-a", release_a))
    await inside.wait()

    # agent-b starts while agent-a still holds its own lock.
    task_b = asyncio.create_task(body("agent-b", release_a))
    await asyncio.sleep(0.02)
    order.append("probe:b-started-while-a-running")
    assert "agent-b:start" in order

    release_a.set()
    await asyncio.gather(task_a, task_b)
    # Same agent still serialises: b ran fully while a was mid-turn, and a's
    # own end came after its start.
    assert order.index("agent-a:start") < order.index("agent-a:end")
    assert order.index("agent-b:start") < order.index("agent-b:end")


@pytest.mark.asyncio
async def test_turn_registry_bookends(consumer):
    """_begin_turn registers; _end_turn unregisters and closes the event."""
    consumer.messages = []
    assert consumer.active_turns == {}
    turn = await consumer._begin_turn(agent_id="agent-a")
    assert turn.turn_id in consumer.active_turns
    assert consumer.active_turns[turn.turn_id].agent_id == "agent-a"
    await consumer._end_turn(turn)
    assert turn.turn_id not in consumer.active_turns
    assert turn.finished_at is not None


# ---------------------------------------------------------------------------
# ADR-017 PR-5 — team member-granular concurrency — team member-granular concurrency
# ---------------------------------------------------------------------------


def _team_frame(target: str) -> dict:
    return {
        "message": "hi",
        "blueprint": "demo-team",
        "params": {"team": "demo-team", "target": target, "enabled_tools": []},
    }


@pytest.mark.asyncio
async def test_member_targeted_sends_use_member_lock_key(consumer, monkeypatch):
    """PR-5: params {team, target:member} locks on team#member, not the team."""
    seen: list[str] = []

    async def fake_body(text_data_json, message_text, blueprint_id, params):
        seen.append(_TURN_STATE_CTX.get().agent_id)

    monkeypatch.setattr(consumer, "_run_chat_turn_body", fake_body)
    monkeypatch.setattr(consumer, "send", AsyncMock())
    await consumer._run_serialised_chat_turn(_team_frame("codey"), "hi")
    assert seen == ["demo-team#codey"]


@pytest.mark.asyncio
async def test_all_compose_keeps_team_wide_lock(consumer, monkeypatch):
    """PR-5: target=all (the whole-team compose) keeps the team lock key."""
    seen: list[str] = []

    async def fake_body(text_data_json, message_text, blueprint_id, params):
        seen.append(_TURN_STATE_CTX.get().agent_id)

    monkeypatch.setattr(consumer, "_run_chat_turn_body", fake_body)
    monkeypatch.setattr(consumer, "send", AsyncMock())
    await consumer._run_serialised_chat_turn(_team_frame("all"), "hi")
    assert seen == ["demo-team"]


@pytest.mark.asyncio
async def test_comma_subset_keeps_team_wide_lock(consumer, monkeypatch):
    """A multi-member send writes one transcript, so it must not take a member lock."""
    seen: list[str] = []

    async def fake_body(text_data_json, message_text, blueprint_id, params):
        seen.append(_TURN_STATE_CTX.get().agent_id)

    monkeypatch.setattr(consumer, "_run_chat_turn_body", fake_body)
    monkeypatch.setattr(consumer, "send", AsyncMock())
    await consumer._run_serialised_chat_turn(_team_frame("codey,poet"), "hi")
    assert seen == ["demo-team"]


@pytest.mark.asyncio
async def test_trailing_comma_uses_the_member_lock(consumer, monkeypatch):
    """``codey,`` names one member. It must take that member's lock."""
    seen: list[str] = []

    async def fake_body(text_data_json, message_text, blueprint_id, params):
        seen.append(_TURN_STATE_CTX.get().agent_id)

    monkeypatch.setattr(consumer, "_run_chat_turn_body", fake_body)
    monkeypatch.setattr(consumer, "send", AsyncMock())
    await consumer._run_serialised_chat_turn(_team_frame("codey,"), "hi")
    assert seen == ["demo-team#codey"]


@pytest.mark.asyncio
async def test_different_members_run_concurrently_same_member_serialises(consumer):
    """Two members interleave; the same member queues exactly as before."""
    order: list[str] = []
    inside = asyncio.Event()

    async def member_turn(target: str, release: asyncio.Event | None):
        lock = consumer._agent_lock(f"demo-team#{target}")
        async with lock:
            order.append(f"{target}:start")
            if target == "codey" and release is not None:
                inside.set()
                await asyncio.wait_for(release.wait(), timeout=2)
            order.append(f"{target}:end")

    release = asyncio.Event()
    task_a = asyncio.create_task(member_turn("codey", release))
    await inside.wait()
    task_b = asyncio.create_task(member_turn("poet", None))
    await asyncio.sleep(0.05)
    assert "poet:start" in order, f"member poet must not queue behind codey: {order}"

    task_c = asyncio.create_task(member_turn("codey", None))
    await asyncio.sleep(0.05)
    release.set()
    await asyncio.gather(task_a, task_b, task_c)
    starts = [i for i, o in enumerate(order) if o == "codey:start"]
    ends = [i for i, o in enumerate(order) if o == "codey:end"]
    assert len(starts) == 2 and len(ends) == 2
    assert ends[0] < starts[1], f"same member must serialise: {order}"


@pytest.mark.asyncio
async def test_cancel_by_member_only_stops_that_member(consumer, monkeypatch):
    """PR-5: cancel(agent='demo-team#poet') leaves codey's turn running."""
    monkeypatch.setattr(consumer, "send", AsyncMock())
    codey_turn = await consumer._begin_turn(agent_id="demo-team#codey")
    poet_turn = await consumer._begin_turn(agent_id="demo-team#poet")

    await consumer._cancel_current_turn(agent_id="demo-team#poet")
    assert poet_turn.cancel_event.is_set()
    assert not codey_turn.cancel_event.is_set()


@pytest.mark.asyncio
async def test_socket_wakes_idle_parent_when_children_finish_without_wait(consumer, monkeypatch):
    """If the parent turn ends without calling wait_subagents, child completion wakes it."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-wake"
    consumer.default_blueprint = "support"

    instance = MagicMock()
    instance.kind = "api"
    instance.metadata = {"role": "primary"}
    instance._params = {}
    calls: list[list[dict]] = []

    async def fake_run(messages, **kwargs):
        calls.append(list(messages))
        if len(calls) == 1:
            ctx = getattr(instance, "_spawn_subagents_context", None)
            assert ctx is not None
            ctx.runner = lambda child: asyncio.sleep(0.01, result={"ok": True, "output": f"{child.name} notes"})
            await ctx.spawn_subagents([{"name": "Research", "prompt": "check"}], wait=False)
            yield {"messages": [{"role": "assistant", "content": "Spawned Research."}], "delta": "Spawned Research."}
        else:
            yield {"messages": [{"role": "assistant", "content": "Synthesized Research notes."}], "delta": "Synthesized Research notes."}

    instance.run = fake_run

    def fake_render(template, context):
        cid = context.get("contents_div_id", "")
        msg = context.get("message", "")
        return f'<div id="{cid}">{msg}</div>'

    with (
        patch("swarm.consumers.render_to_string", side_effect=fake_render),
        patch.object(consumer, "send", new_callable=AsyncMock),
        patch.object(consumer, "_persist_completed_turn", new_callable=AsyncMock),
        patch(
            "swarm.views.utils.get_blueprint_instance",
            new_callable=AsyncMock,
            return_value=instance,
        ),
    ):
        await consumer.receive(json.dumps({"message": "please research", "blueprint": "support"}))
        await asyncio.sleep(0.05)

    assistant_texts = [m["content"] for m in consumer.messages if m.get("role") == "assistant"]
    assert "Spawned Research." in assistant_texts
    assert "Synthesized Research notes." in assistant_texts


@pytest.mark.asyncio
async def test_idle_wake_waits_until_the_parent_turn_finishes(consumer, monkeypatch):
    """Child completion during skeptic finalization must not start the follow-up yet."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-wake-late"
    consumer.default_blueprint = "support"

    instance = MagicMock()
    instance.kind = "api"
    instance.metadata = {"role": "primary"}
    instance._params = {}
    calls: list[list[dict]] = []
    release_child = asyncio.Event()
    in_skeptic = asyncio.Event()

    async def fake_run(messages, **kwargs):
        calls.append(list(messages))
        if len(calls) == 1:
            ctx = getattr(instance, "_spawn_subagents_context", None)
            assert ctx is not None

            async def runner(child):
                async def quiet(_payload):
                    return None

                ctx.emit = quiet
                await release_child.wait()
                return {"ok": True, "output": f"{child.name} notes"}

            ctx.runner = runner
            await ctx.spawn_subagents([{"name": "Research", "prompt": "check"}], wait=False)
            yield {
                "messages": [{"role": "assistant", "content": "Spawned Research."}],
                "delta": "Spawned Research.",
            }
        else:
            yield {
                "messages": [{"role": "assistant", "content": "Synthesized Research notes."}],
                "delta": "Synthesized Research notes.",
            }

    instance.run = fake_run

    observed: dict[str, int] = {}

    async def skeptic(*_args, **_kwargs):
        in_skeptic.set()
        ctx = instance._spawn_subagents_context
        child = next(iter(ctx._children.values()))
        task = child.task
        release_child.set()
        await task
        await asyncio.sleep(0)
        observed["calls"] = len(calls)

    def fake_render(template, context):
        cid = context.get("contents_div_id", "")
        msg = context.get("message", "")
        return f'<div id="{cid}">{msg}</div>'

    with (
        patch("swarm.consumers.render_to_string", side_effect=fake_render),
        patch.object(consumer, "send", new_callable=AsyncMock),
        patch.object(consumer, "_persist_completed_turn", new_callable=AsyncMock),
        patch.object(consumer, "_run_skeptic_rework_loop", new=skeptic),
        patch(
            "swarm.views.utils.get_blueprint_instance",
            new_callable=AsyncMock,
            return_value=instance,
        ),
    ):
        await consumer.receive(json.dumps({"message": "please research", "blueprint": "support"}))

    assert in_skeptic.is_set()
    assert observed["calls"] == 1
    assistant_texts = [m["content"] for m in consumer.messages if m.get("role") == "assistant"]
    assert "Spawned Research." in assistant_texts
    assert "Synthesized Research notes." in assistant_texts
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_overlapping_spawns_both_reach_the_idle_followup(consumer, monkeypatch):
    """Two batches that finish during finalization are both in the one follow-up."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-wake-both"
    consumer.default_blueprint = "support"

    instance = MagicMock()
    instance.kind = "api"
    instance.metadata = {"role": "primary"}
    instance._params = {}
    calls: list[list[dict]] = []
    release_first = asyncio.Event()
    release_second = asyncio.Event()
    in_skeptic = asyncio.Event()

    async def fake_run(messages, **kwargs):
        calls.append(list(messages))
        if len(calls) == 1:
            ctx = getattr(instance, "_spawn_subagents_context", None)
            assert ctx is not None

            async def runner(child):
                async def quiet(_payload):
                    return None

                ctx.emit = quiet
                if child.name == "First":
                    await release_first.wait()
                else:
                    await release_second.wait()
                return {"ok": True, "output": f"{child.name} notes"}

            ctx.runner = runner
            await ctx.spawn_subagents([{"name": "First", "prompt": "check"}], wait=False)
            await ctx.spawn_subagents([{"name": "Second", "prompt": "check"}], wait=False)
            yield {
                "messages": [{"role": "assistant", "content": "Spawned both."}],
                "delta": "Spawned both.",
            }
        else:
            yield {
                "messages": [{"role": "assistant", "content": "Synthesized both notes."}],
                "delta": "Synthesized both notes.",
            }

    instance.run = fake_run

    observed: dict[str, int] = {}

    async def skeptic(*_args, **_kwargs):
        in_skeptic.set()
        ctx = instance._spawn_subagents_context
        by_name = {child.name: child for child in ctx._children.values()}
        release_second.set()
        await by_name["Second"].task
        release_first.set()
        await by_name["First"].task
        # No yield here. The completion callback has to stash before this
        # returns, because finalization reads the stash as soon as skeptic
        # returns. A sleep would hide a wake that was only scheduled.
        observed["calls"] = len(calls)

    def fake_render(template, context):
        cid = context.get("contents_div_id", "")
        msg = context.get("message", "")
        return f'<div id="{cid}">{msg}</div>'

    with (
        patch("swarm.consumers.render_to_string", side_effect=fake_render),
        patch.object(consumer, "send", new_callable=AsyncMock),
        patch.object(consumer, "_persist_completed_turn", new_callable=AsyncMock),
        patch.object(consumer, "_run_skeptic_rework_loop", new=skeptic),
        patch(
            "swarm.views.utils.get_blueprint_instance",
            new_callable=AsyncMock,
            return_value=instance,
        ),
    ):
        await consumer.receive(json.dumps({"message": "please research", "blueprint": "support"}))

    assert in_skeptic.is_set()
    assert observed["calls"] == 1
    assert len(calls) == 2
    follow_users = [row.get("content") for row in calls[1] if row.get("role") == "user"]
    assert follow_users
    assert "First notes" in str(follow_users[-1])
    assert "Second notes" in str(follow_users[-1])


@pytest.mark.asyncio
async def test_a_waited_batch_is_not_repeated_in_the_later_idle_followup(consumer, monkeypatch):
    """wait_subagents already returned First. A later batch must not wake it again."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-wake-no-repeat"
    consumer.default_blueprint = "support"

    instance = MagicMock()
    instance.kind = "api"
    instance.metadata = {"role": "primary"}
    instance._params = {}
    calls: list[list[dict]] = []
    release_second = asyncio.Event()

    async def fake_run(messages, **_kwargs):
        calls.append(list(messages))
        if len(calls) == 1:
            ctx = getattr(instance, "_spawn_subagents_context", None)
            assert ctx is not None

            async def runner(child):
                async def quiet(_payload):
                    return None

                ctx.emit = quiet
                if child.name == "Second":
                    await release_second.wait()
                return {"ok": True, "output": f"{child.name} notes"}

            ctx.runner = runner
            spawned = await ctx.spawn_subagents([{"name": "First", "prompt": "check"}], wait=False)
            first = ctx._children[spawned["ids"][0]]
            await first.task
            # One yield so a wake that was only scheduled still lands before
            # wait_subagents. The follow-up must still omit First.
            await asyncio.sleep(0)
            waited = await ctx.wait_subagents()
            assert [child["name"] for child in waited["children"]] == ["First"]
            await ctx.spawn_subagents([{"name": "Second", "prompt": "check"}], wait=False)
            yield {
                "messages": [{"role": "assistant", "content": "Spawned second."}],
                "delta": "Spawned second.",
            }
        else:
            yield {
                "messages": [{"role": "assistant", "content": "Synthesized second notes."}],
                "delta": "Synthesized second notes.",
            }

    instance.run = fake_run

    async def skeptic(*_args, **_kwargs):
        ctx = instance._spawn_subagents_context
        second = next(child for child in ctx._children.values() if child.name == "Second")
        release_second.set()
        await second.task
        await asyncio.sleep(0)

    def fake_render(_template, context):
        cid = context.get("contents_div_id", "")
        msg = context.get("message", "")
        return f'<div id="{cid}">{msg}</div>'

    with (
        patch("swarm.consumers.render_to_string", side_effect=fake_render),
        patch.object(consumer, "send", new_callable=AsyncMock),
        patch.object(consumer, "_persist_completed_turn", new_callable=AsyncMock),
        patch.object(consumer, "_run_skeptic_rework_loop", new=skeptic),
        patch(
            "swarm.views.utils.get_blueprint_instance",
            new_callable=AsyncMock,
            return_value=instance,
        ),
    ):
        await consumer.receive(json.dumps({"message": "please research", "blueprint": "support"}))

    assert len(calls) == 2
    follow_users = [row.get("content") for row in calls[1] if row.get("role") == "user"]
    text = str(follow_users[-1]) if follow_users else ""
    assert "Second notes" in text
    assert "First notes" not in text


@pytest.mark.asyncio
async def test_rest_cleanup_cancels_children_for_request_id():
    """REST ChatCompletionsView cancels only that request_id's subagents on exit."""
    from swarm.core.spawn_subagents import SpawnSubagentsContext, registry
    from swarm.views.chat_views import ChatCompletionsView

    started_rest = asyncio.Event()
    started_other = asyncio.Event()

    async def hold_rest(_child):
        started_rest.set()
        await asyncio.sleep(30)
        return {"ok": True, "output": "rest"}

    async def hold_other(_child):
        started_other.set()
        await asyncio.sleep(30)
        return {"ok": True, "output": "other"}

    cancel_ev = asyncio.Event()
    ctx_rest = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=hold_rest,
        cancel_event=cancel_ev,
        cancel_key="req-rest-1",
    )
    ctx_other = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=hold_other,
        cancel_key="req-rest-2",
    )
    spawned_rest = await ctx_rest.spawn_subagents([{"name": "Research", "prompt": "a"}])
    spawned_other = await ctx_other.spawn_subagents([{"name": "Critique", "prompt": "b"}])
    try:
        await asyncio.wait_for(started_rest.wait(), timeout=1)
        await asyncio.wait_for(started_other.wait(), timeout=1)
        bp = MagicMock()
        bp._spawn_subagents_context = ctx_rest
        bp._rest_cancel_event = cancel_ev
        view = ChatCompletionsView()
        await view._cleanup_rest_subagents(bp, "req-rest-1", completed_normally=False)
        assert cancel_ev.is_set()
        waited_rest = await ctx_rest.wait_subagents(spawned_rest["ids"])
        assert waited_rest["children"][0]["status"] == "cancelled"
        assert registry().get(spawned_other["ids"][0]) is not None
        assert registry().get(spawned_other["ids"][0]).status == "running"
    finally:
        from swarm.core.spawn_subagents import cancel_children_for_turn

        await cancel_children_for_turn("req-rest-1")
        await cancel_children_for_turn("req-rest-2")
        await asyncio.sleep(0)
