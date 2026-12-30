"""Exact native continuation through the owner-scoped durable turn."""
import sys
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
from swarm.core import chat_jobs, chat_store
from swarm.core.cli_adapter import CliAdapter, CliResult
from swarm.models import ChatConversation, ChatJob, ChatMessage

pytestmark = pytest.mark.django_db(transaction=True)
AGENT = "fixture_agent"
PROVIDER = "fixture"
OTHER_PROVIDER = "other"
CID_A = "fixture-default"
CID_B = "fixture-target"
NATIVE_A = "native-a"
NATIVE_B = "native-b"
URL = "/v1/chat/jobs/native/"


@pytest.fixture
def context(monkeypatch, tmp_path):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    user = get_user_model().objects.create_user(username="native-test-owner")
    client = APIClient()
    client.force_authenticate(user=user)
    entry = {
        "cmd": [sys.executable, "{prompt}"],
        "acp_mode": "raw",
        "parse": "json:.answer",
        "resume_argv": ["--fixture-resume", "{session_id}"],
        "session_workspace_scoped": True,
    }
    config = {"cli_agents": {PROVIDER: dict(entry), OTHER_PROVIDER: dict(entry)}}

    async def blueprint(_model, params=None):
        bp = CliAgentBlueprint(config=config)
        bp.set_params(params)
        return bp

    mock_spawn = Mock()
    monkeypatch.setattr(chat_jobs, "spawn_job", mock_spawn)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", blueprint)
    monkeypatch.setattr("swarm.views.utils.validate_model_access", lambda *_: True)
    monkeypatch.setattr("swarm.core.llm_task_routing.load_swarm_config", lambda: config)
    for cid, native in ((CID_A, NATIVE_A), (CID_B, NATIVE_B)):
        ChatConversation.objects.create(conversation_id=cid, student=user, agent_id=AGENT)
        chat_store.save(
            chat_store.user_key_for(user), AGENT, [],
            conversation_id=cid, session_id="" if cid == CID_A else cid,
            cli_sessions={PROVIDER: native}, cli_session_workspaces={PROVIDER: str(tmp_path)},
            active_cli=PROVIDER,
        )
    return user, client, config, mock_spawn


def submit(client, **fields):
    return client.post(URL, {
        "agent_id": AGENT, "native_session_id": NATIVE_B, "input": "exact prompt",
        "request_id": str(uuid4()), **fields,
    }, format="json")


def test_native_task_persists_only_selected_conversation(context, monkeypatch, tmp_path):
    _, client, _, spawn = context
    run = AsyncMock(return_value=CliResult(PROVIDER, ok=True, text="exact result", session_id=NATIVE_B))
    monkeypatch.setattr(CliAdapter, "run", run)

    accepted = submit(client)
    assert accepted.status_code == 202, accepted.content
    row = ChatJob.objects.get()
    assert row.conversation_id == CID_B
    spawn.assert_called_once_with(row.pk)
    chat_jobs.run_job(row.pk)
    row.refresh_from_db()

    assert row.status == "completed", row.error
    assert list(ChatMessage.objects.values_list("conversation_id", "sender", "content")) == [
        (CID_B, "user", "exact prompt"), (CID_B, "assistant", "exact result"),
    ]
    assert set(ChatConversation.objects.values_list("pk", flat=True)) == {CID_A, CID_B}
    run.assert_awaited_once_with(
        "exact prompt", workdir=str(tmp_path), session_id=NATIVE_B, session_mode="exact-resume",
    )


@pytest.mark.parametrize(("patch", "status"), [
    ({"native_session_id": ""}, 400),
    ({"native_session_id": "unknown-native"}, 404),
    ({"provider": OTHER_PROVIDER}, 404),
    ({"agent_id": f"{OTHER_PROVIDER}_agent"}, 404),
    ({"provider": "unknown-provider"}, 400),
    ({"agent_id": "remote:fixture"}, 400),
    ({"cwd": "."}, 400),
])
def test_native_task_refuses_without_writes(context, patch, status):
    _, client, _, spawn = context
    response = submit(client, **patch)
    assert response.status_code == status, response.data
    spawn.assert_not_called()
    assert not ChatJob.objects.exists()
    assert not ChatMessage.objects.exists()


def test_native_task_refuses_anonymous_and_other_owner(context):
    _, _, _, spawn = context
    client = APIClient()
    assert submit(client).status_code in (401, 403)
    user = get_user_model().objects.create_user(username="different-native-owner")
    client.force_authenticate(user=user)
    assert submit(client).status_code == 404
    spawn.assert_not_called()
    assert not ChatJob.objects.exists()
    assert not ChatMessage.objects.exists()


def test_native_task_refuses_ambiguous_binding(context, tmp_path):
    user, client, _, spawn = context
    chat_store.save(
        chat_store.user_key_for(user), AGENT, [], conversation_id=CID_A,
        cli_sessions={PROVIDER: NATIVE_B}, cli_session_workspaces={PROVIDER: str(tmp_path)},
    )
    response = submit(client)
    assert response.status_code == 400
    assert "ambiguous" in str(response.data).lower()
    spawn.assert_not_called()
    assert not ChatJob.objects.exists()
    assert not ChatMessage.objects.exists()


def test_native_task_refuses_busy_cli(context, monkeypatch):
    _, client, _, spawn = context
    monkeypatch.setattr("swarm.core.cli_run_registry.is_cli_run_running", lambda *_a, **_kw: True)
    assert submit(client).status_code == 409
    spawn.assert_not_called()
    assert not ChatJob.objects.exists()
    assert not ChatMessage.objects.exists()


def test_native_task_rejects_plain_output_before_dispatch(context):
    _, client, config, spawn = context
    config["cli_agents"][PROVIDER]["parse"] = "text"
    assert submit(client).status_code == 400
    spawn.assert_not_called()
    assert not ChatJob.objects.exists()


def test_shared_cli_seat_never_infers_provider(context):
    _, client, config, spawn = context
    config["cli_agents"]["cli"] = dict(config["cli_agents"][PROVIDER])
    assert submit(client, agent_id="cli_agent").status_code == 400
    spawn.assert_not_called()


def test_native_task_refuses_unsupported_route(context):
    _, client, config, spawn = context
    config["cli_agents"][PROVIDER]["resume_argv"] = []
    assert submit(client).status_code == 400
    spawn.assert_not_called()
    assert not ChatJob.objects.exists()


@pytest.mark.parametrize("result", [
    CliResult(PROVIDER, ok=False, text="", error="session not found"),
    CliResult(PROVIDER, ok=True, text="another session answered", session_id=NATIVE_A),
    CliResult(PROVIDER, ok=True, text="answer omitted its session identity"),
])
def test_provider_refusal_or_mismatch_never_retries(context, monkeypatch, result):
    _, client, _, _ = context
    run = AsyncMock(return_value=result)
    monkeypatch.setattr(CliAdapter, "run", run)
    assert submit(client).status_code == 202
    row = ChatJob.objects.get()
    chat_jobs.run_job(row.pk)
    row.refresh_from_db()
    assert row.status == "failed"
    assert row.error and not row.output_text
    assert list(ChatMessage.objects.values_list("conversation_id", "sender")) == [(CID_B, "user")]
    assert run.await_count == 1
    assert run.await_args.kwargs["session_id"] == NATIVE_B


def test_queued_task_rechecks_changed_binding(context, monkeypatch, tmp_path):
    user, client, _, _ = context
    run = AsyncMock()
    monkeypatch.setattr(CliAdapter, "run", run)
    assert submit(client).status_code == 202
    row = ChatJob.objects.get()
    chat_store.save(
        chat_store.user_key_for(user), AGENT, [], conversation_id=CID_B, session_id=CID_B,
        cli_sessions={PROVIDER: "replacement-native"}, cli_session_workspaces={PROVIDER: str(tmp_path)},
    )
    chat_jobs.run_job(row.pk)
    row.refresh_from_db()
    assert row.status == "failed"
    assert "binding changed" in row.error
    run.assert_not_awaited()


def test_queued_task_rechecks_owner_activity(context, monkeypatch):
    user, client, _, _ = context
    run = AsyncMock()
    monkeypatch.setattr(CliAdapter, "run", run)
    assert submit(client).status_code == 202
    row = ChatJob.objects.get()
    user.is_active = False
    user.save(update_fields=["is_active"])
    chat_jobs.run_job(row.pk)
    row.refresh_from_db()
    assert row.status == "failed"
    run.assert_not_awaited()


@pytest.mark.parametrize(("provider_output", "status"), [
    ('{"session_id":"native-b","answer":"exact result"}', "completed"),
    ('{"session_id":"native-a","answer":"other result"}', "failed"),
    ('{"answer":"identity missing"}', "failed"),
    ('{"session_id":"native-a","session_id":"native-b","answer":"ambiguous"}', "failed"),
    ('{"session_id":"native-b"}', "failed"),
])
def test_native_subprocess_invocation_and_structured_answer(context, tmp_path, provider_output, status):
    _, client, config, _ = context
    dispatches = tmp_path / "dispatches"
    code = (
        "from pathlib import Path; import sys; "
        "assert sys.argv[1:] == ['--fixture-resume', 'native-b', '--', '--continue']; "
        f"with_path = Path({str(dispatches)!r}); "
        "with_path.write_text(with_path.read_text() + 'run\\n' if with_path.exists() else 'run\\n'); "
        f"print({provider_output!r})"
    )
    config["cli_agents"][PROVIDER].update(
        cmd=[sys.executable, "-c", code, "--", "{prompt}"], resume_insert=3, parse="json:.answer",
    )
    request_id = str(uuid4())
    assert submit(client, input="--continue", request_id=request_id).status_code == 202
    row = ChatJob.objects.get()
    chat_jobs.run_job(row.pk)
    row.refresh_from_db()
    assert submit(client, input="--continue", request_id=request_id).json()["id"] == str(row.pk)
    assert row.status == status, row.error
    assert dispatches.read_text().splitlines() == ["run"]
    assert list(ChatMessage.objects.filter(sender="user").values_list("conversation_id", "content")) == [
        (CID_B, "--continue"),
    ]
    answer = list(ChatMessage.objects.filter(sender="assistant").values_list("conversation_id", "content"))
    assert answer == ([(CID_B, "exact result")] if status == "completed" else [])
    assert set(ChatConversation.objects.values_list("pk", flat=True)) == {CID_A, CID_B}


@pytest.mark.asyncio
@pytest.mark.parametrize(("name", "cmd_suffix", "prompt_mode", "insert"), [
    ("ocr", [], "none", 1),
    ("fixture", ["--"], "stdin", 2),
    ("fixture", ["--session", "native-a"], "stdin", 1),
    ("grok", ["-s", "native-a"], "stdin", 1),
])
async def test_invalid_effective_native_argv_does_not_spawn(monkeypatch, name, cmd_suffix, prompt_mode, insert):
    spawn = AsyncMock()
    monkeypatch.setattr("swarm.core.cli_adapter.asyncio.create_subprocess_exec", spawn)
    adapter = CliAdapter.from_config(name, {
        "cmd": [sys.executable, *cmd_suffix], "prompt_mode": prompt_mode,
        "resume_insert": insert, "resume_argv": ["--fixture-resume", "{session_id}"],
    })
    result = await adapter.run("review workspace", session_id=NATIVE_B, session_mode="exact-resume")
    assert not result.ok
    assert result.prompt_started is False
    spawn.assert_not_awaited()


def test_cancelling_queued_native_job_cannot_signal_a_peer(context, monkeypatch):
    _, client, _, _ = context
    assert submit(client).status_code == 202
    row = ChatJob.objects.get()
    terminate = Mock()
    monkeypatch.setattr("swarm.core.cli_run_registry.terminate_cli_runs", terminate)
    response = client.post(f"/v1/chat/jobs/{row.pk}/cancel/", {}, format="json")
    assert response.status_code == 200
    assert response.json()["status"] == "cancelled"
    terminate.assert_not_called()


def test_running_native_cancellation_only_signals_the_job_child(context, monkeypatch):
    user, client, _, _ = context
    assert submit(client).status_code == 202
    row = ChatJob.objects.get()
    ChatJob.objects.filter(pk=row.pk).update(status="running")

    from swarm.core import cli_run_registry as registry

    monkeypatch.setattr(registry, "_process_alive", lambda _pid: True)
    monkeypatch.setattr(registry, "_pgid_still_ours", lambda _run: True)
    signal = Mock(return_value=True)
    monkeypatch.setattr(registry, "terminate_process_group", signal)

    key = chat_store.user_key_for(user)
    peer = registry.register_cli_run(
        user_key=key, agent_id=AGENT, conversation_id=CID_B, pid=100, pgid=100,
    )
    owned = registry.register_cli_run(
        user_key=key, agent_id=AGENT, conversation_id=CID_B, pid=101, pgid=101, job_id=str(row.pk),
    )
    try:
        response = client.post(f"/v1/chat/jobs/{row.pk}/cancel/", {}, format="json")
        assert response.status_code == 200
        assert response.json()["cancel_requested"] is True
        signal.assert_called_once_with(101, 101)
        assert registry.was_user_terminated(owned)
        assert not registry.was_user_terminated(peer)
    finally:
        registry.unregister_cli_run(owned)
        registry.unregister_cli_run(peer)


@pytest.mark.asyncio
async def test_exact_cli_dispatch_blocks_an_interleaved_ordinary_turn(monkeypatch):
    from swarm.core.native_task import (
        NATIVE_TASK_PARAM,
        NativeTaskRefused,
        NativeTaskTarget,
    )

    exact_bp = CliAgentBlueprint(config={})
    regular_bp = CliAgentBlueprint(config={})
    params = {"user_key": "u1", "agent_id": AGENT, "conversation_id": CID_B}
    regular_bp.set_params(params)
    exact_bp.set_params({**params, NATIVE_TASK_PARAM: NativeTaskTarget(CID_B, NATIVE_B, None)})

    async def strict_turn(_messages, _params, _target):
        yield {"started": True}

    async def ordinary_turn(_messages, _params, **_kwargs):
        yield {"ordinary": True}

    monkeypatch.setattr(exact_bp, "_run_native_task", strict_turn)
    monkeypatch.setattr(regular_bp, "_run_cli_turn", ordinary_turn)
    strict = exact_bp.run([])
    try:
        assert await anext(strict) == {"started": True}
        with pytest.raises(NativeTaskRefused, match="busy"):
            await anext(regular_bp.run([]))
    finally:
        await strict.aclose()
    assert [message async for message in regular_bp.run([])] == [{"ordinary": True}]


@pytest.mark.parametrize("agent", ["omp_agent", "cli_agent"])
def test_omp_native_worker_stays_on_live_b_and_recovers_receipt(context, tmp_path, monkeypatch, agent):
    """Use the production pool and worker loop with two local fake ACP clients."""
    import asyncio

    from django.db import close_old_connections

    from swarm.core import acp_adapter as pool
    from tests.core.test_acp_adapter import _adapter, _log_methods, _log_params

    owner, client, config, spawn = context
    key = chat_store.user_key_for(owner)
    config["cli_agents"]["omp"] = {
        "cmd": [sys.executable], "acp_mode": "acp", "prompt_mode": "stdin",
    }
    monkeypatch.setattr("swarm.views.cli_sessions_api._is_operator", lambda _: True)
    ids = ["omp-source-a", "omp-source-b"]
    for cid in ids:
        ChatConversation.objects.create(conversation_id=cid, student=owner, agent_id=agent)
    before_count = ChatConversation.objects.count()

    replay_id = str(uuid4())

    def picker(known, wanted, *, unavailable=False):
        try:
            params = {"agent": agent, "cli": "omp"}
            response = client.get("/v1/cli-sessions/", params)
            assert response.status_code == 200, response.data
            rows = response.data["sessions"]
            assert {row["id"] for row in rows} == set(known)
            selected = client.post("/v1/cli-sessions/select/", {
                **params, "session_id": wanted, "from_conversation_id": ids[0],
            }, format="json")
            assert ChatConversation.objects.count() == before_count
            if unavailable:
                assert selected.status_code in (400, 404, 409)
                return
            assert selected.status_code == 200, selected.data
            assert selected.data["conversation_id"] == ids[1]
            assert selected.data["cli_session_id"] == wanted
            # A live ID that rebound since listing must fail before job creation.
            jobs_before = ChatJob.objects.count()
            stale = submit(client, agent_id=agent, provider="omp", native_session_id=wanted,
                           expected_conversation_id=ids[0])
            assert stale.status_code == 404
            assert ChatJob.objects.count() == jobs_before
            expected = list(ChatMessage.objects.filter(conversation_id=ids[1]).values_list("content", flat=True))
            assert [m["content"] for m in selected.data["turns"]] == expected
            return selected.data["cli_session_id"]
        finally:
            close_old_connections()

    def send(native, marker, *, expected=202, replay=False):
        try:
            response = submit(
                client, agent_id=agent, provider="omp", native_session_id=native, input=marker,
                request_id=replay_id if replay or marker == "B second" else str(uuid4()),
                **({"expected_conversation_id": ids[1]} if replay else {}),
            )
            assert response.status_code == expected, response.data
            if expected == 202:
                job = ChatJob.objects.get(pk=response.data["id"])
                assert job.conversation_id == ids[1]
                if replay:
                    assert job.status == "completed"
                    for bad in ("", None, 42, ids[0], " " + ids[1]):
                        changed = submit(
                            client, agent_id=agent, provider="omp", native_session_id=native,
                            input=marker, request_id=replay_id, expected_conversation_id=bad,
                        )
                        assert changed.status_code == 404
                    return
                chat_jobs.run_job(job.pk)
                job.refresh_from_db()
                assert job.status == "completed", job.error
                assert job.output_text == "ACP:" + marker
        finally:
            close_old_connections()

    async def browser_turn(*, cold=False, override=None):
        from swarm.consumers import DjangoChatConsumer

        chat = DjangoChatConsumer()
        chat.scope = {"user": owner}
        chat.user = owner
        chat.conversation_id = ids[1]
        chat.messages = [{"role": "user", "content": "web B"}]
        chat.ui_events = []
        chat.send = AsyncMock()
        chat.send_error_message = AsyncMock()
        chat._persist_completed_turn = AsyncMock()
        chat._emit_suggestions_if_enabled = AsyncMock()
        calls = []

        async def wrong_route(*_args, **_kwargs):
            calls.append(True)
            yield {"messages": [{"role": "assistant", "content": "wrong"}]}

        with monkeypatch.context() as scoped:
            scoped.delenv("SWARM_TEST_MODE", raising=False)
            scoped.setattr(CliAgentBlueprint, "_run_cli_turn", wrong_route)
            scoped.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(
                return_value=CliAgentBlueprint(config=config),
            ))
            if override is None:
                await chat._emit_new_cli_session_notice(agent, {"cli": "omp"})
                assert "Started a new omp session" not in str(chat.send.await_args_list)
            await chat.respond_with_blueprint(
                agent, "fixture-answer", params={"cli": "omp"} if override is None else override,
            )
        assert not calls, "The browser used the ordinary turn which can start a fresh session"
        if cold or override is not None:
            chat.send_error_message.assert_awaited_once()
            assert "OMP" in str(chat.send_error_message.await_args)
        else:
            chat.send_error_message.assert_not_awaited()
            assert chat.messages[-1]["content"] == "ACP:web B"

    async def exercise():
        paths = [tmp_path / "a.log", tmp_path / "b.log"]
        clients = []
        for cid, log in zip(ids, paths, strict=True):
            adapter = _adapter(tmp_path, name="omp", ACP_FAKE_LOG=log)
            adapter._mcp_servers = {}
            adapter.conversation_id = cid
            adapter.user_key = key
            adapter.seat_id = agent
            clients.append(adapter)
        a, b = clients
        try:
            first = await a.run("seed A", workdir=str(tmp_path))
            second = await b.run("seed B", workdir=str(tmp_path))
            assert first.ok and second.ok and first.session_id != second.session_id
            assert second.session_id
            from swarm.consumers import DjangoChatConsumer

            original = paths[0].read_bytes()
            await asyncio.to_thread(picker, [first.session_id, second.session_id], second.session_id)
            # Switching from A then reloading B disconnects two empty sockets.
            # Neither conversation is disposable while a live session owns it.
            socket = DjangoChatConsumer()
            socket.user = owner
            socket.active_agent = agent
            for cid in ids:
                await socket.delete_conversation(cid)
            await asyncio.to_thread(picker, [first.session_id, second.session_id], second.session_id)
            for prompt in ("B first", "B second"):
                selected = await asyncio.to_thread(picker, [first.session_id, second.session_id], second.session_id)
                await asyncio.to_thread(send, selected, prompt)
            await asyncio.to_thread(picker, [first.session_id, second.session_id], "missing", unavailable=True)
            assert paths[0].read_bytes() == original
            calls = _log_params(paths[1], "session/prompt")
            assert [c["sessionId"] for c in calls] == [second.session_id] * 3
            assert [c["prompt"][0]["text"] for c in calls] == ["seed B", "B first", "B second"]
            await asyncio.to_thread(picker, [first.session_id, second.session_id], second.session_id)
            if agent == "cli_agent":
                await browser_turn(override={"cli": "other"})
                await browser_turn(override={})
            await browser_turn()
            assert paths[0].read_bytes() == original
            browser = _log_params(paths[1], "session/prompt")[-1]
            assert browser["sessionId"] == second.session_id
            assert browser["prompt"][0]["text"] == "web B"
            assert _log_methods(paths[1]).count("session/new") == 1
            stable = [p.read_bytes() for p in paths]
            with pool._SESSION_GUARD:
                pool._OMP_TURNS.add(b._pool_key())
            try:
                await asyncio.to_thread(picker, [first.session_id], second.session_id, unavailable=True)
                await asyncio.to_thread(send, second.session_id, "busy", expected=404)
                await asyncio.to_thread(send, second.session_id, "B second", replay=True)
            finally:
                with pool._SESSION_GUARD:
                    pool._OMP_TURNS.discard(b._pool_key())
            assert stable == [p.read_bytes() for p in paths]
            await b.close()
            stable = [p.read_bytes() for p in paths]
            await browser_turn(cold=True)
            if agent == "cli_agent":
                await browser_turn(cold=True, override={"cli": "other"})
            await asyncio.to_thread(picker, [first.session_id], second.session_id, unavailable=True)
            await asyncio.to_thread(send, second.session_id, "cold", expected=404)
            await asyncio.to_thread(send, second.session_id, "B second", replay=True)
            await asyncio.to_thread(send, second.session_id, "changed", replay=True, expected=409)
            assert stable == [p.read_bytes() for p in paths]
        finally:
            await a.close()
            await b.close()

    asyncio.run(exercise())
    assert spawn.call_count == 2
    assert ChatConversation.objects.count() == before_count
    assert list(ChatMessage.objects.values_list("conversation_id", "content")) == [
        (ids[1], "B first"), (ids[1], "ACP:B first"),
        (ids[1], "B second"), (ids[1], "ACP:B second"),
    ]


@pytest.mark.parametrize("scenario", ["duplicate", "late-duplicate", "cancel", "cancel-running", "lost-workspace"])
def test_live_omp_pre_dispatch_controls(context, monkeypatch, tmp_path, scenario):
    """Two valid ACP clients can return the same ID, even after acceptance."""
    import asyncio

    from django.db import close_old_connections

    from swarm.core import acp_adapter as pool
    from tests.core.test_acp_adapter import _adapter

    owner, client, config, spawn = context
    agent, native = "omp_agent", "overlapping-session"
    config["cli_agents"]["omp"] = {"cmd": [sys.executable], "acp_mode": "acp", "prompt_mode": "stdin"}
    key = chat_store.user_key_for(owner)
    ids = ("omp-a", "omp-b")
    workspace = tmp_path / "work"
    workspace.mkdir()
    for cid in ids:
        ChatConversation.objects.create(conversation_id=cid, student=owner, agent_id=agent)

    def accept():
        try:
            response = submit(client, agent_id=agent, provider="omp", native_session_id=native)
            if scenario == "duplicate":
                assert response.status_code == 404
                return None
            assert response.status_code == 202, response.data
            return ChatJob.objects.get(pk=response.data["id"])
        finally:
            close_old_connections()

    async def exercise():
        logs = [tmp_path / f"{cid}.log" for cid in ids]
        clients = []
        for index, cid in enumerate(ids):
            adapter = _adapter(tmp_path, name="omp", ACP_FAKE_LOG=logs[index], ACP_FAKE_SESSION_ID=native)
            adapter._mcp_servers = {}
            adapter.conversation_id, adapter.user_key, adapter.seat_id = cid, key, agent
            clients.append(adapter)
        a, b = clients
        try:
            assert (await b.run("seed B", workdir=str(workspace))).session_id == native
            if scenario == "duplicate":
                assert (await a.run("seed A", workdir=str(workspace))).session_id == native
            before = [log.read_bytes() if log.exists() else None for log in logs]
            job = await asyncio.to_thread(accept)
            if scenario == "late-duplicate":
                assert (await a.run("seed A", workdir=str(workspace))).session_id == native
                before[0] = logs[0].read_bytes()
            if scenario in ("cancel", "lost-workspace"):
                original = pool.AcpAdapter._collect_on_session_loop

                async def intervene(adapter, *args):
                    if scenario == "cancel":
                        # Stop this worker while it is waiting for the owner loop.
                        await asyncio.to_thread(chat_jobs.cancel_job, job)
                    else:
                        workspace.rmdir()
                    return await original(adapter, *args)

                monkeypatch.setattr(pool.AcpAdapter, "_collect_on_session_loop", intervene)
            if scenario == "cancel-running":
                # Block the exact owner's prompt and require cancellation to
                # propagate back across loops without signalling a later turn.
                entered, interrupted = asyncio.Event(), asyncio.Event()

                async def blocked(*_args, **_kwargs):
                    entered.set()
                    try:
                        await asyncio.sleep(30)
                        yield "late reply"
                    finally:
                        interrupted.set()

                live = pool._SESSIONS[b._pool_key()]
                monkeypatch.setattr(live.client, "session_prompt", blocked)
                worker = asyncio.create_task(asyncio.to_thread(chat_jobs.run_job, job.pk))
                await asyncio.wait_for(entered.wait(), 5)
                await asyncio.to_thread(chat_jobs.cancel_job, job)
                await asyncio.wait_for(interrupted.wait(), 5)
                await asyncio.wait_for(worker, 5)
                assert b._pool_key() not in pool._SESSIONS
            elif job is not None:
                await asyncio.wait_for(asyncio.to_thread(chat_jobs.run_job, job.pk), 10)
            assert [log.read_bytes() if log.exists() else None for log in logs] == before
        finally:
            await a.close()
            await b.close()

    asyncio.run(exercise())
    if scenario == "duplicate":
        spawn.assert_not_called()
        assert not ChatJob.objects.exists()
        assert not ChatMessage.objects.exists()
    else:
        job = ChatJob.objects.get()
        assert job.status == ("cancelled" if scenario.startswith("cancel") else "failed"), job.error
        assert not job.output_text
        assert not ChatMessage.objects.filter(sender="assistant").exists()


def test_live_omp_config_read_failure_does_not_offer_raw_or_mint(context, monkeypatch):
    _, client, _, _ = context
    monkeypatch.setattr("swarm.core.llm_task_routing.load_swarm_config", Mock(side_effect=OSError))
    params = {"agent": "omp_agent", "cli": "omp"}
    assert client.get("/v1/cli-sessions/", params).status_code == 503
    response = client.post("/v1/cli-sessions/select/", {**params, "session_id": "stale"}, format="json")
    assert response.status_code == 503
    assert not ChatConversation.objects.filter(agent_id="omp_agent").exists()


def test_live_omp_missing_workspace_cannot_be_picked(context, monkeypatch, tmp_path):
    owner, client, config, _ = context
    config["cli_agents"]["omp"] = {"acp_mode": "acp"}
    agent = "omp_agent"
    ChatConversation.objects.create(conversation_id="bound", agent_id=agent, student=owner)
    monkeypatch.setattr("swarm.core.acp_adapter.omp_session_ids", lambda *_: ["abc"])
    monkeypatch.setattr("swarm.core.acp_adapter.owned_omp_workspace", lambda *_: ("bound", str(tmp_path / "gone")))
    params = {"agent": agent, "cli": "omp"}
    assert client.get("/v1/cli-sessions/", params).data["sessions"] == []
    response = client.post("/v1/cli-sessions/select/", {**params, "session_id": "abc"}, format="json")
    assert response.status_code in (400, 404)
    assert not ChatConversation.objects.get(pk="bound").context_meta


@pytest.mark.parametrize("pinned", [False, True])
def test_omp_refuses_foreign_conversations_before_considering_selection(context, pinned):
    from rest_framework.exceptions import NotFound

    from swarm.core.omp_picker import selected_target

    owner, _, _, spawn = context
    other = get_user_model().objects.create_user(username="other-omp-owner")
    if pinned:
        ChatConversation.objects.filter(pk=CID_A).update(
            context_meta={"selected_omp_acp": {"id": "cold", "workspace": "/tmp"}},
        )
    with pytest.raises(NotFound):
        selected_target(other, AGENT, CID_A)
    assert selected_target(owner, AGENT, CID_B) is None
    assert selected_target(owner, AGENT, "fresh-thread") is None
    spawn.assert_not_called()


def test_cold_selected_empty_omp_binding_survives_disconnect(context):
    from asgiref.sync import async_to_sync
    from rest_framework.exceptions import NotFound

    from swarm.consumers import DjangoChatConsumer
    from swarm.core.omp_picker import selected_target

    user, _, _, _ = context
    chat = DjangoChatConsumer()
    chat.user = user
    chat.active_agent = "omp_agent"
    cid = "empty-omp"
    ChatConversation.objects.create(
        conversation_id=cid, student=user, agent_id=chat.active_agent,
        context_meta={"selected_omp_acp": {"id": "cold", "workspace": "/tmp"}},
    )
    async_to_sync(chat.delete_conversation)(cid)
    with pytest.raises(NotFound):
        selected_target(user, chat.active_agent, cid)


def test_empty_unselected_conversation_still_cleans_up(context):
    from asgiref.sync import async_to_sync

    from swarm.consumers import DjangoChatConsumer

    user, _, _, _ = context
    chat = DjangoChatConsumer()
    chat.user = user
    chat.active_agent = "omp_agent"
    cid = "ordinary-empty"
    ChatConversation.objects.create(conversation_id=cid, student=user, agent_id=chat.active_agent)
    async_to_sync(chat.delete_conversation)(cid)
    assert not ChatConversation.objects.filter(pk=cid).exists()


@pytest.mark.parametrize("change", ["missing", "invalid", "raw"])
def test_live_omp_picker_refuses_changed_config_at_select(monkeypatch, tmp_path, change):
    from swarm.core import remotes

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    config = tmp_path / "swarm_config.json"
    config.write_text('{"cli_agents":{"omp":{"acp_mode":"acp"}}}')
    monkeypatch.setattr(remotes, "resolve_config_path", lambda *_: config)
    client = APIClient()
    user = get_user_model().objects.create_user(username="config-test-owner")
    client.force_authenticate(user=user)
    params = {"agent": "omp_agent", "cli": "omp"}
    listing = client.get("/v1/cli-sessions/", params)
    assert listing.status_code == 200 and listing.data["live_acp"]
    if change == "missing":
        config.unlink()
    else:
        config.write_text("{" if change == "invalid" else '{"cli_agents":{"omp":{"acp_mode":"raw"}}}')
    response = client.post("/v1/cli-sessions/select/", {
        **params, "session_id": "formerly-live", "live_acp": listing.data["live_acp"],
    }, format="json")
    assert response.status_code == 409
    assert not ChatConversation.objects.filter(student=user).exists()


@pytest.mark.parametrize("pinned", [True, False])
def test_start_new_omp_never_reuses_empty_conversation(context, pinned, tmp_path, monkeypatch):
    raw_write = Mock()
    monkeypatch.setattr("swarm.core.cli_session_select.put_cli_session", raw_write)
    monkeypatch.setattr("swarm.core.agent_settings.set_cli_session_id", raw_write)
    owner, client, config, _ = context
    config["cli_agents"]["omp"] = {"acp_mode": "acp"}
    agent = "omp_agent"
    meta = {"selected_omp_acp": {"id": "B", "workspace": str(tmp_path)}} if pinned else {}
    prior = ChatConversation.objects.create(
        conversation_id="empty-b", student=owner, agent_id=agent, context_meta=meta,
    )
    response = client.post("/v1/cli-sessions/select/", {
        "agent": agent, "cli": "omp", "start_new": True,
        "from_conversation_id": "empty-b", "live_acp": True,
    }, format="json")
    assert response.status_code == 200, response.data
    new_id = response.data["conversation_id"]
    assert new_id and new_id != prior.conversation_id
    assert not response.data.get("same_session") and not response.data.get("cli_session_id")
    prior.refresh_from_db()
    assert prior.context_meta == meta
    fresh = ChatConversation.objects.get(student=owner, agent_id=agent, conversation_id=new_id)
    assert "selected_omp_acp" not in (fresh.context_meta or {})
    raw_write.assert_not_called()


def test_bound_pi_list_filters_busy_and_stale_and_pins_workspace(context, monkeypatch, tmp_path):
    import json

    from swarm.core.pi_print import session_directory

    user, client, config, spawn = context
    store = tmp_path / "sessions"
    store.mkdir()
    seat = "pi_agent"
    config["cli_agents"]["pi"] = {
        "cmd": [sys.executable, "-p", "--mode", "json"], "acp_mode": "raw",
        "parse": "json:pi.final", "list_store_dir": str(store), "session_workspace_scoped": True,
        "resume_argv": ["--session", "{session_id}"],
    }
    monkeypatch.setattr("swarm.views.cli_sessions_api._is_operator", lambda _: True)
    monkeypatch.setattr("swarm.views.cli_sessions_api._swarm_config", lambda: config)
    busy = []
    monkeypatch.setattr("swarm.core.session_policy.list_active_task_sessions", lambda *_: busy)
    original = tmp_path / "origin"
    original.mkdir()
    ids = [str(uuid4()), str(uuid4())]

    def bind(cid, sid, workspace):
        directory, _ = session_directory(store, str(workspace))
        directory.mkdir(exist_ok=True)
        path = directory / f"one_{sid}.jsonl"
        path.write_text(json.dumps({"type": "session", "version": 3, "id": sid, "cwd": str(workspace)}))
        ChatConversation.objects.get_or_create(student=user, agent_id=seat, conversation_id=cid)
        chat_store.save(
            chat_store.user_key_for(user), seat, [], conversation_id=cid, session_id=cid,
            cli_sessions={"pi": sid}, cli_session_workspaces={"pi": str(workspace)}, active_cli="pi",
        )
        return path

    bind("pi-a", ids[0], original)
    path = bind("pi-b", ids[1], original)

    def listing():
        return client.get("/v1/cli-sessions/", {"cli": "pi", "agent": seat, "live": 1})

    result = listing()
    assert result.status_code == 200 and result.data["bound_pi"]
    rows = {row["id"]: row for row in result.data["sessions"]}
    assert set(rows) == set(ids)
    assert str(original) not in str(rows)
    with monkeypatch.context() as automatic:
        automatic.setitem(config["cli_agents"]["pi"], "acp_mode", "auto")
        automatic.setattr("swarm.core.acp_mode.acpx_is_available", lambda: True)
        automatic.setattr("swarm.core.acp_launch.acp_launch_readiness", lambda *_: {"ok": True})
        assert listing().status_code == 400
    busy.append("pi-b")
    assert [row["id"] for row in listing().data["sessions"]] == [ids[0]]
    busy.clear()
    backup = path.with_name("two_" + ids[1] + ".jsonl")
    backup.write_bytes(path.read_bytes())
    assert [row["id"] for row in listing().data["sessions"]] == [ids[0]]
    backup.unlink()
    target = dict(
        agent_id=seat, provider="pi", native_session_id=ids[1], expected_conversation_id="pi-b",
        expected_binding_tag=rows[ids[1]]["binding_tag"], request_id=str(uuid4()),
    )
    assert submit(client, **{**target, "expected_conversation_id": "pi-a"}).status_code == 404
    path.unlink()
    assert submit(client, **target).status_code == 404
    bind("pi-b", ids[1], original)
    bind("pi-a", ids[1], original)
    assert listing().data["sessions"] == []
    bind("pi-a", ids[0], original)
    moved = tmp_path / "moved"
    moved.mkdir()
    bind("pi-b", ids[1], moved)
    assert submit(client, **target).status_code == 404
    assert not ChatJob.objects.exists()
    spawn.assert_not_called()
    bind("pi-b", ids[1], original)
    result = submit(client, **target)
    assert result.status_code == 202, result.data
    assert result.data["native_provider"] == "pi" and result.data["conversation_id"] == "pi-b"
    from datetime import timedelta

    from django.utils import timezone

    assert [r["id"] for r in listing().data["sessions"]] == [ids[0]]
    ChatJob.objects.update(lease_expires_at=timezone.now() - timedelta(seconds=1))
    assert len(listing().data["sessions"]) == 2
    assert ChatJob.objects.get().status == "queued"
    path.unlink()
    assert submit(client, **target).data["id"] == result.data["id"]
    assert ChatJob.objects.count() == 1 and ChatMessage.objects.filter(conversation_id="pi-b").count() == 1
    assert not ChatMessage.objects.filter(conversation_id="pi-a").exists()
    spawn.assert_called_once()
    monkeypatch.setattr("swarm.views.cli_sessions_api._is_operator", lambda _: False)
    assert listing().status_code == 403


def test_native_turn_follows_browser_sequence_and_identifies_its_own_answer(context, monkeypatch):
    _, client, _, _ = context
    chat = ChatConversation.objects.get(pk=CID_B)
    chat.ui_events = [{"role": "status", "seq": 15, "content": "working"}]
    chat.save()
    for role, seq in [("user", 5), ("assistant", 11)]:
        ChatMessage.objects.create(conversation=chat, sender=role, content="before", extra={"seq": seq})
    result = submit(client)
    assert result.status_code == 202
    run = AsyncMock(return_value=CliResult(PROVIDER, ok=True, text="before", session_id=NATIVE_B))
    monkeypatch.setattr(CliAdapter, "run", run)
    job = ChatJob.objects.get()
    chat_jobs.run_job(job.pk)
    rows = list(chat.chat_messages.order_by("pk"))
    assert [row.extra.get("seq") for row in rows] == [5, 11, 16, 17]
    assert rows[-1].extra["reply_link"]["id"] == job.id.hex


def test_queued_pi_profile_must_keep_verified_resume(context, tmp_path):
    from rest_framework.exceptions import ValidationError

    from swarm.core.native_task import NativeTaskTarget

    _, _, config, _ = context
    config["cli_agents"]["pi"] = dict(config["cli_agents"][PROVIDER], parse="json:.answer")
    blueprint = CliAgentBlueprint(config=config)
    with pytest.raises(ValidationError, match="Pi"):
        blueprint.validate_native_task(
            {"cli": "pi"}, NativeTaskTarget(CID_B, str(uuid4()), str(tmp_path)), agent="pi_agent",
        )


@pytest.mark.parametrize("stamps", [[None, None], [0, None], [None, 10]])
def test_native_append_follows_unstamped_history_and_events(context, stamps):
    _, client, _, _ = context
    chat = ChatConversation.objects.get(pk=CID_B)
    chat.ui_events = [{"role": "status", "content": str(i)} for i in range(3)]
    chat.save()
    for role, seq in zip(("user", "assistant"), stamps, strict=True):
        ChatMessage.objects.create(conversation=chat, sender=role, content="before",
                                   extra={} if seq is None else {"seq": seq})
    assert submit(client).status_code == 202
    assert chat.chat_messages.order_by("pk").last().extra["seq"] == max(3, (stamps[1] or 0) + 1)


@pytest.mark.parametrize("use_default", [False, True])
def test_empty_bound_pi_survives_disconnect_while_unbound_chat_is_removed(context, tmp_path, use_default):
    from asgiref.sync import async_to_sync

    from swarm.consumers import DjangoChatConsumer

    user, _, _, _ = context
    socket = DjangoChatConsumer()
    socket.user = user
    socket.active_agent = seat = "pi_agent"
    cid = chat_store.conversation_id_for(user, seat) if use_default else "empty-bound-pi"
    ChatConversation.objects.create(conversation_id=cid, student=user, agent_id=seat)
    chat_store.save(
        chat_store.user_key_for(user), seat, [], conversation_id=cid, session_id="" if use_default else cid,
        cli_sessions={"pi": str(uuid4())}, cli_session_workspaces={"pi": str(tmp_path)}, active_cli="pi",
    )
    close = async_to_sync(socket.delete_conversation)
    close(cid)
    assert ChatConversation.objects.filter(pk=cid, student=user, agent_id=seat).exists()
    ChatConversation.objects.create(conversation_id="unbound", student=user, agent_id=seat)
    close("unbound")
    assert not ChatConversation.objects.filter(pk="unbound").exists()


def test_imported_readonly_history_cannot_admit_durable_native_work(context, tmp_path):
    user, client, _, spawn = context
    chat_store.save(
        chat_store.user_key_for(user), AGENT, [],
        conversation_id=CID_B, session_id=CID_B,
        cli_sessions={PROVIDER: NATIVE_B}, cli_session_workspaces={PROVIDER: str(tmp_path)},
        active_cli=PROVIDER, ui_events=[{"kind": "native_history_readonly", "text": "Imported"}],
    )
    response = submit(client)
    assert response.status_code == 400, response.data
    spawn.assert_not_called()
    assert not ChatJob.objects.exists()
