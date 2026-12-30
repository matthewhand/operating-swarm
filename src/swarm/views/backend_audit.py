"""Bounded, read-only projection of server-owned backend evidence."""
from __future__ import annotations

import re

from django.db.models import Q
from django.utils.dateparse import parse_datetime
from django.utils.timezone import now
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import CustomSessionAuthentication
from swarm.core.chat_cache_usage import CACHE_USAGE_KEY, cache_observation
from swarm.core.transcript_roles import cli_provenance
from swarm.middleware import is_shared_preview_user
from swarm.models import ChatConversation, ChatJob, ChatMessage

_HISTORY_LIMIT = 100
_ROUTE_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._:/#@-]{0,95}")
_SECRET_PREFIX = re.compile(r"(^|[/@:])(?:sk[-_]|rk_|pk_live_|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[A-Za-z0-9_-]+\.)")
_RECEIPT_ID = re.compile(r"[0-9a-f]{32}")
_JOB_STATUS = {"queued", "running", "completed", "failed", "cancelled", "interrupted"}
_HANDOFF_STATUS = {"awaiting_turn", "dispatching", "completed", "failed", "restored"}


def _label(value):
    """Expose compact route identifiers only, never URLs or credentials."""
    if (
        isinstance(value, str)
        and _ROUTE_ID.fullmatch(value)
        and "://" not in value
        and not _SECRET_PREFIX.search(value)
    ):
        return value
    return None


def _iso_timestamp(value):
    if not isinstance(value, str) or len(value) > 64:
        return None
    try:
        parsed = parse_datetime(value)
    except ValueError:
        return None
    return parsed.isoformat() if parsed is not None and parsed.utcoffset() is not None else None


def _assistant_row(row):
    evidence = row.extra if isinstance(row.extra, dict) else {}
    usage = cache_observation(evidence.get(CACHE_USAGE_KEY)) or {}
    if usage.get("conversation_id") != row.conversation_id:
        usage = {}
    provenance = cli_provenance(evidence.get("cli_provenance"))
    provider = _label(provenance.get("provider"))
    origin = provenance.get("origin")
    failed = evidence.get("dispatch_failed") is True or evidence.get("fatal_config_error") is True
    return {
        "id": f"turn:{row.pk}",
        "source": "assistant_turn",
        "seat": _label(row.conversation.agent_id),
        "at": None if evidence.get("rail_time_unknown") is True else row.timestamp.isoformat(),
        "status": "failed" if failed else "completed" if origin == "execution" or usage else "recorded",
        "actual_provider": provider if origin == "execution" and not failed else None,
        "recorded_provider": provider if origin != "execution" and not failed else None,
        "requested_model": _label(usage.get("requested_model")),
        "actual_model": _label(usage.get("reported_model")) if not failed else None,
        "recorded_model": _label(provenance.get("model") or (
            usage.get("model") if not usage.get("reported_model") else None
        )),
        "gateway": usage.get("gateway"),
    }


def _job_row(job):
    params = job.params if isinstance(job.params, dict) else {}
    status = job.status if job.status in _JOB_STATUS else "unknown"
    if status in ("queued", "running") and job.lease_expires_at < now():
        status = "lease_expired"
    return {
        "id": f"job:{job.pk}",
        "source": "durable_job",
        "seat": _label(job.model),
        "at": job.created_at.isoformat(),
        "outcome_at": job.updated_at.isoformat() if status in {"completed", "failed", "cancelled", "interrupted"} else None,
        "status": status,
        "requested_provider": _label(params.get("cli") or params.get("provider")),
        "requested_model": _label(params.get("model") or params.get("cli_model")),
    }


def _handoff_rows(chat):
    for event in chat.ui_events or []:
        if not isinstance(event, dict) or event.get("kind") != "provider_switch":
            continue
        receipt = event.get("provider_switch")
        if not isinstance(receipt, dict):
            continue
        receipt_id = receipt.get("id")
        if not isinstance(receipt_id, str) or not _RECEIPT_ID.fullmatch(receipt_id):
            continue
        target = _label(receipt.get("to_cli"))
        restored = receipt.get("strategy") == "restore_source"
        status = "restored" if restored else receipt.get("state")
        yield {
            "id": f"switch:{receipt_id}",
            "source": "provider_switch",
            "seat": _label(chat.agent_id),
            "at": _iso_timestamp(event.get("ts")),
            "status": status if isinstance(status, str) and status in _HANDOFF_STATUS else "unknown",
            "requested_provider": target,
            "requested_model": None if restored else _label(receipt.get("destination_model")),
            "actual_provider": target if status == "completed" and receipt.get("destination_native_session") else None,
            "outcome_at": _iso_timestamp(receipt.get("outcome_at")),
        }


class BackendAuditView(APIView):
    authentication_classes = [CustomSessionAuthentication]
    permission_classes = [IsAuthenticated]

    def get(self, request):
        owner = request.user
        if is_shared_preview_user(owner):
            raise PermissionDenied("Backend audit requires a signed-in account.")
        conversations = ChatConversation.objects.filter(student=owner, purged_at__isnull=True)
        turns = (
            ChatMessage.objects.filter(conversation__in=conversations, sender="assistant")
            .filter(
                Q(extra__has_key="cli_provenance") | Q(extra__has_key=CACHE_USAGE_KEY)
                | Q(extra__dispatch_failed=True) | Q(extra__fatal_config_error=True)
            )
            .select_related("conversation").only("pk", "timestamp", "extra", "conversation__agent_id")
            .order_by("-timestamp", "-pk")[:_HISTORY_LIMIT]
        )
        jobs = (
            ChatJob.objects.filter(owner=owner, conversation__purged_at__isnull=True)
            .only("pk", "model", "params", "status", "created_at", "updated_at", "lease_expires_at")
            .order_by("-created_at", "-pk")[:_HISTORY_LIMIT]
        )
        switch_conversations = (
            conversations.exclude(ui_events=[]).only("agent_id", "ui_events")
            .order_by("-updated_at", "pk")[:_HISTORY_LIMIT]
        )
        rows = [*map(_assistant_row, turns), *map(_job_row, jobs)]
        rows.extend(row for chat in switch_conversations for row in _handoff_rows(chat))
        rows.sort(key=lambda row: parse_datetime(row["at"]).timestamp() if row["at"] else float("-inf"), reverse=True)
        return Response({"rows": rows[:_HISTORY_LIMIT]}, headers={"Cache-Control": "private, no-store"})
