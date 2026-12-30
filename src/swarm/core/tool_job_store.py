"""Django receipt store. Never contain prompts or tool arguments.

Receipts are evidence, not executable queues. A lost worker is never replayed.
"""
from __future__ import annotations

import re
import logging
import time

from django.db import IntegrityError, transaction
from swarm.models import BackgroundToolReceipt, ChatConversation

logger = logging.getLogger(__name__)

LEASE_SECONDS = 60


def _owned(identity):
    if not identity or not re.fullmatch(r"u[1-9][0-9]*", identity[0]):
        return BackgroundToolReceipt.objects.none()
    owner, agent, conversation = identity
    return BackgroundToolReceipt.objects.filter(
        owner_id=int(owner[1:]), conversation_id=conversation, agent_id=agent,
        conversation__student_id=int(owner[1:]), conversation__agent_id=agent,
        conversation__room__isnull=True,
        conversation__trashed_at__isnull=True, conversation__purged_at__isnull=True,
    )


def reserve(identity, job, worker_id):
    if not identity or not re.fullmatch(r"u[1-9][0-9]*", identity[0]):
        return False
    owner, agent, conversation = identity
    if len(job.tool_call_id) > 255 or len(job.tool_name) > 128:
        return False
    try:
        with transaction.atomic():
            chat = ChatConversation.objects.select_for_update(of=("self",)).filter(
                pk=conversation, student_id=int(owner[1:]), agent_id=agent,
                room__isnull=True, trashed_at__isnull=True, purged_at__isnull=True,
            ).first()
            if not chat:
                return False
            BackgroundToolReceipt.objects.create(
                pk=job.job_id, owner_id=chat.student_id, conversation=chat,
                agent_id=agent, tool_call_id=job.tool_call_id, tool_name=job.tool_name,
                worker_id=worker_id, started_at=job.started_at,
                wake_route=getattr(job, "wake_route", {}),
                lease_expires_at=time.time() + LEASE_SECONDS,
            )
    except IntegrityError:
        return False
    return True


def touch(identity, job, worker_id):
    return _owned(identity).filter(pk=job.job_id, worker_id=worker_id,
                                   status__in=("running", "cancel_requested")).update(
        lease_expires_at=time.time() + LEASE_SECONDS,
    )


def detach(identity, job, worker_id):
    recorded = _owned(identity).filter(pk=job.job_id, worker_id=worker_id).update(backgrounded=True)
    if recorded:
        try:
            drain_idle_outbox(identity)
            if getattr(job,"wake_route",{}):
                from swarm.core.background_idle_wake import maybe_queue
                maybe_queue(identity)
        except Exception:
            # The terminal receipt itself is already durable; idle projection
            # is ancillary and must not change the actual execution result.
            logger.exception("Could not stamp background completion status")
    return recorded


def cancellation_requested(identity, job, worker_id):
    return _owned(identity).filter(pk=job.job_id, worker_id=worker_id, status="running").update(
        status="cancel_requested",
    )


def complete(identity, job, worker_id):
    recorded = _owned(identity).filter(pk=job.job_id, worker_id=worker_id).update(
        status=job.status, finished_at=job.finished_at,
        exit_code=job.exit_code, output=job.output_buffer,
        error=job.error or "",
    )
    if recorded:
        try:
            drain_idle_outbox(identity)
            if getattr(job,"wake_route",{}):
                from swarm.core.background_idle_wake import maybe_queue
                maybe_queue(identity)
        except Exception:
            # The terminal receipt itself is already durable; idle projection
            # is ancillary and must not change the actual execution result.
            logger.exception("Could not stamp background completion status")
    return recorded


def load(identity, job_id=None):
    qs = _owned(identity)
    if job_id is not None:
        return list(qs.filter(pk=job_id)[:1])
    return list(qs.order_by("-started_at")[:200])


NOTICE_LEASE_SECONDS = 900
TERMINAL_STATES = ("finished", "failed", "cancelled")


def _notice_rows(identity):
    # Keep the lease predicates on the UPDATE target, where PostgreSQL
    # rechecks them after a concurrent writer releases the row lock.
    return BackgroundToolReceipt.objects.filter(pk__in=_owned(identity).values("pk"))


def lease_completed(identity, token, *, now=None, job_ids=None):
    """Claim unacknowledged events for an actual new inference, not a user turn alone."""
    now = time.time() if now is None else now
    if not token:
        return []
    result = []
    with transaction.atomic():
        qs = _notice_rows(identity).filter(backgrounded=True, notice_claimed=False,
                                           status__in=TERMINAL_STATES, notice_lease_until__lte=now)
        if job_ids is not None:
            qs = qs.filter(pk__in=job_ids)
        for row in qs.order_by("finished_at", "pk")[:100]:
            if qs.filter(pk=row.pk).update(notice_lease_token=token,
                                           notice_lease_until=now + NOTICE_LEASE_SECONDS):
                result.append(row)
    return result


def acknowledge(identity, token):
    """Only an actual model response acknowledges this inference's leased events."""
    if not token:
        return 0
    return _notice_rows(identity).filter(notice_claimed=False, notice_lease_token=token).update(
        notice_claimed=True, notice_lease_token="", notice_lease_until=0,
    )


def relinquish(identity, token):
    """No automatic retry/inference: leave events available for the next legitimate run."""
    if not token:
        return 0
    return _notice_rows(identity).filter(notice_claimed=False, notice_lease_token=token).update(
        notice_lease_token="", notice_lease_until=0,
    )


def pending(identity):
    return _owned(identity).filter(backgrounded=True, notice_claimed=False,
            status__in=TERMINAL_STATES, notice_lease_until__lte=time.time()).exists()



def drain_idle_outbox(identity):
    """Durable, cost-free idle status event; never schedules inference.

    Only stamp anchors once the conversation is idle. This status lives on
    the receipt, not in ChatMessage/content, and is projected on owner reads.
    Anchoring at the preceding persisted sequence leaves the next user turn's
    own sequence unmodified; status rows sort after a same-seq model row.
    """
    if not identity:
        return 0
    from swarm.core.session_policy import list_active_task_sessions
    if identity[2] in list_active_task_sessions(identity[0], identity[1]):
        return 0
    return _stamp_events(identity)


def _stamp_events(identity):
    from swarm.core.transcript_roles import next_seq
    if not identity or not re.fullmatch(r"u[1-9][0-9]*", identity[0]):
        return 0
    count = 0
    with transaction.atomic():
        chat = ChatConversation.objects.select_for_update(of=("self",)).filter(
            pk=identity[2], student_id=int(identity[0][1:]), agent_id=identity[1],
            room__isnull=True, trashed_at__isnull=True, purged_at__isnull=True,
        ).first()
        if not chat:
            return 0
        qs = _owned(identity).filter(
            status__in=TERMINAL_STATES, backgrounded=True, ui_event_seq__isnull=True,
        )
        if not qs.exists():
            return 0
        stamps = list(chat.chat_messages.values_list("extra__seq", flat=True))
        anchor = max(0, len(stamps)-1, next_seq(
            ({"seq": stamp} for stamp in stamps), chat.ui_events or []) - 1)
        count = qs.update(ui_event_seq=anchor)
    return count


def project_completion_events(user, chat):
    """Read only for the exact authenticated owner. No raw result or args.

    If a process died between storing completion and idle seaming, recover the
    event on an idle reload without writing or invoking another model.
    """
    from datetime import datetime, timezone
    from swarm.core.session_policy import list_active_task_sessions
    from swarm.core.transcript_roles import next_seq
    if (getattr(user, "is_authenticated", False) is not True or
            not getattr(user, "pk", None) or getattr(chat, "student_id", None) != user.pk):
        return []
    identity = (f"u{user.pk}", chat.agent_id, chat.pk)
    rows = _owned(identity).filter(backgrounded=True, status__in=TERMINAL_STATES)
    active = identity[2] in list_active_task_sessions(identity[0], identity[1])
    if active:
        rows = rows.filter(ui_event_seq__isnull=False)
    rows = list(rows.order_by("finished_at", "pk"))
    anchor = 0
    if any(row.ui_event_seq is None for row in rows):
        stamps = list(chat.chat_messages.values_list("extra__seq", flat=True))
        anchor = max(0, len(stamps)-1, next_seq(
            ({"seq": stamp} for stamp in stamps), chat.ui_events or []) - 1)
    return [{
        "role": "status", "kind": "background_tool_completed",
        "background_tool_id": row.pk,
        "seq": row.ui_event_seq if row.ui_event_seq is not None else anchor,
        "ts": datetime.fromtimestamp(row.finished_at or row.started_at, timezone.utc).isoformat(),
        "content": f"Background tool {row.tool_name}: {row.status}.",
    } for row in rows]
