"""Tests for background jobs (Issue #2361).

Covers:
- Threshold detach (auto-detach after timeout)
- Manual detach (Ctrl-B / UI trigger)
- Output capture with zero-leak credential redaction & size bounds
- Job agent tools (job_list, job_status, job_output, job_wait, job_kill)
- Turn completion notice injection on next turn
- Kill & cleanup mechanics
- Non-backgroundable tools
- Unsupported provider channel handling
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from unittest.mock import AsyncMock, MagicMock

import pytest
from agents import Agent
from agents.tool import function_tool

from swarm.core.background_jobs import (
    DEFAULT_BACKGROUND_THRESHOLD_ENV,
    MAX_OUTPUT_BYTES,
    NON_BACKGROUNDABLE_TOOLS,
    BackgroundJob,
    BackgroundJobManager,
    apply_background_job_notices_to_agent,
    attach_background_jobs_to_agent,
    get_background_job_tools,
    get_job_manager,
    inject_background_job_notices_into_turn,
    is_tool_backgroundable,
    job_kill,
    job_list,
    job_output,
    job_status,
    job_wait,
    set_job_manager,
    wrap_tool_for_backgrounding,
)
from swarm.core.safety import CHANNEL_CLI, CHANNEL_REMOTE
from swarm.core.coordination import direct_turn


@pytest.fixture(autouse=True)
def fresh_job_manager():
    mgr = BackgroundJobManager()
    set_job_manager(mgr)
    with direct_turn("u11", "test-agent", "sess-1"):
        yield mgr
    mgr.reset()
    set_job_manager(None)


class TestBackgroundJobUnit:
    def test_job_create_and_append_output_redaction(self, fresh_job_manager: BackgroundJobManager):
        job = fresh_job_manager.create_job(
            tool_name="bash",
            tool_call_id="call-1",
            agent_id="test-agent",
            session_id="sess-1",
        )
        assert job.job_id.startswith("job_")
        assert job.status == "running"
        assert job.tool_name == "bash"

        # Output with sensitive token
        job.append_output("Connecting with secret sk-1234567890abcdef1234567890\n")
        assert "sk-1234567890" not in job.output_buffer
        assert "[REDACTED]" in job.output_buffer or "***REDACTED***" in job.output_buffer

    def test_output_buffer_size_bounding(self, fresh_job_manager: BackgroundJobManager):
        job = fresh_job_manager.create_job("shell", "call-2")
        large_chunk = "A" * (MAX_OUTPUT_BYTES + 1000)
        job.append_output(large_chunk)
        assert len(job.output_buffer) <= MAX_OUTPUT_BYTES + 200
        assert "[... output truncated ...]" in job.output_buffer

    def test_job_finish_success(self, fresh_job_manager: BackgroundJobManager):
        job = fresh_job_manager.create_job("reader", "call-3")
        job.finish(result={"data": 42}, exit_code=0)
        assert job.status == "finished"
        assert job.exit_code == 0
        assert job.finished_at is not None
        assert job.completed_event.is_set()
        assert '{"data": 42}' in job.output_buffer

    def test_job_finish_error(self, fresh_job_manager: BackgroundJobManager):
        job = fresh_job_manager.create_job("writer", "call-4")
        job.finish(error="Disk full", exit_code=1)
        assert job.status == "failed"
        assert job.exit_code == 1
        assert job.error == "Disk full"
        assert "[Error: Disk full]" in job.output_buffer

    def test_job_kill(self, fresh_job_manager: BackgroundJobManager):
        job = fresh_job_manager.create_job("runner", "call-5")
        mock_task = MagicMock()
        mock_task.done.return_value = False
        job.task = mock_task

        job.kill()
        mock_task.get_loop().call_soon_threadsafe.assert_called_once_with(mock_task.cancel)
        assert job.status == "cancel_requested"
        assert job.exit_code is None
        assert not job.completed_event.is_set()


class TestDetachMechanics:
    @pytest.mark.asyncio
    async def test_manual_detach(self, fresh_job_manager: BackgroundJobManager):
        @function_tool
        async def slow_calc(n: int) -> int:
            await asyncio.sleep(0.5)
            return n * 10

        slow_calc.backgroundable = True
        wrapped = wrap_tool_for_backgrounding(slow_calc, agent_id="test-agent", session_id="sess-1")
        mock_context = MagicMock()
        mock_context.tool_call_id = "call-calc-1"

        async def trigger_detach():
            await asyncio.sleep(0.05)
            fresh_job_manager.detach("call-calc-1")

        asyncio.create_task(trigger_detach())
        raw_res = await wrapped.on_invoke_tool(mock_context, json.dumps({"n": 5}))

        parsed = json.loads(raw_res)
        assert parsed["status"] == "backgrounded"
        assert parsed["tool_name"] == "slow_calc"
        job_id = parsed["job_id"]

        job = fresh_job_manager.get_job(job_id)
        assert job is not None
        assert job.backgrounded is True
        assert job.status == "running"

        # Wait for the background task to complete naturally
        await asyncio.sleep(0.6)
        assert job.status == "finished"
        assert job.exit_code is None
        assert "50" in job.output_buffer

    @pytest.mark.asyncio
    async def test_threshold_auto_detach(self, fresh_job_manager: BackgroundJobManager, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv(DEFAULT_BACKGROUND_THRESHOLD_ENV, "0.1")

        @function_tool
        async def slow_fetch(url: str) -> str:
            await asyncio.sleep(0.3)
            return f"Fetched {url}"

        slow_fetch.backgroundable = True
        wrapped = wrap_tool_for_backgrounding(slow_fetch)
        mock_context = MagicMock()
        mock_context.tool_call_id = "call-fetch-1"

        t0 = time.time()
        raw_res = await wrapped.on_invoke_tool(mock_context, json.dumps({"url": "https://example.com"}))
        elapsed = time.time() - t0

        # Should detach around 0.1s rather than waiting 0.3s
        assert elapsed < 0.25
        parsed = json.loads(raw_res)
        assert parsed["status"] == "backgrounded"
        job_id = parsed["job_id"]

        job = fresh_job_manager.get_job(job_id)
        assert job is not None
        assert job.backgrounded is True

        await asyncio.sleep(0.3)
        assert job.status == "finished"
        assert "Fetched https://example.com" in job.output_buffer

    @pytest.mark.asyncio
    async def test_optional_timer_decision_is_bounded_and_respects_foreground(self, fresh_job_manager):
        calls = []
        class Policy:
            after_seconds = 0.01
            async def decide(self, name, elapsed):
                calls.append((name, elapsed))
                return False  # exact configured decision: keep foreground
        @function_tool
        async def slow(value: int) -> int:
            await asyncio.sleep(0.05)
            return value
        slow.backgroundable = True
        slow.background_timeout_s = 0.01  # old unconditional timer would detach
        slow.background_decision_policy = Policy()
        wrapped = wrap_tool_for_backgrounding(slow)
        result = await wrapped.on_invoke_tool(MagicMock(tool_call_id="decision-keep"), '{"value": 7}')
        assert result == 7 and len(calls) == 1
        assert calls[0][0] == "slow" and calls[0][1] >= 0.01
        # A positive decision detaches only the already-running safe call.
        class Positive(Policy):
            async def decide(self, name, elapsed):
                return True
        slow.background_decision_policy = Positive()
        detached = json.loads(await wrap_tool_for_backgrounding(slow).on_invoke_tool(
            MagicMock(tool_call_id="decision-detach"), '{"value": 8}'))
        assert detached["status"] == "backgrounded"
        assert json.loads(await job_wait(detached["job_id"],1))["status"] == "finished"

        # An explicit operator detach wins and cancels the in-flight classifier.
        entered, cancelled = asyncio.Event(), asyncio.Event()
        class Waiting(Policy):
            async def decide(self, name, elapsed):
                entered.set()
                try:
                    await asyncio.sleep(10)
                finally:
                    cancelled.set()
        slow.background_decision_policy = Waiting()
        pending = asyncio.create_task(wrap_tool_for_backgrounding(slow).on_invoke_tool(
            MagicMock(tool_call_id="manual-wins"), '{"value": 9}'))
        await asyncio.wait_for(entered.wait(),1)
        assert fresh_job_manager.detach("manual-wins") is not None
        receipt = json.loads(await asyncio.wait_for(pending,1))
        assert receipt["status"] == "backgrounded" and cancelled.is_set()
        await job_wait(receipt["job_id"],1)

        from swarm.core.tool_background_decision import configured_timer_decision
        config = {"settings":{"task_llm_profiles":{"auxiliary":"local"},
                    "background_tool_decision":{"enabled":True,"direct_local_endpoint":True,
                        "profile":"local","after_seconds":10}},
                  "llm":{"local":{"provider":"openai_compat","model":"muse-glimmer-1.5",
                                   "base_url":"http://127.0.0.1:18290/v1","api_key":"fixture"}}}
        assert configured_timer_decision(config).model == "muse-glimmer-1.5"
        config["llm"]["local"]["base_url"] = "https://example.invalid/v1"
        assert configured_timer_decision(config) is None
        config["settings"]["background_tool_decision"]["enabled"] = False
        assert configured_timer_decision(config) is None


    @pytest.mark.asyncio
    async def test_normal_completion_before_threshold(self, fresh_job_manager: BackgroundJobManager):
        @function_tool
        async def fast_op(x: int) -> int:
            return x + 1

        fast_op.backgroundable = True
        wrapped = wrap_tool_for_backgrounding(fast_op, default_timeout=1.0)
        mock_context = MagicMock()
        mock_context.tool_call_id = "call-fast-1"

        res = await wrapped.on_invoke_tool(mock_context, json.dumps({"x": 9}))
        assert res == 10
        # Inflight map is cleared
        assert fresh_job_manager.get_inflight("call-fast-1") is None


class TestJobAgentTools:
    @pytest.mark.asyncio
    async def test_job_tools_lifecycle(self, fresh_job_manager: BackgroundJobManager):
        job = fresh_job_manager.create_job("indexer", "call-idx")
        job.append_output("Line 1\nLine 2\nLine 3\n")
        job_id = job.job_id

        # 1. job_list
        list_raw = job_list()
        items = json.loads(list_raw)
        assert any(it["job_id"] == job_id for it in items)

        # 2. job_status while running
        status_raw = job_status(job_id)
        assert json.loads(status_raw)["status"] == "running"

        # 3. job_output
        out_raw = job_output(job_id)
        out_data = json.loads(out_raw)
        assert "Line 1" in out_data["output"]
        assert out_data["eof"] is True

        # job_output with tail
        tail_raw = job_output(job_id, tail=1)
        tail_data = json.loads(tail_raw)
        assert tail_data["output"].strip() == "Line 3"

        # 4. job_wait on completed job
        job.finish(result="Done index", exit_code=0)
        wait_raw = await job_wait(job_id, timeout_s=1.0)
        wait_data = json.loads(wait_raw)
        assert wait_data["status"] == "finished"
        assert wait_data["exit_code"] == 0

        # 5. job_kill
        job2 = fresh_job_manager.create_job("streamer", "call-st")
        job2.backgrounded = True
        kill_raw = job_kill(job2.job_id)
        assert json.loads(kill_raw)["status"] == "cancel_requested"

    def test_job_tools_not_found(self):
        assert "not found" in job_status("job_unknown").lower()
        assert "not found" in job_output("job_unknown").lower()
        assert "not found" in job_kill("job_unknown").lower()


class TestTurnCompletionNotices:
    def test_notices_delivered_once_on_next_turn(self, fresh_job_manager: BackgroundJobManager):
        job = fresh_job_manager.create_job("compiler", "call-comp", agent_id="test-agent", session_id="sess-1")
        job.backgrounded = True
        job.finish(result="Build OK", exit_code=0)

        # First turn: notice is generated
        messages = [{"role": "user", "content": "hello"}]
        turn1 = inject_background_job_notices_into_turn(messages, session_id="sess-1", agent_id="test-agent")
        assert len(turn1) == 2
        assert turn1[0]["role"] == "system"
        assert "[Background job notice:" in turn1[0]["content"]
        assert "compiler" in turn1[0]["content"]
        assert "finished" in turn1[0]["content"]

        # Second turn: already notified, so no new notice
        turn2 = inject_background_job_notices_into_turn(messages, session_id="sess-1", agent_id="test-agent")
        assert len(turn2) == 1

    def test_apply_background_job_notices_to_agent_string(self):
        agent = Agent(name="tester", instructions="Base instructions")
        messages = [
            {"role": "system", "content": "[Background job notice: job 'job_123' finished with status 'finished']", "background_job_notice": True},
            {"role": "user", "content": "status"},
        ]
        scoped_agent = apply_background_job_notices_to_agent(agent, messages)
        assert agent.instructions == "Base instructions"
        assert "[Background job notice: job 'job_123'" in scoped_agent.instructions


class TestAgentEquipAndSafety:
    def test_attach_background_jobs_to_agent_idempotent(self):
        @function_tool
        def my_task(x: int) -> int:
            return x * 2

        agent = Agent(name="worker", tools=[my_task])
        attach_background_jobs_to_agent(agent)

        tool_names = {t.name for t in agent.tools}
        assert "job_list" in tool_names
        assert "job_status" in tool_names
        assert "job_output" in tool_names
        assert "job_wait" in tool_names
        assert "job_kill" in tool_names

        count = len(agent.tools)
        # Calling again does not duplicate tools
        attach_background_jobs_to_agent(agent)
        assert len(agent.tools) == count

    def test_non_backgroundable_tools(self):
        for name in NON_BACKGROUNDABLE_TOOLS:
            mock_tool = MagicMock()
            mock_tool.name = name
            assert is_tool_backgroundable(mock_tool) is False

        explicit_non_bg = MagicMock()
        explicit_non_bg.name = "custom_mutation"
        explicit_non_bg.backgroundable = False
        assert is_tool_backgroundable(explicit_non_bg) is False

    @pytest.mark.asyncio
    async def test_exact_scope_and_explicit_launch(self, fresh_job_manager):
        @function_tool
        async def harmless(value: str) -> str:
            """Return test marker."""
            executions.append(value)
            await asyncio.sleep(0.05)
            return value

        executions = []
        assert not is_tool_backgroundable(harmless)
        harmless.backgroundable = True
        from swarm.core.job_lifecycle import observe_job
        with observe_job("transient-fixture"):
            launch = wrap_tool_for_backgrounding(harmless, start_background=True)
            result = await launch.on_invoke_tool(MagicMock(tool_call_id="transient-call"), '{"value":"transient"}')
            assert "not supported" in result.lower()
            assert not executions

        agent = Agent(name="test-agent", tools=[harmless])
        attach_background_jobs_to_agent(agent)
        tools = {t.name: t for t in agent.tools}
        ctx = MagicMock(tool_call_id="same-id")
        receipt = json.loads(await tools["bg_harmless"].on_invoke_tool(ctx, '{"value":"owned"}'))
        jid = receipt["job_id"]
        assert receipt["tool_name"] == "bg_harmless"
        assert "error" in json.loads(await tools["bg_harmless"].on_invoke_tool(ctx, '{"value":"duplicate"}'))
        for owner, agent_id, conv in [("u11", "test-agent", "another"), ("u22", "test-agent", "sess-1"),
                                      ("u11", "another-agent", "sess-1"), ("u0", "test-agent", "sess-1")]:
            with direct_turn(owner, agent_id, conv):
                assert json.loads(job_list()) == []
                for value in (job_status(jid), job_output(jid), job_kill(jid), await job_wait(jid)):
                    assert "not found" in value.lower()
                assert fresh_job_manager.detach(jid) is None
                assert inject_background_job_notices_into_turn([]) == []
        assert json.loads(await job_wait(jid))["status"] == "finished"
        assert executions == ["owned"]
        assert "owned" in json.loads(job_output(jid))["output"]
        assert len(inject_background_job_notices_into_turn([])) == 1
        assert inject_background_job_notices_into_turn([]) == []
        assert "No cancellable" in job_kill(jid)
        fresh_job_manager.cleanup_session("sess-1")
        assert fresh_job_manager.get_job(jid) is None


class TestUnsupportedProviderPath:
    @pytest.mark.asyncio
    async def test_cli_and_remote_refuse_detach(self):
        from swarm.consumers import DjangoChatConsumer

        consumer = DjangoChatConsumer()
        consumer.active_agent = "cli_agent"
        consumer.params = {"cli": "grok"}
        consumer.send_system_message = AsyncMock()

        await consumer.resolve_detach_tool({"type": "detach_tool", "id": "call-x"})
        consumer.send_system_message.assert_called_once_with(
            "Backgrounding tool calls is only supported for API provider agents."
        )


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_durable_background_receipt_restart_and_owner_isolation():
    """One contract proof: admitted exact call, persisted result, no replay, scoped read/notice."""
    from channels.db import database_sync_to_async
    from django.contrib.auth import get_user_model
    from swarm.models import BackgroundToolReceipt, ChatConversation
    from swarm.core.tool_completion_delivery import ToolCompletionDelivery
    from subprocess import CompletedProcess

    @database_sync_to_async
    def fixture():
        owner = get_user_model().objects.create_user("receipt-owner")
        other = get_user_model().objects.create_user("receipt-other")
        for cid in ("receipt-main", "receipt-sibling"):
            ChatConversation.objects.create(pk=cid, student=owner, agent_id="test-agent")
        ChatConversation.objects.create(pk="receipt-foreign", student=other, agent_id="test-agent")
        return f"u{owner.pk}", f"u{other.pk}"

    owner, other = await fixture()
    manager = BackgroundJobManager(durable=True)
    set_job_manager(manager)
    invocations = []
    # Typed process receipt reports an actual returncode; no fabricated 0/137.
    async def run(_ctx, _arguments):
        invocations.append(1)
        await asyncio.sleep(0.1)
        return CompletedProcess(["fixture"], 7, "fixture-output", "")
    from agents.tool import FunctionTool
    tool = FunctionTool(name="fixture_process", description="test", params_json_schema={
        "type": "object", "properties": {}, "additionalProperties": False,
    }, on_invoke_tool=run)
    tool.backgroundable = True
    launch = wrap_tool_for_backgrounding(tool, start_background=True)
    with direct_turn(owner, "test-agent", "receipt-main"):
        result = json.loads(await launch.on_invoke_tool(MagicMock(tool_call_id="persisted-call"), "{}"))
        jid = result["job_id"]
        assert (await job_wait(jid, 2)) and invocations == [1]
        actual = await database_sync_to_async(BackgroundToolReceipt.objects.get)(pk=jid)
        assert actual.backgrounded and actual.status == "failed" and actual.exit_code == 7
        assert "fixture-output" in actual.output

    # Fresh manager simulates loss of in-memory task state, same actual DB.
    set_job_manager(BackgroundJobManager(durable=True))
    for scope in ((owner, "receipt-sibling"), (other, "receipt-main"), ("u0", "receipt-main")):
        with direct_turn(scope[0], "test-agent", scope[1]):
            assert json.loads(await database_sync_to_async(job_list)()) == []
            assert "not found" in await database_sync_to_async(job_output)(jid)
            from agents.run import CallModelData, ModelInputData
            delivery = ToolCompletionDelivery((scope[0], "test-agent", scope[1]))
            data = CallModelData(ModelInputData([], ""), None, None)
            assert not (await delivery.filter(data)).instructions
            await delivery.close()
    with direct_turn(owner, "test-agent", "receipt-main"):
        assert "fixture-output" in await database_sync_to_async(job_output)(jid)
        for blank_id in ("", "  "):
            assert "not found" in await database_sync_to_async(job_output)(blank_id)
        duplicated = await launch.on_invoke_tool(MagicMock(tool_call_id="persisted-call"), "{}")
        assert "not run" in duplicated and invocations == [1]
        from agents.run import CallModelData, ModelInputData
        data = CallModelData(ModelInputData([], ""), None, None)
        delivery = ToolCompletionDelivery((owner,"test-agent","receipt-main"))
        assert jid in (await delivery.filter(data)).instructions
        await delivery.acknowledge()
        await delivery.close()
        next_delivery = ToolCompletionDelivery((owner,"test-agent","receipt-main"))
        assert jid not in (await next_delivery.filter(data)).instructions
        await next_delivery.close()
    assert await database_sync_to_async(BackgroundToolReceipt.objects.count)() == 1


@pytest.mark.django_db
def test_idle_completion_receipt_projects_one_owned_status_without_model_turn():
    from django.contrib.auth import get_user_model
    from django.contrib.auth.models import AnonymousUser
    from swarm.models import ChatConversation, ChatMessage
    from swarm.core import tool_job_store
    from swarm.core.chat_db import load_db_thread
    from swarm.core.session_policy import register_active_session, release_active_session

    user = get_user_model().objects.create_user("idle-receipt-owner")
    other = get_user_model().objects.create_user("idle-receipt-other")
    chat = ChatConversation.objects.create(pk="idle-receipt-main", student=user, agent_id="test-agent")
    ChatMessage.objects.create(conversation=chat, sender="user", content="original", extra={"seq": 0})
    ChatMessage.objects.create(conversation=chat, sender="assistant", content="answer", extra={"seq":1})
    identity = (f"u{user.pk}", "test-agent", chat.pk)

    def receipt(key):
        job = BackgroundJob(job_id=f"job_{key}", tool_name="test_read", tool_call_id=f"call_{key}",
                            agent_id="test-agent", session_id=chat.pk, backgrounded=True)
        assert tool_job_store.reserve(identity, job, "worker")
        assert tool_job_store.detach(identity, job, "worker")
        job.finish("private result")
        assert tool_job_store.complete(identity, job, "worker")
        return job

    job = receipt("idle")
    assert tool_job_store.load(identity, job.job_id)[0].ui_event_seq == 1
    turns, events = load_db_thread(user, chat.pk, agent_id="test-agent")
    assert len(turns) == 2 and ChatMessage.objects.filter(conversation=chat).count() == 2
    assert len(events) == 1 and events[0]["kind"] == "background_tool_completed"
    assert events[0]["background_tool_id"] == job.job_id
    assert "private result" not in str(events)
    assert events == load_db_thread(user, chat.pk, agent_id="test-agent")[1]
    assert load_db_thread(other, chat.pk, agent_id="test-agent") is None
    assert load_db_thread(AnonymousUser(), chat.pk, agent_id="test-agent")[1] == []

    register_active_session(*identity)
    try:
        second = receipt("busy")
        assert len(load_db_thread(user, chat.pk, agent_id="test-agent")[1]) == 1
    finally:
        release_active_session(*identity)
    assert tool_job_store.drain_idle_outbox(identity) == 1
    assert tool_job_store.drain_idle_outbox(identity) == 0
    events = load_db_thread(user, chat.pk, agent_id="test-agent")[1]
    assert {event["background_tool_id"] for event in events} == {job.job_id, second.job_id}
    assert all(event["role"] == "status" for event in events)
    assert ChatMessage.objects.filter(conversation=chat).count() == 2
    # The worker can crash after durable completion but before stamping the
    # idle event. A new owner's read still projects the same receipt once.
    import time
    from swarm.models import BackgroundToolReceipt
    BackgroundToolReceipt.objects.create(pk="job_crash_gap", owner=user, conversation=chat,
        agent_id="test-agent", tool_call_id="crash-gap", tool_name="fixture", worker_id="lost-worker",
        status="finished", backgrounded=True, started_at=time.time(), finished_at=time.time(), lease_expires_at=0)
    events = load_db_thread(user, chat.pk, agent_id="test-agent")[1]
    assert [event["background_tool_id"] for event in events].count("job_crash_gap") == 1
    assert tool_job_store.drain_idle_outbox(identity) == 1
    assert [event["background_tool_id"] for event in load_db_thread(user, chat.pk)[1]].count("job_crash_gap") == 1



@pytest.mark.asyncio
async def test_cancellation_during_admission_does_not_leave_a_local_worker(monkeypatch):
    from swarm.core import background_jobs, tool_job_store

    manager = BackgroundJobManager(durable=True)
    set_job_manager(manager)
    entered_reservation = asyncio.Event()

    async def reserve(*_args):
        entered_reservation.set()
        await asyncio.Future()

    monkeypatch.setattr(tool_job_store, "reserve", reserve)
    monkeypatch.setattr(background_jobs, "database_sync_to_async", lambda wrapped: wrapped)

    ran = []
    @function_tool
    async def confined_tool() -> str:
        """Return a test marker."""
        ran.append(True)
        return "executed"

    confined_tool.backgroundable = True
    wrapped = wrap_tool_for_backgrounding(confined_tool, start_background=True)
    invocation = asyncio.create_task(wrapped.on_invoke_tool(MagicMock(tool_call_id="lost-admission"), "{}"))
    await asyncio.wait_for(entered_reservation.wait(), timeout=2)
    assert manager.get_inflight("lost-admission") is not None
    invocation.cancel()
    with pytest.raises(asyncio.CancelledError):
        await invocation
    assert manager.get_inflight("lost-admission") is None
    assert ran == []


@pytest.mark.django_db(transaction=True)
def test_postgres_completion_lease_admits_one_inference_and_rejects_stale_token():
    import time
    from concurrent.futures import ThreadPoolExecutor

    from django.contrib.auth import get_user_model
    from django.db import connection, connections, transaction

    from swarm.core import tool_job_store
    from swarm.models import BackgroundToolReceipt, ChatConversation

    if connection.vendor != "postgresql":
        pytest.skip("Requires PostgreSQL row locks and independent connections")
    owner = get_user_model().objects.create_user("completion-lease-race")
    chat = ChatConversation.objects.create(pk="completion-lease-race", student=owner, agent_id="seat")
    identity = (f"u{owner.pk}", "seat", chat.pk)
    receipt = BackgroundToolReceipt.objects.create(
        pk="job_lease_race", owner=owner, conversation=chat, agent_id="seat",
        tool_call_id="lease-race", tool_name="test_read", worker_id="worker",
        started_at=1, finished_at=2, lease_expires_at=0, status="finished", backgrounded=True,
    )

    def claim(token):
        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT set_config('application_name', %s, false)", [token])
            return tool_job_store.lease_completed(identity, token, now=10)
        finally:
            connections["default"].close()

    tokens = ("swarm-lease-race-a", "swarm-lease-race-b")
    with ThreadPoolExecutor(max_workers=2) as pool:
        with transaction.atomic():
            BackgroundToolReceipt.objects.select_for_update().get(pk=receipt.pk)
            futures = [pool.submit(claim, token) for token in tokens]
            deadline = time.monotonic() + 5
            with connection.cursor() as cursor:
                while time.monotonic() < deadline:
                    cursor.execute("SELECT pg_stat_clear_snapshot()")
                    cursor.execute(
                        "SELECT count(*) FROM pg_stat_activity "
                        "WHERE application_name IN (%s, %s) AND wait_event_type = 'Lock'",
                        tokens,
                    )
                    if cursor.fetchone()[0] == 2:
                        break
                    time.sleep(0.025)
                else:
                    pytest.fail("Both completion claims must reach the locked PostgreSQL row")
        winners = [token for token, result in zip(tokens, futures) if result.result(timeout=5)]
    assert len(winners) == 1
    winner = winners[0]
    assert tool_job_store.lease_completed(identity, "new-lease", now=1000)
    assert tool_job_store.acknowledge(identity, winner) == 0
    assert tool_job_store.relinquish(identity, winner) == 0
    assert tool_job_store.acknowledge(identity, "new-lease") == 1
