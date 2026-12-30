"""Fixture-only tests of avatar work and private receipt ownership."""

from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from swarm.models import ChatConversation, ChatJob, ChatMessage
from swarm.views import avatar_work as work

pytestmark = pytest.mark.django_db
URL = "/v1/avatar-work/"
REMOTE = URL + "?remote=board"
REF = "paperclip:issue:" + str(uuid4())


@pytest.fixture
def owner():
    user = get_user_model().objects.create_user(username="work-owner")
    other = get_user_model().objects.create_user(username="work-other")
    client = APIClient()
    client.force_authenticate(user=user)
    return user, other, client


@pytest.fixture
def board(monkeypatch):
    spec = SimpleNamespace(
        id="board", kind="paperclip", company_id="example", base_url="fixture"
    )
    monkeypatch.setattr(work.remotes, "list_configured_remotes", lambda _config: [spec])
    calls = []
    task = {
        "task_ref": REF,
        "title": "Check report",
        "status": "blocked",
        "assignee_agent_id": "editor",
    }

    def operate(remote, op, **kwargs):
        calls.append((remote, op, kwargs))
        data = {
            "list": {"tasks": [task], "agents": []},
            "send": {**task, "receipt_only": True, "task_created": True},
            "task": {
                **task,
                "result_available": False,
                "result": "not confirmed",
                "runs": [],
            },
        }
        return SimpleNamespace(
            ok=True,
            http_status=201 if op == "send" else 200,
            data={**data[op], "company_id": "example", "company_verified": True, "workers_verified": True},
        )

    monkeypatch.setattr(work.remotes, "operate", operate)
    return calls


def test_authentication_and_capability(owner, board):
    assert APIClient().get(REMOTE).status_code in {401, 403}
    assert owner[2].get(URL + "?remote=unknown").status_code == 404
    assert not board


def test_job_ownership_and_real_results(owner):
    user, other, client = owner
    for agent, who in [("writer", user), ("writer", other), ("reader", user)]:
        chat = ChatConversation.objects.create(
            student=who, agent_id=agent, conversation_id=str(uuid4())
        )
        if who == user and agent == "writer":
            selected = chat.pk
        ChatMessage.objects.create(
            conversation=chat, sender="user", content="generic activity"
        )
        ChatJob.objects.create(
            owner=who,
            conversation=chat,
            model=agent,
            request_id=uuid4(),
            status="completed",
            lease_expires_at=timezone.now() + timedelta(seconds=30),
            output_text=who.username,
        )
    result = client.get(URL, {"agent": "writer", "conversation": selected})
    assert result.status_code == 200
    (row,) = result.json()["tasks"]
    assert row["result"] == user.username and row["assignee"] == "writer"
    assert not row["attention"] and not row["cancel"]


def test_submit_replay_and_owner_scoped_read(owner, board):
    user, other, client = owner
    body = {"request_id": str(uuid4()), "input": "Check report"}
    first = client.post(REMOTE, body, format="json")
    assert first.status_code == 200
    assert first.json()["receipt"]["task_ref"] == REF
    assert client.post(REMOTE, body, format="json").json()["replayed"]
    assert (
        client.post(REMOTE, {**body, "input": "Different"}, format="json").status_code
        == 400
    )
    assert len(board) == 1
    (row,) = client.get(REMOTE).json()["tasks"]
    assert row["attention"] and row["status"] == "blocked"
    detail = client.get(REMOTE + "&ref=" + REF).json()["task"]
    assert detail["result"] == ""
    client.force_authenticate(user=other)
    assert client.get(REMOTE).json()["tasks"] == []
    assert client.get(REMOTE + "&ref=" + REF).status_code == 404
    assert client.post(REMOTE, body, format="json").status_code == 200
    assert len([call for call in board if call[1] == "send"]) == 2


def test_ambiguous_submission_is_never_resent(owner, board, monkeypatch):
    calls = []

    def fail(*args, **_kwargs):
        calls.append(args)
        return SimpleNamespace(ok=False)

    monkeypatch.setattr(work.remotes, "operate", fail)
    body = {"request_id": str(uuid4()), "input": "Check report"}
    for _ in range(2):
        assert owner[2].post(REMOTE, body, format="json").status_code == 503
    assert len(calls) == 1 and not board


def test_unverified_remote_replay_cannot_grant_ownership(owner, board, monkeypatch):
    def replay(_remote, op, **kwargs):
        board.append(op)
        return SimpleNamespace(
            ok=True,
            http_status=200,
            data={
                "company_id": "example",
                "company_verified": True,
                "task_ref": REF,
                "receipt_only": True,
                "task_created": False,
                "replayed": True,
            },
        )

    monkeypatch.setattr(work.remotes, "operate", replay)
    client = owner[2]
    body = {"request_id": str(uuid4()), "input": "Check report"}
    assert client.post(REMOTE, body, format="json").status_code == 503
    assert client.post(REMOTE, body, format="json").status_code == 503
    assert client.get(REMOTE + "&ref=" + REF).status_code == 404
    assert board == ["send"]


def test_history_is_not_authority(owner, board):
    user, _, client = owner
    chat = ChatConversation.objects.create(
        student=user, agent_id="remote:board", conversation_id="remote-board"
    )
    chat.chat_messages.create(
        sender="status", extra={"external_task": {"task_ref": REF}}
    )
    feed = client.get(REMOTE).json()
    assert feed["receipts"][0]["ref"] == REF
    assert feed["tasks"] == [] and not board
    assert client.get(REMOTE + "&ref=" + REF).status_code == 404


def test_direct_consultation_is_scoped_to_parent(owner, monkeypatch, tmp_path):
    from swarm.core.delegation_registry import (
        DelegationLeg,
        DelegationStore,
        new_handle,
    )

    user, other, client = owner
    chat = ChatConversation.objects.create(
        student=user, agent_id="writer", conversation_id="report"
    )
    store = DelegationStore(tmp_path)
    monkeypatch.setattr(work, "delegations", lambda: SimpleNamespace(store=store))
    with work.coordination.direct_turn(
        work.chat_store.user_key_for(user), "writer", chat.pk
    ):
        data = work.coordination.submission("editor", work.time.time())
    assert work.coordination.submission("editor", work.time.time()) == {}
    leg = DelegationLeg(
        new_handle(),
        agent_id="editor",
        status="running",
        coordination={**data, "state": "blocked"},
    )
    assert store.save(leg)
    for seat in ["writer"]:
        (row,) = client.get(URL, {"agent": seat, "conversation": chat.pk}).json()[
            "tasks"
        ]
        assert row["attention"] and row["status"] == "blocked"
    assert (
        client.get(URL, {"agent": "editor", "conversation": chat.pk}).json()["tasks"]
        == []
    )
    assert client.get(URL, {"agent": "reader", "view": "inbox"}).json()["tasks"] == [
        row
    ]
    assert not client.get(URL, {"agent": "writer", "conversation": "elsewhere"}).json()[
        "tasks"
    ]
    leg.coordination["at"] = 1
    assert store.save(leg)
    (row,) = client.get(URL, {"agent": "writer", "conversation": chat.pk}).json()[
        "tasks"
    ]
    assert row["status"] == "unknown" and not row["attention"]
    leg.status = "done"
    leg.result = "Review complete"
    assert store.save(leg)
    (row,) = client.get(URL, {"agent": "writer", "conversation": chat.pk}).json()[
        "tasks"
    ]
    assert row["result"] == leg.result and not row["attention"]
    client.force_authenticate(user=other)
    assert (
        client.get(URL, {"agent": "writer", "conversation": chat.pk}).json()["tasks"]
        == []
    )


@pytest.mark.parametrize(
    "data",
    [
        None,
        {"company_id": "other", "company_verified": True, "tasks": []},
        {"company_id": "example"},
        {"company_id": "example", "tasks": []},
    ],
)
def test_unavailable_or_foreign_source_does_not_look_empty(
    owner, board, data, monkeypatch
):
    monkeypatch.setattr(
        work.remotes, "operate", lambda *_a, **_kw: SimpleNamespace(ok=True, data=data)
    )
    owner[0].is_superuser = True
    assert owner[2].get(REMOTE).status_code == 503
    assert not board


def test_run_cancellation_checks_access_and_current_identity(owner, board, monkeypatch):
    user, other, client = owner
    user.is_superuser = True
    calls = []

    def operate(_remote, op, **_kwargs):
        calls.append(op)
        row = {"task_ref": REF, "status": "in_progress"}
        data = {
            "list": {"tasks": [row]},
            "task": {**row, "active_run": "active"},
            "cancel-task": {
                **row,
                "run_id": "active",
                "external_cancellation_requested": True,
            },
        }
        return SimpleNamespace(ok=True, data={**data[op], "company_id": "example", "company_verified": True, "workers_verified": True})

    monkeypatch.setattr(work.remotes, "operate", operate)
    body = {"action": "cancel", "ref": REF, "run": "obsolete"}
    assert client.post(REMOTE, body, format="json").status_code == 400
    assert "cancel-task" not in calls
    body["run"] = "active"
    result = client.post(REMOTE, body, format="json")
    assert result.json()["requested"] and calls.count("cancel-task") == 1
    client.force_authenticate(user=other)
    assert client.post(REMOTE, body, format="json").status_code == 404
    assert calls.count("cancel-task") == 1 and not board


def test_tool_receipts_and_live_jobs_are_bound_to_exact_parent(owner, monkeypatch):
    from swarm.core import background_jobs

    user, other, client = owner
    manager = background_jobs.BackgroundJobManager()
    monkeypatch.setattr(background_jobs, "get_job_manager", lambda: manager)
    chat = ChatConversation.objects.create(
        student=user, agent_id="writer", conversation_id="one"
    )
    ChatConversation.objects.create(
        student=user, agent_id="writer", conversation_id="two"
    )
    ChatMessage.objects.create(
        conversation=chat,
        sender="assistant",
        content="",
        extra={
            "tool_calls": [
                {"id": "proof", "function": {"name": "review", "arguments": "private"}}
            ]
        },
    )
    ChatMessage.objects.create(
        conversation=chat,
        sender="tool",
        content="report",
        extra={"tool_call_id": "proof"},
    )
    ChatMessage.objects.create(
        conversation=chat,
        sender="tool",
        content="unpaired",
        extra={"tool_call_id": "other"},
    )
    with work.coordination.direct_turn(work.chat_store.user_key_for(other), "writer", "one"):
        manager.create_job("outside", "foreign")
    with work.coordination.direct_turn(
        work.chat_store.user_key_for(user), "writer", "one"
    ):
        job = manager.create_job("lint", "second")
    q = {"agent": "writer", "conversation": "one"}
    assert client.get(URL, {"agent": "writer"}).status_code == 400
    first = client.get(URL, q).json()["tasks"]
    assert {r["id"] for r in first} == {"tool:proof", "tool:second"}
    assert next(r["result"] for r in first if r["id"] == "tool:proof") == "report"
    assert "private" not in str(first)
    job.finish("checked")
    assert any(r["status"] == "finished" for r in client.get(URL, q).json()["tasks"])
    assert not client.get(URL, {**q, "conversation": "two"}).json()["tasks"]
    assert not client.get(URL, {"agent": "writer", "view": "inbox"}).json()["tasks"]
    client.force_authenticate(user=other)
    assert not client.get(URL, q).json()["tasks"]


def test_attention_only_crosses_owned_chats(owner):
    user, other, client = owner
    for who, pending in [(user, True), (user, False), (other, True)]:
        chat = ChatConversation.objects.create(
            student=who, agent_id="editor", conversation_id=str(uuid4())
        )
        ChatMessage.objects.create(
            conversation=chat,
            sender="agent_question",
            content="",
            extra={
                "question": {
                    "call_id": "req",
                    "pending": pending,
                    "questions": [{"question": "Review?"}],
                }
            },
        )
    (row,) = client.get(URL, {"agent": "writer", "view": "inbox"}).json()["tasks"]
    assert row["title"] == "Review?" and row["assignee"] == "editor"


def test_detachment_is_never_a_terminal_result(owner):
    user, _, client = owner
    chat = ChatConversation.objects.create(
        student=user, agent_id="writer", conversation_id="slow"
    )
    for output in [
        "previous",
        '{"status":"backgrounded","job_id":"job_example","tool_name":"lint"}',
    ]:
        ChatMessage.objects.create(
            conversation=chat,
            sender="assistant",
            content="",
            extra={"tool_calls": [{"id": "lintid", "function": {"name": "lint"}}]},
        )
        ChatMessage.objects.create(
            conversation=chat,
            sender="tool",
            content=output,
            extra={"tool_call_id": "lintid"},
        )
    rows = client.get(URL, {"agent": "writer", "conversation": "slow"}).json()["tasks"]
    assert len({r["id"] for r in rows}) == 2
    assert {r["result"] for r in rows} == {"", "previous"}
    assert next(r["status"] for r in rows if not r["result"]) == "unknown"
    assert next(r["progress"] for r in rows if not r["result"]) == "Detached; current state unavailable"


def test_persisted_executions_outside_loaded_page(owner):
    import json

    user, _, client = owner

    def lifecycle(phase, ids, children):
        return {
            "role": "status",
            "kind": "subagent_lifecycle",
            "content": json.dumps(
                {
                    "type": "subagent_lifecycle",
                    "phase": phase,
                    "ids": ids,
                    "names": ids,
                    "children": children,
                }
            ),
        }

    chat = ChatConversation.objects.create(
        student=user,
        agent_id="lead",
        conversation_id="story",
        ui_events=[
            lifecycle("started", ["alice", "bob"], []),
            lifecycle("finished", ["alice"], [{"id": "alice", "result": "draft"}]),
            {"role": "status", "content": "Working on three items"},
        ],
    )
    ChatMessage.objects.create(
        conversation=chat,
        sender="assistant",
        content="",
        extra={
            "team_run": {
                "roster_id": "team",
                "batch_id": "batch",
                "legs": [{"id": "leg", "label": "Review", "status": "done"}],
            },
            "as_tool": {
                "id": "subtask",
                "worker_persona": "Design",
                "status": "blocked",
            },
            "external_task": {"source": "paperclip", "task_ref": REF, "status": "todo"},
        },
    )
    feed = client.get(URL, {"agent": "lead", "conversation": "story"}).json()["tasks"]
    rows = {r["id"]: r for r in feed}
    assert set(rows) == {
        "child:alice",
        "child:bob",
        "tool:subtask",
        "team:batch:leg",
        "external:" + REF,
    }
    assert (
        rows["child:alice"]["result"] == "draft"
        and rows["child:bob"]["status"] == "running"
    )
    (blocked,) = client.get(URL, {"agent": "lead", "view": "inbox"}).json()["tasks"]
    assert blocked["id"] == "tool:subtask"
    assert (
        client.get(URL, {"agent": "alice", "conversation": "story"}).json()["tasks"]
        == []
    )


def test_saved_history_is_local_owner_scoped_and_never_authorizes_tasks(owner, board):
    user, other, client = owner
    rows = [
        ("typed-board", user, "remote:board", {}, "Owned typed history", False),
        ("bound-board", user, "remote_harness", {"native_remote_id": "board"}, "Owned bound history", False),
        ("remote-board", user, "remote_harness", {}, "Owned legacy history", False),
        ("remote-board-extension", user, "remote_harness", {}, "Ambiguous legacy history", False),
        ("remote-board-foreign", other, "remote:board", {}, "Foreign history", False),
        ("other-seat", user, "remote:other", {}, "Other seat history", False),
        ("deleted-board", user, "remote:board", {}, "Deleted history", True),
    ]
    for cid, actor, seat, meta, title, deleted in rows:
        chat = ChatConversation.objects.create(student=actor, pk=cid, agent_id=seat, context_meta=meta,
            title=title, trashed_at=timezone.now() if deleted else None)
        ChatMessage.objects.create(conversation=chat, sender="user", content="Saved fixture request")
        ChatMessage.objects.create(conversation=chat, sender="status", content="Internal fixture status")
    own_history = {"typed-board", "bound-board", "remote-board"}
    response = client.get(URL, {"remote": "board", "view": "history"})
    assert response.status_code == 200
    assert {row["id"] for row in response.json()["history"]} == own_history
    for cid, *_ in rows:
        response = client.get(URL, {"remote": "board", "view": "history", "conversation": cid})
        if cid in own_history:
            assert response.status_code == 200
            assert response.json()["messages"] == [{"role": "user", "text": "Saved fixture request"}]
        else:
            assert response.status_code == 404
    assert client.post(REMOTE + "&view=history", {"input": "Must not submit"}, format="json").status_code == 400
    assert client.get(REMOTE + "&ref=" + REF).status_code == 404
    assert not board


def test_paperclip_lifecycle_through_loopback_transport(owner, monkeypatch, tmp_path):
    """Drive the real board view, adapter and HTTP client against a local fixture."""
    import json
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    user, other, client = owner
    company = "fixture-company"
    issue_id = "fixture-issue-01"
    ref = "paperclip:issue:" + issue_id
    active_run = "fixture-run-01"
    issue = {"id": issue_id, "companyId": company, "title": "Synthetic checked task", "status": "blocked"}
    company_path = f"/api/companies/{company}"
    issue_path = f"/api/issues/{issue_id}"
    cancel_path = f"/api/heartbeat-runs/{active_run}/cancel"
    calls = []
    posted = []

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def reply(self, status, data):
            raw = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            calls.append(("GET", self.path))
            outcomes = {
                company_path + "/agents": [],
                company_path + "/issues": [issue] if posted else [],
                issue_path: issue,
                issue_path + "/runs": [{"id": active_run, "status": "running"}],
                issue_path + "/active-run": {"runId": active_run},
            }
            if self.path in outcomes:
                self.reply(200, outcomes[self.path])
            else:
                self.reply(404, {})

        def do_POST(self):
            calls.append(("POST", self.path))
            if self.path == company_path + "/issues":
                posted.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.reply(201, issue)
            elif self.path == cancel_path:
                self.reply(200, {"requested": True})
            else:
                self.reply(404, {})

    with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
        runner = Thread(target=server.serve_forever, daemon=True)
        runner.start()
        try:
            monkeypatch.setenv("PAPERCLIP_LIFECYCLE_FIXTURE_KEY", "fixture-key")
            config = {"remotes": {"board": {
                "kind": "paperclip", "enabled": True, "company_id": company,
                "base_url": f"http://127.0.0.1:{server.server_port}",
                "api_key_env": "PAPERCLIP_LIFECYCLE_FIXTURE_KEY",
            }}}
            monkeypatch.setattr(work.remotes, "load_raw_config", lambda: (config, tmp_path / "fixture.json"))
            assert client.get(REMOTE).json()["tasks"] == []
            assert calls == []

            body = {"request_id": str(uuid4()), "input": "Synthetic checked task"}
            response = client.post(REMOTE, body, format="json")
            assert response.status_code == 200, response.data
            assert response.json()["receipt"]["task_ref"] == ref
            assert client.post(REMOTE, body, format="json").json()["replayed"] is True
            assert len(posted) == 1 and posted[0]["description"] == body["input"]
            assert isinstance(posted[0]["idempotencyKey"], str)
            assert "assigneeAgentId" not in posted[0]

            (row,) = client.get(REMOTE).json()["tasks"]
            assert row["id"] == ref and row["attention"] is True
            detail = client.get(REMOTE + "&ref=" + ref).json()["task"]
            assert detail["activeRun"] == active_run
            saved = list(calls)
            client.force_authenticate(user=other)
            assert client.get(REMOTE).json()["tasks"] == []
            assert client.get(REMOTE + "&ref=" + ref).status_code == 404
            assert client.post(REMOTE, {"action": "cancel", "ref": ref, "run": active_run},
                               format="json").status_code == 404
            assert calls == saved

            client.force_authenticate(user=user)
            assert client.post(REMOTE, {"action": "cancel", "ref": ref, "run": "stale-run"},
                               format="json").status_code == 400
            assert ("POST", cancel_path) not in calls
            accepted = client.post(REMOTE, {"action": "cancel", "ref": ref, "run": active_run}, format="json")
            assert accepted.status_code == 200, accepted.data
            assert accepted.json()["requested"] is True
            assert [call for call in calls if call[0] == "POST"] == [
                ("POST", company_path + "/issues"), ("POST", cancel_path),
            ]
        finally:
            server.shutdown()
            runner.join(timeout=2)


def test_activity_verifies_current_child_and_job_without_resurrecting_history(owner, monkeypatch):
    import json
    from swarm.core.spawn_subagents import SpawnedChild, registry
    user, other, client = owner
    chat = ChatConversation.objects.create(student=user, agent_id="writer", conversation_id="activity-demo")
    scope = work.coordination.direct_scope(work.chat_store.user_key_for(user), "writer", chat.pk)
    child = SpawnedChild(id="live", name="Live worker", prompt="Check fixture", parent_id="writer",
                         work_scope=scope, started_at=timezone.now().timestamp())
    child.task = SimpleNamespace(done=lambda: False)
    monkeypatch.setattr(registry(), "get", lambda ident: child if ident=="live" else None)
    def event(phase, ident):
        return {"role":"status","kind":"subagent_lifecycle","content":json.dumps({
            "type":"subagent_lifecycle","phase":phase,"ids":[ident],"names":[ident]})}
    chat.ui_events=[event("started","live"),event("started","old"),event("finished","done"),event("started","done"),{"role":"status","kind":"subagent_lifecycle","content":json.dumps({"type":"subagent_lifecycle","phase":"started","ids":["opaque-child-id"],"names":[]})}]
    chat.save(update_fields=["ui_events"])
    job=ChatJob.objects.create(owner=user,conversation=chat,model="writer",request_id=uuid4(),status="running",
                              lease_expires_at=timezone.now()+timedelta(seconds=30))
    def rows():
        return {r["id"]:r for r in client.get(URL,{"agent":"writer","conversation":chat.pk}).json()["tasks"]}
    feed=rows()
    assert feed["child:live"]["live"] and feed["child:live"]["started"]
    assert not feed["child:old"]["live"]
    assert feed["child:opaque-child-id"]["title"]=="Temporary worker"
    assert feed["child:opaque-child-id"]["assignee"]=="Temporary worker"
    assert feed["child:done"]["status"]=="completed" and not feed["child:done"]["live"]
    assert feed[str(job.pk)]["live"]
    child.work_scope="wrong owner"
    assert not rows()["child:live"]["live"]
    job.status="completed";job.save(update_fields=["status"])
    assert not rows()[str(job.pk)]["live"]
    client.force_authenticate(user=other)
    assert rows()=={}


def test_activity_peer_jobs_follow_exact_source_conversation(owner):
    user, other, client=owner
    source=ChatConversation.objects.create(student=user,agent_id="lead",conversation_id="source")
    target=ChatConversation.objects.create(student=user,agent_id="worker",conversation_id="target")
    wrong=ChatConversation.objects.create(student=user,agent_id="other",conversation_id="wrong")
    peer=work.chat_jobs.PEER_MESSAGE_PARAM
    for chat,sender in ((target,"lead"),(wrong,"other")):
        ChatJob.objects.create(owner=user,conversation=chat,model=chat.agent_id,request_id=uuid4(),
                               params={peer:{"sender_agent_id":sender,"sender_conversation_id":source.pk}},
                               status="completed",lease_expires_at=timezone.now(),output_text=chat.agent_id)
    (row,)=client.get(URL,{"agent":"lead","conversation":source.pk}).json()["tasks"]
    assert row["source"]=="Existing agent" and row["assignee"]=="worker" and row["result"]=="worker"
    assert row["origin"]==source.pk


def test_activity_result_is_bounded(owner):
    user, _, client=owner
    chat=ChatConversation.objects.create(student=user,agent_id="lead",conversation_id="long-result")
    ChatJob.objects.create(owner=user,conversation=chat,model="lead",request_id=uuid4(),
                           status="completed",lease_expires_at=timezone.now(),output_text="x"*9000)
    (row,)=client.get(URL,{"agent":"lead","conversation":chat.pk}).json()["tasks"]
    assert len(row["result"])<=8000

def test_paperclip_task_native_link_and_assignment_projection():
    spec=SimpleNamespace(id="board",kind="paperclip",company_id="company",company_slug="QA",
        ui_url="https://paperclip.example.invalid",base_url="http://127.0.0.1:3100")
    data={"task_ref":REF,"identifier":"QA-23","status":"backlog","assignment_state":"unassigned",
          "runs_available":True,"runs":[]}
    row=work.remote_row(data,spec)
    assert row["assignmentState"]=="unassigned"
    assert row["nativeTaskUrl"]=="https://paperclip.example.invalid/QA/issues/QA-23"
    assert work.remote_row({**data,"assignment_state":"user"},spec)["assignee"]=="Assigned user"
    assert work.remote_row({**data,"identifier":"../bad"},spec)["nativeTaskUrl"]==""
    spec.ui_url="http://127.0.0.1:3100"
    assert work.remote_row(data,spec)["nativeTaskUrl"]==""
