"""Bounded API-agent work across the caller's owned direct conversations."""
from uuid import UUID

from django.utils import timezone
from django.db.models import Max, TextField
from django.db.models.functions import Cast
from django.db.models.fields.json import KeyTextTransform, KeyTransform
from rest_framework.exceptions import NotFound, PermissionDenied
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.core import chat_jobs, chat_store, profile_routines, schedule_engine, session_policy
from swarm.core.schedule_triggers import parse_dt
from swarm.core.agent_kind import resolve_chat_blueprint_id, classify_agent_kind
from swarm.core.seat_kind import seat_kind_for_agent
from swarm.core.kind_bases import ApiKindBase
from swarm.middleware import is_shared_preview_user
from swarm.models import BackgroundToolReceipt, ChatConversation, ChatJob, ChatMessage
from swarm.core.agent_question import AGENT_QUESTION_ROLE
from swarm.views.avatar_work import native, safe_text
from swarm.views.composer_receipts import draft_owner
from swarm.views.desktop_pool_api import DesktopPoolOperator

RECENT = 10
ACTIVE = 20
ROWS = 100
UPCOMING = 12


def is_api(user, agent):
    # Resolve at call time; no provider-name heuristic or transcript fallback.
    from swarm.views.utils import get_available_blueprints_sync, validate_model_access
    if (seat_kind_for_agent(agent)!="api" or classify_agent_kind(agent) not in {"api","blueprint"}
            or not validate_model_access(user, agent)):
        return False
    row = get_available_blueprints_sync().get(resolve_chat_blueprint_id(agent)) or {}
    cls = row.get("class_type")
    return (isinstance(cls,type) and issubclass(cls,ApiKindBase)
            and not chat_jobs.cli_route_for_seat(agent))


def owned_chats(user, agent):
    return ChatConversation.objects.filter(student=user, agent_id=agent,
        room__isnull=True, trashed_at=None, purged_at=None)


def context(chat, kind="conversation"):
    return {"agent":chat.agent_id, "conversation":str(chat.pk),
            "title":safe_text(chat.title)[:100] or "Conversation", "kind":kind}


def upcoming(user, agent, chats):
    if not profile_routines.schedule_capable(agent):
        return [], False
    now = timezone.now()
    candidates = []
    for row in profile_routines.routines._read_store().get(profile_routines.STORE_KEY, {}).values():
        if (row.get("owner") != user.pk or row.get("agent") != agent
                or row.get("enabled") is not True):
            continue
        try:
            due = parse_dt(row.get("next_run"))
        except (TypeError, ValueError, OverflowError):
            continue
        if due and isinstance(row.get("conversation"), str) and row.get("id"):
            candidates.append((due, row))
    # One owner-scoped lookup, including older routine conversations.
    lookup = {str(chat.pk):chat for chat in chats.filter(
        pk__in={row["conversation"] for _, row in candidates})}
    result = [{"id":str(row["id"]), "name":safe_text(row.get("name"))[:100] or "Routine",
               "next_run":due.isoformat(), "overdue":due<now, "target":context(lookup[row["conversation"]])}
              for due,row in sorted(candidates,key=lambda item:item[0])
              if row["conversation"] in lookup]
    return result[:UPCOMING], len(result)>UPCOMING


class AgentActivityView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request, agent_id):
        user = request.user
        if is_shared_preview_user(user):
            raise PermissionDenied()
        expected = request.headers.get("X-Chat-Draft-Owner")
        if expected is not None and expected != draft_owner(user):
            raise PermissionDenied("The account or installation changed.")
        supported = is_api(user, agent_id)
        if request.query_params.get("capability") == "1":
            return Response({"supported":supported,"computer_supported":supported and DesktopPoolOperator().has_permission(request,self)},headers={"Cache-Control":"private, no-store"})
        if not supported:
            raise NotFound("Activity is unavailable for this seat.")
        chats = owned_chats(user, agent_id)
        current = request.query_params.get("conversation_id")
        if current and not chats.filter(pk=current).exists():
            raise NotFound()
        peer = chat_jobs.PEER_MESSAGE_PARAM
        # Active direct or delegated jobs can predate the recent-history window.
        jobs = ChatJob.objects.filter(owner=user, conversation__student=user,
            conversation__room__isnull=True, conversation__trashed_at=None,
            conversation__purged_at=None, status__in=chat_jobs.ACTIVE)
        # Compare text to the conversation PK on both PostgreSQL and SQLite.
        # Raw JSON key __in with a varchar subquery is invalid on PostgreSQL.
        direct = list(jobs.filter(conversation__in=chats, model=agent_id)
                      .values("conversation_id").annotate(latest=Max("updated_at"))
                      .order_by("-latest").values_list("conversation_id",flat=True)[:ACTIVE+1])
        delegated = list(jobs.annotate(
            parent_cid=Cast(KeyTextTransform("sender_conversation_id",KeyTransform(peer,"params")),TextField()),
            parent_agent=Cast(KeyTextTransform("sender_agent_id",KeyTransform(peer,"params")),TextField()),
        ).filter(parent_agent=agent_id,parent_cid__in=chats.values("pk"))
            .values("parent_cid").annotate(latest=Max("updated_at")).order_by("-latest")
            .values_list("parent_cid",flat=True)[:ACTIVE+1])
        questions = list(ChatMessage.objects.filter(conversation__in=chats,
            sender=AGENT_QUESTION_ROLE,extra__has_key="question")
            .exclude(extra__question__pending=False).values("conversation_id")
            .annotate(latest=Max("timestamp")).order_by("-latest")
            .values_list("conversation_id",flat=True)[:ACTIVE+1])
        tools = list(BackgroundToolReceipt.objects.filter(owner=user,agent_id=agent_id,
            conversation__in=chats,status__in=("running","cancel_requested"))
            .values("conversation_id").annotate(latest=Max("started_at")).order_by("-latest")
            .values_list("conversation_id",flat=True)[:ACTIVE+1])
        active = list(dict.fromkeys([str(cid) for cid in direct+delegated+questions+tools] +
            session_policy.list_active_task_sessions(chat_store.user_key_for(user), agent_id)))
        active = list(chats.filter(pk__in=active).order_by("-updated_at").values_list("pk",flat=True))
        recent = list(chats.order_by("-updated_at").values_list("pk",flat=True)[:RECENT])
        selected = list(dict.fromkeys(([current] if current else [])+active[:ACTIVE]+recent))
        limited = len(active)>ACTIVE or chats.count()>len(selected) or len(direct)>ACTIVE or len(delegated)>ACTIVE or len(questions)>ACTIVE or len(tools)>ACTIVE
        rows = []
        warnings = []
        origins = {str(chat.pk):chat for chat in chats.filter(pk__in=selected)}
        for cid in selected:
            if cid not in origins:
                continue
            payload = native(user, agent_id, cid, False).data
            if payload.get("warning"):
                warnings.append(payload["warning"])
            for row in payload.get("tasks", []):
                if str(row.get("origin")) == cid:
                    rows.append({**row,"title":safe_text(row.get("title"))[:160],"parent":agent_id,"parentContext":context(origins[cid])})
        # The durable target, not the displayed assignee name, authorizes peer
        # conversation navigation. Temporary worker IDs are never synthesized.
        ids = []
        for row in rows:
            if row.get("source") == "Existing agent":
                try:
                    ids.append(UUID(row["id"]))
                except (ValueError,TypeError):
                    pass
        receipts = {str(job.pk):job for job in ChatJob.objects.filter(owner=user, pk__in=ids,
            conversation__student=user, conversation__room__isnull=True,
            conversation__trashed_at=None, conversation__purged_at=None).select_related("conversation")}
        target_caps = {}
        for row in rows:
            row["target"] = None
            if row.get("source") == "Existing agent":
                job = receipts.get(row["id"])
                leg = (job.params or {}).get(peer) if job else None
                if (isinstance(leg,dict) and leg.get("sender_agent_id")==agent_id
                        and leg.get("sender_conversation_id")==row["origin"]
                        and job.model==job.conversation.agent_id):
                    target_agent = job.conversation.agent_id
                    if target_agent not in target_caps:
                        target_caps[target_agent] = is_api(user,target_agent)
                    if target_caps[target_agent]:
                        row["target"] = context(job.conversation,"worker")
            elif row.get("source") not in {"Subagent","Delegation","Submission receipt"}:
                row["target"] = row["parentContext"]
        # A same-agent delegated receipt can be visible from both its parent
        # and worker conversation. Keep the exact receipt once, preferring the
        # parent representation that carries its worker target. Tool-call IDs
        # are conversation-scoped and must not collapse by name or global ID.
        unique = {}
        durable_sources={"Existing agent","Swarm job","Goal task","GitHub routine","Scheduled routine"}
        for row in rows:
            key=("",row["id"]) if row["source"] in durable_sources else (row["origin"],row["id"])
            if key not in unique or row["source"]=="Existing agent":
                unique[key]=row
        rows=list(unique.values())
        # Never hide a current verified row behind earlier history.
        rows.sort(key=lambda row:(row.get("live") is True, row.get("updated") or ""),reverse=True)
        limited = limited or len(rows)>ROWS
        routines, routine_limited = upcoming(user,agent_id,chats)
        return Response({"scope":"agent","agent":agent_id,"current":current,
            "tasks":rows[:ROWS],"upcoming":routines,"scheduler_running":schedule_engine.is_running(),
            "limited":limited or routine_limited, "observed":timezone.now().isoformat(),
            "warning":"Some delegation history could not be verified." if warnings else ""},headers={"Cache-Control":"private, no-store"})
