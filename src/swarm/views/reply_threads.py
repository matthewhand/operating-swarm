"""Read-only thread projection for the signed-in chat owner."""

from django.http import JsonResponse
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_GET

from swarm.auth import session_json_required
from swarm.core.reply_threads import thread_view


@session_json_required
@require_GET
@never_cache
def replies(request):
    try:
        result = thread_view(
            request.user, request.GET.get("conversation_id", ""), request.GET.get("agent_id", ""),
            request.GET.get("message_id", ""),
        )
    except PermissionError:
        return JsonResponse({"error": "Not found."}, status=404)
    return JsonResponse(result)
