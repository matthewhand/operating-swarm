"""Owner-scoped projection of canonical jobs, consultations and task receipts."""

import hashlib
import json
import time
from datetime import UTC, datetime
from uuid import UUID

from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac
from rest_framework.exceptions import APIException, NotFound, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.core import chat_jobs, chat_store, coordination, remotes, team_rosters
from swarm.core.delegation_registry import delegations
from swarm.core.external_task import receipt_from_operate_data
from swarm.core.remote_harness import capabilities_for
from swarm.core.team_cos import resolve_chief_of_staff
from swarm.models import ChatConversation, ChatJob, ChatMessage


class Unavailable(APIException):
    status_code = 503
    default_detail = "Task source unavailable. Refresh to check its current state."


def response(**data):
    return Response(
        {**data, "observed": timezone.now().isoformat()},
        headers={"Cache-Control": "private, no-store"},
    )


def safe_text(value):
    from swarm.tool_executor import redact_sensitive_data

    return str(redact_sensitive_data(value or ""))[:8000]


def assignments(user, agent, chats):
    scopes = {}
    for cid in chats.filter(
        agent_id__startswith="team-", room__isnull=True
    ).values_list("conversation_id", flat=True):
        team = cid.removeprefix("team-")
        roster = team_rosters.resolve_roster(team)
        chief = resolve_chief_of_staff(roster) if roster else None
        if not chief or not chats.filter(pk=cid, agent_id=cid).exists():
            continue
        owner = {
            "agent_id": cid,
            "conversation_id": cid,
            "user_key": chat_store.user_key_for(user),
        }
        scope = coordination._scope(owner, team, chief["id"])
        if scope:
            digest, _, workers = scope
            if not agent or agent == cid:
                scopes[digest] = (cid, workers, cid)
    direct = {
        coordination.direct_scope(chat_store.user_key_for(user), speaker, cid): (
            speaker,
            cid,
        )
        for speaker, cid in chats.filter(room__isnull=True)
        .exclude(agent_id__startswith="team-")
        .values_list("agent_id", "conversation_id")
    }
    if not scopes and not direct:
        return
    # The activity index drops terminal legs. Retained records are authoritative.
    for leg in delegations().store.iter_all():
        data = leg.coordination
        scope = scopes.get(data.get("scope"))
        if data.get("direct") in direct:
            speaker, cid = direct[data["direct"]]
            scope = (speaker, {leg.agent_id: leg.agent_id}, cid)
        if not scope or data.get("state") == "handed_off":
            continue
        leader, workers, cid = scope
        if (
            (agent and agent != leader)
            or not data.get("worker")
            or workers.get(leg.agent_id) != data["worker"]
        ):
            continue
        at = data.get("at")
        state = leg.status
        if not leg.terminal:
            if (
                not isinstance(at, (float, int))
                or not 0 <= time.time() - at <= coordination._ACTIVITY_TTL
            ):
                state = "unknown"
            elif data.get("state") in {"blocked", "stalled", "unknown"}:
                state = data["state"]
        stamp = leg.ended_at or at or leg.created_at
        yield {
            "id": leg.handle,
            "source": "Delegation",
            "title": leg.label or "Delegated work",
            "assignee": leg.agent_id,
            "origin": cid,
            "parent": leader,
            "progress": " → ".join(e.status for e in leg.events[-6:]),
            "status": state,
            "live": not leg.terminal and state in {"running", "queued", "blocked", "waiting", "pending"} and isinstance(at, (float, int)) and 0 <= time.time() - at <= coordination._ACTIVITY_TTL,
            "started": _activity_stamp(leg.created_at),
            "finished": _activity_stamp(leg.ended_at),
            "attention": state == "blocked",
            "reason": safe_text(data.get("reason"))
            if state == "blocked"
            else ("Delegation failed" if leg.error else ""),
            "updated": datetime.fromtimestamp(stamp, UTC).isoformat()
            if isinstance(stamp, (int, float))
            else None,
            "result": safe_text(leg.result) if leg.terminal else "",
        }


def tool_runs(user, agent, chats):
    """Match applied SDK outputs to calls. Never project arguments or unpaired text."""
    from swarm.core.background_jobs import get_job_manager

    chat = chats.filter(agent_id=agent, room__isnull=True).first()
    if not chat or agent.startswith("team-"):
        return []
    calls, rows = {}, {}
    for msg in chat.chat_messages.filter(
        Q(sender="assistant", extra__has_key="tool_calls") | Q(sender="tool")
    ):
        extra = msg.extra if isinstance(msg.extra, dict) else {}
        if msg.sender == "assistant":
            for call in (
                extra["tool_calls"] if isinstance(extra.get("tool_calls"), list) else []
            ):
                if not isinstance(call, dict) or not isinstance(
                    call.get("function"), dict
                ):
                    continue
                cid, name = call.get("id"), call["function"].get("name")
                if isinstance(cid, str) and cid and isinstance(name, str) and name:
                    calls[cid] = name
            continue
        cid = extra.get("tool_call_id") or msg.tool_call_id
        if not isinstance(cid, str) or cid not in calls:
            continue
        name = calls.pop(cid)
        if extra.get("name") and extra["name"] != name:
            continue
        try:
            receipt = json.loads(msg.content) if msg.content.startswith("{") else None
        except (ValueError, RecursionError):
            receipt = None
        detached = (
            isinstance(receipt, dict)
            and receipt.get("status") == "backgrounded"
            and receipt.get("job_id")
            and receipt.get("tool_name") == name
        )
        if cid in rows:
            prior = rows.pop(cid)
            prior["id"] += ":" + str(msg.pk)
            rows[prior["id"]] = prior
        rows[cid] = {
            "id": "tool:" + cid,
            "title": name,
            "source": "Tool receipt",
            "origin": chat.pk,
            "assignee": msg.produced_by or agent,
            "status": "unknown" if detached else "Output recorded",
            "progress": "Detached; current state unavailable" if detached else "",
            "attention": False,
            "updated": msg.timestamp.isoformat(),
            "finished": None if detached else msg.timestamp.isoformat(),
            "result": "" if detached else safe_text(msg.content),
        }
    scope = coordination.direct_scope(chat_store.user_key_for(user), agent, chat.pk)
    for job in get_job_manager().list_jobs(scope=scope, identity=(chat_store.user_key_for(user), agent, chat.pk)):
        if job.work_scope != scope:
            continue
        stamp = job.finished_at or job.started_at
        rows[job.tool_call_id] = {
            "id": "tool:" + job.tool_call_id,
            "title": job.tool_name,
            "source": "Background tool" if job.backgrounded else "Tool run",
            "origin": chat.pk,
            "assignee": job.agent_id or agent,
            "status": job.status,
            "live": bool(job.status == "running" and job.task is not None and not job.task.done()),
            "started": _activity_stamp(job.started_at),
            "finished": _activity_stamp(job.finished_at),
            "attention": False,
            "updated": datetime.fromtimestamp(stamp, UTC).isoformat(),
            "progress": safe_text(job.output_buffer[-1000:]) if not job.finished_at else "",
            "result": safe_text(job.output_buffer[-8000:]) if job.finished_at else "",
        }
    return list(rows.values())


def _activity_stamp(value):
    if not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0:
        return None
    try:
        return datetime.fromtimestamp(value, UTC).isoformat()
    except (ValueError, OverflowError, OSError):
        return None


def recorded_runs(chat, scope=None):
    """Retain executions outside the loaded transcript page. Never parse prose."""
    from swarm.core.external_task import external_task_receipt
    from swarm.core.team_run_receipt import team_run_receipt

    from swarm.core.spawn_subagents import registry

    rows = {}
    phases = {
        "started": "running",
        "finished": "completed",
        "failed": "failed",
        "cancelled": "cancelled",
    }
    for event in chat.ui_events or []:
        if (
            not isinstance(event, dict)
            or event.get("role") != "status"
            or event.get("kind") != "subagent_lifecycle"
        ):
            continue
        try:
            data = json.loads(event.get("content"))
        except (TypeError, ValueError, RecursionError):
            continue
        if not isinstance(data, dict) or data.get("type") != "subagent_lifecycle":
            continue
        phase = phases.get(str(data.get("phase")))
        if not phase:
            continue
        children = {
            c["id"]: c
            for c in (
                data["children"] if isinstance(data.get("children"), list) else []
            )
            if isinstance(c, dict) and isinstance(c.get("id"), str)
        }
        ids = data.get("ids") if isinstance(data.get("ids"), list) else []
        names = data.get("names") if isinstance(data.get("names"), list) else []
        for i, ident in enumerate([*ids, *children]):
            if (
                not isinstance(ident, str)
                or not ident
                or (i >= len(ids) and ident in ids)
            ):
                continue
            child = children.get(ident, {})
            name = child.get("name") or (names[i] if i < len(names) else "")
            if not name or name == ident:
                name = "Temporary worker"
            state = str(child.get("status") or phase)
            key = "child:" + ident
            previous = rows.get(key, {})
            terminal = {"completed", "done", "finished", "failed", "cancelled", "interrupted"}
            if previous.get("status") in terminal and state not in terminal:
                continue
            # A saved start is not liveness evidence. Only an actual process
            # registry entry bound to this exact owner/seat/conversation is.
            active = registry().get(ident) if scope and state not in terminal else None
            live = bool(active and active.work_scope == scope and active.parent_id == chat.agent_id
                        and active.status == "running" and active.task is not None and not active.task.done())
            rows[key] = {
                "id": key,
                "source": "Subagent",
                "title": safe_text(child.get("prompt") or (active.prompt if live else "") or previous.get("title") or name)[:160],
                "assignee": safe_text(name),
                "origin": chat.pk,
                "parent": chat.agent_id,
                "status": state,
                "live": live,
                "started": _activity_stamp(active.started_at if live else child.get("started_at")) or previous.get("started"),
                "finished": _activity_stamp(child.get("finished_at")) or (event.get("ts") if state in terminal else None),
                "attention": state == "blocked",
                "result": safe_text(child.get("result")) or previous.get("result", ""),
                "updated": event.get("ts")
                if isinstance(event.get("ts"), str)
                else None,
            }
    for msg in (
        chat.chat_messages.filter(sender="assistant")
        .filter(
            Q(extra__has_key="team_run")
            | Q(extra__has_key="as_tool")
            | Q(extra__has_key="external_task")
        )
        .only("extra", "timestamp")
    ):
        extra = msg.extra if isinstance(msg.extra, dict) else {}
        base = {
            "origin": chat.pk,
            "parent": chat.agent_id,
            "updated": msg.timestamp.isoformat(),
        }
        batch = team_run_receipt({**extra, "role": "assistant"})
        if batch:
            for leg in batch["legs"]:
                key = f"team:{batch['batch_id']}:{leg['id']}"
                rows[key] = dict(
                    **base,
                    id=key,
                    source="Team run",
                    title=leg["label"],
                    assignee=leg["id"],
                    status=leg["status"],
                    attention=False,
                )
        action = extra.get("as_tool")
        if isinstance(action, dict) and (
            action.get("id") or action.get("tool_call_id")
        ):
            key = "tool:" + str(action.get("id") or action.get("tool_call_id"))
            state = str(action.get("status") or "unknown")
            worker = (
                action.get("worker_agent_id")
                or action.get("workerAgentId")
                or action.get("worker_persona")
                or action.get("workerPersona")
            )
            rows[key] = dict(
                **base,
                id=key,
                source="Delegated action",
                title=safe_text(
                    action.get("tool_name")
                    or action.get("toolName")
                    or worker
                    or "Delegated action"
                ),
                assignee=safe_text(worker),
                status=state,
                attention=state == "blocked",
                result=safe_text(action.get("result")),
            )
        receipt = external_task_receipt(extra.get("external_task"))
        if receipt:
            key = "external:" + receipt["task_ref"]
            rows[key] = dict(
                **base,
                id=key,
                source="Submission receipt",
                title=receipt.get("task_identifier") or receipt["task_ref"],
                assignee=receipt["source"],
                status=receipt.get("task_status") or receipt["state"],
                attention=False,
            )
    return rows


def pending_questions(chats):
    from swarm.core.agent_question import AGENT_QUESTION_ROLE, question_payload_from_row

    for msg in ChatMessage.objects.filter(
        conversation__in=chats.filter(room__isnull=True), sender=AGENT_QUESTION_ROLE
    ).select_related("conversation"):
        payload = question_payload_from_row(
            msg.extra.get("question") if isinstance(msg.extra, dict) else None
        )
        if not payload or not payload["pending"]:
            continue
        yield {
            "id": "question:" + str(msg.pk),
            "source": "Recorded request",
            "origin": msg.conversation_id,
            "title": payload["questions"][0]["question"]
            if payload["questions"]
            else "Permission requested",
            "attention": True,
            "status": "Needs your response",
            "assignee": msg.conversation.agent_id,
            "parent": msg.conversation.agent_id,
            "updated": msg.timestamp.isoformat(),
            "call": payload["call_id"],
        }


def native(user, agent, conversation, inbox):
    chats = ChatConversation.objects.filter(
        student=user, trashed_at=None, purged_at=None
    )
    if inbox:
        agent = None
    else:
        if not conversation:
            raise ValidationError("Choose a parent conversation.")
        chats = chats.filter(pk=conversation)
    jobs = (
        ChatJob.objects.filter(
            owner=user, conversation__trashed_at=None, conversation__purged_at=None
        )
        .filter(
            Q(conversation__in=chats.filter(agent_id=agent))
            | Q(params__room_route_agent=agent)
        )
        .select_related("conversation")
        .defer("messages")
    )
    rows = []
    if inbox:
        rows.extend(pending_questions(chats))
        for chat in (
            chats.filter(room__isnull=True)
            .filter(
                Q(ui_events__icontains="blocked")
                | Q(chat_messages__extra__as_tool__status="blocked")
            )
            .distinct()
        ):
            rows.extend(row for row in recorded_runs(chat).values() if row["attention"])
        jobs = ChatJob.objects.none()  # durable jobs have no blocked state
    else:
        jobs = jobs.filter(conversation_id=conversation)
        chat = chats.filter(agent_id=agent, room__isnull=True).first()
        if chat:
            scope = coordination.direct_scope(chat_store.user_key_for(user), agent, chat.pk)
            records = recorded_runs(chat, scope)
            for row in tool_runs(user, agent, chats):
                records[row["id"]] = row
            rows.extend(records.values())
            rows.extend({**row, "live": True} for row in pending_questions(chats.filter(agent_id=agent)))
            # Existing-agent requests have their own target conversation but
            # the durable receipt carries exact initiating owner and scope.
            peer = chat_jobs.PEER_MESSAGE_PARAM
            jobs = jobs | ChatJob.objects.filter(
                owner=user, conversation__student=user, conversation__trashed_at=None,
                conversation__purged_at=None,
                **{f"params__{peer}__sender_agent_id": agent,
                   f"params__{peer}__sender_conversation_id": conversation},
            ).select_related("conversation").defer("messages")
    # A goal label is valid only for an exact owned, direct conversation.
    # Fetch the labels once rather than performing a query for every receipt.
    goal_titles = {}
    if not inbox and chat:
        from swarm.models.idea_goals import IdeaGoal
        goal_titles = dict(IdeaGoal.objects.filter(
            owner=user, conversation=chat, agent_id=agent, job__owner=user,
            job__conversation=chat, job__model=agent
        ).values_list("job_id", "title"))
    for job in jobs:
        item = chat_jobs.payload(job)
        peer = (job.params or {}).get(chat_jobs.PEER_MESSAGE_PARAM) or {}
        is_peer = bool(not inbox and peer.get("sender_agent_id")==agent
                       and peer.get("sender_conversation_id")==conversation
                       and chats.filter(agent_id=agent, room__isnull=True).exists())
        if (item["agent_id"] != agent and not is_peer) or item["kind"] != "api":
            continue
        if job.params.get(chat_jobs.DURABLE_ROOM_PARAM):
            from rest_framework.exceptions import PermissionDenied

            from swarm.core.room_routing import require_room_route

            try:
                require_room_route(
                    user,
                    job.params[chat_jobs.DURABLE_ROOM_PARAM],
                    job.conversation_id,
                    agent,
                )
            except (NotFound, PermissionDenied):
                continue
        goal_title = goal_titles.get(job.pk) if not is_peer else None
        event = item.get("event") or {}
        merged = event.get("type") == "routine.github_pr_merged"
        state = job.status
        if state in chat_jobs.ACTIVE and job.lease_expires_at < timezone.now():
            state = "unknown"
        rows.append(
            {
                "id": str(job.pk),
                "title": safe_text(goal_title) or event.get("routine_name") or safe_text((job.messages or [{}])[-1].get("content", ""))[:160] or job.conversation.title or "Background job",
                "source": "Goal task" if goal_title else ("Existing agent" if is_peer else ("GitHub routine" if merged else ("Scheduled routine" if event else "Swarm job"))),
                "timeline": {
                    label: value for label, value in (
                        ("Merged at" if merged else "Scheduled for", event.get("scheduled_for")),
                        ("Accepted", item.get("accepted_at")),
                        ("Worker running", item.get("running_at")),
                        ("Inference started", item.get("inference_started_at")),
                        ("Provider acknowledged", item.get("read_at")),
                        ("Finished", item.get("finished_at")),
                    ) if value
                },
                "assignee": item["agent_id"],
                "origin": conversation if is_peer else job.conversation_id,
                "status": state,
                "live": state in chat_jobs.ACTIVE,
                "started": item.get("running_at") or item.get("accepted_at"),
                "finished": item.get("finished_at"),
                "updated": job.updated_at.isoformat(),
                "attention": state == "blocked",
                "cancel": state in chat_jobs.ACTIVE and not job.cancel_requested,
                "reason": "Cancellation requested"
                if job.cancel_requested and state in chat_jobs.ACTIVE
                else (safe_text(job.error) if job.error else ""),
                "result": safe_text(job.output_text) if state == "completed" else "",
            }
        )
    try:
        rows.extend(
            row
            for row in assignments(user, agent, chats)
            if not inbox or row["attention"]
        )
    except (OSError, ValueError, TypeError, OverflowError):
        return response(tasks=rows, warning="Delegation history unavailable.")
    return response(
        tasks=sorted(rows, key=lambda x: x.get("updated") or "", reverse=True)
    )


def board(remote, config):
    try:
        spec = next(
            (s for s in remotes.list_configured_remotes(config) if s.id == remote), None
        )
    except remotes.RemoteError as exc:
        raise Unavailable() from exc
    if not spec or not spec.kind or not capabilities_for(spec.kind).tasks:
        raise NotFound()
    return spec


def signature(user, spec, ref):
    binding = [user.pk, spec.id, spec.kind, spec.base_url, spec.company_id, ref]
    return salted_hmac("avatar-work", repr(binding)).hexdigest()


def tickets(user, spec):
    # A historical chat receipt alone cannot grant access to a company issue.
    rows = ChatMessage.objects.filter(
        conversation__student=user,
        conversation__agent_id="remote:" + spec.id,
        conversation__trashed_at=None,
        conversation__purged_at=None,
        extra__has_key="external_task",
    )
    for extra, at in rows.values_list("extra", "timestamp"):
        receipt = receipt_from_operate_data(extra.get("external_task"))
        if receipt:
            ref = receipt["task_ref"]
            yield (
                ref,
                constant_time_compare(
                    signature(user, spec, ref), str(extra.get("work_owner", ""))
                ),
                {
                    "ref": ref,
                    "status": receipt["task_status"],
                    "received": at.isoformat(),
                },
            )


def saved_history(user, spec, conversation):
    """Read local history for this owner and remote without querying the provider."""
    legacy = Q(agent_id="remote_harness", context_meta__native_remote_id=spec.id) | Q(
        agent_id="remote_harness",
        conversation_id="remote-" + spec.id,
        context_meta__native_remote_id__isnull=True,
    )
    chats = ChatConversation.objects.filter(
        Q(agent_id="remote:" + spec.id) | legacy,
        student=user,
        room__isnull=True,
        trashed_at__isnull=True,
        purged_at__isnull=True,
        chat_messages__sender__in=("user", "assistant"),
    ).distinct()
    if conversation:
        chat = chats.filter(pk=conversation).first()
        if chat is None:
            raise NotFound()
        messages = list(chat.chat_messages.filter(sender__in=("user", "assistant"))
                        .order_by("-timestamp", "-pk").values_list("sender", "content")[:101])
        return response(
            conversation=conversation,
            messages=[{"role": role, "text": safe_text(content)} for role, content in reversed(messages[:100])],
            older=len(messages) > 100,
        )
    rows = chats.order_by("-updated_at", "pk").values_list("pk", "title", "updated_at")
    entries = list(rows[:31])
    return response(
        history=[{"id": cid, "title": safe_text(title) or "Saved conversation", "updated": at.isoformat()}
                 for cid, title, at in entries[:30]],
        older=len(entries) > 30,
    )


def remote_row(data, spec):
    status = data.get("status") or "unknown"
    assignment = data.get("assignment_state") if spec.kind == "paperclip" else None
    native_link = ""
    if spec.kind == "paperclip":
        # Caller already verifies the exact company and receipt before projecting.
        from swarm.core.paperclip_inbox import native_issue_link
        native_link = native_issue_link(spec, data.get("identifier"))
    return {
        "id": data["task_ref"],
        "title": data.get("title") or data["task_ref"],
        "source": spec.kind,
        "origin": spec.id,
        "assignee": data.get("assignee_agent_id") or ("Assigned user" if assignment == "user" else ""),
        "assignmentState": assignment or "unknown",
        "nativeTaskUrl": native_link,
        "status": status,
        "attention": status == "blocked",
        "updated": data.get("updated_at"),
        "state": data.get("state"),
        "runs": data.get("runs", []),
        "runsAvailable": data.get("runs_available"),
        "activeRun": data.get("active_run") if spec.kind == "paperclip" else "",
        "result": data.get("result") if data.get("result_available") is True else "",
        "resultSource": data.get("result_source") if data.get("result_available") is True else "",
        "terminal": data.get("terminal") is True,
    }


def valid(result, spec):
    return (
        result.ok
        and isinstance(result.data, dict)
        and (
            spec.kind != "paperclip"
            or bool(
                spec.company_id
                and result.data.get("company_id") == spec.company_id
                and result.data.get("company_verified") is True
            )
        )
    )


def remote_work(user, spec, ref, config):
    history = list(tickets(user, spec))
    owned = {key for key, valid, _ in history if valid}
    # Only a board administrator may browse the entire shared company.
    if ref and not user.is_superuser and ref not in owned:
        raise NotFound()
    listing_data = {"tasks": []}
    if user.is_superuser or owned:
        listing = remotes.operate(spec.id, "list", config=config)
        if not valid(listing, spec) or not isinstance(listing.data.get("tasks"), list):
            raise Unavailable()
        listing_data = listing.data
    rows = [
        remote_row(t, spec)
        for t in listing_data["tasks"]
        if isinstance(t, dict)
        and t.get("task_ref")
        and (user.is_superuser or t["task_ref"] in owned)
    ]
    if ref:
        if ref not in {row["id"] for row in rows} and ref not in owned:
            raise NotFound()
        detail = remotes.operate(spec.id, "task", target=ref, config=config)
        if (
            not valid(detail, spec)
            or detail.data.get("task_ref") != ref
            or detail.data.get("company_id") != listing_data.get("company_id")
        ):
            raise Unavailable()
        return response(task=remote_row(detail.data, spec))
    workers = (
        [
            {"id": a["id"], "label": a.get("label") or a["id"]}
            for a in listing_data.get("agents", [])
            if isinstance(a, dict) and a.get("id")
        ]
        if user.is_superuser and listing_data.get("workers_verified") is True
        else []
    )
    pending = (
        ChatMessage.objects.filter(
            conversation__student=user,
            conversation__agent_id="remote:" + spec.id,
            conversation__trashed_at=None,
            conversation__purged_at=None,
            extra__has_key="submission",
        )
        .exclude(extra__has_key="external_task")
        .exists()
    )
    return response(
        tasks=rows,
        warning="Unconfirmed submission. Check the board before submitting again."
        if pending
        else "",
        receipts=[r for _, _, r in history],
        workers=workers,
        scope="Company" if user.is_superuser else "Your verified submissions",
        canCreate=capabilities_for(spec.kind).send and spec.kind == "paperclip",
    )


def cancel(user, spec, body, config):
    from swarm.core.remote_impls.paperclip import reviewed_run

    ref, run = body.get("ref"), body.get("run")
    if (
        spec.kind != "paperclip"
        or not isinstance(ref, str)
        or not isinstance(run, str)
        or not ref
        or not run
    ):
        raise ValidationError("Review the task and its current run.")
    # Recheck both issue access and the exact run that was confirmed.
    current = remote_work(user, spec, ref, config).data["task"]
    if current["activeRun"] != run:
        raise ValidationError("Run changed. Refresh before cancelling.")
    token = reviewed_run.set(run)
    try:
        result = remotes.operate(spec.id, "cancel-task", target=ref, config=config)
    finally:
        reviewed_run.reset(token)
    data = result.data or {}
    if (
        not result.ok
        or data.get("task_ref") != ref
        or data.get("run_id") != run
        or not data.get("external_cancellation_requested")
    ):
        raise Unavailable("Cancellation not confirmed. Check the current run.")
    return response(requested=True, run=run)


def submit(user, spec, body, config):
    from swarm.core.remote_impls.paperclip import submission_scope

    if spec.kind != "paperclip" or not capabilities_for(spec.kind).send:
        raise NotFound()
    try:
        request_id = str(UUID(str(body.get("request_id"))))
    except ValueError as exc:
        raise ValidationError("A request ID is required.") from exc
    prompt = body.get("input")
    target = body.get("target", "")
    if (
        not isinstance(prompt, str)
        or not prompt.strip()
        or len(prompt) > 32000
        or not isinstance(target, str)
    ):
        raise ValidationError("Enter a task of up to 32,000 characters.")
    if target:
        if not user.is_superuser:
            raise NotFound()
        listing = remotes.operate(spec.id, "list", config=config)
        if (
            not valid(listing, spec)
            or listing.data.get("workers_verified") is not True
            or target not in {row.get("id") for row in listing.data.get("agents", [])}
        ):
            raise ValidationError("Refresh and select a current worker.")
    # Persist the pending receipt before dispatch. A lost reply must never
    # turn into a second automatic send, even across processes or restarts.
    binding = signature(user, spec, request_id)
    intent = hashlib.sha256(repr([prompt, target]).encode()).hexdigest()
    cid = "work-" + signature(user, spec, "receipts")
    with transaction.atomic():
        chat, _ = ChatConversation.objects.get_or_create(
            pk=cid, defaults={"student": user, "agent_id": "remote:" + spec.id}
        )
        chat = ChatConversation.objects.select_for_update().get(pk=chat.pk)
        if (
            chat.student_id != user.pk
            or chat.agent_id != "remote:" + spec.id
            or chat.trashed_at
            or chat.purged_at
        ):
            raise NotFound()
        prior = chat.chat_messages.filter(extra__submission=binding).first()
        if prior:
            if prior.extra.get("intent") != intent:
                raise ValidationError("Request ID already used for another task.")
            if prior.extra.get("external_task"):
                return response(receipt=prior.extra["external_task"], replayed=True)
            raise Unavailable(
                "Submission outcome unknown. Check the board before submitting again."
            )
        marker = chat.chat_messages.create(
            sender="status",
            content="Task submission awaiting confirmation.",
            extra={"submission": binding, "intent": intent},
        )
    token = submission_scope.set(binding)
    try:
        sent = remotes.operate(
            spec.id, "send", prompt=prompt.strip(), target=target, config=config
        )
    finally:
        submission_scope.reset(token)
    # Only a confirmed new issue grants ownership. The local ledger handles
    # known replays before dispatch; an upstream replay may refer to someone
    # else's existing issue.
    confirmed_create = (
        valid(sent, spec)
        and sent.http_status == 201
        and sent.data.get("task_created") is True
        and sent.data.get("replayed") is not True
    )
    receipt = receipt_from_operate_data(sent.data) if confirmed_create else None
    if not receipt:
        raise Unavailable(
            "Submission outcome unknown. Check the board before submitting again."
        )
    marker.extra.update(
        external_task=receipt, work_owner=signature(user, spec, receipt["task_ref"])
    )
    marker.content = "Accepted task " + receipt["task_ref"]
    marker.timestamp = timezone.now()
    marker.save(update_fields=["extra", "content", "timestamp"])
    return response(receipt=receipt, replayed=receipt["replayed"])


class AvatarWorkView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        agent = request.query_params.get("agent")
        remote = request.query_params.get("remote")
        if bool(agent) == bool(remote):
            raise ValidationError("Select one avatar.")
        if remote:
            config = remotes.load_raw_config()[0]
            spec = board(remote, config)
            if request.query_params.get("view") == "history":
                caps = capabilities_for(spec.kind)
                if not caps.tasks or caps.sessions:
                    raise NotFound()
                return saved_history(request.user, spec, request.query_params.get("conversation"))
            return remote_work(
                request.user,
                spec,
                request.query_params.get("ref"),
                config,
            )
        return native(
            request.user,
            agent,
            request.query_params.get("conversation"),
            request.query_params.get("view") == "inbox",
        )

    def post(self, request):
        remote = request.query_params.get("remote")
        if (
            not remote
            or request.query_params.get("agent")
            or request.query_params.get("view") == "history"
            or not isinstance(request.data, dict)
        ):
            raise ValidationError("Select one task provider.")
        config = remotes.load_raw_config()[0]
        spec = board(remote, config)
        if request.data.get("action") == "cancel":
            return cancel(request.user, spec, request.data, config)
        if "action" in request.data:
            raise ValidationError("Unsupported action.")
        return submit(request.user, spec, request.data, config)
