"""Personal Paperclip board Inbox, derived from installed 2026.1001.0 APIs.

Never use the task-bridge service credential as a human. A server administrator
binds a Swarm user to one *personal* native board key and verifies the immutable
native user/key/company/endpoint on every operation. The browser receives no
key, env name, raw upstream payload, or arbitrary native API proxy.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import hmac
import ipaddress
import json
import os
import re
import stat
from urllib.parse import quote, urlsplit, urlunsplit

import httpx
from django.core import signing
from swarm.core.model_text import sanitize_model_text
from swarm.middleware import is_shared_preview_user

TABS = ("mine", "recent", "unread", "blocked", "all")
BINDINGS_ENV = "SWARM_PAPERCLIP_INBOX_BINDINGS_FILE"
LIMIT = 100
MAX_RESPONSE = 4 * 1024 * 1024
MAX_BINDINGS = 256
_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_ITEM = re.compile(r"^[A-Za-z0-9:_-]{1,300}$")
_ENV = re.compile(r"^[A-Z][A-Z0-9_]{2,127}$")
_STATUS = "backlog,todo,in_progress,in_review,blocked,done"
_SOURCE_KINDS = frozenset({"approval", "decision", "issue_thread_interaction",
    "join_request", "recovery_action", "productivity_review", "blocker_attention",
    "review", "failed_run", "budget_alert", "agent_error_alert"})
_APPROVAL_ACTIONS = {"approve": ("approve", "approved"),
    "reject": ("reject", "rejected"), "request_revision": ("request-revision", "revision_requested")}
_SALT = "swarm.paperclip.inbox.v1"


class InboxError(Exception):
    def __init__(self, message: str, *, status: int = 409, code: str = "inbox_unavailable"):
        super().__init__(message)
        self.status, self.code = status, code


class InboxUnbound(InboxError):
    def __init__(self):
        super().__init__("Connect your personal Paperclip board account to use its native Inbox.",
            status=409, code="paperclip_inbox_binding_required")


def _text(value, limit=800):
    if not isinstance(value, str):
        return ""
    from swarm.core.cli_session_hop import redact_injection_text
    return redact_injection_text(sanitize_model_text(value))[:limit]


def _id(value):
    return isinstance(value, str) and bool(_ID.fullmatch(value))


def _item_key(value):
    return isinstance(value, str) and bool(_ITEM.fullmatch(value))


def _endpoint(value, *, secure=True):
    if not isinstance(value, str):
        return ""
    try:
        p = urlsplit(value.rstrip("/"))
        if (p.scheme not in ("http", "https") or not p.hostname or p.username or p.password
                or p.query or p.fragment or any(ord(c) < 32 for c in value) or "\\" in value):
            return ""
        _ = p.port  # reject malformed ports
        if secure and p.scheme != "https":
            try:
                local = ipaddress.ip_address(p.hostname).is_loopback
            except ValueError:
                local = p.hostname.lower() == "localhost"
            if not local:
                return ""
        return urlunsplit((p.scheme, p.netloc, p.path.rstrip("/"), "", ""))
    except ValueError:
        return ""


def native_board_link(spec):
    """Provider landing page only; never add credentials, parameters or tokens."""
    return _endpoint(getattr(spec, "ui_url", ""), secure=False) or _endpoint(spec.base_url, secure=False)


def _native_link(spec, href=None):
    base = native_board_link(spec)
    if not base or not isinstance(href, str):
        return base
    p = urlsplit(base)
    try:
        target = urlsplit(href)
    except ValueError:
        return base
    # Native attention supplies a company-scoped relative UI path. Reject
    # foreign origins, encoded traversal, queries/fragments and schemeless URLs.
    if (not href.startswith("/") or href.startswith("//") or target.scheme or target.netloc
            or target.query or target.fragment or "\\" in href or "%" in href
            or len(href)>1000 or ".." in href.split("/") or any(ord(c) < 32 for c in href)):
        return base
    return urlunsplit((p.scheme,p.netloc,href,"",""))


def native_issue_link(spec, identifier):
    """Exact native issue link only when a browser-facing UI origin is configured."""
    base = _endpoint(getattr(spec, "ui_url", ""), secure=False)
    slug = getattr(spec, "company_slug", "")
    if not base or not _id(slug) or not _id(identifier):
        return ""
    target = urlsplit(base)
    # An advertised localhost UI is not a remote browser destination.
    if target.hostname in ("127.0.0.1", "localhost", "::1"):
        return ""
    return _native_link(spec, f"/{slug}/issues/{identifier}")


def _bindings():
    path = os.environ.get(BINDINGS_ENV)
    if not path:
        return []
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as stream:
            s = os.fstat(stream.fileno())
            if not stat.S_ISREG(s.st_mode) or s.st_uid != os.geteuid() or s.st_mode & 0o077 or s.st_size > 128*1024:
                raise ValueError
            data = stream.read(128*1024+1)
            if len(data)>128*1024:
                raise ValueError
            rows = json.loads(data)
        if not isinstance(rows,list) or len(rows)>MAX_BINDINGS or any(not isinstance(r,dict) for r in rows):
            raise ValueError
        return rows
    except (OSError, ValueError, TypeError) as exc:
        raise InboxError("Personal Paperclip Inbox bindings are unavailable; ask the instance administrator.") from exc


@dataclass(frozen=True)
class Binding:
    owner: int
    remote: str
    endpoint: str
    company: str
    native_user: str
    native_key: str
    token: str = field(repr=False)

    def scope(self):
        return [self.owner,self.remote,self.endpoint,self.company,self.native_user,self.native_key]


def _binding(user, spec):
    if (not getattr(user,"is_authenticated",False) or not getattr(user,"is_active",False)
            or is_shared_preview_user(user) or getattr(spec,"kind","")!="paperclip"):
        raise InboxUnbound()
    rows = _bindings()
    exact = [r for r in rows if r.get("swarm_user_id")==user.pk and r.get("remote_id")==spec.id]
    if not exact:
        raise InboxUnbound()
    if len(exact)!=1:
        raise InboxError("Personal Paperclip Inbox binding is ambiguous.")
    row=exact[0]
    endpoint=_endpoint(spec.base_url)
    company=getattr(spec,"company_id","")
    native_user=row.get("native_user_id")
    native_key=row.get("native_key_id")
    env=row.get("api_key_env")
    if (not endpoint or _endpoint(row.get("base_url"))!=endpoint or row.get("company_id")!=company
            or not _id(company) or not _id(native_user) or not _id(native_key)
            or not isinstance(env,str) or not _ENV.fullmatch(env)
            or env==getattr(spec,"api_key_env","")):
        raise InboxError("Personal Paperclip Inbox binding does not match this provider or company.")
    # Duplicate native identity/key references are never assigned to another
    # Swarm account, even if a deployment accidentally lists them twice.
    if any(r is not row and _endpoint(r.get("base_url"))==endpoint and (
            r.get("native_user_id")==native_user or r.get("native_key_id")==native_key
            or r.get("api_key_env")==env) for r in rows):
        raise InboxError("Personal Paperclip Inbox credential is not unique to this account.")
    token=os.environ.get(env,"").strip()
    shared=str(getattr(spec,"api_key","") or "").strip()
    if shared.lower().startswith("bearer "):
        shared=shared[7:].strip()
    if (not token or any(c.isspace() for c in token) or "${" in token
            or (shared and hmac.compare_digest(token.encode(),shared.encode()))):
        raise InboxError("Personal Paperclip credential is unavailable or shared; connect a personal board key.")
    return Binding(user.pk,spec.id,endpoint,company,native_user,native_key,token)


def _stamp(value):
    if not isinstance(value,str):
        return ""
    try:
        dt=datetime.fromisoformat(value.replace("Z","+00:00"))
        return dt.isoformat() if dt.tzinfo else ""
    except ValueError:
        return ""


def _digest(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(",",":"),ensure_ascii=False,default=str).encode()).hexdigest()


def _snapshot(record):
    # Only meaningful authority state; no volatile observed time or auxiliary
    # run telemetry. Content changes in a reviewed approval invalidate a button.
    fields=("id","companyId","status","updatedAt","type","payload","requestType",
            "agentName","isUnreadForMe","archivedAt","description","title","resultSummary")
    return _digest({k:record.get(k) for k in fields})


class PaperclipInbox:
    def __init__(self,binding,spec):
        self.binding,self.spec=binding,spec

    def _request(self,method,path,*,params=None,body=None):
        """Exact configured origin only; no redirects, proxies, or retries."""
        if not path.startswith("/api/") or ".." in path.split("/"):
            raise InboxError("Invalid native Inbox route.")
        try:
            with httpx.Client(timeout=8,follow_redirects=False,trust_env=False) as client:
                with client.stream(method,self.binding.endpoint+path,params=params,json=body,
                    headers={"Authorization":"Bearer "+self.binding.token,"Accept":"application/json"}) as response:
                    status=response.status_code
                    if status in (401,403):
                        raise InboxError("Paperclip declined this personal account or action.",status=403,code="paperclip_inbox_forbidden")
                    if status==404:
                        raise InboxError("Native item or capability unavailable. Open Paperclip to continue.",status=404)
                    if not 200<=status<300:
                        raise InboxError("Paperclip did not confirm the operation. Refresh before retrying.",status=502)
                    if status==204:
                        return None
                    data=bytearray()
                    for chunk in response.iter_bytes():
                        data.extend(chunk)
                        if len(data)>MAX_RESPONSE:
                            raise InboxError("Native Inbox response exceeded its safe bound.",status=502)
            return json.loads(data)
        except InboxError:
            raise
        except (httpx.HTTPError, ValueError, UnicodeError) as exc:
            raise InboxError("Paperclip could not confirm the operation. Refresh before retrying.",status=502) from exc

    def verify(self):
        value=self._request("GET","/api/cli-auth/me")
        if (not isinstance(value,dict) or value.get("source")!="board_key"
                or value.get("userId")!=self.binding.native_user
                or value.get("keyId")!=self.binding.native_key
                or not isinstance(value.get("companyIds"),list)
                or any(not isinstance(c,str) for c in value["companyIds"])
                or self.binding.company not in value["companyIds"]):
            raise InboxError("Personal Paperclip identity or company does not match the configured account.",status=403)

    def _company(self,path):
        return "/api/companies/"+quote(self.binding.company,safe="")+"/"+path

    def _sign(self,data):
        return signing.dumps({"scope":self.binding.scope(),**data},salt=_SALT)

    def _load(self,ref):
        try:
            if not isinstance(ref,str) or len(ref)>4096:
                raise ValueError
            data=signing.loads(ref,salt=_SALT,max_age=600)
            if not isinstance(data,dict) or data.get("scope")!=self.binding.scope():
                raise ValueError
            return data
        except (signing.BadSignature,ValueError,TypeError) as exc:
            raise InboxError("Inbox selection expired or belongs to another account. Refresh before acting.") from exc

    def _records(self,value):
        if not isinstance(value,list) or any(not isinstance(r,dict) or r.get("companyId")!=self.binding.company or not _id(r.get("id")) for r in value):
            raise InboxError("Native Inbox response did not verify its company and item identities.",status=502)
        return value

    def _issue(self,record,tab):
        link=_native_link(self.spec,record.get("href"))
        slug=getattr(self.spec,"company_slug","")
        if _id(slug) and _id(record.get("identifier")):
            link=_native_link(self.spec,f"/{slug}/issues/{record['identifier']}")
        selection={"kind":"issue","subject_id":record["id"],"tab":tab,"native_link":link}
        return {"id":"issue:"+record["id"],"kind":"issue","title":_text(record.get("title")) or "Issue",
            "status":_text(record.get("status"),60),"identifier":_text(record.get("identifier"),80),
            "updated":_stamp(record.get("updatedAt")),"unread":record.get("isUnreadForMe") is True,
            "archived":bool(record.get("archivedAt")),"native_link":link,"ref":self._sign(selection)}

    def _attention_page(self,tab,cursor=None):
        params={"limit":LIMIT,"sort":"activity"}
        if tab in ("recent","all"):
            params["includeDismissed"]="true"
        if cursor:
            params["cursor"]=cursor
        value=self._request("GET",self._company("attention"),params=params)
        if not isinstance(value,dict) or value.get("companyId")!=self.binding.company or not isinstance(value.get("items"),list):
            raise InboxError("Native attention feed could not verify its company.",status=502)
        rows=value["items"]
        for item in rows:
            subject=item.get("subject") if isinstance(item,dict) else None
            if (not isinstance(subject,dict) or item.get("companyId")!=self.binding.company
                    or subject.get("companyId")!=self.binding.company or not _id(subject.get("id"))
                    or not _item_key(item.get("id")) or item.get("sourceKind") not in _SOURCE_KINDS
                    or not isinstance(item.get("decisionVerbs"),list)
                    or any(not isinstance(v,dict) or not isinstance(v.get("id"),str) for v in item["decisionVerbs"])):
                raise InboxError("Native attention item has unverified identity or unsupported shape.",status=502)
        cursor=value.get("nextCursor")
        if cursor is not None and (not isinstance(cursor,str) or not cursor or len(cursor)>1500):
            raise InboxError("Native attention page token is invalid.",status=502)
        return rows,cursor

    def _attention(self,item,tab,cursor):
        subject=item["subject"]
        source=item["sourceKind"]
        link=_native_link(self.spec,subject.get("href"))
        verbs=[v.get("id") for v in item.get("decisionVerbs",[]) if isinstance(v,dict)]
        dismiss=item.get("dismissalKey")
        dismiss=dismiss if _item_key(dismiss) and dismiss.startswith(("approval:","join:","run:","attention:")) else ""
        selection={"kind":source,"subject_id":subject["id"],"item_id":item["id"],"tab":tab,
            "cursor":cursor,"native_link":link,"dismissal_key":dismiss,
            "verbs":[v for v in verbs if isinstance(v,str)],"inline":item.get("inlineResolvable") is True}
        detail=item.get("detail") if isinstance(item.get("detail"),dict) else {}
        excerpt=next((_text(detail.get(k),1200) for k in ("summaryExcerpt","failureReasonExcerpt","firstQuestionText","promptExcerpt") if detail.get(k)),"")
        return {"id":"attention:"+item["id"],"kind":source,"title":_text(subject.get("title")) or source.replace("_"," ").title(),
            "status":_text(subject.get("status"),60),"updated":_stamp(item.get("updatedAt") or item.get("activityAt")),
            "why":_text(item.get("whyNow"),1200),"summary":excerpt,"severity":_text(item.get("severity"),40),
            "dismissed":isinstance(item.get("dismissal"),dict) and item["dismissal"].get("isActive") is True,
            "native_link":link,"ref":self._sign(selection)}

    def list(self,tab="mine",page=None):
        if tab not in TABS:
            raise InboxError("Choose a supported Inbox tab.",status=400)
        issue_offset,attention_cursor=0,None
        issue_done,attention_done=False,tab=="blocked"
        if page:
            token=self._load(page)
            if token.get("kind")!="page" or token.get("tab")!=tab:
                raise InboxError("Inbox page belongs to another view.")
            issue_offset,attention_cursor=token["offset"],token["cursor"]
            issue_done,attention_done=token["issue_done"],token["attention_done"]
        rows=[]
        if not issue_done:
            params={"limit":LIMIT,"offset":issue_offset,"sortField":"updated","sortDir":"desc","view":"compact"}
            if tab=="blocked":
                params.update(attention="blocked",includeBlockedInboxAttention="true",includeBlockedBy="true")
            else:
                params.update(touchedByUserId="me",status=_STATUS)
                if tab in ("mine","unread"): params["inboxArchivedByUserId"]="me"
                if tab=="unread": params["unreadForUserId"]="me"
            issues=self._records(self._request("GET",self._company("issues"),params=params))
            rows.extend(self._issue(r,tab) for r in issues)
            issue_offset+=len(issues)
            issue_done=len(issues)<LIMIT
        if not attention_done:
            items,next_cursor=self._attention_page(tab,attention_cursor)
            rows.extend(self._attention(r,tab,attention_cursor) for r in items)
            attention_cursor=next_cursor
            attention_done=next_cursor is None
        next_page=self._sign({"kind":"page","tab":tab,"offset":issue_offset,"cursor":attention_cursor,
            "issue_done":issue_done,"attention_done":attention_done}) if not(issue_done and attention_done) else None
        return dict(bound=True,tab=tab,tabs=list(TABS),items=rows,next_page=next_page,
            native_link=native_board_link(self.spec),observed=datetime.now(timezone.utc).isoformat())

    def _exact(self,value,ident):
        if not isinstance(value,dict) or value.get("id")!=ident or value.get("companyId")!=self.binding.company:
            raise InboxError("Native detail did not verify the exact item and company.",status=502)
        return value

    def _current_attention(self,selection):
        items,_=self._attention_page(selection["tab"],selection.get("cursor"))
        found=[i for i in items if i["id"]==selection["item_id"] and i["sourceKind"]==selection["kind"]
            and i["subject"]["id"]==selection["subject_id"]]
        if len(found)!=1:
            raise InboxError("This attention item changed or is no longer present. Refresh.")
        return found[0]

    def detail(self,ref):
        selected=self._load(ref)
        kind=selected.get("kind")
        ident=selected.get("subject_id")
        if not _id(ident):
            raise InboxError("Invalid Inbox item.")
        segment=quote(ident,safe="")
        actions=[]
        if kind=="issue":
            native=self._exact(self._request("GET","/api/issues/"+segment),ident)
            result=self._issue(native,selected["tab"])
            result.update(description=_text(native.get("description"),8000),
                result=_text(native.get("resultSummary"),4000))
            if native.get("status")=="done" and not result["result"]:
                try:
                    runs=self._request("GET","/api/issues/"+segment+"/runs")
                    if isinstance(runs,list):
                        for run in runs:
                            if not isinstance(run,dict) or not _id(run.get("runId")) or run.get("contextIssueId")!=ident:
                                continue
                            if run.get("status") not in ("succeeded","failed","cancelled"):
                                continue
                            # Exact native issue run relation + exact run company.
                            verified=self._exact(self._request("GET","/api/heartbeat-runs/"+quote(run["runId"],safe="")),run["runId"])
                            result_json=verified.get("resultJson")
                            if isinstance(result_json,dict) and isinstance(result_json.get("summary"),str):
                                result["result"]=_text(result_json["summary"],4000)
                                break
                except InboxError:
                    pass  # details are still valid; native full-item link remains
            actions=["mark_read","mark_unread","unarchive" if result["archived"] else "archive"]
            digest=_snapshot(native)
        elif kind in _SOURCE_KINDS:
            item=self._current_attention(selected)
            result=self._attention(item,selected["tab"],selected.get("cursor"))
            subject=item["subject"]
            verbs={v.get("id") for v in item.get("decisionVerbs",[]) if isinstance(v,dict)}
            native=None
            if kind=="approval":
                native=self._exact(self._request("GET","/api/approvals/"+segment),ident)
                payload=native.get("payload") if isinstance(native.get("payload"),dict) else {}
                # Native redacts approval payloads, but no arbitrary payload is
                # sent to Swarm. Surface only bounded human-review fields.
                review={}
                for k in ("title","name","agentName","role","summary","description","reason","adapterType","strategy","reportingLine","monthlyBudgetCents","budgetCents","amount","decisionNote"):
                    v=payload.get(k)
                    if isinstance(v,str):
                        review[k]=_text(v,4000)
                    elif isinstance(v,(int,float)) and not isinstance(v,bool):
                        review[k]=str(v)
                result.update(review=review,approvalType=_text(native.get("type"),100),status=_text(native.get("status"),60))
                if native.get("status")=="pending" and item.get("inlineResolvable") is True and native.get("type")!="request_board_approval" and (review or result.get("summary")):
                    actions.extend(a for a in _APPROVAL_ACTIONS if a in verbs)
            elif kind=="join_request":
                try:
                    joins=self._records(self._request("GET",self._company("join-requests"),params={"status":"pending_approval"}))
                except InboxError as exc:
                    if exc.status!=403:
                        raise
                    joins=[]
                native=next((j for j in joins if j["id"]==ident),None)
                if native:
                    result.update(review={k:_text(native.get(k),300) for k in ("requestType","agentName","adapterType") if native.get(k)})
                    if native.get("status")=="pending_approval" and item.get("inlineResolvable") is True:
                        actions.extend(a for a in ("approve","reject") if a in verbs)
            elif kind=="failed_run":
                native=self._exact(self._request("GET","/api/heartbeat-runs/"+segment),ident)
                result.update(review={"error":_text(native.get("errorCode"),300),"status":_text(native.get("status"),60)},
                    result=_text((native.get("resultJson") or {}).get("summary") if isinstance(native.get("resultJson"),dict) else "",4000))
            # Only native dismissal keys are eligible for dismiss/restore.
            dismiss=item.get("dismissalKey")
            if _item_key(dismiss) and dismiss.startswith(("approval:","join:","run:","attention:")):
                actions.append("restore" if result.get("dismissed") else "dismiss")
            # Retry, reassign, budget overrides and complex interaction decisions
            # stay in Paperclip; this adapter never fabricates their authority.
            result["native_only_actions"]=[_text(v.get("label") or v.get("id"),80) for v in item.get("decisionVerbs",[])
                if isinstance(v,dict) and v.get("id") not in actions]
            digest=_digest([_snapshot(native) if native else "",
                item.get("updatedAt"),subject.get("status"),item.get("dismissal"),sorted(verbs,key=str),item.get("inlineResolvable")])
            selected.update(dismissal_key=dismiss or "")
        else:
            raise InboxError("Unsupported Inbox item.")
        selected.update(reviewed=True,digest=digest,actions=actions)
        result.update(actions=actions,ref=self._sign(selected))
        return result

    def action(self,ref,action,note=""):
        selected=self._load(ref)
        if selected.get("reviewed") is not True or action not in selected.get("actions",[]):
            raise InboxError("Review the native item and choose an offered action first.")
        latest=self.detail(ref)
        reviewed=self._load(latest["ref"])
        if selected.get("digest")!=reviewed.get("digest") or action not in latest["actions"]:
            raise InboxError("The native item changed after review. Refresh and review again.")
        if not isinstance(note,str) or len(note)>4000:
            raise InboxError("Decision note is invalid.",status=400)
        kind=reviewed["kind"]
        ident=reviewed["subject_id"]
        seg=quote(ident,safe="")
        company,user=self.binding.company,self.binding.native_user
        confirmed=False
        if kind=="issue" and action in ("mark_read","mark_unread","archive","unarchive"):
            method="POST" if action in ("mark_read","archive") else "DELETE"
            path="/api/issues/"+seg+("/read" if action in ("mark_read","mark_unread") else "/inbox-archive")
            value=self._request(method,path,body={} if action in ("archive","unarchive") else None)
            if isinstance(value,dict):
                if action=="mark_unread":
                    confirmed=value.get("id")==ident and isinstance(value.get("removed"),bool)
                elif action=="unarchive" and value.get("ok") is True:
                    confirmed=value.get("userId")==user
                else:
                    confirmed=value.get("issueId")==ident and value.get("companyId")==company and value.get("userId")==user
        elif kind=="approval" and action in _APPROVAL_ACTIONS:
            route,status=_APPROVAL_ACTIONS[action]
            value=self._request("POST","/api/approvals/"+seg+"/"+route,body={"decisionNote":note} if note else {})
            confirmed=isinstance(value,dict) and value.get("id")==ident and value.get("companyId")==company and value.get("status")==status and value.get("decidedByUserId")==user
        elif kind=="join_request" and action in ("approve","reject"):
            value=self._request("POST",self._company("join-requests/"+seg+"/"+action),body={})
            status="approved" if action=="approve" else "rejected"
            confirmed=isinstance(value,dict) and value.get("id")==ident and value.get("companyId")==company and value.get("status")==status and value.get(status+"ByUserId")==user
        elif action in ("dismiss","restore"):
            key=reviewed["dismissal_key"]
            if not _item_key(key):
                raise InboxError("Native dismissal identity unavailable.")
            if action=="dismiss":
                value=self._request("POST",self._company("inbox-dismissals"),body={"itemKey":key,"kind":"dismiss"})
                confirmed=isinstance(value,dict) and value.get("itemKey")==key and value.get("companyId")==company and value.get("userId")==user
            else:
                value=self._request("DELETE",self._company("inbox-dismissals/"+quote(key,safe="")))
                if value is None:
                    rows=self._request("GET",self._company("inbox-dismissals"))
                    confirmed=isinstance(rows,list) and all(isinstance(r,dict) and r.get("companyId")==company and r.get("userId")==user and _item_key(r.get("itemKey")) for r in rows) and not any(r["itemKey"]==key for r in rows)
        if confirmed and kind=="issue" and action in ("archive","unarchive"):
            current=self._exact(self._request("GET","/api/issues/"+seg),ident)
            confirmed=bool(current.get("archivedAt"))==(action=="archive")
        elif confirmed and kind=="approval" and action in _APPROVAL_ACTIONS:
            current=self._exact(self._request("GET","/api/approvals/"+seg),ident)
            confirmed=current.get("status")==_APPROVAL_ACTIONS[action][1] and current.get("decidedByUserId")==user
        elif confirmed and kind=="join_request" and action in ("approve","reject"):
            status="approved" if action=="approve" else "rejected"
            rows=self._records(self._request("GET",self._company("join-requests"),params={"status":status}))
            confirmed=any(row["id"]==ident and row.get("status")==status and row.get(status+"ByUserId")==user for row in rows)
        elif confirmed and action=="dismiss":
            rows=self._request("GET",self._company("inbox-dismissals"))
            confirmed=isinstance(rows,list) and all(isinstance(r,dict) and r.get("companyId")==company and r.get("userId")==user for r in rows) and any(r.get("itemKey")==reviewed["dismissal_key"] for r in rows)
        if not confirmed:
            raise InboxError("Native action receipt could not be verified. Refresh before trying again.",status=502,code="paperclip_inbox_unconfirmed")
        return {"confirmed":True,"action":action,"id":latest["id"]}


def open_inbox(user,spec):
    client=PaperclipInbox(_binding(user,spec),spec)
    client.verify()
    return client
