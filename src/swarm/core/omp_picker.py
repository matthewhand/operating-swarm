"""Live OMP picker for seats explicitly configured to use ACP.

A live ACP process belongs to one server-side user, seat and conversation.
A provider file or a recent-session row cannot stand in for that binding.
"""

from django.db import transaction
from rest_framework.exceptions import NotFound, ValidationError

from swarm.core import chat_store
from swarm.core.native_task import NativeTaskTarget, resolve_native_task

_BINDING = "selected_omp_acp"
_UNAVAILABLE = "That live OMP session is unavailable. Select an available session."


def uses_live_picker(cli, config):
    from swarm.core.acp_mode import normalize_acp_mode

    agents = config.get("cli_agents")
    if cli != "omp" or not isinstance(agents, dict):
        return False
    entry = agents.get("omp")
    return isinstance(entry, dict) and normalize_acp_mode(
        entry.get("acp_mode") or entry.get("cli_mode") or "auto"
    ) == "acp"


def _target(user, agent, sid, folder):
    from swarm.core.agent_folder import AgentFolderError, resolve_agent_folder

    target = resolve_native_task(user, agent, "omp", sid)
    try:
        if not target.workspace or resolve_agent_folder(target.workspace) != target.workspace:
            raise NotFound(_UNAVAILABLE)
        if folder and resolve_agent_folder(folder) != target.workspace:
            raise ValidationError("The workspace differs from the selected OMP session.")
    except AgentFolderError as exc:
        raise NotFound(_UNAVAILABLE) from exc
    return target


def list_live(user, agent, folder):
    from swarm.core.acp_adapter import omp_session_ids

    sessions = []
    for sid in omp_session_ids(chat_store.user_key_for(user), agent):
        try:
            target = _target(user, agent, sid, folder)
        except (NotFound, ValidationError):
            continue
        sessions.append({
            "id": sid, "title": sid, "snippet": "", "source": "provider",
            "conversation_id": target.conversation_id, "updated_at": "",
        })
    return {
        "object": "cli_session_list", "agent_id": agent, "cli": "omp",
        "can_list": True, "live_acp": True, "sessions": sessions, "recent": [],
        "empty_reason": None if sessions else "No available live OMP sessions for this seat.",
        "activity_sot": "provider", "warning": None,
    }


@transaction.atomic
def select_live(user, agent, sid, folder):
    from swarm.core.cli_session_select import _transcript_payload
    from swarm.core.thread_load import load_thread, public_messages
    from swarm.models import ChatConversation

    target = _target(user, agent, sid, folder)
    cid = target.conversation_id
    row = ChatConversation.objects.select_for_update().filter(
        student=user, agent_id=agent, conversation_id=cid, trashed_at=None, purged_at=None,
    ).first()
    if not row or _target(user, agent, sid, folder) != target:
        raise NotFound(_UNAVAILABLE)
    # Keep this outside cli_sessions. That mapping authorizes raw CLI resume.
    row.context_meta = {**(row.context_meta or {}), _BINDING: {
        "id": sid, "workspace": target.workspace,
    }}
    row.save(update_fields=["context_meta"])
    thread = load_thread(user, agent, requested_cid=cid, fresh_task=True)
    return {
        "object": "cli_session_select", "agent_id": agent, "cli": "omp",
        "conversation_id": cid, "cli_session_id": sid, "folder": target.workspace,
        "status": "Selected live OMP session.", "import": "none", "collapsed_prior": False,
        **_transcript_payload(public_messages(thread.turns), thread.events),
    }


def can_have_selection(user, cid) -> bool:
    """Only a persisted Django account can own a conversation selection."""
    from django.contrib.auth import get_user_model

    return bool(cid and isinstance(user, get_user_model()) and user.pk and user.is_authenticated)


def selected_target(user, agent, cid) -> NativeTaskTarget | None:
    """Ordinary new sessions are unpinned. A stale pin must never become new."""
    from swarm.models import ChatConversation

    if not can_have_selection(user, cid):
        return None
    row = ChatConversation.objects.filter(conversation_id=cid).only(
        "student_id", "agent_id", "context_meta"
    ).first()
    if row is None:
        return None
    if row.student_id != user.pk:
        raise NotFound(_UNAVAILABLE)
    if _BINDING not in (row.context_meta or {}):
        return None
    pin = row.context_meta[_BINDING]
    if row.agent_id != agent or not isinstance(pin, dict):
        raise NotFound(_UNAVAILABLE)
    target = _target(user, agent, pin.get("id"), None)
    if target.conversation_id != cid or target.workspace != pin.get("workspace"):
        raise NotFound(_UNAVAILABLE)
    return target


def retain_empty_conversation(user, chat) -> bool:
    """A selection must outlive reload even after the live process expires."""
    from swarm.core.acp_adapter import has_omp_conversation

    return _BINDING in (chat.context_meta or {}) or has_omp_conversation(
        chat_store.user_key_for(user), chat.agent_id, chat.conversation_id,
    )


def has_selection(user, cid) -> bool:
    """A stale selection still suppresses the preemptive new-session notice."""
    from swarm.models import ChatConversation

    if not can_have_selection(user, cid):
        return False
    meta = ChatConversation.objects.filter(student=user, conversation_id=cid).values_list(
        "context_meta", flat=True
    ).first()
    return _BINDING in (meta or {})
