"""Durable ownership and status receipts for the native OpenRig queue."""

from __future__ import annotations

import hashlib
import json
import re
from uuid import UUID

from swarm.remotes.openrig_native import OpenRigError, connection_for, qitem_id


def receipt_history_id(connection, spec):
    return (
        "openrig-work-"
        + hashlib.sha256(
            json.dumps([connection.owner, spec.id, connection.rig]).encode()
        ).hexdigest()
    )


def list_saved_requests(connection, spec, user):
    """The last observed native facts for only this owner's connection.

    This read never touches OpenRig and cannot create or acknowledge work.
    """
    from swarm.models import ChatConversation

    chat = ChatConversation.objects.filter(
        pk=receipt_history_id(connection, spec)
    ).first()
    if chat is None:
        return {"requests": [], "older": False}
    if (
        chat.student_id != user.pk
        or chat.agent_id != "remote:" + spec.id
        or chat.trashed_at
        or chat.purged_at
    ):
        raise OpenRigError(
            "openrig_not_owner", "This OpenRig receipt history is unavailable."
        )
    messages = list(
        chat.chat_messages.filter(
            sender="status", extra__has_key="openrig_request_id"
        ).order_by("-timestamp", "-pk")[:101]
    )
    return {
        "requests": [
            {
                "request_id": message.extra.get("openrig_request_id"),
                "target": message.extra.get("destination"),
                "dispatch_started": message.extra.get("dispatch_started") is True,
                "receipt": message.extra.get("openrig_receipt"),
                "previous_answer": message.extra.get("openrig_previous_answer"),
                "checked_at": message.timestamp.isoformat(),
            }
            for message in messages[:100]
            if isinstance(message.extra.get("openrig_request_id"), str)
            and isinstance(message.extra.get("destination"), str)
        ],
        "older": len(messages) > 100,
    }


def admit_request(connection, spec, user, op, body):
    """Reuse existing owner-owned status history as the durable admission ledger.

    A status-only receipt is not a chat turn or a second native queue.
    Persist intent and request ID before network dispatch, in a transaction
    serialized on the exact owner's remote receipt conversation.
    """
    from django.db import transaction

    from swarm.models import ChatConversation

    try:
        request_id = str(UUID(body.get("request_id", "")))
    except (ValueError, TypeError, AttributeError) as exc:
        raise OpenRigError(
            "openrig_request_id", "An exact UUID request ID is required."
        ) from exc
    target = body.get("target")
    prompt = body.get("prompt")
    if (
        not isinstance(target, str)
        or len(target) > 255
        or not target.endswith("@" + connection.rig)
        or target == connection.sender
    ):
        raise OpenRigError("openrig_target", "Select the exact OpenRig seat address.")
    if op == "openrig-submit" and (
        not isinstance(prompt, str)
        or not prompt.strip()
        or len(prompt.encode("utf-8")) > 32000
    ):
        raise OpenRigError(
            "openrig_prompt", "Enter a request of up to 32,000 UTF-8 bytes."
        )
    intent = hashlib.sha256(json.dumps([target, prompt]).encode()).hexdigest()
    # Stable local ID avoids a new receipt conversation on Django key rotation.
    cid = receipt_history_id(connection, spec)
    agent_id = "remote:" + spec.id
    with transaction.atomic():
        if op == "openrig-submit":
            chat, _ = ChatConversation.objects.get_or_create(
                pk=cid, defaults={"student": user, "agent_id": agent_id}
            )
        else:
            chat = ChatConversation.objects.filter(pk=cid).first()
            if chat is None:
                raise OpenRigError(
                    "openrig_missing", "No owned OpenRig request was found."
                )
        chat = ChatConversation.objects.select_for_update().get(pk=chat.pk)
        if (
            chat.student_id != user.pk
            or chat.agent_id != agent_id
            or chat.trashed_at
            or chat.purged_at
        ):
            raise OpenRigError(
                "openrig_not_owner", "This OpenRig receipt history is unavailable."
            )
        prior = chat.chat_messages.filter(
            sender="status", extra__openrig_request_id=request_id
        ).first()
        if prior is not None:
            if prior.extra.get("destination") != target or (
                op == "openrig-submit" and prior.extra.get("intent") != intent
            ):
                raise OpenRigError(
                    "openrig_conflict", "Request ID already refers to different work."
                )
            ref = prior.extra.get("qitem_id", "")
            if not re.fullmatch(r"qitem-[0-9a-f]{48}", ref):
                raise OpenRigError(
                    "openrig_protocol",
                    "The saved OpenRig request identity is not valid.",
                )
            return (
                prior,
                ref,
                op == "openrig-submit"
                and prior.extra.get("dispatch_started") is not True,
            )
        if op != "openrig-submit":
            raise OpenRigError("openrig_missing", "No owned OpenRig request was found.")
        ref = qitem_id(connection, spec.id, request_id)
        marker = chat.chat_messages.create(
            sender="status",
            content="OpenRig request awaiting confirmation.",
            extra={
                "openrig_request_id": request_id,
                "qitem_id": ref,
                "destination": target,
                "intent": intent,
                "dispatch_started": False,
            },
        )
        return marker, ref, True


def claim_native_create(marker, user, spec, connection):
    """Single DB admission at the actual mutation boundary, never on replay."""
    from django.db import transaction

    from swarm.core import remotes
    from swarm.core.chat_store import user_key_for
    from swarm.middleware import is_shared_preview_user
    from swarm.models import ChatConversation, ChatMessage

    # Re-read the actual connection and owner at the final dispatch boundary.
    # The caller uses its captured connection, so a change must deny instead
    # of silently dispatching with old credentials or origin.
    with transaction.atomic():
        chat = ChatConversation.objects.select_for_update().get(
            pk=marker.conversation_id
        )
        if (
            chat.student_id != user.pk
            or chat.agent_id != "remote:" + spec.id
            or chat.trashed_at
            or chat.purged_at
        ):
            return False
        from django.contrib.auth import get_user_model

        current_user = get_user_model().objects.filter(pk=user.pk).first()
        if (
            not current_user
            or not current_user.is_active
            or not current_user.is_staff
            or is_shared_preview_user(current_user)
        ):
            return False
        try:
            current_config = remotes.load_raw_config()[0]
            current_spec = remotes.load_remote(spec.id, current_config)
            if (
                current_spec.kind != "openrig"
                or connection_for(
                    current_spec, current_config, user_key_for(current_user)
                )
                != connection
            ):
                return False
        except Exception:
            return False
        current = ChatMessage.objects.filter(pk=marker.pk, conversation=chat).first()
        if current is None or current.extra.get("dispatch_started") is True:
            return False
        current.extra["dispatch_started"] = True
        current.save(update_fields=["extra"])
        return True


def persist_receipt(marker, user, data):
    from django.db import transaction
    from django.utils import timezone
    from django.utils.dateparse import parse_datetime

    from swarm.models import ChatConversation, ChatMessage

    # Every returned receipt is grounded in the exact native item.
    # Never persist acknowledgement as assistant speech, and never
    # overwrite a more recent answer with an older pending read.
    with transaction.atomic():
        chat = ChatConversation.objects.select_for_update().get(
            pk=marker.conversation_id
        )
        if chat.student_id != user.pk or chat.trashed_at or chat.purged_at:
            raise OpenRigError(
                "openrig_not_owner",
                "This OpenRig receipt history is unavailable.",
            )
        saved = ChatMessage.objects.filter(pk=marker.pk, conversation=chat).first()
        if saved is None:
            raise OpenRigError(
                "openrig_unknown", "The OpenRig receipt history was changed."
            )
        previous = saved.extra.get("openrig_receipt", {})

        def updated(receipt):
            value = receipt.get("native_updated_at")
            try:
                parsed = parse_datetime(value) if isinstance(value, str) else None
                return (
                    parsed if parsed is not None and parsed.tzinfo is not None else None
                )
            except ValueError:
                return None

        old_at, new_at = updated(previous), updated(data)
        newer = new_at is not None and (old_at is None or new_at >= old_at)
        unknown_order = old_at is None and new_at is None
        if newer or (
            unknown_order and (not previous.get("answered") or data.get("answered"))
        ):
            if previous.get("answered") and not data.get("answered"):
                saved.extra["openrig_previous_answer"] = previous
            saved.extra["openrig_receipt"] = data
            saved.content = (
                "OpenRig request answered."
                if data["answered"]
                else "OpenRig request accepted (not an answer)."
            )
            saved.timestamp = timezone.now()
            saved.save(update_fields=["extra", "content", "timestamp"])
