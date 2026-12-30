"""REQ-85: GET ``/v1/agents/<id>/suggestions/`` — kickstart / continue chips.

Chrome only. Never writes chips into the transcript. Fail-soft empty list
when the toggle is off, the list is unusable, or the specialist fails.
"""

from __future__ import annotations

import logging

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView
from swarm.auth import api_permission_classes

from swarm.core.agent_settings import suggestions_count_for
from swarm.core.chat_store import normalize_agent_id
from swarm.core.suggestions import (
    clamp_suggestions_count,
    load_continue_messages,
    resolve_suggestions_agents,
    run_suggestions,
    run_suggestion_result,
    suggestions_enabled,
)
from swarm.core.user_preferences import preference_identity, stored_role_assignments
from swarm.views.agent_settings_api import SETTINGS_API_PERMISSIONS

logger = logging.getLogger(__name__)


def _configured_seat_catalog():
    """The installed seat catalog, or ``None`` when discovery cannot answer.

    The stored wiring names a *seat id*; without a catalog this view could only
    ever answer from the target's own roster, so a configured Suggestions seat
    elsewhere on the rig was unreachable and every REST/CLI/remote consumer got
    no chips. Delegates to the one shared reader so this view and the websocket
    emit cannot disagree about which seats exist; ``None`` is the pre-catalog
    behaviour, never an invented seat.
    """
    from swarm.core.suggestions import configured_seat_catalog

    return configured_seat_catalog()


class AgentSuggestionsAPIView(APIView):
    """GET /v1/agents/<agent_id>/suggestions/?mode=kickstart|continue[&count=3|4]"""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_agent_suggestions_get",
        summary="Quick-select suggestion chips for a consumer agent (REQ-85)",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, agent_id: str, *_args, **_kwargs):
        agent = normalize_agent_id(agent_id)
        user, principal, _ = preference_identity(request)
        wiring = stored_role_assignments(principal)
        if not suggestions_enabled(agent, wiring):
            return Response(
                {"object": "suggestions", "agent_id": agent, "suggestions": []},
                status=status.HTTP_200_OK,
            )
        raw_mode = str(request.query_params.get("mode") or "kickstart").strip().lower()
        mode = "continue" if raw_mode == "continue" else "kickstart"
        conversation_id = str(request.query_params.get("conversation_id") or "").strip()
        # ``count`` is a request inside the 3-4 contract, not a second bounds
        # owner: clamp_suggestions_count owns the same numbers the validator
        # enforces. A request that names no count asks for what this seat
        # stored, which is the same number the post-turn frame asks for; a
        # request that names one (or names nonsense) is clamped instead.
        raw_count = request.query_params.get("count")
        asked = (
            clamp_suggestions_count(raw_count)
            if str(raw_count or "").strip()
            else suggestions_count_for(agent)
        )
        messages = (
            load_continue_messages(user, agent, conversation_id)
            if mode == "continue"
            else []
        )
        if mode == "continue" and not messages:
            return Response({"object": "suggestions", "agent_id": agent, "suggestions": []})
        agents = resolve_suggestions_agents(
            agent,
            catalog=_configured_seat_catalog(),
            wiring=wiring,
        )
        try:
            params = dict(mode=mode, messages=messages, agents=agents, consumer_id=agent, count=asked)
            result = (
                run_suggestion_result(**params) if mode == "continue"
                else {"suggestions": run_suggestions(**params)}
            )
        except Exception:
            logger.debug("suggestions API omitted for %s", agent, exc_info=True)
            result = {"suggestions": []}
        return Response(
            {"object": "suggestions", "agent_id": agent, **result},
            status=status.HTTP_200_OK,
        )
