"""Owner-scoped, explicit Ideas → Goal → Task → reviewed outcome."""
from uuid import UUID
from asgiref.sync import async_to_sync
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView
from swarm.core import chat_jobs
from swarm.middleware import is_shared_preview_user
from swarm.models import ChatConversation, ChatJob, IdeaGoal
from swarm.views.avatar_work import safe_text
from swarm.views.composer_receipts import draft_owner


def uuid_value(value, name):
    try:
        return UUID(str(value))
    except (ValueError, TypeError):
        raise ValidationError(f"{name} must be a UUID.")


def scope(user, data):
    agent, conversation = data.get("agent"), data.get("conversation")
    if not isinstance(agent, str) or not isinstance(conversation, str) or not agent or not conversation:
        raise ValidationError("Select an agent and a conversation.")
    chat = chat_jobs.owned_conversation(user, conversation, agent)
    from swarm.core.room_routing import conversation_has_room
    if conversation_has_room(chat.pk):
        raise NotFound()
    from swarm.views.utils import get_blueprint_instance, validate_model_access
    if not validate_model_access(user, agent):
        raise NotFound()
    bp = async_to_sync(get_blueprint_instance)(agent)
    kind, _ = chat_jobs.durable_seat_kind(bp, seat_id=agent)
    if kind != "api":
        raise ValidationError("Ideas are available for local API agents.")
    return chat


def scoped_jobs(chat):
    return ChatJob.objects.filter(owner_id=chat.student_id, conversation=chat, model=chat.agent_id)


def evidence(job):
    raw = (job.messages or [{}])[-1]
    title = safe_text(raw.get("content", ""))[:160] if isinstance(raw, dict) else ""
    return {"kind": "job", "id": str(job.pk), "title": title or "Completed task",
            "result": safe_text(job.output_text)[:1000], "finished": job.updated_at.isoformat()}


def receipt_map(chat, rows):
    receipt_ids = {pk for row in rows for pk in (row.job_id, row.source_job_id) if pk}
    return scoped_jobs(chat).filter(pk__in=receipt_ids).in_bulk() if receipt_ids else {}


def render_idea(row, receipts=None):
    # Caller supplies only a map scoped to this owned chat. A dangling or
    # deliberately corrupt cross-chat relation is never a usable receipt.
    if receipts is None:
        receipts = receipt_map(row.conversation, [row])
    job = receipts.get(row.job_id)
    source = receipts.get(row.source_job_id)
    if source and source.status != "completed":
        source = None
    if row.achieved_at:
        state = "goal_achieved"
    elif row.started_at:
        state = "task_" + ("finished" if job.status == "completed" else job.status) if job else "task_unavailable"
    else:
        state = "goal" if row.goal_at else "idea"
    record = None
    if job:
        record = {"id": str(job.pk), "status": job.status, "result": safe_text(job.output_text) if job.status == "completed" else "",
                  "error": safe_text(job.error) if job.status not in chat_jobs.ACTIVE else "",
                  "updated": job.updated_at.isoformat()}
    return {"id": str(row.pk), "request_id": str(row.request_id), "title": row.title, "task": row.task, "state": state,
            "evidence": evidence(source) if source else {"kind": "user" if row.source_kind == "user" else "unavailable"},
            "job": record, "created": row.created_at.isoformat(),
            "goal_at": row.goal_at.isoformat() if row.goal_at else None,
            "achieved_at": row.achieved_at.isoformat() if row.achieved_at else None}


def result(**data):
    return Response(data, headers={"Cache-Control": "private, no-store"})


class IdeaGoalsView(APIView):
    permission_classes = [IsAuthenticated]

    def _owner(self, request):
        if is_shared_preview_user(request.user):
            raise PermissionDenied("Sign in with a private account to use Ideas.")
        expected = request.headers.get("X-Chat-Draft-Owner")
        if expected is not None and expected != draft_owner(request.user):
            raise PermissionDenied("The account changed.")

    def get(self, request):
        self._owner(request)
        chat = scope(request.user, request.query_params)
        chat_jobs.expire_jobs(scoped_jobs(chat))
        rows = IdeaGoal.objects.filter(owner=request.user, conversation=chat, agent_id=chat.agent_id).select_related("conversation")
        view = request.query_params.get("view", "all")
        if view not in ("all", "ideas", "goals"):
            raise ValidationError("Unknown idea view.")
        visible = rows
        if view != "all":
            visible = rows.filter(goal_at__isnull=(view == "ideas"))
        # Exact selected goal, uncertain creation receipt, and live work do not
        # disappear just because newer ideas/untouched goals fill a history page.
        selected = request.query_params.get("selected")
        selected_row = visible.filter(pk=uuid_value(selected, "selected")).first() if selected else None
        pending = request.query_params.get("request_id")
        pending_row = rows.filter(request_id=uuid_value(pending, "request_id")).first() if pending else None
        active = visible.filter(job__in=scoped_jobs(chat).filter(status__in=chat_jobs.ACTIVE))
        active_count = active.count()
        cursor = request.query_params.get("cursor")
        if cursor:
            anchor = visible.filter(pk=uuid_value(cursor, "cursor")).first()
            if not anchor:
                raise ValidationError("This page is no longer available. Return to the first page.")
            visible = visible.filter(Q(created_at__lt=anchor.created_at) |
                                     Q(created_at=anchor.created_at, pk__lt=anchor.pk))
        page = list(visible.order_by("-created_at", "-pk")[:101])
        next_cursor = str(page[99].pk) if len(page) > 100 else None
        ordered = {}
        for row in [selected_row, pending_row, *active.order_by("-created_at", "-pk")[:100], *page[:100]]:
            if row is not None:
                ordered.setdefault(row.pk, row)
        receipts = receipt_map(chat, ordered.values())
        return result(owner=draft_owner(request.user), principal=f"user:{request.user.get_username()}",
                      ideas=[render_idea(row, receipts) for row in ordered.values()], active_count=active_count,
                      next_cursor=next_cursor, selected_missing=bool(selected and not selected_row))

    def post(self, request):
        self._owner(request)
        body = request.data
        if not isinstance(body, dict):
            raise ValidationError("Choose an idea action.")
        action = body.get("action")
        allowed = {"find": set(), "create": {"request_id", "title", "task", "source_job"},
                   "accept": {"id"}, "start": {"id"}, "complete": {"id"}}
        if not isinstance(action, str) or action not in allowed or set(body)-allowed[action]-{"agent","conversation","action"}:
            raise ValidationError("Unexpected idea fields.")
        chat = scope(request.user, body)
        if action == "find":
            # Explicit discovery of completed receipts only. Never invokes a model.
            jobs = scoped_jobs(chat).filter(status="completed").exclude(output_text="")
            return result(evidence=[evidence(job) for job in jobs.order_by("-updated_at")[:12]
                                    if chat_jobs.stored_durable_kind(job) == "api"])
        with transaction.atomic():
            # Same owner/conversation admission lock as ChatJob; no implicit replay.
            # PostgreSQL cannot lock the nullable side of reverse room join.
            # Lock only the conversation row, matching ChatJob admission.
            chat = ChatConversation.objects.select_for_update(of=("self",)).filter(
                pk=chat.pk, student=request.user, agent_id=chat.agent_id, room__isnull=True,
                trashed_at__isnull=True, purged_at__isnull=True).first()
            if chat is None:
                raise NotFound()
            rows = IdeaGoal.objects.filter(owner=request.user, conversation=chat, agent_id=chat.agent_id)
            if action == "create":
                rid = uuid_value(body.get("request_id"), "request_id")
                title, task = body.get("title"), body.get("task")
                if not isinstance(title, str) or not 1 <= len(title.strip()) <= 160 or not isinstance(task, str) or not 1 <= len(task.strip()) <= 8000:
                    raise ValidationError("Supply a title (160 characters) and a task (8,000 characters).")
                title, task = title.strip(), task.strip()
                source = None
                if "source_job" in body:
                    source = scoped_jobs(chat).filter(pk=uuid_value(body["source_job"], "source_job"), status="completed").first()
                    if source is None or chat_jobs.stored_durable_kind(source) != "api" or not source.output_text:
                        raise NotFound("Evidence not found.")
                prior = rows.filter(request_id=rid).first()
                if prior:
                    if (prior.title, prior.task, prior.source_job_id, prior.source_kind) != (title, task, source.pk if source else None, "job" if source else "user"):
                        raise chat_jobs.Conflict("This request was used for another idea.")
                    return result(idea=render_idea(prior))
                row = rows.create(owner=request.user, conversation=chat, agent_id=chat.agent_id, request_id=rid,
                                  title=title, task=task, source_job=source, source_kind="job" if source else "user")
                return Response({"idea": render_idea(row)}, status=201, headers={"Cache-Control": "private, no-store"})
            row = rows.select_for_update().filter(pk=uuid_value(body.get("id"), "id")).first()
            if not row:
                raise NotFound("Idea not found.")
            if action == "accept" and not row.goal_at:
                row.goal_at = timezone.now()
                row.save(update_fields=["goal_at"])
            elif action == "start":
                if not row.goal_at:
                    raise chat_jobs.Conflict("Create the goal before starting its task.")
                if not row.started_at:
                    job = chat_jobs.start_job(request.user, {
                        "request_id": str(row.task_request_id), "conversation_id": chat.pk,
                        "agent_id": chat.agent_id, "model": chat.agent_id, "input": row.task, "params": {},
                    }, require_api=True)
                    if job.owner_id != request.user.pk or job.conversation_id != chat.pk or job.model != chat.agent_id or chat_jobs.stored_durable_kind(job) != "api":
                        raise chat_jobs.Conflict("The task receipt does not match this goal.")
                    row.job, row.started_at = job, timezone.now()
                    row.save(update_fields=["job", "started_at"])
                chat_jobs.expire_jobs(scoped_jobs(chat).filter(pk=row.job_id))
                return Response({"idea": render_idea(row)}, status=202, headers={"Cache-Control": "private, no-store"})
            elif action == "complete" and not row.achieved_at:
                chat_jobs.expire_jobs(scoped_jobs(chat).filter(pk=row.job_id))
                if not row.job_id or not scoped_jobs(chat).filter(pk=row.job_id, status="completed").exists():
                    raise chat_jobs.Conflict("Review a finished task before marking the goal achieved.")
                row.achieved_at = timezone.now()
                row.save(update_fields=["achieved_at"])
            return result(idea=render_idea(row))
