"""Authenticated, side-effect-free snapshot of one Chief's current work."""

from django.http import JsonResponse
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_GET

from swarm.auth import session_json_required
from swarm.core import chat_store, coordination
from swarm.core.chat_db import _resolve_thread_conversation
from swarm.core.delegation_registry import delegations


@session_json_required
@require_GET
@never_cache
def current_assignments(request):
    team = request.GET.get("team", "")
    chief = request.GET.get("chief", "")
    cid = request.GET.get("conversation_id", "")
    if not team or not chief or cid != f"team-{team}":
        return JsonResponse({"error": "Not found."}, status=404)
    chat = _resolve_thread_conversation(
        request.user, cid, strict=True, agent_id=cid, require_owner=True,
    )
    if not chat or chat.agent_id != cid or hasattr(chat, "room"):
        return JsonResponse({"error": "Not found."}, status=404)
    owner = {"agent_id": cid, "conversation_id": cid, "user_key": chat_store.user_key_for(request.user)}
    try:
        rows = coordination.snapshot(owner, team, chief, registry=delegations())
    except OSError:
        return JsonResponse({"error": "Assignments are temporarily unavailable."}, status=503)
    if rows is None:
        return JsonResponse({"error": "Not found."}, status=404)
    return JsonResponse({"assignments": rows})
