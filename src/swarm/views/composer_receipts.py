"""Owner-scoped lookup for committed socket composer turns."""
from importlib import import_module
from types import SimpleNamespace
from uuid import UUID

from django.conf import settings
from django.contrib.auth import get_user
from django.utils.crypto import salted_hmac
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.core.dispatch_usage import turn_receipt
from swarm.models import ChatJob, ChatMessage


SOCKET_COMPOSER_SEATS = frozenset(("api_agent", "chatbot", "support", "starter-support"))


def draft_owner(user):
    return salted_hmac("socket-composer-v1", str(user.pk), algorithm="sha256").hexdigest()


def socket_owner_is_current(scope, user):
    session = scope.get("session")
    if session is None or not session.session_key:
        return False
    # Channels caches session data at connect. Reload the saved session so
    # logout or a replaced server-side session invalidates protected sends.
    fresh = import_module(settings.SESSION_ENGINE).SessionStore(session_key=session.session_key)
    current = get_user(SimpleNamespace(session=fresh))
    return current.is_authenticated and current.pk == user.pk


def composer_link_id(user, conversation, submission):
    return turn_receipt(user, conversation, f"composer-v1:{submission}")[:32]


def committed_message(user, conversation, seat, submission):
    return ChatMessage.objects.filter(
        conversation_id=conversation,
        conversation__student=user,
        conversation__agent_id=seat,
        conversation__trashed_at__isnull=True,
        conversation__purged_at__isnull=True,
        sender="user",
        extra__reply_link__id=composer_link_id(user, conversation, submission),
    ).values_list("pk", flat=True).first()


class ComposerReceiptsView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        owner = draft_owner(request.user)
        expected = request.headers.get("X-Chat-Draft-Owner")
        if expected is not None and expected != owner:
            raise PermissionDenied("The account or installation changed.")
        committed = None
        if submission := request.query_params.get("submission"):
            conversation = request.query_params.get("conversation")
            seat = request.query_params.get("seat")
            transport = request.query_params.get("transport", "socket")
            try:
                if (str(UUID(submission)) != submission or not conversation
                        or transport not in ("socket", "job") or not seat or len(seat) > 255
                        or (transport == "socket" and seat not in SOCKET_COMPOSER_SEATS)):
                    raise ValueError
            except ValueError as exc:
                raise ValidationError("Invalid composer receipt scope.") from exc
            if transport == "job":
                # start_job stores the user turn and its job receipt in one
                # transaction. This lookup cannot enqueue or restart a job.
                job_id = ChatJob.objects.filter(
                    owner=request.user, conversation_id=conversation, request_id=submission, model=seat,
                    conversation__student=request.user, conversation__trashed_at__isnull=True,
                    conversation__purged_at__isnull=True,
                ).values_list("pk", flat=True).first()
                if job_id:
                    committed = {"submission": submission, "conversation": conversation, "seat": seat, "job_id": job_id}
            elif message_id := committed_message(request.user, conversation, seat, submission):
                committed = {"submission": submission, "conversation": conversation, "seat": seat, "message_id": message_id}
        return Response(
            {"owner": owner, "principal": f"user:{request.user.get_username()}", "committed": committed,
             "socket_seats": sorted(SOCKET_COMPOSER_SEATS), "socket_attachment_receipts": True},
            headers={"Cache-Control": "no-store"},
        )
