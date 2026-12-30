"""Behavior-level exact Paperclip 2026.1001.0 contract, local disposable HTTP only."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from types import SimpleNamespace
from urllib.parse import urlsplit, parse_qs, unquote

import pytest

from swarm.core import paperclip_inbox as inbox

OWNER = SimpleNamespace(pk=17, is_authenticated=True, is_active=True, get_username=lambda:"demo-17")
OTHER = SimpleNamespace(pk=18, is_authenticated=True, is_active=True, get_username=lambda:"demo-18")
ISSUE = {"id":"issue-123", "companyId":"company-123", "title":"Synthetic issue",
         "identifier":"QA-1", "status":"blocked", "updatedAt":"2026-12-29T12:00:00Z",
         "description":"Test only", "isUnreadForMe":True}
APPROVAL = {"id":"approval-123", "companyId":"company-123", "type":"hire_agent", "status":"pending",
            "updatedAt":"2026-12-29T12:03:00Z","payload":{"summary":"Synthetic approval","apiKey":"DO-NOT-EXPOSE"}}

def attention(kind, subject, key, status, *, verbs=(), inline=True):
    return {"id":kind+":"+key, "companyId":"company-123", "sourceKind":kind,
        "subject":{"kind":subject,"id":key,"companyId":"company-123","title":"Synthetic "+kind,
            "status":status,"href":"/QA/approvals/"+key if kind=="approval" else "/QA/inbox/mine"},
        "decisionVerbs":[{"id":v,"label":v,"description":None} for v in verbs], "inlineResolvable":inline,
        "dismissalKey":("approval" if kind=="approval" else "join" if kind=="join_request" else "run")+":"+key,
        "whyNow":"Native attention","detail":{"kind":"generic","summaryExcerpt":"Synthetic attention"},
        "activityAt":"2026-12-29T12:03:00Z","updatedAt":"2026-12-29T12:03:00Z","severity":"medium","dismissal":None}

@pytest.fixture
def provider(tmp_path, monkeypatch):
    calls=[]; state={"identity":"native-17","key":"key-17","issue":dict(ISSUE),"approval":dict(APPROVAL),"approve_count":0,"dismissed":False,"join_status":"pending_approval"}
    class Upstream(BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def dispatch(self):
            path=urlsplit(self.path); query=parse_qs(path.query)
            auth=self.headers.get("Authorization")
            calls.append((self.command,path.path,query,auth == "Bearer personal-fixture"))
            if auth!="Bearer personal-fixture": return self.reply(401,{})
            if self.command=="GET" and path.path=="/api/cli-auth/me":
                return self.reply(200,{"userId":state["identity"],"keyId":state["key"],"source":"board_key","companyIds":["company-123"]})
            if self.command=="GET" and path.path=="/api/companies/company-123/issues":
                return self.reply(200,[state["issue"]])
            if self.command=="GET" and path.path=="/api/companies/company-123/attention":
                items=[]
                if state["approval"]["status"]=="pending":
                    items.append(attention("approval","approval","approval-123","pending",verbs=("approve","reject","request_revision")))
                run=attention("failed_run","run","run-123","failed",verbs=("retry","dismiss"))
                if state["dismissed"]:
                    run["dismissal"]={"isActive":True}
                if not state["dismissed"] or query.get("includeDismissed")==["true"]:
                    items.append(run)
                items.append(attention("join_request","join_request","join-123","pending_approval",verbs=("approve","reject")))
                return self.reply(200,{"companyId":"company-123","generatedAt":"2026-12-29T12:03:00Z","totalCount":len(items),"items":items,"nextCursor":None})
            if self.command=="GET" and path.path=="/api/issues/issue-123": return self.reply(200,state["issue"])
            if self.command=="GET" and path.path=="/api/approvals/approval-123": return self.reply(200,state["approval"])
            if self.command=="GET" and path.path=="/api/companies/company-123/join-requests":
                return self.reply(200,[{"id":"join-123","companyId":"company-123","status":state["join_status"],"approvedByUserId":"native-17" if state["join_status"]=="approved" else None,"requestType":"agent","agentName":"Synthetic worker","updatedAt":"2026-12-29T12:03:00Z"}])
            if self.command=="GET" and path.path=="/api/heartbeat-runs/run-123":
                return self.reply(200,{"id":"run-123","companyId":"company-123","status":"failed","errorCode":"fixture_failure","updatedAt":"2026-12-29T12:03:00Z"})
            if self.command=="POST" and path.path=="/api/issues/issue-123/read":
                state["issue"]["isUnreadForMe"]=False
                return self.reply(200,{"issueId":"issue-123","companyId":"company-123","userId":"native-17","lastReadAt":"2026-12-29T12:01:00Z"})
            if self.command=="DELETE" and path.path=="/api/issues/issue-123/read":
                state["issue"]["isUnreadForMe"]=True
                return self.reply(200,{"id":"issue-123","removed":True})
            if path.path=="/api/issues/issue-123/inbox-archive":
                state["issue"]["archivedAt"]="2026-12-29T12:01:00Z" if self.command=="POST" else None
                return self.reply(200,{"issueId":"issue-123","companyId":"company-123","userId":"native-17"})
            if path.path=="/api/companies/company-123/inbox-dismissals":
                if self.command=="POST": state["dismissed"]=True
                row={"itemKey":"run:run-123","companyId":"company-123","userId":"native-17"}
                return self.reply(201,row) if self.command=="POST" else self.reply(200,[row] if state["dismissed"] else [])
            if self.command=="DELETE" and unquote(path.path)=="/api/companies/company-123/inbox-dismissals/run:run-123":
                state["dismissed"]=False
                return self.reply(204,None)
            if self.command=="POST" and path.path=="/api/companies/company-123/join-requests/join-123/approve":
                state["join_status"]="approved"
                return self.reply(200,{"id":"join-123","companyId":"company-123","status":"approved","approvedByUserId":"native-17"})
            if self.command=="POST" and path.path=="/api/approvals/approval-123/approve":
                state["approve_count"]+=1;state["approval"]["status"]="approved";state["approval"]["decidedByUserId"]="native-17"
                return self.reply(200,{**state["approval"],"decidedByUserId":"native-17"})
            return self.reply(404,{})
        def do_GET(self): self.dispatch()
        def do_POST(self): self.dispatch()
        def do_DELETE(self): self.dispatch()
        def reply(self,code,data):
            b=json.dumps(data).encode() if code!=204 else b"";self.send_response(code);self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(b)));self.end_headers();self.wfile.write(b)
    with ThreadingHTTPServer(("127.0.0.1",0),Upstream) as server:
        th=Thread(target=server.serve_forever,daemon=True);th.start()
        endpoint=f"http://127.0.0.1:{server.server_port}"
        spec=SimpleNamespace(id="paperclip",kind="paperclip",company_id="company-123",base_url=endpoint,ui_url=endpoint,api_key="shared-fixture",api_key_env="SHARED_KEY")
        binding={"swarm_user_id":17,"remote_id":"paperclip","company_id":"company-123","base_url":endpoint,
                 "native_user_id":"native-17","native_key_id":"key-17","api_key_env":"PAPERCLIP_PERSONAL_17"}
        path=tmp_path/"bindings.json";path.write_text(json.dumps([binding]));path.chmod(0o600)
        monkeypatch.setenv("SWARM_PAPERCLIP_INBOX_BINDINGS_FILE",str(path));monkeypatch.setenv("PAPERCLIP_PERSONAL_17","personal-fixture")
        try: yield spec,calls,state,path,binding
        finally: server.shutdown();th.join(timeout=3)

def test_identity_verified_before_native_reads_owner_only(provider):
    spec,calls,_,_,_=provider
    with pytest.raises(inbox.InboxUnbound): inbox.open_inbox(OTHER,spec)
    assert calls==[]
    client=inbox.open_inbox(OWNER,spec)
    assert calls==[("GET","/api/cli-auth/me",{},True)]
    feed=client.list("mine")
    assert [row["kind"] for row in feed["items"]]==["issue","approval","failed_run","join_request"]
    issue_request=next(row for row in calls if row[1].endswith("/issues"))
    assert issue_request[2]["touchedByUserId"]==["me"] and issue_request[2]["inboxArchivedByUserId"]==["me"]
    assert all(row[3] for row in calls)

@pytest.mark.parametrize("tab,expected",[
    ("recent",{"touchedByUserId":["me"]}),("unread",{"touchedByUserId":["me"],"unreadForUserId":["me"]}),
    ("blocked",{"attention":["blocked"]}),("all",{"touchedByUserId":["me"]}),
])
def test_native_tabs_use_actual_query_contract(provider,tab,expected):
    spec,calls,_,_,_=provider
    feed=inbox.open_inbox(OWNER,spec).list(tab)
    assert feed["tab"]==tab
    query=next(row[2] for row in calls if row[1].endswith("/issues"))
    assert all(query.get(k)==v for k,v in expected.items())

def test_wrong_native_identity_stops_before_reads_and_shared_key_forbidden(provider, monkeypatch):
    spec,calls,state,_,_=provider
    state["identity"]="other-native"
    with pytest.raises(inbox.InboxError): inbox.open_inbox(OWNER,spec)
    assert [row[1] for row in calls]==["/api/cli-auth/me"]
    calls.clear()
    monkeypatch.setenv("PAPERCLIP_PERSONAL_17","shared-fixture")
    with pytest.raises(inbox.InboxError): inbox.open_inbox(OWNER,spec)
    assert calls==[]

def test_exact_owner_reviewed_decision_and_stale_replay(provider):
    spec,calls,state,_,_=provider
    client=inbox.open_inbox(OWNER,spec)
    approval=next(row for row in client.list("mine")["items"] if row["kind"]=="approval")
    assert "DO-NOT-EXPOSE" not in str(approval)
    detail=client.detail(approval["ref"])
    assert "approve" in detail["actions"] and "DO-NOT-EXPOSE" not in str(detail)
    with pytest.raises(inbox.InboxError): client.action(approval["ref"],"approve")
    assert state["approve_count"]==0
    result=client.action(detail["ref"],"approve")
    assert result["confirmed"] and state["approve_count"]==1
    with pytest.raises(inbox.InboxError): client.action(detail["ref"],"approve")
    assert state["approve_count"]==1

def test_exact_issue_mark_read_and_forged_ref_refused(provider):
    spec,calls,state,_,_=provider
    client=inbox.open_inbox(OWNER,spec)
    row=next(row for row in client.list("mine")["items"] if row["kind"]=="issue")
    with pytest.raises(inbox.InboxError): client.detail("forged")
    detail=client.detail(row["ref"])
    assert "mark_read" in detail["actions"]
    assert client.action(detail["ref"],"mark_read")["confirmed"]
    assert state["issue"]["isUnreadForMe"] is False
    assert [row[1] for row in calls if row[0]=="POST"]==["/api/issues/issue-123/read"]

def test_failed_run_native_link_not_fake_retry(provider):
    spec,_,_,_,_=provider
    client=inbox.open_inbox(OWNER,spec)
    row=next(row for row in client.list("mine")["items"] if row["kind"]=="failed_run")
    detail=client.detail(row["ref"])
    assert "retry" not in detail["actions"] and detail["native_link"].startswith(spec.base_url)

def test_archive_unarchive_and_read_unread_exact_owner(provider):
    spec,calls,state,_,_=provider
    client=inbox.open_inbox(OWNER,spec)
    def selected(): return client.detail(next(r for r in client.list("recent")["items"] if r["kind"]=="issue")["ref"])
    assert client.action(selected()["ref"],"archive")["confirmed"]
    assert selected()["archived"] is True
    assert client.action(selected()["ref"],"unarchive")["confirmed"]
    assert selected()["archived"] is False
    assert client.action(selected()["ref"],"mark_read")["confirmed"]
    assert client.action(selected()["ref"],"mark_unread")["confirmed"]
    assert state["issue"]["isUnreadForMe"] is True


def test_dismiss_restore_204_verified_by_native_readback(provider):
    spec,calls,state,_,_=provider
    client=inbox.open_inbox(OWNER,spec)
    def selected(): return client.detail(next(r for r in client.list("all")["items"] if r["kind"]=="failed_run")["ref"])
    assert client.action(selected()["ref"],"dismiss")["confirmed"]
    assert selected()["dismissed"] is True
    assert client.action(selected()["ref"],"restore")["confirmed"]
    assert not selected()["dismissed"]
    i=next(i for i,row in enumerate(calls) if row[0]=="DELETE")
    assert calls[i+1][0:2]==("GET","/api/companies/company-123/inbox-dismissals")


def test_join_decision_exact_user_receipt(provider):
    spec,_,state,_,_=provider
    client=inbox.open_inbox(OWNER,spec)
    row=next(r for r in client.list("mine")["items"] if r["kind"]=="join_request")
    detail=client.detail(row["ref"])
    assert "approve" in detail["actions"]
    assert client.action(detail["ref"],"approve")["confirmed"]
    assert state["join_status"]=="approved"


def test_duplicate_personal_identity_across_provider_aliases_refused(provider):
    spec,calls,_,path,binding=provider
    path.write_text(json.dumps([binding,{**binding,"remote_id":"different-remote","swarm_user_id":18}]))
    with pytest.raises(inbox.InboxError): inbox.open_inbox(OWNER,spec)
    assert not calls

@pytest.mark.django_db
def test_django_owner_route_rejects_unauthenticated_cross_account_and_raw_proxy(provider, monkeypatch):
    from django.contrib.auth import get_user_model
    from rest_framework.test import APIClient
    from swarm.core import remotes
    spec,calls,_,path,binding=provider
    user=get_user_model().objects.create_user(username="paperclip-disposable")
    other=get_user_model().objects.create_user(username="paperclip-foreign")
    path.write_text(json.dumps([{**binding,"swarm_user_id":user.pk}]))
    monkeypatch.setattr(remotes,"list_configured_remotes",lambda _:[spec])
    url="/v1/paperclip-inbox/paperclip/"
    assert APIClient().get(url).status_code in (401,403)
    client=APIClient();client.force_authenticate(other)
    response=client.get(url)
    assert response.status_code==200 and response.data["bound"] is False
    assert calls==[]
    client.force_authenticate(user)
    response=client.get(url)
    assert response.status_code==200 and response.data["bound"] is True
    assert response["Cache-Control"]=="private, no-store"
    selected=next(r for r in response.data["items"] if r["kind"]=="approval")
    reviewed=client.get(url,{"ref":selected["ref"]}).data["item"]
    assert client.post(url,{"ref":reviewed["ref"],"action":"approve","proxy_url":"http://evil.invalid/"},format="json").status_code==400
    client.force_authenticate(other)
    assert client.post(url,{"ref":reviewed["ref"],"action":"approve"},format="json").status_code==409
    assert not any(row[0]=="POST" for row in calls)
    client.force_authenticate(user)
    assert client.post(url,{"ref":reviewed["ref"],"action":"approve"},format="json").data["confirmed"] is True
    assert client.get("/v1/paperclip-inbox/unknown/").status_code==404
