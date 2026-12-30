"""Opt-in, exact local direct-chat model wake after a durable background receipt.

No user message is fabricated. Waiting user turns have priority. A crashed
tool is never executed again. A model wake is at-most-once scheduled per
receipt; uncertain execution remains visible, and the next user turn may
receive unacknowledged completion status.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import logging
import uuid
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from datetime import timedelta
from urllib.parse import urlsplit

from django.db import transaction
from django.db.models import Exists, F, OuterRef
from django.utils import timezone

from swarm.models import BackgroundToolReceipt, ChatJob
from swarm.core import direct_turn_gate as gate

logger = logging.getLogger(__name__)
_route = ContextVar("background_idle_wake_route", default=None)
_target = ContextVar("background_idle_wake_target", default=None)
_target_route = ContextVar("background_idle_wake_target_route", default=None)
_prior_assistant = ContextVar("background_idle_wake_prior_assistant", default=())
_recovery_after: str | None = None
MAX_WAKE_RECEIPTS = 3
WAKE_OUTPUT_BYTES = 4096
WAKE_ERROR_BYTES = 1024
SUPPORTED_SEATS = frozenset(("api_agent", "chatbot"))


def configured_route(blueprint, identity):
    """Resolve the actual chatbot profile; no fallback, no raw secret persisted."""
    if not identity or identity[1] not in SUPPORTED_SEATS:
        return None
    from swarm.core.config_loader import named_profile_model
    from swarm.core.client_identity import client_identity
    from swarm.core.llm_provider import profile_client_kwargs

    try:
        cfg = blueprint.config
        policy = (cfg.get("settings") or {}).get("background_tool_wake")
        if (
            not isinstance(policy, dict)
            or policy.get("enabled") is not True
            or policy.get("direct_local_endpoint") is not True
            or not isinstance(policy.get("agents"), list)
            or identity[1] not in policy["agents"]
        ):
            return None
        expected = policy.get("profile")
        profile = blueprint.llm_profile_name
        if not isinstance(expected, str) or not expected or profile != expected:
            return None
        data = dict(blueprint.llm_profile)
        if data.get("provider") != "openai_compat":
            return None
        model = named_profile_model(cfg, profile, data)
        if not model or any(
            marker in model.lower() for marker in ("grok", "xai", "x-ai/")
        ):
            return None
        kwargs = profile_client_kwargs(data)
        url = urlsplit(kwargs["base_url"])
        if (
            url.username
            or url.password
            or url.query
            or url.fragment
            or not ipaddress.ip_address(url.hostname).is_loopback
        ):
            return None
        # Exact client identity including credential changes, not the raw key.
        key = client_identity(
            "openai_compat", kwargs["base_url"], "chat", kwargs["api_key"]
        )
        fingerprint = hashlib.sha256(
            json.dumps([profile, model, key]).encode()
        ).hexdigest()
        return {"profile": profile, "model": model, "fingerprint": fingerprint}
    except (TypeError, ValueError, KeyError, AttributeError):
        return None


@contextmanager
def bind_origin(blueprint, agent, *, allow_wake=True):
    from swarm.core.coordination import active_direct_identity
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from swarm.core.llm_provider import profile_client_kwargs
    import hmac

    route = configured_route(blueprint, active_direct_identity()) if allow_wake else None
    try:
        actual = agent.model
        kwargs = profile_client_kwargs(blueprint.llm_profile) if route else {}
        if (
            not route
            or not isinstance(actual, OpenAIChatCompletionsModel)
            or actual.model != route["model"]
            or actual._client is None
            or str(actual._client.base_url).rstrip("/")
            != kwargs["base_url"].rstrip("/")
            or not hmac.compare_digest(actual._client.api_key, kwargs["api_key"])
        ):
            route = None
    except (AttributeError, TypeError, ValueError, KeyError):
        route = None
    token = _route.set(route)
    try:
        yield
    finally:
        _route.reset(token)


def origin():
    return _route.get() or {}


@contextmanager
def bind_target(job_ids, route, messages):
    token = _target.set(tuple(job_ids))
    route_token = _target_route.set(dict(route))
    prior_token = _prior_assistant.set(tuple(trailing_assistant_context(messages)))
    try:
        yield
    finally:
        _prior_assistant.reset(prior_token)
        _target_route.reset(route_token)
        _target.reset(token)


def trailing_assistant_context(messages):
    history = []
    for row in reversed(messages or ()):
        if row.get("role") != "assistant":
            break
        if isinstance(row.get("content"), str):
            history.insert(0, row["content"])
    return history


def validate_wake_response(output):
    """Reject the exact stale assistant echo observed in a real local canary."""
    if not isinstance(output, str) or not output.strip():
        raise RuntimeError("Completion wake returned no answer.")
    normalize = lambda text: " ".join(text.split()).casefold()
    if normalize(output) in {normalize(x) for x in _prior_assistant.get() if x.strip()}:
        raise RuntimeError(
            "Completion wake repeated the previous assistant message instead of answering the result."
        )


def target():
    return _target.get()


def _receipt_tools_needed(identity, job_ids):
    """Only expose retrieval when the exact selected result cannot fit inline."""
    from swarm.core.tool_job_store import _owned, TERMINAL_STATES

    if not job_ids:
        raise RuntimeError("Completion wake has no selected receipt.")
    rows = list(
        _owned(identity)
        .filter(
            pk__in=job_ids,
            backgrounded=True,
            notice_claimed=False,
            status__in=TERMINAL_STATES,
        )
        .values_list("pk", "output", "error")
    )
    if {r[0] for r in rows} != set(job_ids):
        raise RuntimeError("Completion wake no longer owns every selected receipt.")
    names = set()
    for _, output, error in rows:
        if len(output.encode("utf-8", "replace")) > WAKE_OUTPUT_BYTES:
            names.add("job_output")
        if len(error.encode("utf-8", "replace")) > WAKE_ERROR_BYTES:
            names.add("job_status")
    return names


async def selected_receipt_tools():
    from channels.db import database_sync_to_async
    from swarm.core.coordination import active_direct_identity

    return await database_sync_to_async(_receipt_tools_needed)(
        active_direct_identity(), target()
    )


@asynccontextmanager
async def exact_local_wake_model(blueprint):
    """Only the verified direct local client, no environment proxy/redirect/retry."""
    import httpx
    from openai import AsyncOpenAI
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from swarm.core.coordination import active_direct_identity
    from swarm.core.llm_provider import profile_client_kwargs

    route = configured_route(blueprint, active_direct_identity())
    if route is None or target() is None or route != _target_route.get():
        raise RuntimeError("Completion wake model route is not verified.")
    kwargs = profile_client_kwargs(blueprint.llm_profile)
    async with httpx.AsyncClient(
        trust_env=False, follow_redirects=False, timeout=45
    ) as transport:
        async with AsyncOpenAI(
            **kwargs, http_client=transport, max_retries=0, timeout=45
        ) as client:
            yield OpenAIChatCompletionsModel(model=route["model"], openai_client=client)


def _eligible_policy(config, identity, route):
    settings = (config or {}).get("settings") or {}
    policy = settings.get("background_tool_wake")
    return (
        isinstance(policy, dict)
        and policy.get("enabled") is True
        and policy.get("direct_local_endpoint") is True
        and isinstance(policy.get("agents"), list)
        and identity[1] in policy["agents"]
        and isinstance(route, dict)
        and route.get("profile") == policy.get("profile")
        and all(
            isinstance(route.get(k), str) and bool(route[k])
            for k in ("profile", "model", "fingerprint")
        )
    )


def queue_idle_wake(identity, *, config=None):
    """Atomically schedule at most one exact owned wake; never send a new user row."""
    if not identity or identity[1] not in SUPPORTED_SEATS:
        return None
    from swarm.core.config_loader import load_config
    from swarm.core.chat_jobs import (
        COMPLETION_WAKE_PARAM,
        DURABLE_KIND_PARAM,
        spawn_job,
        LEASE_SECONDS,
        expire_jobs,
    )
    from swarm.core.session_policy import list_active_task_sessions
    from swarm.core.tool_job_store import TERMINAL_STATES
    from swarm.core.usage_guardrails import evaluate_preflight

    if identity[2] in list_active_task_sessions(identity[0], identity[1]):
        return None
    # Most chats never opt in. Avoid reading configuration on ordinary turns.
    if (
        not BackgroundToolReceipt.objects.filter(
            owner_id=int(identity[0][1:])
            if identity[0].startswith("u") and identity[0][1:].isdigit()
            else None,
            conversation_id=identity[2],
            agent_id=identity[1],
            backgrounded=True,
            notice_claimed=False,
            wake_request_id__isnull=True,
        )
        .exclude(wake_route={})
        .exists()
    ):
        return None
    config = load_config() if config is None else config
    with transaction.atomic():
        chat = gate.lock_chat(identity)
        if chat is None or gate.socket_busy(identity):
            return None
        from swarm.core.role_pipeline import has_plan
        if has_plan(chat.student_id,chat.pk,chat.agent_id):
            return None
        jobs = ChatJob.objects.filter(conversation=chat)
        expire_jobs(jobs)
        if jobs.filter(status__in=("queued", "running")).exists():
            return None
        all_rows = BackgroundToolReceipt.objects.filter(
            owner_id=chat.student_id,
            conversation=chat,
            agent_id=chat.agent_id,
            backgrounded=True,
            notice_claimed=False,
            notice_lease_until__lte=timezone.now().timestamp(),
            wake_request_id__isnull=True,
            status__in=TERMINAL_STATES,
        ).exclude(wake_route={})
        policy = (config.get("settings") or {}).get("background_tool_wake")
        if not isinstance(policy, dict) or not isinstance(policy.get("profile"), str):
            return None
        all_rows = all_rows.filter(wake_route__profile=policy["profile"])
        row = all_rows.order_by("finished_at", "pk").first()
        if row is None or not _eligible_policy(config, identity, row.wake_route):
            return None
        route = row.wake_route
        if not evaluate_preflight(
            provider_id=route["profile"],
            kind="api",
            operation="background_job",
            session_id=chat.pk,
        ).allowed:
            return None
        selected = list(
            all_rows.filter(wake_route=route).order_by("finished_at", "pk")[
                :MAX_WAKE_RECEIPTS
            ]
        )
        ids = [r.pk for r in selected]
        request_id = uuid.uuid5(
            uuid.NAMESPACE_URL, "swarm:background-wake:" + ":".join([chat.pk, *ids])
        )
        # The canonical context is read once under the same admission lock.
        # No duplicate original user message, no synthetic chat turn.
        rows = list(
            chat.chat_messages.filter(sender__in=("user", "assistant")).order_by(
                "-timestamp", "-id"
            )[:50]
        )
        messages = [{"role": r.sender, "content": r.content} for r in reversed(rows)]
        if not messages or not any(m["role"] == "user" for m in messages):
            return None
        job = ChatJob.objects.create(
            owner_id=chat.student_id,
            conversation=chat,
            request_id=request_id,
            fingerprint=hashlib.sha256(str(request_id).encode()).hexdigest(),
            model=chat.agent_id,
            params={
                "model": route["profile"],
                DURABLE_KIND_PARAM: "api",
                COMPLETION_WAKE_PARAM: {"route": route, "receipt_ids": ids},
            },
            messages=messages,
            lease_expires_at=timezone.now() + timedelta(seconds=LEASE_SECONDS),
        )
        if all_rows.filter(pk__in=ids).update(wake_request_id=request_id) != len(ids):
            raise RuntimeError("Background wake reservation changed before commit.")
        transaction.on_commit(lambda: spawn_job(job.pk))
        return job


def maybe_queue(identity):
    try:
        return queue_idle_wake(identity)
    except Exception:
        # Receipt is durable even if this low-priority work is unavailable.
        logger.exception("Could not queue opted-in background completion wake")
        return None


def tick_pending():
    """Cost-free recovery scan; one wake at most per schedule heartbeat."""
    global _recovery_after
    from swarm.core.config_loader import load_config
    from swarm.core.tool_job_store import TERMINAL_STATES

    try:
        cfg = load_config()
    except Exception:
        cfg = {}  # unavailable policy cannot authorize a wake
    policy = (cfg.get("settings") or {}).get("background_tool_wake")
    from swarm.core.chat_jobs import COMPLETION_WAKE_PARAM, LEASE_SECONDS, spawn_job

    # Recover a committed-but-unstarted wake after a process outage. Never
    # replay a running/terminal request: the model may already have responded.
    now = timezone.now()
    pending = (
        ChatJob.objects.filter(
            status="queued",
            cancel_requested=False,
            lease_expires_at__lt=now,
            params__has_key=COMPLETION_WAKE_PARAM,
        )
        .select_related("conversation")
        .order_by("created_at")
        .first()
    )
    if pending is not None:
        identity = (
            f"u{pending.owner_id}",
            pending.conversation.agent_id,
            pending.conversation_id,
        )
        route = pending.params.get(COMPLETION_WAKE_PARAM, {}).get("route")
        with transaction.atomic():
            chat = gate.lock_chat(identity)
            from swarm.core.role_pipeline import has_plan
            if chat and not has_plan(chat.student_id,chat.pk,chat.agent_id) and _eligible_policy(cfg, identity, route):
                if (
                    gate.socket_busy(identity)
                    or gate._active_jobs(chat).exclude(pk=pending.pk).exists()
                ):
                    gate.cancel_queued_wakes(chat)
                elif ChatJob.objects.filter(
                    pk=pending.pk,
                    status="queued",
                    cancel_requested=False,
                    lease_expires_at__lt=now,
                ).update(lease_expires_at=now + timedelta(seconds=LEASE_SECONDS)):
                    transaction.on_commit(lambda: spawn_job(pending.pk))
                    return pending
            else:
                ChatJob.objects.filter(pk=pending.pk, status="queued").update(
                    status="cancelled",
                    cancel_requested=True,
                    updated_at=now,
                    error="Completion wake policy was revoked or the conversation was retired.",
                )
    if (
        not isinstance(policy, dict)
        or policy.get("enabled") is not True
        or policy.get("direct_local_endpoint") is not True
        or not isinstance(policy.get("profile"), str)
        or not isinstance(policy.get("agents"), list)
    ):
        _recovery_after = None
        return None

    from swarm.models import ConversationRolePlan

    active_plan = ConversationRolePlan.objects.filter(
        conversation_id=OuterRef("conversation_id"),
    ).exclude(stages=[])
    candidates = BackgroundToolReceipt.objects.filter(
        ~Exists(active_plan),
        backgrounded=True,
        notice_claimed=False,
        notice_lease_until__lte=now.timestamp(),
        status__in=TERMINAL_STATES,
        wake_request_id__isnull=True,
        wake_route__profile=policy["profile"],
        agent_id__in=[seat for seat in SUPPORTED_SEATS if seat in policy["agents"]],
        owner_id=F("conversation__student_id"),
        conversation__trashed_at__isnull=True,
        conversation__purged_at__isnull=True,
    ).filter(agent_id=F("conversation__agent_id"))
    # Advance across distinct scopes so old transiently ineligible work
    # cannot keep the same first page monopolized on every heartbeat.
    if _recovery_after is not None:
        candidates = candidates.filter(conversation_id__gt=_recovery_after)
    rows = list(candidates.order_by("conversation_id").values_list(
        "owner_id", "agent_id", "conversation_id",
    ).distinct()[:50])
    for owner, agent, cid in rows:
        _recovery_after = cid
        job = queue_idle_wake((f"u{owner}", agent, cid), config=cfg)
        if job is not None:
            return job
    if len(rows) < 50:
        _recovery_after = None
    return None
