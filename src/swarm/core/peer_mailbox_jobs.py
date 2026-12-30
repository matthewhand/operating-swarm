"""Durable owner-scoped delivery of an active mailbox request to an existing API seat.

A reply is a ChatJob result, not a new message the parent must send to the peer.
Each dispatch owns an independent task conversation, never an arbitrary open chat.
A repeated SDK tool call reuses the same receipt; a different intentional call is
a new task. No worker is created for an unknown or ineligible seat.
"""
from __future__ import annotations

import asyncio
import json
import logging
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from channels.db import database_sync_to_async
from django.db import transaction
from rest_framework.exceptions import APIException

from swarm.tool_executor import redact_sensitive_data

logger = logging.getLogger(__name__)
WAIT_SECONDS = 25


def _error(code: str, message: str) -> dict:
    return {"ok": False, "error": code, "message": message}


def _owner(ctx):
    from swarm.core.chat_jobs import owned_conversation
    from swarm.core.room_routing import conversation_has_room

    owner = ctx.owner
    if owner is None or not getattr(owner, "is_authenticated", False) or not owner.is_active:
        return None
    if not ctx.conversation_id:
        return None
    try:
        owned_conversation(owner, ctx.conversation_id, ctx.caller_id)
    except APIException:
        return None
    if conversation_has_room(ctx.conversation_id):
        return None
    return owner


def _receipt(job):
    result = {
        "ok": job.status not in ("failed", "cancelled", "interrupted"),
        "message_id": str(job.pk),
        "target_id": job.conversation.agent_id,
        "conversation_id": job.conversation_id,
        "status": job.status,
        "delivered": True,
        "queued": job.status == "queued",
    }
    if job.status == "completed":
        result["reply"] = str(redact_sensitive_data(job.output_text))
    elif job.status in ("queued", "running"):
        result["message"] = "Task accepted. Use wait_message or message_status with this message_id; do not resend."
    else:
        result["error"] = str(redact_sensitive_data(job.error or job.status))
    return result


def dispatch(ctx, target: str, content: str, tool_call_id: str = "") -> dict:
    from swarm.core.agent_mailbox import PeerMailboxError
    from swarm.core.chat_jobs import PEER_MESSAGE_PARAM, start_job
    from swarm.models import ChatConversation

    owner = _owner(ctx)
    if owner is None:
        return _error("owner_required", "Active peer tasks require an authenticated, owned single-agent conversation.")
    if target == ctx.caller_id:
        return _error("self_target", "Choose another existing API agent.")
    try:
        # Do not dispatch a peer outside the same graph/ACL used by list_agents.
        ctx._reject_send(target)
    except PeerMailboxError as exc:
        return exc.as_dict()

    # The SDK call id is opaque and stable for a repeated execution of one call.
    # Include the server-bound owner and source conversation, not model-supplied ids.
    request_id = uuid5(NAMESPACE_URL, json.dumps([
        "swarm-peer", owner.pk, ctx.caller_id, ctx.conversation_id,
        target, tool_call_id or str(uuid4()),
    ]))
    conversation_id = f"peer-{request_id.hex}"
    provenance = {"sender_agent_id": ctx.caller_id, "sender_conversation_id": ctx.conversation_id}
    stored = str(redact_sensitive_data(content))
    try:
        with transaction.atomic():
            chat, _ = ChatConversation.objects.get_or_create(
                pk=conversation_id, defaults={
                    "student": owner, "agent_id": target, "title": f"Task from {ctx.caller_id}"[:255],
                },
            )
            if (chat.student_id != owner.pk or chat.agent_id != target
                    or chat.trashed_at is not None or chat.purged_at is not None):
                return _error("target_unavailable", "The peer task conversation is unavailable.")
            job = start_job(owner, {
                "request_id": str(request_id), "conversation_id": conversation_id,
                "agent_id": target, "model": target, "input": stored, "params": {},
            }, peer_message=provenance)
            if (job.params or {}).get(PEER_MESSAGE_PARAM) != provenance:
                raise RuntimeError("Peer receipt provenance mismatch.")
        job.refresh_from_db()
        return _receipt(job)
    except APIException as exc:
        return _error("dispatch_refused", str(redact_sensitive_data(str(exc.detail))))
    except Exception:
        logger.exception("Peer dispatch failed: %s -> %s", ctx.caller_id, target)
        # A lost response after commit is not permission to send again. The
        # deterministic identifier recovers the same durable receipt, if present.
        from swarm.models import ChatJob
        job = ChatJob.objects.filter(owner=owner, request_id=request_id).select_related("conversation").first()
        if (job and job.conversation.student_id == owner.pk and job.conversation.agent_id == target
                and (job.params or {}).get(PEER_MESSAGE_PARAM) == provenance
                and job.messages and job.messages[-1].get("content")
                == f"Message from agent {ctx.caller_id}:\n{stored}"):
            return _receipt(job)
        return _error("dispatch_failed", "Task was not accepted. Review the peer configuration before retrying.")


def status(ctx, message_id: str) -> dict:
    from swarm.core.chat_jobs import PEER_MESSAGE_PARAM, expire_jobs
    from swarm.models import ChatJob

    owner = _owner(ctx)
    unavailable = _error("message_not_found", "No matching peer task receipt in this conversation.")
    if owner is None:
        return unavailable
    try:
        key = UUID(str(message_id))
    except (TypeError, ValueError):
        return unavailable
    jobs = ChatJob.objects.filter(pk=key, owner=owner, conversation__student=owner,
                                  conversation__trashed_at__isnull=True,
                                  conversation__purged_at__isnull=True)
    job = jobs.select_related("conversation").first()
    provenance = {"sender_agent_id": ctx.caller_id, "sender_conversation_id": ctx.conversation_id}
    if not job or (job.params or {}).get(PEER_MESSAGE_PARAM) != provenance:
        return unavailable
    expire_jobs(jobs)
    job.refresh_from_db()
    return _receipt(job)


async def wait(ctx, message_id: str) -> dict:
    read = database_sync_to_async(status)
    loop = asyncio.get_running_loop()
    end = loop.time() + WAIT_SECONDS
    while True:
        result = await read(ctx, message_id)
        if result.get("status") not in ("queued", "running") or loop.time() >= end:
            return result
        await asyncio.sleep(min(0.5, max(0.0, end - loop.time())))
