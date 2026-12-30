"""Shared durable direct-user admission for socket turns and ChatJob workers.

No tool or model executes here. Use the exact owned conversation row as the
single transaction lock. A waiting user may cancel an unclaimed auto-wake,
never a running model. Room/CLI behavior is unchanged.
"""

from __future__ import annotations

import re
from datetime import timedelta

from django.db import transaction
from django.db.models import F
from django.utils import timezone

from swarm.models import ChatConversation, ChatJob, DirectSocketTurn

SOCKET_LEASE_SECONDS = 180
ACTIVE = ("queued", "running")


def _owned(identity):
    if (
        not identity
        or len(identity) != 3
        or not re.fullmatch(r"u[1-9][0-9]*", identity[0])
    ):
        return ChatConversation.objects.none()
    return ChatConversation.objects.filter(
        pk=identity[2],
        student_id=int(identity[0][1:]),
        agent_id=identity[1],
        room__isnull=True,
        trashed_at__isnull=True,
        purged_at__isnull=True,
    )


def lock_chat(identity):
    """Transaction-only write lock; works even when SQLite ignores FOR UPDATE."""
    qs = _owned(identity)
    if not qs.update(updated_at=F("updated_at")):
        return None
    return qs.select_for_update(of=("self",)).first()


def _live_sockets(chat):
    return DirectSocketTurn.objects.filter(
        conversation=chat, expires_at__gte=timezone.now()
    )


def _active_jobs(chat):
    return ChatJob.objects.filter(
        conversation=chat, status__in=ACTIVE, lease_expires_at__gte=timezone.now()
    )


def socket_busy(identity):
    chat = _owned(identity).first()
    if chat is None:
        return False
    return _live_sockets(chat).exists()


def cancel_queued_wakes(chat):
    from swarm.core.chat_jobs import COMPLETION_WAKE_PARAM

    return ChatJob.objects.filter(
        conversation=chat, status="queued", params__has_key=COMPLETION_WAKE_PARAM
    ).update(
        status="cancelled",
        cancel_requested=True,
        updated_at=timezone.now(),
        error="A user turn arrived before the background completion wake was admitted.",
    )


def queue_socket(identity):
    with transaction.atomic():
        chat = lock_chat(identity)
        if chat is None:
            # A genuinely new draft has no persisted conversation yet, so
            # cannot already own any wake. Never let a legacy or malformed
            # frame bypass arbitration for an existing foreign/retired/room
            # conversation just because exact ownership failed.
            if identity and ChatConversation.objects.filter(pk=identity[2]).exists():
                raise PermissionError(
                    "Existing conversation ownership or route is not verified."
                )
            return None
        cancel_queued_wakes(chat)
        DirectSocketTurn.objects.filter(
            conversation=chat, expires_at__lt=timezone.now()
        ).delete()
        return DirectSocketTurn.objects.create(
            conversation=chat,
            expires_at=timezone.now() + timedelta(seconds=SOCKET_LEASE_SECONDS),
        ).pk


def renew_socket(identity, ticket):
    if not ticket:
        return False
    # Do not resurrect an expired lease or a retired owner route.
    return bool(
        DirectSocketTurn.objects.filter(
            conversation__in=_owned(identity), pk=ticket, expires_at__gte=timezone.now()
        ).update(expires_at=timezone.now() + timedelta(seconds=SOCKET_LEASE_SECONDS))
    )


def try_start_socket(identity, ticket):
    from swarm.core.session_policy import list_active_task_sessions

    with transaction.atomic():
        chat = lock_chat(identity)
        if chat is None:
            return "refused"
        sockets = _live_sockets(chat)
        own = sockets.filter(pk=ticket).first()
        if own is None:
            return "refused"
        if own.state == "running":
            return "admitted"
        if (
            _active_jobs(chat).exists()
            or sockets.filter(state="running").exists()
            or sockets.filter(pk__lt=ticket).exists()
            or identity[2] in list_active_task_sessions(identity[0], identity[1])
        ):
            return "wait"
        own.state = "running"
        own.save(update_fields=["state"])
        return "admitted"


def release_socket(identity, ticket):
    if not ticket:
        return 0
    with transaction.atomic():
        chat = lock_chat(identity)
        if chat is None:
            return 0
        count, _ = DirectSocketTurn.objects.filter(
            conversation=chat, pk=ticket
        ).delete()
        return count


def claim_chat_job(job_id):
    """Claim a still-live job; waiting socket users beat only unstarted wakes."""
    from swarm.core.chat_jobs import COMPLETION_WAKE_PARAM

    with transaction.atomic():
        row = ChatJob.objects.select_related("conversation").filter(pk=job_id).first()
        if row is None:
            return False
        identity = (f"u{row.owner_id}", row.conversation.agent_id, row.conversation_id)
        if COMPLETION_WAKE_PARAM in (row.params or {}):
            chat = lock_chat(identity)
            if chat is None:
                return False
            from swarm.core.session_policy import list_active_task_sessions

            if (
                _live_sockets(chat).exists()
                or _active_jobs(chat).exclude(pk=row.pk).exists()
                or identity[2] in list_active_task_sessions(identity[0], identity[1])
            ):
                cancel_queued_wakes(chat)
                return False
        qs = ChatJob.objects.filter(
            pk=job_id, status="queued", lease_expires_at__gte=timezone.now()
        )
        if COMPLETION_WAKE_PARAM in (row.params or {}):
            qs = qs.filter(cancel_requested=False)
        return bool(qs.update(status="running"))
