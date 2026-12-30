"""Durable receipts and canonical results; interrupted tool work is never replayed."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import threading
from dataclasses import replace
from datetime import timedelta
from uuid import UUID

from asgiref.sync import async_to_sync
from channels.db import database_sync_to_async
from django.db import close_old_connections, transaction
from django.utils import timezone
from rest_framework.exceptions import APIException, NotFound, ValidationError

from swarm.core.chat_repository import ChatRepository
from swarm.core.cli_session_error import DISPATCH_FAILED_KEY
from swarm.core.job_lifecycle import PHASES_PARAM, job_phases, record_worker_start
from swarm.core.native_task import (
    NATIVE_TASK_PARAM,
    NativeTaskRefused,
    NativeTaskTarget,
)
from swarm.core.session_policy import register_active_session, release_active_session
from swarm.models import ChatConversation, ChatJob

logger = logging.getLogger(__name__)

ACTIVE = ("queued", "running")
LEASE_SECONDS = 60
EXECUTION_SECONDS = 600

#: The blueprint recipe a CLI seat's turn runs through
#: (``agent_kind.resolve_chat_blueprint_id``). Named here because the durable
#: kind question below asks that resolver, not a string it invented.
CLI_TURN_RECIPE = "cli_agent"

#: The two kinds a durable background job can run as. There is no third: a
#: remote harness owns its own execution and a team roster fans out across
#: members, so neither is a server-owned single turn to run in a worker thread.
DURABLE_KINDS = ("api", "cli")

#: Server-owned key inside ``ChatJob.params`` recording the kind the accept
#: decision resolved. It is stored rather than recomputed on read because the
#: receipt has to report what the worker actually ran, and a recipe id alone
#: cannot tell a catalog CLI seat from an API seat that happens to name one.
#: ``run_job`` pops it before the params reach a blueprint, so no harness ever
#: sees a key it did not send.
DURABLE_KIND_PARAM = "durable_kind"
# Server-stamped only, never accepted from caller params.
DURABLE_ROOM_PARAM = "room_route_id"
DURABLE_ROOM_AGENT_PARAM = "room_route_agent"
SCHEDULED_EVENT_PARAM = '_swarm_scheduled_event'
PEER_MESSAGE_PARAM = '_swarm_peer_message'
COMPLETION_WAKE_PARAM = '_swarm_completion_wake'

JOB_REPLY = "_swarm_reply"
ROOM_INTERNAL_PARAMS = frozenset((JOB_REPLY, DURABLE_KIND_PARAM, DURABLE_ROOM_PARAM, DURABLE_ROOM_AGENT_PARAM, NATIVE_TASK_PARAM, PHASES_PARAM, SCHEDULED_EVENT_PARAM, PEER_MESSAGE_PARAM, COMPLETION_WAKE_PARAM))


def cli_route_for_seat(seat_id: str, params: dict | None = None) -> bool:
    """Does a turn for this seat land on a host CLI, whatever recipe runs it?

    **One owner** for that question, consulted by the accept decision, by the
    worker's execution path and by the receipt. The three answering it
    separately is how a durable job could be accepted as a CLI turn and then
    reported as an API one.

    Two independent signals, because they catch different cases:

    1. the recipe the *same* resolver the live send path uses
       (``agent_kind.resolve_chat_blueprint_id``) — this is what catches a named
       CLI seat behind the router, including a designer-created seat whose
       ``cli_agent`` recipe is chosen for it;
    2. an explicit ``cli`` target in the request params — this is what catches
       an API-kind recipe asked to delegate to a host CLI (``cli_fusion``).

    A direct :class:`~swarm.core.kind_bases.CliKindBase` instance is the third
    signal and is applied by the caller, which holds the instance; this function
    is the part that needs no instance, because the receipt has only a row.
    """
    raw = str(seat_id or "").strip()
    if raw:
        try:
            from swarm.core.agent_kind import (
                classify_agent_kind,
                resolve_chat_blueprint_id,
            )

            if resolve_chat_blueprint_id(raw) == CLI_TURN_RECIPE:
                return True
            if classify_agent_kind(raw) == "cli":
                return True
        except Exception:  # pragma: no cover - resolver unreadable → fall through
            pass
    return bool(str((params or {}).get("cli") or "").strip())


def durable_seat_kind(bp, *, seat_id: str = "", params: dict | None = None):
    """The kind a durable job for this seat runs as, or ``(None, reason)``.

    ``"cli"`` and ``"api"`` both run a server-owned turn; everything else is
    refused with a sentence that names what to do instead. Refusing is the
    honest answer for a kind whose work this worker cannot own: a remote
    harness keeps its own execution, and a roster is several turns.
    """
    from swarm.core.kind_bases import (
        ApiKindBase,
        CliKindBase,
        RemoteKindBase,
        TeamKindBase,
    )

    if bp is None:
        return None, "This seat could not be resolved for background work; use an interactive turn."
    if isinstance(bp, CliKindBase):
        return "cli", ""
    if isinstance(bp, TeamKindBase):
        return None, (
            "A team roster fans a turn out across its members, so there is no single "
            "background turn to own. Start background work from a member seat's own chat."
        )
    if isinstance(bp, RemoteKindBase):
        return None, (
            "A remote harness owns its own execution; background work needs a local "
            "API or CLI seat."
        )
    if not isinstance(bp, ApiKindBase):
        return None, "Background chat cannot run this seat kind; use an interactive turn."
    if cli_route_for_seat(seat_id, params):
        # A named CLI seat whose recipe is an API base still executes on the host
        # CLI, so its cancellation and its side effects are the CLI ones.
        return "cli", ""
    return "api", ""


def durable_cli_route_refusal(bp, params: dict | None = None) -> str:
    """Refuse known disabled routes before creating a durable receipt.

    Resolve the same server-owned seat params the blueprint receives, not
    merely the browser's model label. Recheck before worker dispatch because
    settings can change between admission and execution.
    """
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.blueprints.common import cli_fusion_support as support
    from swarm.core.local_native_gateway import ERROR as LOCAL_GATEWAY_ERROR, inherited_transport_refused
    from swarm.core.grok_route_policy import MESSAGE, known_grok_route

    effective = {**(params or {}), **(getattr(bp, "_params", None) or {})}
    if known_grok_route(effective.get("cli"), effective.get("cli_model"),
                        effective.get("model"), effective.get("provider")):
        return MESSAGE
    if isinstance(bp, ChatbotBlueprint):
        return "This API seat does not execute a CLI route."
    if not isinstance(bp, CliAgentBlueprint):
        return ""
    config = getattr(bp, "_config", None) or {}
    registry = support.apply_overrides(support.build_registry(config), effective, config=config)
    default = (config.get("cli_fusion") or {}).get("default_cli")
    requested = effective.get("cli") or default
    if requested and support.is_grok_target(str(requested), registry, config):
        return MESSAGE
    chain = support.resolve_failover_chain(config, effective, registry)
    if not chain and not requested:
        desired = effective.get("profile") or (config.get("cli_fusion") or {}).get("profile") or bp.metadata.get("inference_profile")
        if desired:
            name, model = support.resolve_profile_candidate(desired, config, registry)
            if name and (not model or support.profile_model_pin(name, model, registry, config)):
                if support.is_grok_target(name, registry, config) or known_grok_route(model):
                    return MESSAGE
                chain = [name]
    if not chain:
        return support.UNCONFIGURED_CLI_AGENTS_MESSAGE
    if any(support.is_grok_target(name, registry, config) for name in chain):
        return MESSAGE
    if "pi" in chain and inherited_transport_refused(registry.get("pi"), config, effective):
        return LOCAL_GATEWAY_ERROR
    selected = registry.get(chain[0])
    spec = effective["consensus"] if "consensus" in effective else selected.config.consensus
    panel = support.resolve_consensus_spec(spec, selected.name, registry, config=config,
                                           explicit="consensus" in effective)
    if panel is not None:
        names, judge = panel
        if any(support.is_grok_target(name, registry, config) for name in [*names, *([judge] if judge else [])]):
            return MESSAGE
        if not names:
            return "Consensus routing is unavailable. Explicitly choose its participants and judge."
    return ""


def durable_api_route_refusal(bp) -> str:
    """Refuse a known retired *effective* API profile before admission/dispatch.

    A separate disabled profile in a configuration is not evidence that this
    particular seat uses it. Do not enumerate models or invoke an LLM here.
    """
    from swarm.core.grok_route_policy import (
        GrokRouteRequiresExplicitSelection, MESSAGE, known_grok_route,
    )
    from swarm.core.llm_task_routing import is_grok_profile
    from swarm.core.config_loader import get_resolved_llm_profile

    config = getattr(bp, "_config", None)
    if not isinstance(config, dict):
        return ""
    requested = getattr(bp, "_llm_profile_name", None)
    if isinstance(requested, str) and is_grok_profile(requested, config):
        return MESSAGE
    try:
        profile = bp.llm_profile_name
        if not isinstance(profile, str):
            return ""
        if is_grok_profile(profile, config):
            return MESSAGE
        resolved = get_resolved_llm_profile(config, profile, allow_missing=True)
        if isinstance(resolved, dict):
            if known_grok_route(resolved.get("provider"), resolved.get("model"), resolved.get("base_url")):
                return MESSAGE
        elif profile == "default":
            # Legacy env-compatible default uses the same non-inference
            # kwargs resolver and its known-route guard as the actual client.
            from swarm.utils.env_utils import openai_client_kwargs

            openai_client_kwargs()
    except GrokRouteRequiresExplicitSelection:
        return MESSAGE
    except (AttributeError, TypeError, ValueError):
        # Other configuration errors are not proof of a Grok route; retain
        # the normal route-specific diagnostics rather than mislabel the seat.
        return ""
    return ""


def stored_durable_kind(job) -> str:
    """The kind a stored receipt ran as: the recorded one, else the derived one.

    The recorded value is what the accept decision resolved, so a receipt cannot
    disagree with the work that ran. A job stored before this field existed
    (or one written by an idempotent retry that reused the row) falls back to
    the same derivation :func:`durable_seat_kind` uses.
    """
    recorded = str((job.params or {}).get(DURABLE_KIND_PARAM) or "").strip().lower()
    if recorded in DURABLE_KINDS:
        return recorded
    return "cli" if cli_route_for_seat(job.model, job.params) else "api"


def _job_turn_owner(job):
    """The ``(user_key, agent_id, conversation_id)`` a running job claims, or ``None``.

    ``None`` means the job claims nothing, which is the answer for a job whose
    conversation, owner or seat cannot be resolved: a liveness row nobody can
    read back is a row nobody can clear.

    The ``user_key`` rule is deliberately **not** restated here.
    ``consumers._task_session_owner`` already owns "the key a running turn's claim
    is filed under, or nothing", and a second copy of that rule is how the two
    readers and the two turn paths start disagreeing. It is imported lazily
    because this is a core module and that owner lives in the ASGI consumer
    layer -- the same reason ``run_job`` already imports
    ``swarm.views.responses_views`` and ``swarm.views.utils`` inside itself.
    """
    from swarm.consumers import _task_session_owner

    conversation = getattr(job, "conversation", None)
    if conversation is None:
        return None
    agent = str((getattr(job, "params", None) or {}).get(DURABLE_ROOM_AGENT_PARAM)
                or getattr(conversation, "agent_id", "") or "").strip()
    thread = str(getattr(conversation, "conversation_id", "") or "").strip()
    if not agent or not thread:
        return None
    user_key = _task_session_owner(getattr(job, "owner", None))
    if not user_key:
        return None
    return (user_key, agent, thread)


def _cli_job_identity(chat, user_key: str, *, selected_agent: str = "") -> dict:
    """The routing identity a durable CLI turn runs under.

    Every key comes from the **owned conversation** and the **job's owner**,
    never from the caller's ``params``: a durable request may carry
    ``agent``/``conversation_id`` of its own, and letting those through would
    aim one user's background job at another seat's or another thread's native
    CLI session. The interactive turn builds the same three keys in
    ``chat.stubs_mixin.respond_with_blueprint``, so a native session minted
    here is resumable by the next live turn in the same conversation, and a
    cancellation can be scoped to exactly this conversation's child process.
    """
    from swarm.core.chat_store import normalize_agent_id

    # In a multi-member room, the selected member -- not the anchor -- owns
    # this CLI run, its restart identity and scoped cancellation. The selected
    # seat is stamped only by the authenticated server-side room route.
    seat = normalize_agent_id(selected_agent or getattr(chat, "agent_id", "") or "")
    thread = str(getattr(chat, "conversation_id", "") or "")
    return {
        "agent": seat,
        "agent_id": seat,
        "conversation_id": thread,
        "user_key": str(user_key or ""),
    }


def _cli_job_run_owner(job):
    """The ``cli_run_registry`` owner triple for this job's CLI child, or ``None``.

    Same normalisation the identity stamp applies, so the process the worker
    spawned and the process a cancel targets are named identically. ``None``
    means this job owns no killable process — a job whose owner or conversation
    cannot be resolved claims nothing, exactly as :func:`_job_turn_owner` says.
    """
    live = _job_turn_owner(job)
    if live is None:
        return None
    user_key, agent, thread = live
    from swarm.core.chat_store import normalize_agent_id

    return (user_key, normalize_agent_id(agent), thread)


def request_owned_cli_termination(job) -> str:
    """Stop the CLI process this job owns — and only that one.

    Delegates to ``cli_run_registry.terminate_cli_runs``, the existing owner the
    rail's Terminate already uses. That owner only ever signals a pid/pgid this
    process registered for this ``(user_key, seat, conversation)``, so a stop
    requested against one background job cannot reach another seat's live CLI,
    another conversation's, or a process the service did not start.

    ``not_running`` is a real answer, not a failure: nothing was registered for
    this job, so there was nothing of ours to signal. It does **not** mean the
    job stopped — only the receipt's ``status`` says that.
    """
    owner = _cli_job_run_owner(job)
    if owner is None:
        return "not_running"
    from swarm.core.cli_run_registry import terminate_cli_runs

    user_key, seat, thread = owner
    if (job.params or {}).get(NATIVE_TASK_PARAM) is not None:
        if job.params.get("cli") == "omp":
            from swarm.core.native_task import stop_omp_job

            return stop_omp_job(str(job.pk))
        return terminate_cli_runs(user_key, seat, conversation_id=thread, job_id=str(job.pk))
    return terminate_cli_runs(user_key, seat, conversation_id=thread)


class QuotaExceeded(APIException):
    status_code = 429
    default_detail = "Quota limit reached."
    default_code = "quota_exceeded"


class Conflict(APIException):
    status_code = 409
    default_detail = "A different job is already running for this conversation."


class _CliTurnAnsweredNothing(Exception):
    """A CLI turn finished without answering; its sentence is the error.

    Raised inside the worker so the existing failure path records the receipt.
    The rendered text travels as the error because it is what the operator needs
    to read — "exited 3", "no cli agents configured" — and it is deliberately
    **not** stored as the answer.
    """


def owned_conversation(user, conversation_id, agent_id=None):
    query = ChatConversation.objects.filter(
        student=user, conversation_id=conversation_id, trashed_at=None, purged_at=None,
    )
    if agent_id is not None:
        query = query.filter(agent_id=agent_id)
    chat = query.first()
    if chat is None:
        raise NotFound("Conversation not found.")
    return chat


def expire_jobs(query):
    # A lease is liveness evidence, never permission to retry a tool invocation.
    expired = query.filter(status__in=ACTIVE, lease_expires_at__lt=timezone.now())
    # An unclaimed model-only completion wake is a durable queue receipt,
    # not execution evidence. The scheduler can recover it after restart;
    # never let a status poll turn that known-unstarted work into uncertainty.
    expired = expired.exclude(status="queued",cancel_requested=False,
                              params__has_key=COMPLETION_WAKE_PARAM)
    if not expired.exists():
        return
    expired.update(
        status="interrupted", error="Worker stopped responding. This job was not replayed.",
        updated_at=timezone.now(),
    )


def _job_scheduled_event(job):
    # Previous versions let callers supply arbitrary params. Only the trusted
    # scheduler can produce a final routine input on a durable job.
    messages = job.messages or []
    if messages and messages[-1].get("role") == "routine":
        return (job.params or {}).get(SCHEDULED_EVENT_PARAM)
    return None


def payload(job):
    # A room job's conversation row keeps the anchor seat. The receipt has to
    # name the member the operator selected, which is the only agent this job
    # is allowed to run as.
    agent_id = job.conversation.agent_id
    selected = str((job.params or {}).get(DURABLE_ROOM_AGENT_PARAM) or "").strip()
    if selected:
        agent_id = selected
    return {
        "id": str(job.id), "request_id": str(job.request_id),
        "conversation_id": job.conversation_id, "agent_id": agent_id,
        "status": job.status, "cancel_requested": job.cancel_requested,
        "accepted_at": job.created_at.isoformat(),
        **({"event": event} if (event := _job_scheduled_event(job)) else {}),
        **({"trigger":"background_tool_completion"} if (job.params or {}).get(COMPLETION_WAKE_PARAM) else {}),
        **job_phases(job.messages),
        **({"finished_at": job.updated_at.isoformat()} if job.status not in ACTIVE else {}),
        "output_text": job.output_text, "error": job.error,
        # Reported by the server, never derived by a client: the kind this job
        # actually ran as. `api` and `cli` are the only two durable kinds, and
        # a CLI turn can change things outside the chat — which is why an
        # operator reading a receipt needs the kind, not a generic "done".
        "kind": stored_durable_kind(job),
        **({"native_provider": job.params["cli"]} if (job.params or {}).get(NATIVE_TASK_PARAM) else {}),
    }


def _prompt_content(row, selected_agent: str) -> str:
    """One canonical row copied into a durable job prompt.

    The stored ``ChatMessage`` stays unlabeled. A shared room transcript
    would otherwise hand the next member another seat's assistant text as
    its own previous answer, and a user turn aimed elsewhere as a turn
    aimed at this seat. Legacy single-seat jobs pass an empty selection
    and keep the stored text.
    """
    content = row.content
    if not selected_agent:
        return content
    if row.sender == "assistant":
        speaker = str(getattr(row, "speaker_agent_id", "") or "").strip()
        if speaker and speaker != selected_agent:
            return f"[{speaker}] {content}"
    elif row.sender == "user":
        extra = row.extra if isinstance(getattr(row, "extra", None), dict) else {}
        target = str(extra.get("room_target_agent_id") or "").strip()
        if target and target != selected_agent:
            return f"[to {target}] {content}"
    return content


def _native_sequence(chat):
    """Append after both browser messages and UI events while holding the chat lock."""
    from swarm.core.transcript_roles import next_seq

    stamps = chat.chat_messages.values_list("extra__seq", flat=True)
    events = chat.ui_events or []
    # Legacy display rows use the index within each list when seq is absent.
    explicit = next_seq(({"seq": stamp} for stamp in stamps), events)
    return max(explicit, len(stamps), len(events))


def start_job(user, data, *, room_id=None, native_target: NativeTaskTarget | None = None,
              scheduled_event: dict | None = None, peer_message: dict | None = None,
              create_from_draft: bool = False, require_api: bool = False):
    from swarm.views.utils import get_blueprint_instance, validate_model_access

    if not isinstance(data, dict):
        raise ValidationError("Request must be an object.")
    try:
        request_id = UUID(str(data.get("request_id", "")))
    except ValueError as exc:
        raise ValidationError("request_id must be a UUID.") from exc
    for key in ("conversation_id", "agent_id", "model", "input"):
        if not isinstance(data.get(key), str) or not data[key].strip():
            raise ValidationError(f"{key} must be a non-empty string.")
    if len(data["input"]) > 128000:
        raise ValidationError("Input is too long.")
    params = data.get("params", {})
    if not isinstance(params, dict):
        raise ValidationError("params must be an object.")
    if create_from_draft:
        from swarm.core.reply_threads import supports_focused_params

        cid = data["conversation_id"]
        try:
            address = UUID(cid)
            browser_id = address.version == 4 and str(address) == cid
        except ValueError:
            browser_id = re.fullmatch(r"[a-z0-9]{6,12}-[a-z0-9]{1,16}", cid) is not None
        if (not browser_id or data["agent_id"] != data["model"]
                or room_id is not None or native_target is not None
                or scheduled_event is not None or peer_message is not None
                or "reply_to" in params or not supports_focused_params(params)):
            raise ValidationError("A fresh draft requires an unbound API conversation.")
    if ROOM_INTERNAL_PARAMS.intersection(params):
        raise ValidationError("Reserved execution fields are not accepted.")
    if "peer_message" in data:
        raise ValidationError("Peer provenance can only be set by the mailbox.")
    if peer_message is not None and (room_id is not None or native_target is not None
                                     or scheduled_event is not None or params
                                     or data["model"] != data["agent_id"]):
        raise ValidationError("Peer messages require a single local API seat.")
    if "scheduled_event" in data:
        raise ValidationError("Schedule provenance can only be set by the scheduler.")
    if scheduled_event is not None and (room_id is not None or native_target is not None
                                        or data["model"] != data["agent_id"] or params):
        raise ValidationError("A scheduled event must target its own API conversation.")
    # Existing /v1/chat/jobs/ must not silently route a room via its anchor.
    # Only the authenticated room URL passes room_id as a trusted kwarg.
    if room_id is None:
        from swarm.core.room_routing import conversation_has_room
        if conversation_has_room(data["conversation_id"]):
            raise NotFound("Conversation not found.")
    else:
        from swarm.core.room_routing import require_room_route
        if data["agent_id"] != data["model"]:
            raise ValidationError("A room route must target the selected member seat.")
        require_room_route(user, room_id, data["conversation_id"], data["agent_id"])
    native_binding = None if native_target is None else {
        "session_id": native_target.session_id, "workspace": native_target.workspace,
    }
    fingerprint = hashlib.sha256(json.dumps(
        {**{key: data.get(key, {}) for key in ("conversation_id", "agent_id", "model", "input", "params")},
         **({"room_id": str(room_id)} if room_id is not None else {}),
         **({SCHEDULED_EVENT_PARAM: scheduled_event} if scheduled_event else {}),
         **({PEER_MESSAGE_PARAM: peer_message} if peer_message else {}),
         **({NATIVE_TASK_PARAM: native_binding} if native_binding is not None else {})},
        sort_keys=True, separators=(",", ":"),
    ).encode()).hexdigest()
    existing = ChatJob.objects.filter(owner=user, request_id=request_id).first()
    if existing:
        owned_conversation(user, existing.conversation_id)
        if existing.fingerprint != fingerprint:
            raise Conflict("request_id was already used for a different request.")
        expire_jobs(ChatJob.objects.filter(pk=existing.pk))
        existing.refresh_from_db()
        return existing
    if room_id is None and (
        not create_from_draft or ChatConversation.objects.filter(pk=data["conversation_id"]).exists()
    ):
        owned_conversation(user, data["conversation_id"], data["agent_id"])
    if not validate_model_access(user, data["model"]):
        raise NotFound("Model not found.")
    params = dict(params)
    requested = "reply_to" in params
    target = params.pop("reply_to", None)
    if requested and (room_id is not None or native_target is not None):
        raise ValidationError("Reply threads require an owned conversation.")
    if requested:
        from swarm.core.reply_threads import supports_focused_params

        if (scheduled_event or data["agent_id"] != data["model"]
                or data["model"] not in ("api_agent", "chatbot") or not supports_focused_params(params)):
            raise ValidationError("This route does not support focused replies.")
    from swarm.core.custom_api_model import CustomApiModelError, bind_custom_api_model

    if "custom_model_id" in params and (room_id is not None or data["agent_id"] != data["model"]):
        raise ValidationError("Choose the exact owned API seat to use a custom model.")
    bp = async_to_sync(get_blueprint_instance)(data["model"], params={
        key: value for key, value in params.items() if key != "custom_model_id"
    })
    try:
        bind_custom_api_model(bp, data["agent_id"], data["model"], params, user)
    except CustomApiModelError as exc:
        raise ValidationError(str(exc)) from exc
    kind, refusal = durable_seat_kind(bp, seat_id=data["model"], params=params)
    if kind is None:
        raise ValidationError(refusal)
    if kind == "cli" and (route_refusal := durable_cli_route_refusal(bp, params)):
        raise ValidationError(route_refusal)
    if kind == "api" and (route_refusal := durable_api_route_refusal(bp)):
        raise ValidationError(route_refusal)
    if require_api and kind != "api":
        raise ValidationError("This action requires a local API agent.")
    if create_from_draft and kind != "api":
        raise ValidationError("A fresh draft requires an API seat.")
    if peer_message is not None and kind != "api":
        raise ValidationError("Peer messages require a single local API seat.")
    if requested:
        from swarm.core.reply_threads import supports_focused_blueprint

        if kind != "api" or not supports_focused_blueprint(bp):
            raise ValidationError("This route does not support focused replies.")
    if scheduled_event and (kind != "api" or not getattr(type(bp), "scheduled_job_hook", False)):
        raise ValidationError("This seat cannot execute scheduled events.")
    if getattr(bp, "approval_required", False):
        raise ValidationError("This seat requires interactive approval; use an interactive turn.")
    from swarm.core import usage_guardrails as _ug

    _pf_provider = str(params.get("cli") or params.get("provider") or data["model"]).strip()
    _pf_decision = _ug.evaluate_preflight(
        provider_id=_pf_provider,
        kind=kind,
        operation="background_job",
        session_id=str(data["conversation_id"]),
    )
    if not _pf_decision.allowed:
        raise QuotaExceeded(_pf_decision.reason)

    with transaction.atomic():
        # Room first, then conversation, matching membership removal lock order.
        if room_id is not None:
            from swarm.core.room_routing import require_room_route
            require_room_route(user, room_id, data["conversation_id"], data["agent_id"], lock=True)
        chat = ChatConversation.objects.select_for_update().filter(
            pk=data["conversation_id"], student=user, trashed_at__isnull=True,
            purged_at__isnull=True,
        ).first()
        if chat is None and create_from_draft:
            chat, _created = ChatConversation.objects.select_for_update().get_or_create(
                pk=data["conversation_id"], defaults={"student": user, "agent_id": data["agent_id"]},
            )
        if chat is None:
            raise NotFound("Conversation not found.")
        if room_id is None:
            owned_conversation(user, chat.pk, data["agent_id"])
            if create_from_draft and conversation_has_room(chat.pk):
                raise NotFound("Conversation not found.")
        existing = ChatJob.objects.filter(owner=user, request_id=request_id).first()
        if existing:
            if existing.fingerprint != fingerprint:
                raise Conflict("request_id was already used for a different request.")
            return existing
        from swarm.core.native_task import has_readonly_history

        if has_readonly_history({"ui_events": chat.ui_events}):
            raise ValidationError("This imported native history is read-only.")
        jobs = ChatJob.objects.filter(conversation=chat)
        expire_jobs(jobs)
        if room_id is None and kind == "api":
            from swarm.core import direct_turn_gate
            from swarm.core.background_idle_wake import SUPPORTED_SEATS
            from swarm.core.session_policy import list_active_task_sessions
            identity = (f"u{user.pk}", chat.agent_id, chat.pk)
            if chat.agent_id in SUPPORTED_SEATS:
                # Serialize against queued/running socket work under this same
                # row lock. A user task wins over an unstarted low-priority wake.
                if direct_turn_gate.lock_chat(identity) is None:
                    raise Conflict("Conversation admission is unavailable.")
                direct_turn_gate.cancel_queued_wakes(chat)
                if direct_turn_gate.socket_busy(identity) or chat.pk in list_active_task_sessions(*identity[:2]):
                    raise Conflict("Conversation is busy; wait for the current turn.")
        if jobs.filter(status__in=ACTIVE).exists():
            raise Conflict()
        if native_target is not None:
            from swarm.core.chat_store import user_key_for
            from swarm.core.cli_run_registry import is_cli_run_running
            from swarm.core.native_task import resolve_native_task
            from swarm.core.session_policy import list_active_task_sessions

            target = resolve_native_task(user, chat.agent_id, params["cli"], native_target.session_id)
            if target != native_target or target.conversation_id != chat.pk:
                raise Conflict("The native session binding changed.")
            key = user_key_for(user)
            if chat.pk in list_active_task_sessions(key, chat.agent_id) or is_cli_run_running(
                key, chat.agent_id, conversation_id=chat.pk
            ):
                raise Conflict("The native session is busy.")
            from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint

            if not isinstance(bp, CliAgentBlueprint):
                raise ValidationError("This seat does not support explicit native tasks.")
            bp.validate_native_task(params, target, agent=chat.agent_id)
        link = {}
        if requested:
            from swarm.core.reply_threads import prepare_reply

            try:
                link = prepare_reply(user, chat.pk, chat.agent_id, target)
            except PermissionError as exc:
                raise Conflict("The original message is unavailable.") from exc
        rows = [] if scheduled_event or link else list(chat.chat_messages.order_by("-timestamp", "-id")[:50])
        selected_agent = data["agent_id"] if room_id is not None else ""
        messages = [
            {"role": row.sender, "content": _prompt_content(row, selected_agent)}
            for row in reversed(rows)
        ]
        instruction = data["input"]
        if peer_message:
            instruction = f"Message from agent {peer_message['sender_agent_id']}:\n{instruction}"
        messages.append({"role": "routine" if scheduled_event else "user", "content": instruction})
        job = ChatJob.objects.create(
            owner=user, conversation=chat, request_id=request_id, fingerprint=fingerprint,
            model=data["model"], params={**params, DURABLE_KIND_PARAM: kind,
                **({SCHEDULED_EVENT_PARAM: scheduled_event} if scheduled_event else {}),
                **({PEER_MESSAGE_PARAM: peer_message} if peer_message else {}),
                **({JOB_REPLY: link} if link else {}),
                **({NATIVE_TASK_PARAM: native_binding} if native_binding is not None else {}),
                **({DURABLE_ROOM_PARAM: str(room_id), DURABLE_ROOM_AGENT_PARAM: data["agent_id"]}
                   if room_id is not None else {})},
            messages=messages,
            lease_expires_at=timezone.now() + timedelta(seconds=LEASE_SECONDS),
        )
        if room_id is not None:
            from swarm.core.room_routing import append_room_turn
            append_room_turn(owner=user, room_id=room_id, conversation_id=chat.pk,
                             agent_id=data["agent_id"], role="user", content=data["input"])
        elif not scheduled_event and ChatRepository.append_message(user, chat.agent_id, chat.pk, {
            "role": "user", "content": data["input"], **({"reply_link": link} if link else {}),
            **({"name": peer_message["sender_agent_id"]} if peer_message else {}),
            **({"seq": _native_sequence(chat)} if native_target else {}),
        }) is None:
            raise Conflict("Conversation is no longer writable.")
        if peer_message:
            ChatRepository.append_ui_event(user, chat.agent_id, chat.pk, {
                "role": "status", "content": f"Message from {peer_message['sender_agent_id']}", "kind": "hop",
                "seq": _native_sequence(chat),
            })
        transaction.on_commit(lambda: spawn_job(job.pk))
    return job


def cancel_job(job):
    if (job.params or {}).get(NATIVE_TASK_PARAM) is not None:
        cancelled = ChatJob.objects.filter(pk=job.pk, status="queued").update(
            status="cancelled", cancel_requested=True, updated_at=timezone.now(),
        )
        if cancelled:
            job.refresh_from_db()
            return job
    # Receipt means requested, not that an in-flight tool has already stopped.
    ChatJob.objects.filter(pk=job.pk, status__in=ACTIVE).update(cancel_requested=True)
    job.refresh_from_db()
    if job.status in ACTIVE and stored_durable_kind(job) == "cli":
        # A CLI turn is usually silent for minutes between chunks, so waiting for
        # the worker to notice the flag would leave the operator's stop sitting
        # unread. Asking the run registry now stops this job's own child; the
        # receipt still reports a *request*, and the worker's terminal status is
        # the only thing that confirms the stop.
        request_owned_cli_termination(job)
    return job


def spawn_job(job_id):
    from swarm.core.concurrency import release, try_acquire
    if not try_acquire():
        ChatJob.objects.filter(pk=job_id, status="queued").update(
            status="failed", error="Background capacity is full; submit a new request later.",
            updated_at=timezone.now(),
        )
        return
    try:
        threading.Thread(target=run_job, args=(job_id,), daemon=True).start()
    except Exception:
        release()
        ChatJob.objects.filter(pk=job_id, status="queued").update(
            status="failed", error="Worker could not start.", updated_at=timezone.now(),
        )


def finish_job(job_id, status, answer="", error=""):
    with transaction.atomic():
        # Lock order is room -> conversation -> job, matching start_job() and
        # member leave. Locking the job first then waiting for the room can
        # deadlock when a second send has locked the room and is waiting for
        # that job's state/lease update. The receipt's FK/room markers are
        # immutable after acceptance; this first read is only a lock locator.
        locator = ChatJob.objects.filter(pk=job_id).values("conversation_id", "params").first()
        if locator is None:
            return
        from swarm.models import ChatRoom
        raw_room = (locator["params"] or {}).get(DURABLE_ROOM_PARAM)
        if raw_room:
            try:
                room_pk = UUID(str(raw_room))
            except (ValueError, TypeError, AttributeError):
                room_pk = None
            if room_pk is not None:
                ChatRoom.objects.select_for_update().filter(pk=room_pk).first()
        ChatConversation.objects.select_for_update().filter(pk=locator["conversation_id"]).first()
        job = ChatJob.objects.select_for_update().select_related("owner", "conversation").get(pk=job_id)
        if job.status not in ACTIVE:
            return
        if job.cancel_requested:
            status, answer, error = "cancelled", "", ""
        elif job.lease_expires_at < timezone.now():
            # The receipt reader is not the lease authority. A stalled worker
            # must not publish a late answer before the first expiry sweep.
            job.status = "interrupted"
            job.output_text = ""
            job.error = "Worker stopped responding. This job was not replayed."
            job.save(update_fields=["status", "output_text", "error", "updated_at"])
            return
        if status == "completed":
            from swarm.core.room_routing import append_room_turn, conversation_has_room
            if (job.params or {}).get(DURABLE_ROOM_PARAM):
                try:
                    from swarm.core.room_routing import validate_job_room
                    validate_job_room(job)
                    append_room_turn(owner=job.owner, room_id=job.params[DURABLE_ROOM_PARAM],
                        conversation_id=job.conversation_id, agent_id=job.params[DURABLE_ROOM_AGENT_PARAM],
                        role="assistant", content=answer)
                except (NotFound, ValidationError):
                    status, answer, error = "failed", "", "Room route was revoked or retired."
            elif conversation_has_room(job.conversation_id):
                # A stale legacy job must not enter a newly converted room.
                status, answer, error = "failed", "", "Conversation is now a room."
            else:
                chat = ChatConversation.objects.select_for_update().get(pk=job.conversation_id)
                reply = {"role": "assistant", "content": answer}
                if (job.params or {}).get(COMPLETION_WAKE_PARAM):
                    ChatRepository.append_ui_event(job.owner,chat.agent_id,chat.pk,{
                        "role":"status","kind":"background_completion_wake",
                        "content":"Background tool completion prompted this response.",
                        "seq":_native_sequence(chat),
                    })
                from swarm.models import ConversationRoleTurn
                from swarm.core.role_pipeline import digest
                pipeline_turn=ConversationRoleTurn.objects.filter(conversation=chat,turn_id=str(job.pk),final_output_hash=digest(answer)).first()
                if pipeline_turn is not None:
                    reply["role_pipeline_turn_id"]=pipeline_turn.turn_id
                    reply["role_pipeline_main_producer"]=chat.agent_id
                    last_output=pipeline_turn.receipts.filter(direction="output",status="completed").order_by("-order").first()
                    if last_output:
                        reply["produced_by"]=last_output.agent_id
                        reply["speaker_agent_id"]=chat.agent_id
                if (job.params or {}).get(NATIVE_TASK_PARAM):
                    # The terminal verifies this identity even for identical short answers.
                    reply.update(seq=_native_sequence(chat), reply_link={"id": job.id.hex})
                if link := (job.params or {}).get(JOB_REPLY):
                    from swarm.core.reply_threads import answer_link

                    reply["reply_link"] = answer_link(link, job.messages[-1]["content"])
                try:
                    appended = ChatRepository.append_message(job.owner, chat.agent_id, chat.pk, reply)
                except PermissionError:
                    appended = None
                if appended is None:
                    status, answer, error = "failed", "", "Conversation is no longer writable."
                elif pipeline_turn is not None:
                    from swarm.core.role_pipeline import attach_reply
                    attach_reply(pipeline_turn.pk,job.owner_id,chat.pk,chat.agent_id,appended.pk,chat.agent_id)

        job.status, job.output_text, job.error = status, answer, error
        job.save(update_fields=["status", "output_text", "error", "updated_at"])


def run_job(job_id):
    from swarm.core.concurrency import release
    from swarm.views.responses_views import _Cancelled, _consume_blueprint
    from swarm.views.utils import get_blueprint_instance

    close_old_connections()
    stop = threading.Event()
    cancellation = threading.Event()
    # Set once the accepted kind is known, so the heartbeat can stop a CLI child
    # without resolving a blueprint on its own thread. A CLI seat is usually
    # silent between chunks, so the flag alone would not unblock the turn.
    cli_run = threading.Event()

    def heartbeat():
        try:
            while not stop.wait(LEASE_SECONDS / 3):
                close_old_connections()
                if not ChatJob.objects.filter(pk=job_id, status="running", cancel_requested=False).exists():
                    cancellation.set()
                    if cli_run.is_set():
                        # Re-read the row: terminate needs the owner triple, and
                        # only the row is authoritative about who owns it now.
                        current = ChatJob.objects.select_related("owner", "conversation").filter(pk=job_id).first()
                        if current is not None:
                            request_owned_cli_termination(current)
                # Never resurrect a lease that has already expired.
                now = timezone.now()
                if not ChatJob.objects.filter(
                    pk=job_id, status="running", lease_expires_at__gte=now,
                ).update(lease_expires_at=now + timedelta(seconds=LEASE_SECONDS)):
                    return
        finally:
            close_old_connections()

    async def execute(job):
        params = dict(job.params or {})
        link = params.pop(JOB_REPLY, None)
        params.pop(PHASES_PARAM, None)
        params.pop(SCHEDULED_EVENT_PARAM, None)
        peer_message = params.pop(PEER_MESSAGE_PARAM, None)
        wake = params.pop(COMPLETION_WAKE_PARAM, None)
        scheduled_event = _job_scheduled_event(job)
        selected_room_agent = str(params.get(DURABLE_ROOM_AGENT_PARAM) or "")
        if params.get(DURABLE_ROOM_PARAM):
            from swarm.core.room_routing import validate_job_room
            # Verify before any backend/tool call; retries never widen membership.
            await database_sync_to_async(validate_job_room, thread_sensitive=True)(job)
        else:
            from swarm.core.room_routing import conversation_has_room
            if await database_sync_to_async(conversation_has_room, thread_sensitive=True)(job.conversation_id):
                raise RuntimeError("Legacy jobs cannot execute against a room.")
        params.pop(DURABLE_ROOM_PARAM, None)
        params.pop(DURABLE_ROOM_AGENT_PARAM, None)
        recorded = str(params.pop(DURABLE_KIND_PARAM, "") or "").strip().lower()
        chat = getattr(job, "conversation", None)
        from swarm.core.native_task import has_readonly_history

        if chat and has_readonly_history({"ui_events": chat.ui_events}):
            raise RuntimeError("This imported native history is read-only.")
        if recorded == "cli":
            cli_run.set()
            # Identity last: it overrides anything the request carried, so one
            # user's background turn cannot be aimed at another seat or thread.
            from swarm.consumers import _task_session_owner

            params.update(_cli_job_identity(chat, _task_session_owner(job.owner), selected_agent=selected_room_agent))
        native_binding = params.pop(NATIVE_TASK_PARAM, None)
        if native_binding is not None:
            from swarm.core.native_task import resolve_native_task

            try:
                target = await database_sync_to_async(resolve_native_task)(
                    job.owner, chat.agent_id, params["cli"], native_binding["session_id"],
                )
            except (NotFound, ValidationError) as exc:
                raise NativeTaskRefused("The native session binding changed before dispatch.") from exc
            if target.conversation_id != chat.pk or target.workspace != native_binding["workspace"]:
                raise NativeTaskRefused("The native session binding changed before dispatch.")
            # A wire request can only send JSON. The blueprint accepts this
            # typed target only after the authenticated worker validated it.
            if not await database_sync_to_async(
                ChatJob.objects.filter(pk=job.pk, status="running", cancel_requested=False).exists
            )():
                raise _Cancelled()
            params[NATIVE_TASK_PARAM] = replace(target, job_id=str(job.pk))
        if link:
            from swarm.core.reply_threads import supports_focused_params

            if (recorded != "api" or native_binding is not None or selected_room_agent or scheduled_event
                    or job.model != chat.agent_id or job.model not in ("api_agent", "chatbot")
                    or not supports_focused_params(params)):
                raise RuntimeError("This route does not support focused replies.")
        from swarm.core.custom_api_model import bind_custom_api_model

        if "custom_model_id" in params and (selected_room_agent or chat.agent_id != job.model):
            raise RuntimeError("The exact owned API seat is unavailable for this custom model.")
        bp = await get_blueprint_instance(job.model, params={
            key: value for key, value in params.items() if key != "custom_model_id"
        })
        await database_sync_to_async(bind_custom_api_model)(
            bp, chat.agent_id, job.model, params, job.owner
        )
        from swarm.core.agent_kind import resolve_chat_blueprint_id
        from swarm.core.runtime_instruction import bind_runtime_instruction

        addressed = selected_room_agent or chat.agent_id
        if resolve_chat_blueprint_id(addressed) == resolve_chat_blueprint_id(job.model):
            bind_runtime_instruction(bp, addressed, resolve_chat_blueprint_id(job.model), params)
        if native_binding is not None:
            from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint

            if not isinstance(bp, CliAgentBlueprint):
                raise RuntimeError("This seat does not support explicit native tasks.")
        kind, refusal = durable_seat_kind(bp, seat_id=job.model, params=params)
        if kind is None:
            raise RuntimeError(refusal or "Seat no longer supports background execution.")
        if recorded in {"api", "cli"} and recorded != kind:
            raise RuntimeError("The seat changed its execution kind after job admission.")
        if kind == "cli" and (route_refusal := durable_cli_route_refusal(bp, params)):
            raise RuntimeError(route_refusal)
        if kind == "api" and (route_refusal := durable_api_route_refusal(bp)):
            raise RuntimeError(route_refusal)
        if peer_message and kind != "api":
            raise RuntimeError("The mailbox target is no longer a local API seat.")
        if peer_message:
            # The parent still has to own that exact source conversation when the worker starts.
            await database_sync_to_async(owned_conversation)(
                job.owner, peer_message["sender_conversation_id"], peer_message["sender_agent_id"]
            )
        if scheduled_event and (kind != "api" or not getattr(type(bp), "scheduled_job_hook", False)):
            raise RuntimeError("This seat can no longer execute scheduled events.")
        if wake:
            from swarm.core.role_pipeline import has_plan
            if await database_sync_to_async(has_plan)(job.owner_id,chat.pk,chat.agent_id):
                raise RuntimeError("Completion wake is not supported while conversation role transforms are assigned.")
            from swarm.core.background_idle_wake import configured_route
            from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
            from swarm.core.filter_dispatch import turn_filter_seats, live_filter_dispatch
            from swarm.core.agent_roles import ROLE_FILTER_IN, ROLE_FILTER_OUT
            from swarm.views.utils import validate_model_access
            if (kind != "api" or not isinstance(bp, ChatbotBlueprint) or selected_room_agent
                    or peer_message or scheduled_event or link
                    or not await database_sync_to_async(validate_model_access)(job.owner,job.model)
                    or configured_route(bp,(f"u{job.owner_id}",chat.agent_id,chat.pk)) != wake.get("route")
                    or turn_filter_seats(bp)
                    or any(not live_filter_dispatch(role,job.model,seats=None).absent
                           for role in (ROLE_FILTER_IN, ROLE_FILTER_OUT))):
                raise RuntimeError("The opted-in local completion wake route is no longer verified.")
        if getattr(bp, "approval_required", False):
            raise RuntimeError("Interactive approval is unavailable for a background job.")
        # Enqueue checked the cap once. Usage can cross the cap before this
        # worker runs, and a retry of the same job must not skip the check.
        from swarm.core import usage_guardrails as _ug

        _exec_decision = _ug.evaluate_preflight(
            provider_id=str(wake["route"]["profile"] if wake else params.get("cli") or params.get("provider") or job.model).strip(),
            kind=kind,
            operation="background_job",
            session_id=str(job.conversation_id),
        )
        if not _exec_decision.allowed:
            raise RuntimeError(_exec_decision.reason or "Provider quota hard stop.")
        # Headless work has no approval sink. Never fall back to terminal input.
        def refuse_approval(*args, **kwargs):
            raise RuntimeError("Interactive approval is unavailable for a background job.")
        bp.request_approval = refuse_approval
        # No second set_params here. get_blueprint_instance is the single owner
        # of per-request seat configuration: it merged the request's params with
        # the seat's own answers (designed-seat routing, a catalog remote's
        # name/remote/op, the seat's sandbox opt-in) and configured the instance
        # once. Calling the setter again with the raw params replaces that merged
        # dict, and a blueprint whose setter assigns rather than merges then runs
        # the job on its own defaults instead of the seat the operator addressed.
        # Same property, same owner, as responses_views.
        messages = [{k: v for k, v in row.items() if k != PHASES_PARAM} for row in job.messages]
        if link:
            from swarm.core.chat_attachments import expand_messages_for_model
            from swarm.core.reply_threads import job_messages, supports_focused_blueprint

            if kind != "api" or not supports_focused_blueprint(bp):
                raise RuntimeError("This route does not support focused replies.")
            messages = await database_sync_to_async(job_messages)(job)
            messages = await database_sync_to_async(expand_messages_for_model)(job.owner, messages)
        # API jobs have no ACP usage stream. Reserve their estimated prompt
        # against the server receipt, never a caller-provided idempotency key.
        store = _ug.shared_ledger() if kind == "api" else None
        receipt = str(job.pk)
        if store:
            from functools import partial
            from swarm.core.usage_store import admit_or_release, estimate_text

            prompt_tokens = sum(estimate_text(row) for row in messages) or 1
            await admit_or_release(
                partial(
                    store.reserve, receipt, str(wake["route"]["profile"] if wake else params.get("provider") or job.model).strip(),
                    str(job.conversation_id), prompt_tokens, EXECUTION_SECONDS + LEASE_SECONDS,
                ),
                partial(store.finish, receipt, unsent=True),
            )
        started = False
        total = None
        try:
            if cancellation.is_set() or (store and not await database_sync_to_async(
                ChatJob.objects.filter(pk=job.pk, status="running", cancel_requested=False,
                                       lease_expires_at__gte=timezone.now()).exists
            )()):
                raise _Cancelled()
            started = True
            from swarm.core.job_lifecycle import observe_job

            from swarm.core.chat_store import user_key_for
            from swarm.core.coordination import direct_turn

            owner = user_key_for(job.owner) if kind == "api" and not selected_room_agent else ""
            from contextlib import nullcontext
            from swarm.core.background_idle_wake import bind_target
            with observe_job(job.pk if kind == "api" else None), direct_turn(owner, chat.agent_id, job.conversation_id), (
                bind_target(wake["receipt_ids"],wake["route"],messages) if wake else nullcontext()
            ):
                answer, backend_meta = await asyncio.wait_for(_consume_blueprint(
                    bp, messages, cancel_check=cancellation.is_set, user_id=f"user:{job.owner.get_username()}",
                    # #1743: a durable job is a turn, so it runs the same filter seam as
                    # the websocket and the REST transports. A refusal raises here before
                    # ``run`` (no model call) or after it (no row), and ``run_job``'s
                    # existing ``except Exception`` writes it as the job's ``error`` with
                    # no ``output_text`` and no conversation row - the same truthful
                    # shape ``_CliTurnAnsweredNothing`` already uses.
                    seat_id=chat.agent_id if native_binding is not None else str(job.model or ""),
                    params={k: v for k, v in params.items() if k != NATIVE_TASK_PARAM},
                    role_scope=(job.owner, job.conversation_id, chat.agent_id, str(job.pk),
                                job.messages[-1].get("content"),bool(job.messages[-1].get("attachments")))
                          if kind=="api" and not selected_room_agent and not peer_message and not scheduled_event and not wake and job.messages and job.messages[-1].get("role")=="user" else None,
                    **({"scheduled_event": scheduled_event} if scheduled_event else {}),
                    **({"focused_reply": True} if link else {}),
                    **({"completion_wake": True} if wake else {}),
                ), timeout=EXECUTION_SECONDS)
            if store:
                total = prompt_tokens + estimate_text(answer)
        finally:
            if store:
                await asyncio.to_thread(store.finish, receipt, tokens=total, unsent=not started)
        if kind == "cli" and isinstance(backend_meta, dict) and backend_meta.get(DISPATCH_FAILED_KEY) is True:
            # The CLI turn ended without an answer and said so. Recording this
            # as ``completed`` would publish a failure sentence as a result and
            # hand a script a success it did not get, so the receipt keeps the
            # sentence as its error and stores no output.
            raise _CliTurnAnsweredNothing(answer)
        return answer, backend_meta

    try:
        # Claim only a still-live queued receipt. Delayed worker startup must
        # not execute an already expired request before a client polls it.
        from swarm.core.direct_turn_gate import claim_chat_job
        if not claim_chat_job(job_id):
            expire_jobs(ChatJob.objects.filter(pk=job_id))
            return
        record_worker_start(job_id)
        job = ChatJob.objects.select_related("owner", "conversation").get(pk=job_id)
        if job.cancel_requested:
            finish_job(job_id, "cancelled")
            return
        threading.Thread(target=heartbeat, daemon=True).start()
        # A durable job is a turn: it generates an answer and lands it in the
        # conversation through ChatRepository, so it is the same live work the
        # websocket chat turn registers (A-059). It runs on its own thread and
        # never passes through consumers._run_serialised_chat_turn, which is
        # exactly the case A-059 named as the condition that would need a second
        # registration owner -- so it registers in the SAME registry rather than
        # inventing one. Filed under the conversation's resolved seat id, never
        # under a lock key, because that is the key views/agent_settings_api.py
        # reads it back under. The release is in the finally below, so a job that
        # raises, times out or is cancelled is not a live turn.
        #
        # Single process by construction: core/concurrency.py refuses
        # SWARM_UVICORN_WORKERS > 1, so a process-local registry is authoritative.
        live = _job_turn_owner(job)
        if live is not None:
            register_active_session(*live)
        try:
            answer, _ = asyncio.run(execute(job))
            finish_job(job_id, "completed", answer=answer)
        finally:
            if live is not None:
                if release_active_session(*live):
                    try:
                        from swarm.core.tool_job_store import drain_idle_outbox
                        drain_idle_outbox(live)
                        from swarm.core.background_idle_wake import maybe_queue
                        maybe_queue(live)
                    except Exception:
                        logger.exception("Could not stamp idle background completion receipts")
    except (_Cancelled, asyncio.CancelledError):
        finish_job(job_id, "cancelled")
    except (_CliTurnAnsweredNothing, NativeTaskRefused) as exc:
        finish_job(job_id, "failed", error=str(exc))
    except Exception as exc:
        from swarm.utils.env_utils import client_safe_error_message
        finish_job(job_id, "failed", error=client_safe_error_message(exc))
    finally:
        stop.set()
        close_old_connections()
        release()
