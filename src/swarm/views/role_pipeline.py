"""Owner-only, revision-checked assignment; updating a plan never runs inference."""
from uuid import UUID
from asgiref.sync import async_to_sync
from django.db import transaction
from rest_framework.exceptions import ValidationError, NotFound, PermissionDenied
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.models import ChatConversation, ConversationRolePlan, ConversationRoleStageReceipt
from swarm.core.chat_jobs import owned_conversation, durable_seat_kind
from swarm.core.room_routing import conversation_has_room
from swarm.core.role_pipeline import receipt_payload, expire_receipts, role_target_allowed, exact_stage_profile, RolePipelineError
from swarm.middleware import is_shared_preview_user
from swarm.core.agent_settings import canonical_seat_role_for

def require_api(user, agent, *, transform=False):
    # Resolve the current server-owned registry/instance at the route
    # boundary. A module may be imported while another route's resolver is
    # temporarily overridden (tests, plugin reload); never retain that
    # transient resolver as the owner of all future role requests.
    from swarm.views.utils import get_blueprint_instance, validate_model_access, get_available_blueprints_sync

    if not isinstance(agent, str) or len(agent) > 128 or not agent or agent not in get_available_blueprints_sync() or not validate_model_access(user, agent):
        raise ValidationError("Unknown API bot.")
    bp = async_to_sync(get_blueprint_instance)(agent,params={"agent":agent,"agent_id":agent})
    if durable_seat_kind(bp, seat_id=agent)[0] != "api":
        raise ValidationError("This bot cannot run an API transform.")
    metadata=getattr(bp,"metadata",None)
    if transform and getattr(bp,"approval_required",False):
        raise ValidationError("A role bot requiring interactive approval cannot be a plain-text transform.")
    if transform and canonical_seat_role_for(agent, metadata.get("role") if isinstance(metadata,dict) else None) in ("gate", "filter_in", "filter_out", "skeptic"):
        raise ValidationError("Safety gates cannot be reassigned as text transforms.")
    if transform:
        try:
            exact_stage_profile(bp)
        except RolePipelineError as exc:
            raise ValidationError(str(exc)) from exc

def parse_scope(user, data):
    if is_shared_preview_user(user):
        raise PermissionDenied("An owner session is required.")
    agent, cid = data.get("agent"), data.get("conversation")
    if not isinstance(agent,str) or not agent or not isinstance(cid,str) or not cid:
        raise ValidationError("Agent and conversation are required.")
    chat = owned_conversation(user,cid,agent)
    if conversation_has_room(cid):
        raise ValidationError("Channels do not support conversation transforms.")
    require_api(user,agent)
    return chat

def normalize_stages(user, raw, agent):
    if not isinstance(raw,list) or len(raw)>8:
        raise ValidationError("At most eight ordered transform stages.")
    result, ids, pairs = [], set(), set()
    for row in raw:
        if not isinstance(row,dict) or set(row)!={"id","agent_id","direction"}:
            raise ValidationError("Each stage requires its exact id, bot and direction.")
        try:
            sid=str(UUID(row["id"]))
        except (ValueError, TypeError, AttributeError):
            raise ValidationError("Stage identity must be a UUID.")
        target, direction=row["agent_id"],row["direction"]
        if not isinstance(target,str) or direction not in ("input","output") or target==agent:
            raise ValidationError("Invalid transform bot or direction.")
        if sid in ids or (direction,target) in pairs:
            raise ValidationError("Duplicate transform stage.")
        if not role_target_allowed(user,agent,target):
            raise ValidationError("This bot is hidden, archived, or outside the permitted section.")
        require_api(user,target, transform=True)
        ids.add(sid); pairs.add((direction,target))
        result.append(dict(id=sid,agent_id=target,direction=direction))
    for direction in ("input","output"):
        if sum(r["direction"]==direction for r in result)>4:
            raise ValidationError("At most four stages per direction.")
    return sorted(result,key=lambda r: r["direction"]!="input")

@transaction.atomic
def snapshot(chat, plan=None):
    if plan is None:
        plan=ConversationRolePlan.objects.select_for_update().filter(conversation=chat).first()
    if plan:
        expire_receipts(plan,[s["id"] for s in plan.stages])
        plan.refresh_from_db(fields=["event_seq"])
    stages=plan.stages if plan else []
    receipts=[]
    for stage in stages:
        rows=ConversationRoleStageReceipt.objects.filter(turn__conversation=chat,stage_id=stage["id"]).select_related("turn")
        current = list(rows.filter(status__in=("queued","running")).order_by("-updated_at")[:32])
        latest = rows.exclude(status__in=("queued","running")).order_by("-updated_at").first()
        receipts.extend(receipt_payload(r) for r in current + ([latest] if latest else []))
    return dict(agent=chat.agent_id, conversation=chat.pk,revision=plan.revision if plan else 0,
                stages=stages,receipts=receipts,cursor=plan.event_seq if plan else 0,supported=True)


def eligible_bot_ids(user,source):
    """Read the same available kind map without constructing every blueprint."""
    from swarm.views.utils import get_available_blueprints_sync
    from swarm.core.agent_kind import resolve_chat_blueprint_id
    from swarm.core.kind_bases import ApiKindBase
    from swarm.core.chat_jobs import cli_route_for_seat
    from swarm.core.agent_mailbox import hidden_ids_for_user
    from swarm.core.agent_lifecycle import catalog_archived_ids
    from swarm.core.section_talk import can_section_talk, parse_section_talk_state
    from swarm.core.user_preferences import stored_rail_sections
    catalog=get_available_blueprints_sync()
    hidden=hidden_ids_for_user(user,strict=True)
    archived=catalog_archived_ids()
    state=parse_section_talk_state(stored_rail_sections(f"user:{user.get_username()}"))
    ids=[]
    for target,row in catalog.items():
        if target==source or target in hidden or target in archived or not can_section_talk(source,target,state).allowed:
            continue
        recipe=catalog.get(resolve_chat_blueprint_id(target),{}).get("class_type")
        meta=row.get("metadata") or {}
        if not isinstance(recipe,type) or not issubclass(recipe,ApiKindBase) or getattr(recipe,"approval_required",False) or cli_route_for_seat(target,None):
            continue
        if canonical_seat_role_for(target,meta.get("role")) in ("gate","filter_in","filter_out","skeptic"):
            continue
        ids.append(target)
    return sorted(set(ids))

class ConversationRolePipelineView(APIView):
    permission_classes=[IsAuthenticated]
    def get(self, request):
        chat=parse_scope(request.user,request.query_params)
        return Response({**snapshot(chat),"eligible_bot_ids":eligible_bot_ids(request.user,chat.agent_id)})

    def patch(self, request):
        data=request.data
        if not isinstance(data,dict) or set(data)!={"agent","conversation","revision","stages"}:
            raise ValidationError("Exact scoped plan required.")
        chat=parse_scope(request.user,data)
        rev=data["revision"]
        if type(rev) is not int or rev<0:
            raise ValidationError("Invalid plan revision.")
        stages=normalize_stages(request.user,data["stages"],chat.agent_id)
        with transaction.atomic():
            chat=ChatConversation.objects.select_for_update(of=("self",)).filter(pk=chat.pk,student=request.user,
                       agent_id=chat.agent_id,trashed_at=None,purged_at=None).first()
            if chat is None or conversation_has_room(chat.pk):
                raise NotFound("Conversation not found.")
            plan=ConversationRolePlan.objects.select_for_update().filter(conversation=chat).first()
            old=plan.stages if plan else []
            current=plan.revision if plan else 0
            if stages==old:
                return Response({**snapshot(chat,plan),"eligible_bot_ids":eligible_bot_ids(request.user,chat.agent_id)})
            if rev!=current:
                return Response({"detail":"Plan changed; reload the latest plan.",**snapshot(chat,plan),
                                 "eligible_bot_ids":eligible_bot_ids(request.user,chat.agent_id)},status=409)
            identities={k:tuple(v) for k,v in (plan.identities if plan else {}).items()}
            identities.update({row["id"]:(row["agent_id"],row["direction"]) for row in old})
            for row in ConversationRoleStageReceipt.objects.filter(turn__conversation=chat,stage_id__in=[s["id"] for s in stages]).values("stage_id","agent_id","direction").distinct():
                identities[str(row["stage_id"])]=(row["agent_id"],row["direction"])
            for s in stages:
                if s["id"] in identities and identities[s["id"]]!=(s["agent_id"],s["direction"]):
                    raise ValidationError("Stage identity cannot be rebound.")
            if plan is None:
                plan=ConversationRolePlan(conversation=chat)
            identities.update({row["id"]:(row["agent_id"],row["direction"]) for row in stages})
            if len(identities)>4096:
                raise ValidationError("This conversation has reached its assignment history limit.")
            plan.revision=current+1
            plan.stages=stages
            plan.identities=identities
            plan.save()
            return Response({**snapshot(chat,plan),"eligible_bot_ids":eligible_bot_ids(request.user,chat.agent_id)})
