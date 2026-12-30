"""Actual DB receipts and scoped upcoming work; no model calls."""
from datetime import timedelta
from uuid import uuid4
import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient
from swarm.models import BackgroundToolReceipt, ChatConversation, ChatJob, ChatMessage
from swarm.core import chat_jobs, profile_routines

pytestmark = pytest.mark.django_db


def test_agent_activity_owner_origin_and_reopen(monkeypatch):
    owner = get_user_model().objects.create_user(username="activity-owner")
    other = get_user_model().objects.create_user(username="activity-other")
    client = APIClient()
    client.force_authenticate(user=owner)
    def chat(user, agent):
        return ChatConversation.objects.create(student=user, agent_id=agent,
                                                conversation_id=str(uuid4()))
    current, older, target, foreign = chat(owner, "support"), chat(owner, "support"), chat(owner, "api_agent"), chat(other, "support")
    def job(user, row, state="completed", params=None):
        return ChatJob.objects.create(owner=user, conversation=row, model=row.agent_id,
            request_id=uuid4(), status=state, params=params or {},
            lease_expires_at=timezone.now()+timedelta(minutes=4), output_text="Recorded result")
    direct = job(owner, older)
    peer = job(owner, target, "running", {chat_jobs.PEER_MESSAGE_PARAM: {
        "sender_agent_id": "support", "sender_conversation_id": current.pk}})
    job(other, foreign)
    job(owner, target)
    future = (timezone.now()+timedelta(minutes=30)).isoformat()
    past=(timezone.now()-timedelta(minutes=10)).isoformat()
    monkeypatch.setattr(profile_routines.routines, "_read_store", lambda: {profile_routines.STORE_KEY:{
        "one":{"id":"one","owner":owner.pk,"agent":"support","conversation":older.pk,"enabled":True,"next_run":future,"name":"Review"},
        "foreign":{"id":"foreign","owner":other.pk,"agent":"support","conversation":foreign.pk,"enabled":True,"next_run":future,"name":"Private"},
        "overdue":{"id":"overdue","owner":owner.pk,"agent":"support","conversation":older.pk,"enabled":True,"next_run":past,"name":"Missed review"},
        "disabled":{"id":"disabled","owner":owner.pk,"agent":"support","conversation":older.pk,"enabled":False,"next_run":future,"name":"Disabled"},
    }})
    endpoint = "/v1/agents/support/activity/"
    from swarm.core import router_designs
    monkeypatch.setattr(router_designs,"designed_agent_kind",lambda agent: {
        "designed-remote":"remote","designed-personality":"personality","designed-swarm":"swarm"}.get(agent))
    capabilities=lambda agent:client.get(f"/v1/agents/{agent}/activity/",{"capability":"1"}).json()
    assert capabilities("support")=={"supported":True,"computer_supported":False}
    assert capabilities("codex")=={"supported":False,"computer_supported":False}
    assert capabilities("designed-remote")=={"supported":False,"computer_supported":False}
    assert capabilities("designed-personality")["supported"] is True
    assert capabilities("designed-swarm")["supported"] is True
    owner.is_staff=True; owner.save(update_fields=["is_staff"])
    assert capabilities("support")=={"supported":True,"computer_supported":True}
    assert capabilities("designed-remote")=={"supported":False,"computer_supported":False}
    response = client.get(endpoint, {"conversation_id":current.pk})
    assert response.status_code == 200, response.data
    data = response.json()
    assert data["scope"] == "agent" and data["agent"] == "support"
    rows = {r["id"]:r for r in data["tasks"]}
    assert set(rows) == {str(direct.pk),str(peer.pk)}
    assert rows[str(direct.pk)]["target"]["conversation"] == older.pk
    assert rows[str(peer.pk)]["target"]["conversation"] == target.pk
    assert rows[str(peer.pk)]["target"]["agent"] == "api_agent"
    assert rows[str(peer.pk)]["cancel"] is True
    assert rows[str(peer.pk)]["parent"] == "support"
    assert [(row["name"],row["overdue"]) for row in data["upcoming"]] == [("Missed review",True),("Review",False)]
    assert client.get(endpoint, {"conversation_id":foreign.pk}).status_code == 404
    assert client.get(endpoint, HTTP_X_CHAT_DRAFT_OWNER="wrong").status_code == 403
    assert client.get("/v1/agents/not-an-api/activity/").status_code in (400,404)
    assert APIClient().get(endpoint).status_code in (401,403)

def test_activity_preserves_older_active_receipts_beyond_recent_window(monkeypatch):
    user=get_user_model().objects.create_user(username="history-owner")
    client=APIClient(); client.force_authenticate(user=user)
    def chat():
        return ChatConversation.objects.create(student=user,agent_id="support",conversation_id=str(uuid4()))
    old=chat()
    stale=chat()
    question=chat()
    detached=chat()
    expired_tool=chat()
    q=ChatMessage.objects.create(conversation=question,sender="agent_question",content="",extra={"question":{"kind":"question","call_id":"old-question","pending":True,"questions":[{"question":"Choose a direction","options":[{"label":"A"},{"label":"B"}]}]}})
    for _ in range(12):
        chat()
    active=ChatJob.objects.create(owner=user,conversation=old,model="support",request_id=uuid4(),
        status="running",lease_expires_at=timezone.now()+timedelta(minutes=1))
    expired=ChatJob.objects.create(owner=user,conversation=stale,model="support",request_id=uuid4(),
        status="running",lease_expires_at=timezone.now()-timedelta(minutes=1))
    import time
    for row,cid,lease in [(detached,"detached-call",time.time()+50),(expired_tool,"expired-call",time.time()-50)]:
        BackgroundToolReceipt.objects.create(id=cid,owner=user,conversation=row,agent_id="support",
            tool_call_id=cid,tool_name="Read only file",worker_id="another-worker",status="running",
            backgrounded=True,started_at=time.time()-100,lease_expires_at=lease)
    monkeypatch.setattr(profile_routines.routines,"_read_store",lambda:{})
    data=client.get("/v1/agents/support/activity/").json()
    assert data["limited"] is True
    rows={row["id"]:row for row in data["tasks"]}
    assert rows[str(active.pk)]["live"] is True
    assert rows[str(expired.pk)]["status"] == "unknown"
    assert rows[str(expired.pk)]["live"] is False
    assert rows["question:"+str(q.pk)]["status"] == "Needs your response"
    assert rows["tool:detached-call"]["status"]=="worker_unverified"
    assert not rows["tool:detached-call"]["live"]
    assert rows["tool:expired-call"]["status"]=="interrupted_or_unavailable"
    assert not rows["tool:expired-call"]["live"]
