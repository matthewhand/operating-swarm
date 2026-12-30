"""Authenticated API for schedules bound to an owner's agent conversation."""

from rest_framework.exceptions import NotFound, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.core import routines
from swarm.core.profile_routines import list_schedules, repository_operator, save_schedule, schedule_capable
from swarm.core.schedule_engine import is_running


class ProfileRoutinesAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request, agent_id):
        operator = repository_operator(request.user)
        legacy = operator and bool(routines.list_routines(agent_id))
        status = {
            "scheduler_running": is_running(),
            "github_ready": operator and bool(routines.github_webhook_secret()),
            "saved_seat_routines": legacy,
        }
        if not schedule_capable(agent_id):
            return Response({"supported": False, **status})
        conversation = request.query_params.get("conversation_id")
        return Response({
            **status, "supported": True,
            "routines": list_schedules(request.user, agent_id, conversation) if conversation else [],
        })

    def post(self, request, agent_id):
        return Response(save_schedule(
            request.user, agent_id, self._conversation(request), request.data,
        ), status=201)

    @staticmethod
    def _conversation(request):
        conversation = request.query_params.get("conversation_id")
        if not conversation:
            raise ValidationError("Choose an agent conversation.")
        return conversation


class ProfileRoutineDetailAPIView(ProfileRoutinesAPIView):
    def get(self, request, agent_id, routine_id):
        raise NotFound()

    def post(self, request, agent_id, routine_id):
        raise NotFound()

    def patch(self, request, agent_id, routine_id):
        return Response(save_schedule(
            request.user, agent_id, self._conversation(request), request.data, routine_id,
        ))
