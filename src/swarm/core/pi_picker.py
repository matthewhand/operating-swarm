"""List only owned, idle Pi sessions already bound to an exact conversation."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from rest_framework.exceptions import NotFound, ValidationError

from swarm.core import chat_store
from swarm.core.native_task import (
    NativeTaskTarget,
    checked_target,
    exact_provider,
    owned_conversations,
    owned_records,
    validate_exact_mode,
)


def binding_tag(target: NativeTaskTarget) -> str:
    """Check workspace drift without sending a filesystem path to the terminal."""
    fields = [target.session_id, target.conversation_id, target.workspace]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()


def _store(profiles: dict) -> str:
    from swarm.core.cli_session_stores import provider_store_dir
    from swarm.core.pi_print import FORMAT

    profile = profiles.get("pi") if isinstance(profiles, dict) else None
    if (
        not isinstance(profile, dict) or profile.get("parse") != FORMAT or profile.get("remote")
    ):
        raise ValidationError("This seat requires local Pi with structured JSON output.")
    validate_exact_mode("pi", profile)
    store = profile.get("list_store_dir") or provider_store_dir("pi")
    if not isinstance(store, str) or not store:
        raise ValidationError("The Pi session directory is unavailable.")
    return store


def require_file(target: NativeTaskTarget, profiles: dict) -> None:
    _verify(target, _store(profiles))


def _verify(target: NativeTaskTarget, store: str) -> None:
    from swarm.core.pi_print import verified_session_file

    workspace = target.workspace
    try:
        if not workspace or str(Path(workspace).resolve(strict=True)) != workspace:
            raise ValueError
        verified_session_file(store, workspace, target.session_id)
    except (OSError, ValueError, RuntimeError, TypeError) as exc:
        raise NotFound("The selected Pi session file is unavailable or ambiguous.") from exc


def list_bound(user, agent: str, config: dict) -> dict:
    from django.utils import timezone

    from swarm.core.chat_jobs import ACTIVE
    from swarm.core.cli_run_registry import is_cli_run_running
    from swarm.core.session_policy import list_active_task_sessions
    from swarm.models import ChatJob

    key = chat_store.user_key_for(user)
    if not user.is_authenticated or not user.is_active or key == chat_store.OWNERLESS_USER_KEY:
        raise NotFound("An authenticated owner is required.")
    profiles = config.get("cli_agents") or {}
    exact_provider(agent, profiles, {"provider": "pi"})
    store = _store(profiles)
    busy = set(list_active_task_sessions(key, agent))
    busy.update(ChatJob.objects.filter(
        owner=user, conversation__agent_id=agent, status__in=ACTIVE,
    ).exclude(lease_expires_at__lt=timezone.now()).values_list("conversation_id", flat=True))
    # Count ambiguous bindings before filtering activity. A busy conversation
    # must not make its duplicate look like a unique target.
    candidates: dict[str, tuple[str, dict] | None] = {}
    for cid, record in owned_records(key, agent, owned_conversations(user, agent)):
        sid = record["cli_sessions"].get("pi")
        if not isinstance(sid, str) or not sid:
            continue
        if sid in candidates:
            candidates[sid] = None
            continue
        candidates[sid] = (cid, {field: record.get(field) for field in (
            "active_cli", "cli_hop", "cli_session_workspaces",
        )})
    sessions = []
    for sid, candidate in candidates.items():
        if not candidate:
            continue
        cid, record = candidate
        if cid in busy or is_cli_run_running(key, agent, conversation_id=cid):
            continue
        try:
            target = checked_target(cid, record, "pi", sid)
            _verify(target, store)
        except (NotFound, ValidationError):
            continue
        sessions.append({"id": sid, "conversation_id": cid, "binding_tag": binding_tag(target)})
    return {
        "object": "cli_session_list", "agent_id": agent, "cli": "pi",
        "bound_pi": True, "sessions": sessions, "recent": [],
    }


def retain_empty_binding(user, chat) -> bool:
    """Closing the socket must not orphan an owned Pi ID before its first send."""
    from swarm.core.cli_sessions import thread_session_id

    key = chat_store.user_key_for(user)
    agent, cid = chat.agent_id, chat.conversation_id
    if not agent or not cid or not user.is_authenticated or chat.student_id != user.pk:
        return False
    record = chat_store.load(
        key, agent, conversation_id=cid, session_id=thread_session_id(key, agent, cid),
        allow_shared_webhook=False,
    )
    return bool(record and record.get("conversation_id") == cid and record.get("cli_sessions", {}).get("pi"))
