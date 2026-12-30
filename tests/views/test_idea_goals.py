"""Idea-to-goal-to-real-job receipts; only dispatch is mocked in unit tests."""
from datetime import timedelta
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from django.urls import resolve
from rest_framework.test import APIClient

from swarm.core import chat_jobs
from swarm.core.kind_bases import ApiKindBase
from swarm.models import ChatConversation, ChatJob, ChatMessage

pytestmark = pytest.mark.django_db
URL = "/v1/ideas/"


@pytest.fixture
def journey(monkeypatch):
    resolve("/v1/responses")
    owner = get_user_model().objects.create_user(username="idea-owner")
    foreign = get_user_model().objects.create_user(username="idea-foreign")
    chat = ChatConversation.objects.create(student=owner, agent_id="api_agent", conversation_id="own")
    sibling = ChatConversation.objects.create(student=owner, agent_id="api_agent", conversation_id="sibling")
    other = ChatConversation.objects.create(student=foreign, agent_id="api_agent", conversation_id="foreign")
    wrong_bot = ChatConversation.objects.create(student=owner, agent_id="other-agent", conversation_id="other-bot")
    bp = MagicMock(spec=ApiKindBase)
    bp.approval_required = False
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    monkeypatch.setattr("swarm.views.utils.validate_model_access", lambda *_: True)
    spawn = MagicMock()
    monkeypatch.setattr(chat_jobs, "spawn_job", spawn)
    client = APIClient()
    client.force_authenticate(user=owner)
    return client, owner, foreign, chat, sibling, other, wrong_bot, spawn


def send(client, chat, action, **kwargs):
    return client.post(URL, {"agent": chat.agent_id, "conversation": chat.pk, "action": action, **kwargs}, format="json")


def create(client, chat, **kwargs):
    return send(client, chat, "create", request_id=str(uuid4()), title="Write a checklist",
                task="Return exactly GOAL-PROOF-OK", **kwargs)


def test_goal_accept_start_retry_reload_and_actual_receipt(journey, django_capture_on_commit_callbacks):
    client, owner, _, chat, *_rest, spawn = journey
    request_id = str(uuid4())
    body = {"request_id": request_id, "title": "Write a checklist", "task": "Return exactly GOAL-PROOF-OK"}
    idea = send(client, chat, "create", **body)
    assert idea.status_code == 201
    row = idea.data["idea"]
    assert row["state"] == "idea" and row["evidence"]["kind"] == "user"
    assert send(client, chat, "create", **body).data["idea"]["id"] == row["id"]
    assert send(client, chat, "create", **{**body, "title": "Different"}).status_code == 409
    assert send(client, chat, "start", id=row["id"]).status_code == 409
    assert send(client, chat, "accept", id=row["id"]).data["idea"]["state"] == "goal"
    assert send(client, chat, "accept", id=row["id"]).data["idea"]["state"] == "goal"
    assert not ChatJob.objects.exists() and not ChatMessage.objects.exists()
    with django_capture_on_commit_callbacks(execute=True):
        start = send(client, chat, "start", id=row["id"])
    assert start.status_code == 202
    first_job = start.data["idea"]["job"]["id"]
    assert send(client, chat, "start", id=row["id"]).data["idea"]["job"]["id"] == first_job
    assert ChatJob.objects.count() == 1 and ChatMessage.objects.filter(sender="user").count() == 1
    spawn.assert_called_once()
    assert send(client, chat, "complete", id=row["id"]).status_code == 409
    chat_jobs.finish_job(first_job, "completed", answer="GOAL-PROOF-OK")
    response = client.get(URL, {"agent": chat.agent_id, "conversation": chat.pk})
    saved = response.data["ideas"][0]
    assert saved["state"] == "task_finished" and saved["job"]["result"] == "GOAL-PROOF-OK"
    assert saved["job"]["id"] == first_job
    work = client.get("/v1/avatar-work/", {"agent": chat.agent_id, "conversation": chat.pk})
    (task_row,) = [r for r in work.data["tasks"] if r["id"] == first_job]
    assert task_row["source"] == "Goal task" and task_row["title"] == "Write a checklist"
    assert send(client, chat, "complete", id=row["id"]).data["idea"]["state"] == "goal_achieved"
    assert send(client, chat, "complete", id=row["id"]).data["idea"]["state"] == "goal_achieved"
    assert ChatJob.objects.count() == 1


def test_shared_login_cannot_list_private_ideas_or_start_work(journey):
    client, owner, _, chat, *_rest, spawn = journey
    idea = create(client, chat).data["idea"]
    assert send(client, chat, "accept", id=idea["id"]).status_code == 200

    owner.swarm_shared_login = True
    assert client.get(URL, {"agent": chat.agent_id, "conversation": chat.pk}).status_code == 403
    assert send(client, chat, "start", id=idea["id"]).status_code == 403
    assert not ChatJob.objects.exists()
    spawn.assert_not_called()


def test_scope_and_discovery_are_receipt_only(journey):
    client, owner, foreign, chat, sibling, other, wrong_bot, spawn = journey
    def receipt(conv, who, text):
        return ChatJob.objects.create(owner=who, conversation=conv, model=conv.agent_id, request_id=uuid4(),
            status="completed", output_text=text, lease_expires_at=timezone.now()+timedelta(minutes=1))
    own = receipt(chat, owner, "Owned result")
    alien = receipt(other, foreign, "Foreign result")
    sib = receipt(sibling, owner, "Sibling result")
    bot = receipt(wrong_bot, owner, "Wrong bot result")
    found = send(client, chat, "find")
    assert found.status_code == 200
    assert [x["id"] for x in found.data["evidence"]] == [str(own.pk)]
    assert found.data["evidence"][0]["result"] == "Owned result"
    assert send(client, chat, "create", request_id=str(uuid4()), title="Bad", task="No", source_job=str(sib.pk)).status_code == 404
    idea = create(client, chat, source_job=str(own.pk)).data["idea"]
    assert idea["evidence"]["kind"] == "job"
    assert idea["evidence"]["result"] == "Owned result"
    for target in (sibling, wrong_bot):
        assert send(client, target, "accept", id=idea["id"]).status_code == 404
    client.force_authenticate(user=foreign)
    assert client.get(URL, {"agent": chat.agent_id, "conversation": chat.pk}).status_code == 404
    assert send(client, other, "start", id=idea["id"]).status_code == 404
    assert send(client, other, "create", request_id=str(uuid4()), title="Bad", task="No", source_job=str(own.pk)).status_code == 404
    spawn.assert_not_called()
    assert ChatJob.objects.count() == 4


def test_expired_receipt_never_replays_and_wrong_capability_rejected(journey, django_capture_on_commit_callbacks, monkeypatch):
    client, owner, _, chat, *_rest, spawn = journey
    row = create(client, chat).data["idea"]
    send(client, chat, "accept", id=row["id"])
    with django_capture_on_commit_callbacks(execute=True):
        result = send(client, chat, "start", id=row["id"])
    jid = result.data["idea"]["job"]["id"]
    ChatJob.objects.filter(pk=jid).update(status="running", lease_expires_at=timezone.now()-timedelta(seconds=2))
    assert client.get(URL, {"agent": chat.agent_id, "conversation": chat.pk}).data["ideas"][0]["state"] == "task_interrupted"
    assert send(client, chat, "start", id=row["id"]).data["idea"]["job"]["id"] == jid
    spawn.assert_called_once()
    assert send(client, chat, "complete", id=row["id"]).status_code == 409
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=object()))
    assert create(client, chat).status_code in (400,404)
    assert ChatJob.objects.count() == 1


def test_pages_keep_older_active_and_exact_selected_scoped(journey):
    from swarm.models import IdeaGoal
    client, owner, _, chat, sibling, *_ = journey
    now=timezone.now()
    job=ChatJob.objects.create(owner=owner, conversation=chat, model=chat.agent_id, request_id=uuid4(),
        status="running", lease_expires_at=now+timedelta(minutes=5))
    def goal(conv, **extra):
        return IdeaGoal.objects.create(owner=owner, conversation=conv, agent_id=conv.agent_id,
                                       request_id=uuid4(),title="Old goal",task="safe",goal_at=now,**extra)
    active=goal(chat,job=job,started_at=now)
    chosen=goal(chat)
    foreign=goal(sibling)
    IdeaGoal.objects.bulk_create([IdeaGoal(owner=owner,conversation=chat,agent_id=chat.agent_id,
        request_id=uuid4(),title=f"Goal {i}",task="safe",goal_at=now) for i in range(130)])
    params={"agent":chat.agent_id,"conversation":chat.pk,"view":"goals","selected":str(chosen.pk)}
    data=client.get(URL,params).data
    ids={row["id"] for row in data["ideas"]}
    assert str(active.pk) in ids and str(chosen.pk) in ids
    assert data["active_count"]==1 and data["next_cursor"]
    page=client.get(URL,{**params,"cursor":data["next_cursor"]}).data
    assert str(active.pk) in {r["id"] for r in page["ideas"]}
    assert page["next_cursor"] is None
    missing=client.get(URL,{**params,"selected":str(foreign.pk)}).data
    assert missing["selected_missing"] and str(foreign.pk) not in {r["id"] for r in missing["ideas"]}
    assert client.get(URL,{**params,"cursor":str(foreign.pk)}).status_code==400
    # A lost create response can be reconciled by exact owner-scoped request,
    # even after acceptance and beyond the visible Ideas history page.
    pending=client.get(URL,{"agent":chat.agent_id,"conversation":chat.pk,
                            "view":"ideas","request_id":str(chosen.request_id)}).data
    assert [row["id"] for row in pending["ideas"]]==[str(chosen.pk)]
    missing=client.get(URL,{"agent":chat.agent_id,"conversation":chat.pk,
                            "view":"ideas","request_id":str(foreign.request_id)}).data
    assert not missing["ideas"]


def test_receipt_polling_batches_exact_scope_queries(journey):
    from django.db import connection
    from django.test.utils import CaptureQueriesContext
    from swarm.models import IdeaGoal
    client, owner, foreign, chat, sibling, other, *_ = journey
    now=timezone.now()
    def receipt(conv, user, text):
        return ChatJob.objects.create(owner=user,conversation=conv,model=conv.agent_id,request_id=uuid4(),
                                      status="completed",output_text=text,lease_expires_at=now+timedelta(minutes=1))
    source=receipt(chat,owner,"Owned source")
    foreign_job=receipt(other,foreign,"Foreign private result")
    sibling_job=receipt(sibling,owner,"Sibling private result")
    for i in range(30):
        job=receipt(chat,owner,f"Result {i}")
        IdeaGoal.objects.create(owner=owner,conversation=chat,agent_id=chat.agent_id,request_id=uuid4(),
            title=f"Goal {i}",task="safe",source_job=source,source_kind="job",goal_at=now,started_at=now,job=job)
    # Deliberately corrupt relation to ensure batch map never leaks cross-scope results.
    IdeaGoal.objects.create(owner=owner,conversation=chat,agent_id=chat.agent_id,request_id=uuid4(),
        title="Invalid links",task="safe",source_job=foreign_job,source_kind="job",goal_at=now,started_at=now,job=sibling_job)
    params={"agent":chat.agent_id,"conversation":chat.pk,"view":"goals"}
    with CaptureQueriesContext(connection) as queries:
        data=client.get(URL,params).data
    job_queries=[q["sql"] for q in queries.captured_queries if '"swarm_chatjob"' in q["sql"].lower()]
    assert len(job_queries)<=6, len(job_queries)
    assert len(data["ideas"])==31
    invalid=next(row for row in data["ideas"] if row["title"]=="Invalid links")
    assert invalid["job"] is None and invalid["evidence"]["kind"]=="unavailable"
    assert "Foreign private result" not in str(data) and "Sibling private result" not in str(data)
    with CaptureQueriesContext(connection) as queries:
        activity=client.get("/v1/avatar-work/",params).data
    title_queries=[q["sql"] for q in queries.captured_queries if '"swarm_ideagoal"' in q["sql"].lower()]
    assert len(title_queries)==1, len(title_queries)
    assert len([row for row in activity["tasks"] if row["source"]=="Goal task"])==30


@pytest.mark.django_db(transaction=True)
def test_concurrent_goal_start_reuses_one_receipt_on_postgres(journey, monkeypatch):
    """Two independent transactions overlap; only one can create/dispatch."""
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier, Event
    from django.db import close_old_connections, connection

    if connection.vendor != "postgresql":
        pytest.skip("SQLite does not exercise PostgreSQL row-lock admission.")
    client, owner, _, chat, *_rest, spawn = journey
    idea=create(client,chat).data["idea"]
    assert send(client,chat,"accept",id=idea["id"]).status_code==200
    barrier=Barrier(2)
    entered, release, second_scoped = Event(), Event(), Event()
    original_start=chat_jobs.start_job
    original_scope=__import__("swarm.views.idea_goals",fromlist=["scope"]).scope
    scope_count=MagicMock()
    def scope(*args):
        result=original_scope(*args)
        scope_count()
        if scope_count.call_count>=2:
            second_scoped.set()
        return result
    monkeypatch.setattr("swarm.views.idea_goals.scope",scope)
    start_count=MagicMock()
    def slow_start(*args,**kwargs):
        start_count()
        entered.set()
        assert release.wait(8)
        return original_start(*args,**kwargs)
    monkeypatch.setattr(chat_jobs,"start_job",slow_start)

    def request():
        close_old_connections()
        try:
            thread_client=APIClient()
            thread_client.force_authenticate(user=owner)
            barrier.wait(timeout=8)
            result=send(thread_client,chat,"start",id=idea["id"])
            return result.status_code,result.data["idea"]["job"]["id"]
        finally:
            close_old_connections()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures=[pool.submit(request) for _ in range(2)]
        try:
            assert entered.wait(8) and second_scoped.wait(8)
        finally:
            release.set()
        results=[f.result(timeout=12) for f in futures]
    assert results[0]==results[1] and results[0][0]==202
    assert ChatJob.objects.count()==1
    assert ChatMessage.objects.filter(sender="user").count()==1
    start_count.assert_called_once()
    spawn.assert_called_once()
