"""Authenticated owner-only metadata endpoints for dormant voice rooms (#2370).

Only authenticated named users may access rooms. The global open-mode / static
service-token fallback is deliberately *not* tenancy proof for this API.
"""

from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.core.chat_jobs import payload, start_job
from swarm.core.room_repository import (
    add_agent,
    create_room,
    member_payload,
    owned_room,
    owned_rooms,
    remove_agent,
    rename_room,
    room_payload,
)
from swarm.core.room_routing import room_message_payload
from swarm.middleware import is_shared_preview_user
from swarm.models import ChatMessage
from swarm.views.composer_receipts import draft_owner


class HasNamedRoomOwner(IsAuthenticated):
    """A preview auto-login is *authenticated* but not an owner identity.

    In dev/LAN mode AllowAnonymousPreviewMiddleware logs anonymous visitors in
    as the shared preview user. That account must never create or enumerate
    durable multi-agent rooms, regardless of global auth switches.
    """

    message = "A named user is required for rooms."

    def has_permission(self, request, view):
        return super().has_permission(request, view) and not is_shared_preview_user(
            request.user
        )


class RoomsView(APIView):
    permission_classes = [HasNamedRoomOwner]

    def get(self, request):
        rooms = owned_rooms(request.user).select_related("conversation").prefetch_related("participants").order_by("-created_at", "pk")[:100]
        return Response({"rooms": [room_payload(room) for room in rooms]})

    def post(self, request):
        room = create_room(request.user, request.data)
        return Response(room_payload(room), status=201)


class RoomDetailView(APIView):
    permission_classes = [HasNamedRoomOwner]

    def get(self, request, room_id):
        return Response({**room_payload(owned_room(request.user, room_id)),
                         "receipt_owner": draft_owner(request.user)})

    def patch(self, request, room_id):
        return Response(room_payload(rename_room(request.user, room_id, request.data)))


def room_member_candidates(user, room):
    """Public labels for catalog seats with a compatible room route.

    No blueprint instances are constructed here. Actual turn admission still
    checks the live route, approval requirements, and provider availability.
    """
    from swarm.core.agent_kind import resolve_chat_blueprint_id
    from swarm.core.agent_roles import is_webui_blueprint
    from swarm.core.kind_bases import ApiKindBase, CliKindBase
    from swarm.core.rail_seats import custom_library_to_blueprint_rows, metadata_rail
    from swarm.views.blueprint_library_views import get_user_blueprint_library
    from swarm.views.utils import get_available_blueprints_sync, validate_model_access

    catalog = get_available_blueprints_sync()
    candidates = {}
    for agent_id, info in catalog.items():
        meta = info.get("metadata") or {}
        if metadata_rail(meta) and not is_webui_blueprint(agent_id, meta):
            candidates[agent_id] = meta.get("name") or agent_id
    for row in custom_library_to_blueprint_rows(get_user_blueprint_library().get("custom") or []):
        candidates.setdefault(row["id"], row.get("name") or row["id"])
    joined = set(room.participants.filter(kind="agent", left_at__isnull=True).values_list("agent_id", flat=True))
    available = []
    for agent_id, name in candidates.items():
        if agent_id in joined or not validate_model_access(user, agent_id):
            continue
        recipe = catalog.get(resolve_chat_blueprint_id(agent_id), {}).get("class_type")
        if not isinstance(recipe, type) or not issubclass(recipe, (ApiKindBase, CliKindBase)):
            continue
        if getattr(recipe, "approval_required", False) is True:
            continue
        available.append({"id": agent_id, "name": str(name)})
    return sorted(available, key=lambda row: (row["name"].casefold(), row["id"]))


class RoomMembersView(APIView):
    permission_classes = [HasNamedRoomOwner]

    def get(self, request, room_id):
        room = owned_room(request.user, room_id)
        if request.query_params.get("candidates") == "1":
            return Response({"agents": room_member_candidates(request.user, room)})
        return Response({"members": [member_payload(m) for m in room.participants.order_by("joined_at", "pk")]})

    def post(self, request, room_id):
        member, created = add_agent(request.user, room_id, request.data)
        return Response(member_payload(member), status=201 if created else 200)


class RoomMemberDetailView(APIView):
    permission_classes = [HasNamedRoomOwner]

    def delete(self, request, room_id, member_id):
        member = remove_agent(request.user, room_id, member_id)
        return Response(member_payload(member))


class RoomTurnsView(APIView):
    """One room timeline; a POST routes a durable turn to a selected member.

    Only a background-capable single agent is supported. The same job receipt
    (GET /v1/chat/jobs/<uuid>/) tracks the turn; no second transcript or
    synchronous inferencing occurs on the request thread.
    """

    permission_classes = [HasNamedRoomOwner]

    def get(self, request, room_id):
        room = owned_room(request.user, room_id)
        try:
            requested = int(request.query_params.get("limit", "50"))
        except (ValueError, TypeError):
            raise ValidationError({"limit": "Must be an integer."}) from None
        if not 1 <= requested <= 100:
            raise ValidationError({"limit": "Must be between 1 and 100."})
        recent = list(ChatMessage.objects.filter(conversation_id=room.conversation_id)
                      .order_by("-timestamp", "-id")[:requested])
        return Response({"room_id": str(room.id), "conversation_id": room.conversation_id,
                         "messages": [room_message_payload(row) for row in reversed(recent)]})

    def post(self, request, room_id):
        room = owned_room(request.user, room_id)
        expected_owner = request.headers.get("X-Chat-Draft-Owner")
        if expected_owner is not None and expected_owner != draft_owner(request.user):
            raise PermissionDenied("The draft account changed.")
        data = request.data
        if not isinstance(data, dict):
            raise ValidationError("Expected an object.")
        allowed = {"agent_id", "request_id", "input", "params"}
        extra = set(data) - allowed
        if extra:
            raise ValidationError({"fields": "Unsupported fields."})
        agent_id = data.get("agent_id")
        if not isinstance(agent_id, str) or not agent_id.strip():
            raise ValidationError({"agent_id": "Selected room agent required."})
        # The room owns the immutable conversation id; the caller cannot spoof
        # another conversation, model, assistant role or speaker attribution.
        request_data = dict(data)
        request_data.update(conversation_id=room.conversation_id, model=agent_id)
        job = start_job(request.user, request_data, room_id=room.pk)
        return Response(payload(job), status=202)


class RoomFloorView(APIView):
    """POST /v1/rooms/<uuid:room_id>/floor/ — speaking floor arbitration (#2448)."""

    permission_classes = [HasNamedRoomOwner]

    def post(self, request, room_id):
        room = owned_room(request.user, room_id)
        from rest_framework import status
        from swarm.core.voice_rooms import FloorPriority, VoiceRoomError, get_or_create_voice_room

        data = request.data if isinstance(request.data, dict) else {}
        action = data.get("action")
        if not action:
            raise ValidationError({"action": "Required ('request', 'release', 'interrupt', 'mute')."})

        v_room = get_or_create_voice_room(
            str(room.id),
            conversation_id=room.conversation_id,
            title=room.title,
        )
        for p in room.participants.filter(left_at__isnull=True):
            if p.agent_id and p.agent_id not in v_room.participants:
                v_room.join(p.agent_id, kind="agent")

        try:
            if action == "request":
                participant_id = str(data.get("participant_id") or "").strip()
                if not participant_id:
                    raise ValidationError({"participant_id": "Required."})
                raw_priority = data.get("priority", "NORMAL")
                priority = getattr(FloorPriority, str(raw_priority).upper(), FloorPriority.NORMAL)
                reason = str(data.get("reason") or "speak")
                v_room.request_floor(participant_id, priority=priority, reason=reason)
            elif action == "release":
                participant_id = str(data.get("participant_id") or "").strip()
                v_room.release_floor(participant_id)
            elif action == "interrupt":
                actor_id = str(data.get("actor_id") or request.user.username)
                reason = str(data.get("reason") or "operator_interrupt")
                v_room.interrupt_speaker(actor_id=actor_id, reason=reason)
            elif action == "mute":
                participant_id = str(data.get("participant_id") or "").strip()
                muted = bool(data.get("muted", True))
                actor_id = str(data.get("actor_id") or request.user.username)
                v_room.mute_participant_audio(participant_id, muted=muted, actor_id=actor_id)
            else:
                raise ValidationError({"action": f"Unsupported action '{action}'."})
        except VoiceRoomError as exc:
            raise ValidationError({"error": str(exc)}) from exc

        return Response(v_room.snapshot())


class RoomHandoffsView(APIView):
    """POST /v1/rooms/<uuid:room_id>/handoffs/ — task responsibility handoff (#2448)."""

    permission_classes = [HasNamedRoomOwner]

    def post(self, request, room_id):
        room = owned_room(request.user, room_id)
        from rest_framework import status
        from swarm.core.voice_rooms import VoiceRoomError, get_or_create_voice_room

        data = request.data if isinstance(request.data, dict) else {}
        action = data.get("action")
        if not action:
            raise ValidationError({"action": "Required ('propose', 'accept', 'reject', 'claim_orphan')."})

        v_room = get_or_create_voice_room(
            str(room.id),
            conversation_id=room.conversation_id,
            title=room.title,
        )
        for p in room.participants.filter(left_at__isnull=True):
            if p.agent_id and p.agent_id not in v_room.participants:
                v_room.join(p.agent_id, kind="agent")

        try:
            if action == "propose":
                task_id = str(data.get("task_id") or "").strip()
                from_agent = str(data.get("from_agent_id") or "").strip()
                to_agent = str(data.get("to_agent_id") or "").strip()
                reason = str(data.get("reason") or "delegation")
                if not v_room.tasks.get(task_id):
                    v_room.start_task(task_id, title=task_id, owner_agent_id=from_agent)
                proposal = v_room.propose_handoff(
                    task_id=task_id,
                    from_agent_id=from_agent,
                    to_agent_id=to_agent,
                    reason=reason,
                )
                return Response(proposal.to_dict(), status=status.HTTP_201_CREATED)
            elif action == "accept":
                handoff_id = str(data.get("handoff_id") or "").strip()
                actor_id = str(data.get("actor_id") or "").strip()
                task = v_room.accept_handoff(handoff_id, actor_id=actor_id)
                return Response(task.to_dict())
            elif action == "reject":
                handoff_id = str(data.get("handoff_id") or "").strip()
                actor_id = str(data.get("actor_id") or "").strip()
                task = v_room.reject_handoff(handoff_id, actor_id=actor_id)
                return Response(task.to_dict())
            elif action == "claim_orphan":
                task_id = str(data.get("task_id") or "").strip()
                new_owner = str(data.get("new_owner_agent_id") or "").strip()
                actor_id = str(data.get("actor_id") or request.user.username)
                task = v_room.claim_orphaned_task(task_id, new_owner_agent_id=new_owner, actor_id=actor_id)
                return Response(task.to_dict())
            else:
                raise ValidationError({"action": f"Unsupported action '{action}'."})
        except VoiceRoomError as exc:
            raise ValidationError({"error": str(exc)}) from exc


class CapabilityFabricResolveView(APIView):
    """POST /v1/fabric/resolve/ — explainable AI worker capability routing (#2448)."""

    permission_classes = [HasNamedRoomOwner]

    def post(self, request):
        from swarm.core.capability_fabric import FabricCapability, get_default_fabric_router

        data = request.data if isinstance(request.data, dict) else {}
        cap_raw = str(data.get("capability") or "").strip().upper()
        if not cap_raw:
            raise ValidationError({"capability": "Required (LLM, SYSTEM1, STT, TTS, VISION, EMBEDDING, RERANKER)."})
        try:
            capability = FabricCapability(cap_raw)
        except ValueError:
            raise ValidationError({"capability": f"Unknown capability '{cap_raw}'."}) from None

        router = get_default_fabric_router()
        agent_id = data.get("agent_id")
        req_structured = bool(data.get("require_structured_output", False))
        verdict = router.resolve(
            capability,
            agent_id=agent_id,
            require_structured_output=req_structured,
        )
        return Response(verdict.to_dict())

