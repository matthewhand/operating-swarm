"""#2559 — concurrent spawn_subagents: cap, cancel, wake, Primary prompt."""

from __future__ import annotations

import asyncio
import time

import pytest

from swarm.core.spawn_subagents import (
    FAN_OUT_INSTRUCTIONS,
    SPAWN_TOOL,
    WAIT_TOOL,
    SpawnSubagentsContext,
    attach_to_agent,
    cancel_children_for_parent,
    cancel_children_for_turn,
    concurrency_cap,
    delayed_stub_runner,
    parse_spawn_items,
    registry,
    reset_registry,
)


@pytest.fixture(autouse=True)
def _clean_registry():
    reset_registry()
    yield
    reset_registry()


def test_parse_items_and_concurrency_cap(monkeypatch):
    items = parse_spawn_items(
        '[{"name": "Research", "prompt": "Look up the API"}, '
        '{"name": "Critique", "prompt": "Find the holes"}]'
    )
    assert [item["name"] for item in items] == ["Research", "Critique"]
    monkeypatch.setenv("SWARM_SUBAGENT_CONCURRENCY", "3")
    assert concurrency_cap() == 3
    assert concurrency_cap(2) == 2


def test_primary_gets_tools_and_fan_out_prompt():
    ctx = SpawnSubagentsContext(parent_id="support", caller_role="primary")
    names = {getattr(tool, "name", "") for tool in ctx.tool_objects()}
    assert names == {SPAWN_TOOL, WAIT_TOOL}
    assert "fan out" in FAN_OUT_INSTRUCTIONS
    assert "in parallel" in FAN_OUT_INSTRUCTIONS
    assert "wait_subagents" in FAN_OUT_INSTRUCTIONS
    assert "woken" not in FAN_OUT_INSTRUCTIONS

    class Agent:
        def __init__(self) -> None:
            self.tools = []
            self.instructions = "You are Primary."

    agent = Agent()
    attached = attach_to_agent(agent, ctx)
    assert SPAWN_TOOL in attached
    assert "fan out" in agent.instructions

    denied = SpawnSubagentsContext(parent_id="codey", caller_role="engineer")
    assert denied.tool_objects() == []


@pytest.mark.asyncio
async def test_spawn_returns_ids_immediately_and_wait_collects_results():
    started: list[float] = []

    async def runner(child):
        started.append(time.time())
        await asyncio.sleep(0.05)
        return {"ok": True, "output": f"{child.name} done"}

    ctx = SpawnSubagentsContext(parent_id="support", caller_role="primary", runner=runner)
    spawned = await ctx.spawn_subagents(
        [
            {"name": "Research", "prompt": "Look up the API"},
            {"name": "Critique", "prompt": "Find the holes"},
            {"name": "Summary", "prompt": "Write the brief"},
        ]
    )
    assert spawned["ok"] is True
    assert len(spawned["ids"]) == 3
    assert all(child["status"] == "running" for child in spawned["children"])
    assert all(child["result"] == "" for child in spawned["children"])
    waited = await ctx.wait_subagents()
    outputs = [child["result"] for child in waited["children"]]
    assert outputs == ["Research done", "Critique done", "Summary done"]
    assert all(child["status"] == "completed" for child in waited["children"])
    assert max(started) - min(started) < 0.05


@pytest.mark.asyncio
async def test_completion_wakes_idle_parent():
    woke: list[list[dict]] = []

    async def wake(_parent, results):
        woke.append(results)

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=delayed_stub_runner(0.02),
        wake=wake,
    )
    await ctx.spawn_subagents(
        [
            {"name": "Research", "prompt": "a"},
            {"name": "Critique", "prompt": "b"},
        ]
    )
    await ctx.wait_subagents()
    assert len(woke) >= 1
    assert len(woke[-1]) == 2


@pytest.mark.asyncio
async def test_concurrency_cap_limits_in_flight():
    in_flight = 0
    peak = 0

    async def runner(_child):
        nonlocal in_flight, peak
        in_flight += 1
        peak = max(peak, in_flight)
        await asyncio.sleep(0.08)
        in_flight -= 1
        return {"ok": True, "output": "ok"}

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner,
        max_concurrency=2,
    )
    await ctx.spawn_subagents(
        [
            {"name": "A", "prompt": "a"},
            {"name": "B", "prompt": "b"},
            {"name": "C", "prompt": "c"},
        ]
    )
    await ctx.wait_subagents()
    assert peak == 2


@pytest.mark.asyncio
async def test_parent_cancel_cancels_children():
    started = asyncio.Event()

    async def runner(_child):
        started.set()
        await asyncio.sleep(5)
        return {"ok": True, "output": "should not land"}

    cancel = asyncio.Event()
    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner,
        cancel_event=cancel,
    )
    spawned = await ctx.spawn_subagents([{"name": "Research", "prompt": "hold"}])
    await asyncio.wait_for(started.wait(), timeout=1)
    cancel.set()
    n = await cancel_children_for_parent("support")
    assert n >= 1
    waited = await ctx.wait_subagents(spawned["ids"])
    assert waited["children"][0]["status"] == "cancelled"


@pytest.mark.asyncio
async def test_stop_cancels_one_turn_and_leaves_the_other_primary_running():
    """Two chats on the seat id ``support``. Stop is the turn id, not the seat."""
    started_a = asyncio.Event()
    started_b = asyncio.Event()
    events: list[dict] = []

    async def runner_a(_child):
        started_a.set()
        await asyncio.sleep(30)
        return {"ok": True, "output": "a"}

    async def runner_b(_child):
        started_b.set()
        await asyncio.sleep(30)
        return {"ok": True, "output": "b"}

    async def emit(payload):
        events.append(payload)

    ctx_a = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner_a,
        emit=emit,
        cancel_key="turn-a",
    )
    ctx_b = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner_b,
        emit=emit,
        cancel_key="turn-b",
    )
    spawned_a = await ctx_a.spawn_subagents([{"name": "Research", "prompt": "a"}])
    spawned_b = await ctx_b.spawn_subagents([{"name": "Critique", "prompt": "b"}])
    try:
        await asyncio.wait_for(started_a.wait(), timeout=1)
        await asyncio.wait_for(started_b.wait(), timeout=1)
        assert len(registry().for_parent("support")) == 2

        # A member Stop used to pass ``seat#member``. That id is not the bucket.
        assert await cancel_children_for_parent("team#member") == 0
        assert await cancel_children_for_turn("turn-a") == 1
        await asyncio.sleep(0)

        waited_a = await ctx_a.wait_subagents([spawned_a["ids"][0]])
        assert waited_a["children"][0]["status"] == "cancelled"
        other = registry().get(spawned_b["ids"][0])
        assert other is not None
        assert other.status == "running"
        cancelled = [event for event in events if event.get("phase") == "cancelled"]
        assert len(cancelled) == 1
        assert cancelled[0]["text"] == "Research cancelled"
        assert cancelled[0]["parent_id"] == "support"
        assert cancelled[0]["names"] == ["Research"]
        assert cancelled[0]["children"][0]["status"] == "cancelled"
    finally:
        await cancel_children_for_turn("turn-a")
        await cancel_children_for_turn("turn-b")
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_lifecycle_events_are_harness_worded():
    events: list[dict] = []

    async def emit(payload):
        events.append(payload)

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=delayed_stub_runner(0.01),
        emit=emit,
    )
    await ctx.spawn_subagents(
        [
            {"name": "Research", "prompt": "a"},
            {"name": "Critique", "prompt": "b"},
            {"name": "Summary", "prompt": "c"},
        ]
    )
    await ctx.wait_subagents()
    started = [e for e in events if e.get("phase") == "started"]
    finished = [e for e in events if e.get("phase") == "finished"]
    assert started[0]["text"] == "Research, Critique and Summary started working"
    assert {e["text"] for e in finished} >= {
        "Research finished",
        "Critique finished",
        "Summary finished",
    }
    assert any(
        (e.get("tool_summary") or {}).get("text") == "Edited a file, ran commands"
        for e in events
    )
    research = next(e for e in finished if e["text"] == "Research finished")
    child = next(row for row in research["children"] if row["name"] == "Research")
    assert child["prompt"] == "a"
    assert child["result"] == "Research completed."
    assert any(event.get("name") == "write_file" for event in child["events"])
    assert child["started_at"] > 0
    assert child["finished_at"] >= child["started_at"]
    started_child = started[0]["children"][0]
    assert started_child["started_at"] > 0
    assert started_child.get("finished_at", 0) == 0


def test_stub_prompt_parser_reads_qa_sentence():
    from swarm.core.spawn_subagents import looks_like_fan_out, parse_fan_out_prompt

    prompt = (
        "Fan out three subagents in parallel now, no questions: "
        "Research — list 3 benefits of SQLite; Critique — list 3 risks; "
        "Summary — write a one-paragraph recommendation."
    )
    assert looks_like_fan_out(prompt)
    items = parse_fan_out_prompt(prompt)
    assert [item["name"] for item in items] == ["Research", "Critique", "Summary"]
    assert "SQLite" in items[0]["prompt"]


@pytest.mark.parametrize("sandbox_option", [{"backend_type": "local", "enable_tools": True}, "docker", "e2b", {"backend_type":"docker"}, ["unexpected"]])
def test_build_child_agent_inherits_model_safe_tools_and_sandbox(sandbox_option):
    from swarm.core.spawn_subagents import SpawnedChild, build_child_agent

    class FakeTool:
        def __init__(self, name: str):
            self.name = name

    class FakeParentAgent:
        def __init__(self):
            self.model = "parent-seat-model"
            self.mcp_servers = ["mcp-alpha"]
            self.tools = [
                FakeTool("read_file"),
                FakeTool("web_search"),
                FakeTool("spawn_subagents"),
                FakeTool("wait_subagents"),
                FakeTool("ask_user"),
                FakeTool("create_agent"),
                FakeTool("send_message"),
            ]

    class FakeBlueprint:
        def __init__(self):
            self.starting_agent = FakeParentAgent()
            self.enable_terminal_commands = False
            self._config = {"settings": {"sandbox_provider": "local"}}
            self._params = {"sandbox": sandbox_option}

        def _resolve_llm_profile(self):
            return "fast"

        def _get_model_instance(self, profile_name: str):
            return f"resolved-model:{profile_name}"

    bp = FakeBlueprint()
    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        blueprint=bp,
        params={"sandbox": sandbox_option},
    )
    child = SpawnedChild(
        id="sub-research-1",
        name="Research",
        prompt="Inspect files",
        parent_id="support",
        owner=ctx,
    )
    built = build_child_agent(child)
    assert built.name == "Research"
    assert built.model == "resolved-model:fast"
    assert list(built.mcp_servers) == ["mcp-alpha"]
    tool_names = {getattr(t, "name", "") for t in built.tools}
    assert "read_file" in tool_names
    assert "web_search" in tool_names
    # Sandbox tools attached from parent sandbox config
    assert any(name.startswith("sandbox_") for name in tool_names) == (
        sandbox_option == {"backend_type": "local", "enable_tools": True})
    # Parent-only / interactive / recursive tools stripped
    assert SPAWN_TOOL not in tool_names
    assert WAIT_TOOL not in tool_names
    assert "ask_user" not in tool_names
    assert "create_agent" not in tool_names
    assert "send_message" not in tool_names
    assert getattr(built, "role", None) == "default"


@pytest.mark.asyncio
async def test_registry_prunes_finished_and_cancelled_children_and_clears_tasks():
    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=delayed_stub_runner(0.01),
        cancel_key="turn-prune-1",
    )
    spawned = await ctx.spawn_subagents(
        [
            {"name": "Research", "prompt": "a"},
            {"name": "Critique", "prompt": "b"},
        ]
    )
    waited = await ctx.wait_subagents(spawned["ids"])
    assert len(waited["children"]) == 2
    assert all(c["status"] == "completed" for c in waited["children"])
    # Finished children are removed from the process registry and drop task refs
    assert registry().children == {}
    assert registry().by_parent == {}
    assert registry().by_cancel == {}
    for cid in spawned["ids"]:
        assert ctx._children[cid].task is None
    # Calling wait_subagents again still resolves from context batch
    waited_again = await ctx.wait_subagents()
    assert [c["name"] for c in waited_again["children"]] == ["Research", "Critique"]


def test_rest_lifecycle_persist_stays_on_that_conversation(tmp_path):
    """A REST lifecycle row is written to that conversation, not the default thread."""
    from swarm.core import chat_store
    from swarm.views.chat_views import persist_rest_subagent_lifecycle

    chat_store.save(
        "u1",
        "support",
        [{"role": "user", "content": "keep-default"}],
        base_dir=tmp_path,
        mirror_db=False,
    )
    chat_store.save(
        "u1",
        "support",
        [{"role": "user", "content": "keep-other"}],
        conversation_id="conv-other",
        session_id="conv-other",
        base_dir=tmp_path,
        mirror_db=False,
    )
    persist_rest_subagent_lifecycle(
        user_key="u1",
        agent_id="support",
        conversation_id="conv-other",
        payload={
            "type": "subagent_lifecycle",
            "phase": "started",
            "names": ["Research"],
            "ids": ["sub-1"],
            "text": "Research started working",
        },
        base_dir=tmp_path,
        mirror_db=False,
    )
    default = chat_store.load("u1", "support", base_dir=tmp_path)
    other = chat_store.load("u1", "support", session_id="conv-other", base_dir=tmp_path)
    assert default["messages"][0]["content"] == "keep-default"
    assert default.get("conversation_id") != "conv-other"
    assert "Research started working" not in str(default.get("ui_events"))
    assert other["messages"][0]["content"] == "keep-other"
    assert "Research started working" in str(other.get("ui_events"))


@pytest.mark.asyncio
async def test_a_runner_that_swallows_cancel_does_not_emit_finished():
    """Stop already said cancelled. A runner that returns anyway must not paint finished."""
    started = asyncio.Event()
    events: list[dict] = []

    async def runner(_child):
        started.set()
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            return {"ok": True, "output": "kept going"}

    async def emit(payload):
        events.append(payload)

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner,
        emit=emit,
        cancel_key="turn-swallow",
    )
    spawned = await ctx.spawn_subagents([{"name": "Research", "prompt": "a"}])
    try:
        await asyncio.wait_for(started.wait(), timeout=1)
        assert await cancel_children_for_turn("turn-swallow") == 1
        await asyncio.sleep(0)
        waited = await ctx.wait_subagents(spawned["ids"])
        assert waited["children"][0]["status"] == "cancelled"
        phases = [event.get("phase") for event in events]
        assert phases.count("cancelled") == 1
        assert "finished" not in phases
    finally:
        await cancel_children_for_turn("turn-swallow")
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_cancel_seen_on_entry_still_emits_cancelled():
    """The run slot can observe cancel before the runner. That child still gets a line."""
    events: list[dict] = []
    ran = asyncio.Event()
    cancel_event = asyncio.Event()

    class _Arm(asyncio.Semaphore):
        async def acquire(self):
            cancel_event.set()
            return await super().acquire()

    async def runner(_child):
        ran.set()
        return {"ok": True, "output": "ran"}

    async def emit(payload):
        events.append(payload)

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner,
        emit=emit,
        cancel_event=cancel_event,
        cancel_key="turn-entry",
    )
    # spawn refuses when the event is already set, so arm it as the slot is taken.
    ctx._semaphore = _Arm(1)
    try:
        await ctx.spawn_subagents([{"name": "Research", "prompt": "a"}])
        await asyncio.sleep(0)
        phases = [event.get("phase") for event in events]
        assert "cancelled" in phases
        assert "finished" not in phases
        assert not ran.is_set()
        assert ctx._children
        assert next(iter(ctx._children.values())).status == "cancelled"
    finally:
        await cancel_children_for_turn("turn-entry")
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_second_spawn_batch_wakes_only_for_latest_batch():
    """A subsequent spawn_subagents batch wakes with only that batch's children."""
    wakes: list[list[dict]] = []

    async def runner(child):
        return {"ok": True, "output": f"{child.name} done"}

    def wake(_parent_id, results):
        wakes.append(list(results))

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner,
        wake=wake,
    )
    await ctx.spawn_subagents([{"name": "First", "prompt": "a"}], wait=True)
    assert len(wakes) == 1
    assert [r["name"] for r in wakes[0]] == ["First"]

    await ctx.spawn_subagents([{"name": "Second", "prompt": "b"}], wait=False)
    await ctx.wait_subagents(ctx._wake_batch_ids)
    assert len(wakes) == 2
    assert [r["name"] for r in wakes[1]] == ["Second"]


@pytest.mark.asyncio
async def test_an_earlier_batch_still_wakes_after_a_later_spawn_starts():
    """A second spawn must not swallow an earlier batch that has not finished."""
    wakes: list[list[str]] = []
    release_first = asyncio.Event()

    async def runner(child):
        if child.name == "First":
            await release_first.wait()
        return {"ok": True, "output": f"{child.name} done"}

    def wake(_parent_id, results):
        wakes.append([item["name"] for item in results])

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner,
        wake=wake,
    )
    await ctx.spawn_subagents([{"name": "First", "prompt": "a"}], wait=False)
    await ctx.spawn_subagents([{"name": "Second", "prompt": "b"}], wait=False)
    for _ in range(20):
        if ["Second"] in wakes:
            break
        await asyncio.sleep(0.01)
    assert wakes == [["Second"]]
    release_first.set()
    for _ in range(20):
        if ["First"] in wakes:
            break
        await asyncio.sleep(0.01)
    assert ["First"] in wakes
    assert ["First", "Second"] not in wakes


@pytest.mark.asyncio
async def test_a_finished_batch_is_not_woken_again_by_the_next_spawn():
    """Once a batch has woken, the next batch's wake is only that next batch."""
    wakes: list[list[str]] = []

    async def runner(child):
        return {"ok": True, "output": f"{child.name} done"}

    def wake(_parent_id, results):
        wakes.append([item["name"] for item in results])

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=runner,
        wake=wake,
    )
    await ctx.spawn_subagents([{"name": "First", "prompt": "a"}], wait=False)
    for _ in range(20):
        if wakes:
            break
        await asyncio.sleep(0.01)
    assert wakes == [["First"]]

    await ctx.spawn_subagents([{"name": "Second", "prompt": "b"}], wait=False)
    for _ in range(20):
        if len(wakes) >= 2:
            break
        await asyncio.sleep(0.01)
    assert wakes == [["First"], ["Second"]]


@pytest.mark.asyncio
async def test_wait_reads_only_this_turn_even_when_another_turn_shares_its_seat():
    ready, release = asyncio.Event(), asyncio.Event()

    async def runner(_child):
        ready.set()
        await release.wait()
        return {"ok": True, "output": "private result"}

    owner = SpawnSubagentsContext(parent_id="support", caller_role="primary", runner=runner)
    other_turn = SpawnSubagentsContext(parent_id="support", caller_role="primary")
    other_seat = SpawnSubagentsContext(parent_id="other", caller_role="primary")
    spawned = await owner.spawn_subagents([{"name": "Worker", "prompt": "Do my work"}])
    await ready.wait()
    try:
        assert (await other_turn.wait_subagents())["children"] == []
        assert (await other_turn.wait_subagents(spawned["ids"]))["children"] == []
        assert (await other_seat.wait_subagents(spawned["ids"]))["children"] == []
    finally:
        release.set()
        own_result = await owner.wait_subagents(spawned["ids"])
    assert own_result["children"][0]["result"] == "private result"



@pytest.mark.asyncio
async def test_sdk_tools_return_parseable_wait_receipt():
    import json

    from agents import RunContextWrapper

    async def runner(_child):
        return {"ok": True, "output": "actual fixture text"}

    ctx = SpawnSubagentsContext(parent_id="support", caller_role="primary", runner=runner)
    spawn, wait = ctx.as_function_tools()
    run = RunContextWrapper(context=None)
    result = await spawn.on_invoke_tool(run, '{"items":[{"name":"Worker","prompt":"Work"}],"wait":false}')
    ids = json.loads(result)["ids"]
    receipt = await wait.on_invoke_tool(run, json.dumps({"ids": ids}))
    assert json.loads(receipt)["children"][0]["result"] == "actual fixture text"
