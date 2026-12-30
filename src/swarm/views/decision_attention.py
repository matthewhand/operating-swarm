"""Signed-in API question attention and dismissal."""

import json

from django.db import transaction
from django.http import JsonResponse
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods

from swarm.auth import session_json_required
from swarm.core.decision_attention import conversation_decisions, pending_agents, settle_locked
from swarm.models import ChatConversation


@session_json_required
@require_http_methods(["GET", "POST"])
@never_cache
def decision_attention(request):
    expected = f"user:{request.user.get_username()}"
    if request.method == "GET":
        if request.GET.get("principal") != expected:
            return JsonResponse({"error": "Account changed."}, status=409)
        if request.GET.get("conversation") and request.GET.get("agent"):
            return JsonResponse({"questions": conversation_decisions(
                request.user, request.GET["conversation"], request.GET["agent"],
            )})
        return JsonResponse({"agent_ids": pending_agents(request.user)})
    try:
        data = json.loads(request.body)
        if not isinstance(data, dict):
            raise ValueError
        if data.get("principal") != expected:
            return JsonResponse({"error": "Account changed."}, status=409)
        with transaction.atomic():
            chat = ChatConversation.objects.select_for_update().filter(
                pk=data.get("conversation"), student=request.user, agent_id=data.get("agent"),
                trashed_at__isnull=True, purged_at__isnull=True,
            ).first()
            if not chat or hasattr(chat, "room"):
                raise PermissionError
            settle_locked(chat, data.get("question"), "dismissed")
    except (ValueError, TypeError, PermissionError):
        return JsonResponse({"error": "Question unavailable."}, status=404)
    return JsonResponse({"state": "dismissed"})
