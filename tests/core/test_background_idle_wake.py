"""Durable direct-turn arbitration and idle background wake contracts."""

import uuid
from datetime import timedelta
import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone

from swarm.models import BackgroundToolReceipt, ChatConversation, ChatJob


@pytest.fixture
def owned_chat(db):
    user = get_user_model().objects.create_user("wake-owner")
    chat = ChatConversation.objects.create(
        pk="wake-chat", student=user, agent_id="api_agent"
    )
    other = get_user_model().objects.create_user("wake-other")
    return user, chat, other


def _identity(user, chat):
    return (f"u{user.pk}", chat.agent_id, chat.pk)


def _job(user, chat, *, wake=False, status="queued"):
    from swarm.core.chat_jobs import COMPLETION_WAKE_PARAM

    return ChatJob.objects.create(
        owner=user,
        conversation=chat,
        request_id=uuid.uuid4(),
        fingerprint="test",
        model=chat.agent_id,
        params={COMPLETION_WAKE_PARAM: {"profile": "local-test"}} if wake else {},
        messages=[],
        status=status,
        lease_expires_at=timezone.now() + timedelta(seconds=120),
    )


def test_two_websocket_clients_do_not_overlap_and_queue_in_arrival_order(owned_chat):
    from swarm.core import direct_turn_gate as gate

    user, chat, other = owned_chat
    identity = _identity(user, chat)
    with pytest.raises(PermissionError):
        gate.queue_socket(_identity(other, chat))
    with pytest.raises(PermissionError):
        gate.queue_socket((identity[0], "chatbot", chat.pk))
    assert gate.queue_socket((identity[0], identity[1], "genuinely-new-draft")) is None
    a, b = gate.queue_socket(identity), gate.queue_socket(identity)
    assert a and b and a != b
    assert gate.try_start_socket(identity, b) == "wait"
    assert gate.try_start_socket(identity, a) == "admitted"
    assert gate.try_start_socket(identity, b) == "wait"
    assert gate.socket_busy(identity)
    gate.release_socket(identity, a)
    assert gate.try_start_socket(identity, b) == "admitted"
    gate.release_socket(identity, b)
    assert not gate.socket_busy(identity)


def test_waiting_user_preempts_unstarted_wake_but_not_running_wake(owned_chat):
    from swarm.core import direct_turn_gate as gate

    user, chat, _ = owned_chat
    identity = _identity(user, chat)
    pending = _job(user, chat, wake=True)
    ticket = gate.queue_socket(identity)
    pending.refresh_from_db()
    assert pending.status == "cancelled"
    assert not gate.claim_chat_job(pending.pk)
    assert gate.try_start_socket(identity, ticket) == "admitted"
    gate.release_socket(identity, ticket)
    running = _job(user, chat, wake=True)
    assert gate.claim_chat_job(running.pk)
    ticket = gate.queue_socket(identity)
    assert gate.try_start_socket(identity, ticket) == "wait"
    running.refresh_from_db()
    assert running.status == "running" and not running.cancel_requested
    ChatJob.objects.filter(pk=running.pk).update(status="completed")
    assert gate.try_start_socket(identity, ticket) == "admitted"
    gate.release_socket(identity, ticket)


def test_normal_queued_job_blocks_socket_without_cancellation(owned_chat):
    from swarm.core import direct_turn_gate as gate

    user, chat, _ = owned_chat
    identity = _identity(user, chat)
    job = _job(user, chat)
    ticket = gate.queue_socket(identity)
    assert gate.try_start_socket(identity, ticket) == "wait"
    assert gate.claim_chat_job(job.pk)
    assert gate.try_start_socket(identity, ticket) == "wait"
    job.refresh_from_db()
    assert job.status == "running"
    ChatJob.objects.filter(pk=job.pk).update(status="completed")
    assert gate.try_start_socket(identity, ticket) == "admitted"
    gate.release_socket(identity, ticket)


def test_wake_route_rejects_changed_or_unpinned_model_and_other_owner(owned_chat):
    from swarm.core.background_idle_wake import configured_route

    user, chat, other = owned_chat

    class Blueprint:
        llm_profile_name = "local-test"
        llm_profile = {
            "provider": "openai_compat",
            "model": "local-only",
            "base_url": "http://127.0.0.1:9876/v1",
            "api_key": "dummy",
        }
        config = {
            "settings": {
                "background_tool_wake": {
                    "enabled": True,
                    "direct_local_endpoint": True,
                    "profile": "local-test",
                    "agents": ["api_agent"],
                }
            }
        }

    identity = _identity(user, chat)
    profile = configured_route(Blueprint(), identity)
    assert (
        profile and profile["profile"] == "local-test" and "dummy" not in str(profile)
    )
    assert configured_route(Blueprint(), (identity[0], "unconfigured", chat.pk)) is None
    bp = Blueprint()
    bp.llm_profile_name = "other-profile"
    assert configured_route(bp, identity) is None
    bp = Blueprint()
    bp.llm_profile = {**bp.llm_profile, "base_url": "https://paid.example/v1"}
    assert configured_route(bp, identity) is None


_WAKE_CONFIG = {
    "settings": {
        "background_tool_wake": {
            "enabled": True,
            "direct_local_endpoint": True,
            "profile": "local-test",
            "agents": ["api_agent"],
        }
    },
    "llm": {
        "local-test": {
            "provider": "openai_compat",
            "model": "local-only",
            "base_url": "http://127.0.0.1:9876/v1",
            "api_key": "dummy",
        }
    },
}


def _receipt(user, chat, key="one", route=None):
    import time

    return BackgroundToolReceipt.objects.create(
        pk=f"job_{key}",
        owner=user,
        conversation=chat,
        agent_id=chat.agent_id,
        tool_call_id=f"call_{key}",
        tool_name="fixture",
        worker_id="worker",
        status="failed",
        backgrounded=True,
        started_at=time.time(),
        finished_at=time.time(),
        lease_expires_at=0,
        exit_code=7,
        output="fixture exact result",
        wake_route=route
        or {"profile": "local-test", "model": "local-only", "fingerprint": "fixture"},
    )


def _history(user, chat):
    from swarm.models import ChatMessage

    ChatMessage.objects.create(
        conversation=chat, sender="user", content="original user task"
    )
    ChatMessage.objects.create(
        conversation=chat, sender="assistant", content="waiting for result"
    )


def test_exact_idle_queue_batches_once_and_never_creates_user_messages(
    owned_chat, monkeypatch, django_capture_on_commit_callbacks
):
    from swarm.core import (
        background_idle_wake as wake,
        direct_turn_gate as gate,
        chat_jobs,
    )
    from swarm.models import ChatMessage
    from types import SimpleNamespace

    user, chat, other = owned_chat
    identity = _identity(user, chat)
    _history(user, chat)
    monkeypatch.setattr(
        "swarm.core.usage_guardrails.evaluate_preflight",
        lambda **kw: SimpleNamespace(allowed=True),
    )
    spawned = []
    monkeypatch.setattr(chat_jobs, "spawn_job", spawned.append)
    a, b = _receipt(user, chat, "a"), _receipt(user, chat, "b")
    other_route = _receipt(user, chat, "other-route", {"profile": "unapproved"})
    assert wake.queue_idle_wake(_identity(other, chat), config=_WAKE_CONFIG) is None
    assert wake.queue_idle_wake(identity, config={}) is None
    ticket = gate.queue_socket(identity)
    assert gate.try_start_socket(identity, ticket) == "admitted"
    assert wake.queue_idle_wake(identity, config=_WAKE_CONFIG) is None
    gate.release_socket(identity, ticket)
    with django_capture_on_commit_callbacks(execute=True):
        job = wake.queue_idle_wake(identity, config=_WAKE_CONFIG)
    assert job and spawned == [job.pk]
    a.refresh_from_db()
    b.refresh_from_db()
    other_route.refresh_from_db()
    assert a.wake_request_id == b.wake_request_id == job.request_id
    assert other_route.wake_request_id is None
    assert job.params[chat_jobs.COMPLETION_WAKE_PARAM]["receipt_ids"] == [a.pk, b.pk]
    assert job.messages == [
        {"role": "user", "content": "original user task"},
        {"role": "assistant", "content": "waiting for result"},
    ]
    assert ChatMessage.objects.filter(conversation=chat).count() == 2
    assert chat_jobs.payload(job)["trigger"] == "background_tool_completion"
    assert wake.queue_idle_wake(identity, config=_WAKE_CONFIG) is None
    # Uncertain started wake is never replayed, even if receipt remains unacked.
    ChatJob.objects.filter(pk=job.pk).update(status="interrupted")
    assert wake.queue_idle_wake(identity, config=_WAKE_CONFIG) is None


def test_restart_after_commit_before_dispatch_recovers_only_queued_wake(
    owned_chat, monkeypatch, django_capture_on_commit_callbacks
):
    from swarm.core import background_idle_wake as wake, chat_jobs
    from types import SimpleNamespace

    user, chat, _ = owned_chat
    identity = _identity(user, chat)
    _history(user, chat)
    _receipt(user, chat)
    monkeypatch.setattr(
        "swarm.core.usage_guardrails.evaluate_preflight",
        lambda **kw: SimpleNamespace(allowed=True),
    )
    monkeypatch.setattr("swarm.core.config_loader.load_config", lambda: _WAKE_CONFIG)
    spawned = []
    monkeypatch.setattr(chat_jobs, "spawn_job", spawned.append)
    # A durable job record exists, process dies before on_commit launches it.
    job = wake.queue_idle_wake(identity, config=_WAKE_CONFIG)
    assert job and spawned == []
    ChatJob.objects.filter(pk=job.pk).update(
        lease_expires_at=timezone.now() - timedelta(seconds=1)
    )
    # An owner status request may expire normal jobs before the scheduler
    # wakes; this known-unstarted queue record must remain recoverable.
    chat_jobs.expire_jobs(ChatJob.objects.filter(pk=job.pk))
    job.refresh_from_db()
    assert job.status == "queued"
    with django_capture_on_commit_callbacks(execute=True):
        recovered = wake.tick_pending()
    assert recovered.pk == job.pk and spawned == [job.pk]
    assert wake.tick_pending() is None
    ChatJob.objects.filter(pk=job.pk).update(
        status="running", lease_expires_at=timezone.now() - timedelta(seconds=1)
    )
    assert wake.tick_pending() is None
    assert spawned == [job.pk]


def test_revoked_wake_policy_cancels_unstarted_recovery_without_dispatch(
    owned_chat, monkeypatch
):
    from swarm.core import background_idle_wake as wake, chat_jobs
    from types import SimpleNamespace

    user, chat, _ = owned_chat
    _history(user, chat)
    _receipt(user, chat)
    monkeypatch.setattr(
        "swarm.core.usage_guardrails.evaluate_preflight",
        lambda **kw: SimpleNamespace(allowed=True),
    )
    spawned = []
    monkeypatch.setattr(chat_jobs, "spawn_job", spawned.append)
    job = wake.queue_idle_wake(_identity(user, chat), config=_WAKE_CONFIG)
    assert job
    ChatJob.objects.filter(pk=job.pk).update(
        lease_expires_at=timezone.now() - timedelta(seconds=1)
    )
    monkeypatch.setattr("swarm.core.config_loader.load_config", lambda: {})
    assert wake.tick_pending() is None
    job.refresh_from_db()
    assert job.status == "cancelled" and not spawned


@pytest.mark.django_db(transaction=True)
def test_real_durable_worker_sdk_reads_exact_receipt_and_appends_only_assistant(
    owned_chat, monkeypatch
):
    """Run the actual ChatJob, Chatbot and SDK path; local fixture model only."""
    from agents import Agent
    from agents.models.interface import Model
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.core import background_idle_wake as wake, chat_jobs, background_jobs
    from swarm.models import ChatMessage
    from types import SimpleNamespace
    import httpx, json

    user, chat, _ = owned_chat
    identity = _identity(user, chat)
    _history(user, chat)

    # Drive actual OpenAI HTTP request and SDK parser with reviewed authored
    # synthetic responses. Any other network path is forbidden.
    def no_network(*a, **k):
        raise AssertionError("network transport forbidden")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", no_network)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", no_network)
    calls = []
    expected = {"job": "job_one", "mode": "full"}

    def reply(request):
        assert str(request.url) == "http://127.0.0.1:9876/v1/chat/completions"
        body = json.loads(request.content)
        calls.append(body)
        assert body["model"] == "local-only"
        system = " ".join(
            str(m.get("content")) for m in body["messages"] if m.get("role") == "system"
        )
        assert f"{expected['job']}: fixture failed; native exit code 7" in system
        tool_names = {t["function"]["name"] for t in (body.get("tools") or [])}
        if expected["mode"] == "long":
            assert tool_names == {"job_output"}
            assert '"output_truncated": true' in system
            if not any(m.get("role") == "tool" for m in body["messages"]):
                assert body["messages"][-1]["role"] == "user"
                message = {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "inspection",
                            "type": "function",
                            "function": {
                                "name": "job_output",
                                "arguments": json.dumps(
                                    {
                                        "job_id": expected["job"],
                                        "offset": 4096,
                                        "tail": None,
                                    }
                                ),
                            },
                        }
                    ],
                }
                reason = "tool_calls"
            else:
                assert "TAIL-MARKER" in str(body["messages"])
                message = {
                    "role": "assistant",
                    "content": "The long tool returned exit 7 with TAIL-MARKER.",
                }
                reason = "stop"
        else:
            # A full inline receipt must not expose any tool schema: the
            # actual local model's second tool-call parse failed with HTTP500.
            assert not tool_names
            assert "fixture exact result" in system
            assert body["messages"][-1]["role"] == "user"
            assert any(
                m.get("content") == "original user task" for m in body["messages"]
            )
            if expected["mode"] == "echo":
                message = {
                    "role": "assistant",
                    "content": "The long tool returned exit 7 with TAIL-MARKER.",
                }
            else:
                assert "waiting for result" in system
                message = {
                    "role": "assistant",
                    "content": "The detached tool returned exit 7.",
                }
            reason = "stop"
        return httpx.Response(
            200,
            json={
                "id": f"fixture-{len(calls)}",
                "object": "chat.completion",
                "created": 1,
                "model": "local-only",
                "choices": [{"index": 0, "message": message, "finish_reason": reason}],
                "usage": {
                    "prompt_tokens": 2,
                    "completion_tokens": 2,
                    "total_tokens": 4,
                },
            },
        )

    RealAsyncClient = httpx.AsyncClient

    class ReplayOnlyClient(RealAsyncClient):
        def __init__(self, *a, **kw):
            assert kw.get("trust_env") is False and kw.get("follow_redirects") is False
            kw["transport"] = httpx.MockTransport(reply)
            super().__init__(*a, **kw)

    monkeypatch.setattr(httpx, "AsyncClient", ReplayOnlyClient)

    class ProbeModel(Model):
        async def get_response(self, *a, **k):
            raise AssertionError("unverified model was used")

        async def stream_response(self, *a, **k):
            raise AssertionError("unverified stream")

    # A genuine Chatbot blueprint runtime. Its ordinary model must be replaced by the exact direct-local wake client.
    class ProbeBlueprint(ChatbotBlueprint):
        def __init__(self):
            self.blueprint_id = "chatbot"
            self._config = _WAKE_CONFIG
            self._llm_profile_name = "local-test"
            self.approval_required = False

        @property
        def config(self):
            return self._config

        @property
        def llm_profile(self):
            return _WAKE_CONFIG["llm"]["local-test"]

        @property
        def llm_profile_name(self):
            return "local-test"

        def create_starting_agent(self, mcp_servers=None):
            return Agent(
                name="fixture",
                instructions="Inspect the completed tool result.",
                model=ProbeModel(),
            )

    bp = ProbeBlueprint()
    route = wake.configured_route(bp, identity)
    receipt = _receipt(user, chat, route=route)
    monkeypatch.setattr(
        "swarm.core.usage_guardrails.evaluate_preflight",
        lambda **kw: SimpleNamespace(allowed=True),
    )
    monkeypatch.setattr("swarm.core.usage_guardrails.shared_ledger", lambda: None)

    async def load_bp(*a, **kw):
        return bp

    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", load_bp)
    monkeypatch.setattr("swarm.views.utils.validate_model_access", lambda *a: True)
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    monkeypatch.setattr("swarm.core.config_loader.load_config", lambda: _WAKE_CONFIG)
    monkeypatch.setattr(chat_jobs, "spawn_job", lambda _: None)
    monkeypatch.setattr(
        "swarm.core.filter_dispatch.live_filter_dispatch",
        lambda *a, **k: SimpleNamespace(absent=True),
    )

    # Filter layers are isolated because this wake has no configured filter.
    async def no_input_filter(**kwargs):
        return None

    async def no_output_filter(**kwargs):
        return kwargs["text"], False

    monkeypatch.setattr("swarm.core.filter_turn.gate_turn_input", no_input_filter)
    monkeypatch.setattr("swarm.core.filter_turn.gate_turn_output", no_output_filter)
    background_jobs.set_job_manager(background_jobs.BackgroundJobManager(durable=True))
    try:
        job = wake.queue_idle_wake(identity, config=_WAKE_CONFIG)
        assert job
        chat_jobs.run_job(job.pk)
        job.refresh_from_db()
        receipt.refresh_from_db()
        assert job.status == "completed", job.error
        assert receipt.notice_claimed and not receipt.notice_lease_token
        assert len(calls) == 1
        assert list(
            ChatMessage.objects.filter(conversation=chat).values_list(
                "sender", "content"
            )
        ) == [
            ("user", "original user task"),
            ("assistant", "waiting for result"),
            ("assistant", "The detached tool returned exit 7."),
        ]
        assert wake.queue_idle_wake(identity, config=_WAKE_CONFIG) is None
        chat_jobs.run_job(job.pk)
        assert len(calls) == 1

        long_receipt = _receipt(user, chat, "long", route=route)
        BackgroundToolReceipt.objects.filter(pk=long_receipt.pk).update(
            output="x" * 4096 + "TAIL-MARKER"
        )
        expected.update(job=long_receipt.pk, mode="long")
        long_job = wake.queue_idle_wake(identity, config=_WAKE_CONFIG)
        assert long_job
        chat_jobs.run_job(long_job.pk)
        long_job.refresh_from_db()
        long_receipt.refresh_from_db()
        assert long_job.status == "completed", long_job.error
        assert long_receipt.notice_claimed and len(calls) == 3
        assert ChatMessage.objects.filter(conversation=chat).count() == 4
        # A model/profile credential or endpoint change between admission
        # and dispatch must fail before any network/model call.
        echo_receipt = _receipt(user, chat, "echo", route=route)
        expected.update(job=echo_receipt.pk, mode="echo")
        echo_job = wake.queue_idle_wake(identity, config=_WAKE_CONFIG)
        assert echo_job
        chat_jobs.run_job(echo_job.pk)
        echo_job.refresh_from_db()
        echo_receipt.refresh_from_db()
        assert echo_job.status == "failed" and len(calls) == 4
        assert not echo_receipt.notice_claimed and not echo_receipt.notice_lease_token
        assert ChatMessage.objects.filter(conversation=chat).count() == 4

        mismatch = _receipt(
            user, chat, "mismatch", route={**route, "fingerprint": "changed"}
        )
        next_job = wake.queue_idle_wake(identity, config=_WAKE_CONFIG)
        assert next_job
        chat_jobs.run_job(next_job.pk)
        next_job.refresh_from_db()
        mismatch.refresh_from_db()
        assert next_job.status == "failed" and len(calls) == 4
        assert not mismatch.notice_claimed
        assert ChatMessage.objects.filter(conversation=chat).count() == 4
    finally:
        background_jobs.set_job_manager(None)


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_two_consumer_entries_wait_for_same_owned_turn_without_overlap(
    monkeypatch,
):
    import asyncio
    from unittest.mock import AsyncMock
    from channels.db import database_sync_to_async
    from swarm.consumers import DjangoChatConsumer
    from swarm.models import DirectSocketTurn
    from swarm.core import session_policy

    @database_sync_to_async
    def setup():
        user = get_user_model().objects.create_user("two-socket-owner")
        chat = ChatConversation.objects.create(
            pk="two-socket-chat", student=user, agent_id="api_agent"
        )
        return user, chat.pk

    user, cid = await setup()
    entered = asyncio.Event()
    release = asyncio.Event()
    second = asyncio.Event()
    consumers = []
    for idx in range(2):
        c = DjangoChatConsumer()
        c.user = user
        c.scope = {"user": user}
        c.conversation_id = cid
        c.messages = []
        c.ui_events = []
        c.send = AsyncMock()
        c._apply_company_route = AsyncMock(return_value=("api_agent", {}))
        c._begin_turn = AsyncMock(side_effect=c._begin_turn)
        c._end_turn = AsyncMock(side_effect=c._end_turn)
        consumers.append(c)

    async def first(*args):
        entered.set()
        await release.wait()

    async def later(*args):
        second.set()

    consumers[0]._run_chat_turn_body = first
    consumers[1]._run_chat_turn_body = later
    session_policy.clear_active_sessions()
    a = asyncio.create_task(
        consumers[0]._run_serialised_chat_turn({"blueprint": "api_agent"}, "first")
    )
    b = None
    try:
        await asyncio.wait_for(entered.wait(), 2)
        b = asyncio.create_task(
            consumers[1]._run_serialised_chat_turn({"blueprint": "api_agent"}, "second")
        )
        for _ in range(100):
            if (
                await database_sync_to_async(
                    DirectSocketTurn.objects.filter(conversation_id=cid).count
                )()
                == 2
            ):
                break
            await asyncio.sleep(0.02)
        assert (
            await database_sync_to_async(
                DirectSocketTurn.objects.filter(conversation_id=cid).count
            )()
            == 2
        )
        assert not second.is_set()
        release.set()
        await asyncio.wait_for(asyncio.gather(a, b), 3)
        assert second.is_set()
        assert not await database_sync_to_async(
            DirectSocketTurn.objects.filter(conversation_id=cid).exists
        )()
    finally:
        release.set()
        for task in (a, b):
            if task is not None and not task.done():
                task.cancel()
        await asyncio.gather(
            *[t for t in (a, b) if t is not None], return_exceptions=True
        )
        session_policy.clear_active_sessions()


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_parallel_foreground_detach_one_never_detaches_its_sibling():
    import asyncio, json
    from agents.tool import FunctionTool
    from channels.db import database_sync_to_async
    from unittest.mock import MagicMock
    from swarm.core.background_jobs import (
        BackgroundJobManager,
        wrap_tool_for_backgrounding,
        set_job_manager,
    )
    from swarm.core.coordination import direct_turn
    from subprocess import CompletedProcess

    @database_sync_to_async
    def setup():
        user = get_user_model().objects.create_user("parallel-detach-owner")
        chat = ChatConversation.objects.create(
            pk="parallel-detach-chat", student=user, agent_id="api_agent"
        )
        return (f"u{user.pk}", chat.agent_id, chat.pk)

    identity = await setup()
    manager = BackgroundJobManager(durable=True)
    set_job_manager(manager)
    started = {key: asyncio.Event() for key in ("a", "b")}
    finish = {key: asyncio.Event() for key in ("a", "b")}
    executed = []

    async def original(ctx, args):
        key = ctx.tool_call_id
        executed.append(key)
        started[key].set()
        await finish[key].wait()
        return CompletedProcess(
            ["fixture"], 7 if key == "a" else 0, f"output-{key}", ""
        )

    tool = FunctionTool(
        name="fixture_parallel",
        description="fixture",
        params_json_schema={
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
        on_invoke_tool=original,
    )
    tool.backgroundable = True
    wrapped = wrap_tool_for_backgrounding(tool)
    try:
        with direct_turn(*identity):
            a = asyncio.create_task(
                wrapped.on_invoke_tool(MagicMock(tool_call_id="a"), "{}")
            )
            b = asyncio.create_task(
                wrapped.on_invoke_tool(MagicMock(tool_call_id="b"), "{}")
            )
            await asyncio.wait_for(
                asyncio.gather(*[e.wait() for e in started.values()]), 2
            )
            assert manager.detach(None) is None  # never detach every in-flight call
            assert manager.detach("a") is not None
            detached = json.loads(await asyncio.wait_for(a, 2))
            assert detached["status"] == "backgrounded"
            assert not b.done()
            finish["b"].set()
            assert (await asyncio.wait_for(b, 2)).returncode == 0
            finish["a"].set()
            row = await database_sync_to_async(BackgroundToolReceipt.objects.get)(
                pk=detached["job_id"]
            )
            # If the child has not yet committed, await its actual manager event.
            job = await database_sync_to_async(manager.get_job)(row.pk)
            await asyncio.wait_for(job.completed_event.wait(), 2)
            rows = await database_sync_to_async(list)(
                BackgroundToolReceipt.objects.filter(
                    conversation_id=identity[2]
                ).order_by("tool_call_id")
            )
            assert [(r.tool_call_id, r.backgrounded, r.exit_code) for r in rows] == [
                ("a", True, 7),
                ("b", False, 0),
            ]
            assert "output-a" in rows[0].output and sorted(executed) == ["a", "b"]
    finally:
        set_job_manager(None)


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_real_chatbot_native_hostname_background_tool_retains_actual_exit_code(
    tmp_path, monkeypatch
):
    import json, socket, asyncio
    from unittest.mock import MagicMock
    from channels.db import database_sync_to_async
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.core.background_jobs import (
        BackgroundJobManager,
        set_job_manager,
        job_wait,
    )
    from swarm.core.coordination import direct_turn

    @database_sync_to_async
    def setup():
        user = get_user_model().objects.create_user(
            "hostname-tool-owner", is_staff=True
        )
        chat = ChatConversation.objects.create(
            pk="hostname-tool-chat", student=user, agent_id="api_agent"
        )
        return (f"u{user.pk}", chat.agent_id, chat.pk)

    identity = await setup()
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(
        json.dumps(
            {
                "settings": {
                    "default_llm_profile": "local-test",
                    "enable_terminal_commands": False,
                },
                "llm": _WAKE_CONFIG["llm"],
            }
        )
    )
    disabled = ChatbotBlueprint("chatbot", config_path=cfg)
    assert not any(
        "read_host_name" in t.name for t in disabled.create_starting_agent([]).tools
    )
    cfg.write_text(
        json.dumps(
            {
                "settings": {
                    "default_llm_profile": "local-test",
                    "enable_terminal_commands": True,
                },
                "llm": _WAKE_CONFIG["llm"],
            }
        )
    )
    bp = ChatbotBlueprint("chatbot", config_path=cfg)
    tools = {t.name: t for t in bp.create_starting_agent([]).tools}
    assert "bg_read_host_name" in tools and "bg_execute_shell_command_tool" not in tools
    manager = BackgroundJobManager(durable=True)
    set_job_manager(manager)
    try:
        with direct_turn(*identity):
            launched = json.loads(
                await tools["bg_read_host_name"].on_invoke_tool(
                    MagicMock(tool_call_id="actual-hostname"), "{}"
                )
            )
            assert launched["status"] == "backgrounded"
            await asyncio.wait_for(job_wait(launched["job_id"], 2), 3)
            row = await database_sync_to_async(BackgroundToolReceipt.objects.get)(
                pk=launched["job_id"]
            )
            assert row.backgrounded and row.exit_code == 0 and row.status == "finished"
            assert (
                json.loads(row.output)["stdout"].strip().lower()
                == socket.gethostname().lower()
            )
            # The process is normally too fast to click, so hold only its
            # creation scheduling in this test; the native result is still
            # from the actual executable, not a fixture.
            native_spawn = asyncio.create_subprocess_exec
            entered = asyncio.Event()
            release = asyncio.Event()

            async def gated_spawn(*args, **kwargs):
                entered.set()
                await release.wait()
                return await native_spawn(*args, **kwargs)

            monkeypatch.setattr(asyncio, "create_subprocess_exec", gated_spawn)
            pending = asyncio.create_task(
                tools["read_host_name"].on_invoke_tool(
                    MagicMock(tool_call_id="manual-hostname"), "{}"
                )
            )
            await asyncio.wait_for(entered.wait(), 2)
            from swarm.consumers import DjangoChatConsumer
            from unittest.mock import AsyncMock

            operator = await database_sync_to_async(get_user_model().objects.get)(
                pk=int(identity[0][1:])
            )
            socket_consumer = DjangoChatConsumer()
            socket_consumer.user = operator
            socket_consumer.active_agent = "api_agent"
            socket_consumer.conversation_id = identity[2]
            socket_consumer.params = {}
            socket_consumer.send_system_message = AsyncMock()
            # Same frame the real hover action sends; no direct manager bypass.
            await socket_consumer.receive(
                json.dumps({"type": "detach_tool", "id": "manual-hostname"})
            )
            socket_consumer.send_system_message.assert_not_called()
            manual = json.loads(await asyncio.wait_for(pending, 2))
            assert manual["status"] == "backgrounded"
            release.set()
            await asyncio.wait_for(job_wait(manual["job_id"], 2), 3)
            second = await database_sync_to_async(BackgroundToolReceipt.objects.get)(
                pk=manual["job_id"]
            )
            assert second.backgrounded and second.exit_code == 0
            assert (
                json.loads(second.output)["stdout"].strip().lower()
                == socket.gethostname().lower()
            )

        @database_sync_to_async
        def preview():
            guest = get_user_model().objects.create_user(
                "preview-hostname", is_staff=False
            )
            chat = ChatConversation.objects.create(
                pk="preview-hostname-chat", student=guest, agent_id="api_agent"
            )
            return (f"u{guest.pk}", chat.agent_id, chat.pk)

        guest_identity = await preview()
        observed = []

        async def forbidden_spawn(*a, **k):
            observed.append(True)
            raise AssertionError("unauthorized native subprocess")

        monkeypatch.setattr(asyncio, "create_subprocess_exec", forbidden_spawn)
        with direct_turn(*guest_identity):
            rejected = json.loads(
                await tools["bg_read_host_name"].on_invoke_tool(
                    MagicMock(tool_call_id="preview-hostname"), "{}"
                )
            )
            if rejected.get("status") == "backgrounded":
                await asyncio.wait_for(job_wait(rejected["job_id"], 2), 3)
                failed = await database_sync_to_async(
                    BackgroundToolReceipt.objects.get
                )(pk=rejected["job_id"])
                assert failed.status == "failed" and failed.exit_code is None
                assert (
                    "owner-operator" in failed.error
                    and socket.gethostname() not in failed.output
                )
        assert not observed
        # A foreign recipe id cannot gain the admitted seat's authority.
        with direct_turn(*identity):
            with pytest.raises(PermissionError):
                manager.create_job("fixture", "wrong-recipe", agent_id="other-agent")
            from swarm.core import command_allowlist

            monkeypatch.setattr(
                command_allowlist,
                "evaluate_command",
                lambda *a, **kw: command_allowlist.AllowlistVerdict(
                    outcome="deny", allowed=False
                ),
            )
            with pytest.raises(PermissionError, match="not explicitly permitted"):
                await tools["read_host_name"].on_invoke_tool(
                    MagicMock(tool_call_id="denied-native-command"), "{}"
                )
            with pytest.raises(ValueError, match="no arguments"):
                await tools["read_host_name"].on_invoke_tool(
                    MagicMock(tool_call_id="extra-args"), '{"command":"whoami"}'
                )
        assert not observed
    finally:
        set_job_manager(None)


@pytest.mark.django_db(transaction=True)
def test_postgres_two_scheduler_claims_make_one_wake_and_waiting_user_wins(monkeypatch):
    """Real PostgreSQL concurrent writers contend for the same conversation lock."""
    import time
    from concurrent.futures import ThreadPoolExecutor
    from django.db import connection, connections, transaction
    from types import SimpleNamespace
    from swarm.core import (
        background_idle_wake as wake,
        direct_turn_gate as gate,
        chat_jobs,
    )

    if connection.vendor != "postgresql":
        pytest.skip("Requires PostgreSQL independent connection row locks")
    user = get_user_model().objects.create_user("pg-wake-owner")
    chat = ChatConversation.objects.create(
        pk="pg-wake-chat", student=user, agent_id="api_agent"
    )
    identity = _identity(user, chat)
    _history(user, chat)
    row = _receipt(user, chat)
    monkeypatch.setattr(
        "swarm.core.usage_guardrails.evaluate_preflight",
        lambda **kw: SimpleNamespace(allowed=True),
    )
    spawned = []
    monkeypatch.setattr(chat_jobs, "spawn_job", spawned.append)

    def query(token, fn):
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT set_config('application_name', %s, false)", [token]
                )
            return fn()
        finally:
            connections["default"].close()

    def wait_locked(tokens):
        deadline = time.monotonic() + 5
        with connection.cursor() as cursor:
            while time.monotonic() < deadline:
                cursor.execute("SELECT pg_stat_clear_snapshot()")
                cursor.execute(
                    "SELECT count(*) FROM pg_stat_activity WHERE application_name = ANY(%s) AND wait_event_type='Lock'",
                    [list(tokens)],
                )
                if cursor.fetchone()[0] == len(tokens):
                    return
                time.sleep(0.025)
        pytest.fail(
            "Concurrent PostgreSQL wake contenders did not reach the real row lock"
        )

    # Use the same locked parent row, not a mocked scheduling guard.
    tokens = ("swarm-wake-race-a", "swarm-wake-race-b")
    with ThreadPoolExecutor(max_workers=2) as pool:
        with transaction.atomic():
            ChatConversation.objects.select_for_update(of=("self",)).get(pk=chat.pk)
            futures = [
                pool.submit(
                    query,
                    token,
                    lambda: wake.queue_idle_wake(identity, config=_WAKE_CONFIG),
                )
                for token in tokens
            ]
            wait_locked(tokens)
        winners = [job for f in futures if (job := f.result(timeout=5)) is not None]
    assert (
        len(winners) == len(spawned) == 1
        and ChatJob.objects.filter(conversation=chat).count() == 1
    )
    job = winners[0]
    row.refresh_from_db()
    assert row.wake_request_id == job.request_id

    # A foreground arrival which holds the conversation lock preempts an
    # unstarted worker waiting on that exact lock, not a running model.
    token = "swarm-wake-race-claim"
    with ThreadPoolExecutor(max_workers=1) as pool:
        with transaction.atomic():
            ChatConversation.objects.select_for_update(of=("self",)).get(pk=chat.pk)
            future = pool.submit(query, token, lambda: gate.claim_chat_job(job.pk))
            wait_locked((token,))
            ticket = gate.queue_socket(identity)
        assert not future.result(timeout=5)
    job.refresh_from_db()
    assert (
        job.status == "cancelled"
        and gate.try_start_socket(identity, ticket) == "admitted"
    )
    gate.release_socket(identity, ticket)


def test_exact_wake_receipt_tool_schema_only_exposes_necessary_truncation(owned_chat):
    from swarm.core import background_idle_wake as wake

    user, chat, other = owned_chat
    identity = _identity(user, chat)
    short = _receipt(user, chat, "short")
    long_output = _receipt(user, chat, "long-output")
    BackgroundToolReceipt.objects.filter(pk=long_output.pk).update(
        output="x" * (wake.WAKE_OUTPUT_BYTES + 1)
    )
    long_error = _receipt(user, chat, "long-error")
    BackgroundToolReceipt.objects.filter(pk=long_error.pk).update(
        error="x" * (wake.WAKE_ERROR_BYTES + 1)
    )
    assert wake._receipt_tools_needed(identity, [short.pk]) == set()
    assert wake._receipt_tools_needed(identity, [long_output.pk]) == {"job_output"}
    assert wake._receipt_tools_needed(identity, [long_error.pk]) == {"job_status"}
    assert wake._receipt_tools_needed(identity, [long_error.pk, long_output.pk]) == {
        "job_output",
        "job_status",
    }
    with pytest.raises(RuntimeError):
        wake._receipt_tools_needed(_identity(other, chat), [short.pk])
    with pytest.raises(RuntimeError):
        wake._receipt_tools_needed(identity, [short.pk, "not-owned"])


def test_planned_turn_never_captures_wake_even_when_plan_is_removed(owned_chat, monkeypatch):
    from types import SimpleNamespace

    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from swarm.core import background_idle_wake as wake
    from swarm.models import ConversationRolePlan

    user, chat, _ = owned_chat
    plan = ConversationRolePlan.objects.create(conversation=chat, revision=1, stages=[{"id": "planned"}])
    model = OpenAIChatCompletionsModel.__new__(OpenAIChatCompletionsModel)
    model.model = "local-only"
    model._client = SimpleNamespace(base_url="http://127.0.0.1:9876/v1", api_key="dummy")
    blueprint = SimpleNamespace(llm_profile=_WAKE_CONFIG["llm"]["local-test"])
    agent = SimpleNamespace(model=model)
    route = {"profile": "local-test", "model": "local-only", "fingerprint": "fixture"}
    monkeypatch.setattr(wake, "configured_route", lambda *_: route)

    with wake.bind_origin(blueprint, agent):
        assert wake.origin() == route
        with wake.bind_origin(blueprint, agent, allow_wake=False):
            captured = wake.origin()
        assert wake.origin() == route

    receipt = _receipt(user, chat, route=route)
    receipt.wake_route = captured
    receipt.save(update_fields=["wake_route"])
    plan.delete()
    assert receipt.wake_route == {}
    assert wake.queue_idle_wake(_identity(user, chat), config=_WAKE_CONFIG) is None


def test_idle_recovery_advances_past_a_full_page_of_ineligible_scopes(owned_chat, monkeypatch):
    from swarm.core import background_idle_wake as wake

    user, chat, _ = owned_chat
    monkeypatch.setattr("swarm.core.config_loader.load_config", lambda: _WAKE_CONFIG)
    monkeypatch.setattr(wake, "_recovery_after", None, raising=False)
    for index in range(50):
        older = ChatConversation.objects.create(
            student=user, agent_id=chat.agent_id, conversation_id=f"scan-a-{index:02d}"
        )
        _receipt(user, older, key=f"scan-{index}")
    _receipt(user, chat, key="scan-eligible")
    # Make the 51st receipt the 51st exact conversation scope in either ordering.
    chat = ChatConversation.objects.create(
        student=user, agent_id=chat.agent_id, conversation_id="scan-z-eligible"
    )
    BackgroundToolReceipt.objects.filter(pk="job_scan-eligible").update(conversation=chat)
    expected = _identity(user, chat)
    attempts = []

    def admit(identity, *, config):
        attempts.append(identity)
        return "admitted" if identity == expected else None

    monkeypatch.setattr(wake, "queue_idle_wake", admit)
    assert wake.tick_pending() is None
    assert len(attempts) == 50
    assert wake.tick_pending() == "admitted"
    assert attempts[-1] == expected
