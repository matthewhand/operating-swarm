"""REQ-65 session policy: reuse one chat, or mint a new one per task.

Default (off) keeps today's behaviour: one conversation per ``(user, agent)``.
When ``new_chat_per_task`` is on:

* each user task / CoS handoff / ``as_tool`` invocation gets an empty session
* several such sessions may run concurrently for the same agent definition
* API agents: swarm creates the session (do not continue ``previous_response_id``)
* CLI / remote: do **not** resume a stored session id (still applies when off)
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import Any

from swarm.core.agent_settings import (
    is_new_chat_per_task,
    stored_remote_session_id,
)
from swarm.core.chat_store import conversation_id_for, normalize_agent_id, user_key_for
from swarm.core.cli_sessions import sanitize_cli_session_id

# In-process registry of the task sessions a live turn is running on. The value
# is a per-conversation count, not a set: ADR-017 PR-1 lets two member turns of
# one seat interleave (``lock_key`` is ``"<agent>#<member>"``) and both carry
# the socket's ``conversation_id``, so the first ``release_active_session`` must
# only drop the count rather than un-register a thread that is still running.
_ACTIVE: dict[tuple[str, str], dict[str, int]] = {}


@dataclass(frozen=True)
class TaskSession:
    """One allocated chat session for an agent task."""

    agent_id: str
    conversation_id: str
    new_chat_per_task: bool
    empty: bool
    resume_external: bool
    task_id: str = ""
    extras: dict[str, Any] = field(default_factory=dict)


def should_resume_external_session(agent_id: str | None) -> bool:
    """CLI/remote resume. False when new-chat-per-task is on."""
    if not (agent_id or "").strip():
        return True
    return not is_new_chat_per_task(agent_id)


def resume_cli_session_id(
    agent_id: str | None,
    stored: str | None = None,
    *,
    user_key: str | None = None,
    cli_name: str | None = None,
    conversation_id: str | None = None,
) -> str | None:
    """Session id to pass to a CLI ``--resume`` flag, or None to start fresh.

    Reads the same chat-JSON ``cli_sessions`` store the adapter writes.
    Settings ``cli_session_id`` alone does not resume. When the agent is in
    new-chat-per-task mode this always returns ``None`` even if a stored id
    exists — do not fake a restored transcript.
    """
    if not should_resume_external_session(agent_id):
        return None
    cli = (cli_name or agent_id or "").strip()
    if cli and cli != (agent_id or "").strip() and not should_resume_external_session(cli):
        return None
    if stored:
        return sanitize_cli_session_id(stored)
    if not (agent_id or "").strip():
        return None
    uk = (user_key or "").strip()
    if not uk:
        return None
    from swarm.core.cli_sessions import get_cli_session

    found = get_cli_session(
        uk,
        agent_id,
        cli or agent_id,
        conversation_id=conversation_id or "",
    )
    return sanitize_cli_session_id(found)


def resume_remote_session_id(agent_id: str | None, stored: str | None = None) -> str | None:
    """Remote thread/session id to reuse, or None for a new remote job."""
    if not should_resume_external_session(agent_id):
        return None
    if stored:
        text = str(stored).strip()
        return text or None
    if not (agent_id or "").strip():
        return None
    return stored_remote_session_id(agent_id)


def mint_task_conversation_id(
    user=None,
    agent_id: str = "",
    task_id: str | None = None,
) -> str:
    """Mint a unique conversation id for one on-mode task."""
    agent = normalize_agent_id(agent_id)
    suffix = (task_id or "").strip() or uuid.uuid4().hex
    suffix = "".join(ch if ch.isalnum() or ch in "._-" else "-" for ch in suffix)[:64]
    pk = getattr(user, "pk", None)
    if pk is None:
        pk = getattr(user, "id", None)
    prefix = f"task-{pk}-" if pk is not None else "task-"
    return f"{prefix}{agent}-{suffix}"[:128]


def register_active_session(user_key: str, agent_id: str, conversation_id: str) -> None:
    """Count one live turn on a conversation, so the rail can show a count.

    Only a turn may call this. Allocating a task session is **not** a turn —
    see ``allocate_task_session`` — and registering at the mint made an on-mode
    thread claim ``status="running"`` forever, because nothing released it.
    """
    key = (str(user_key), normalize_agent_id(agent_id))
    cid = (conversation_id or "").strip()
    if not cid:
        return
    bucket = _ACTIVE.setdefault(key, {})
    bucket[cid] = bucket.get(cid, 0) + 1


def release_active_session(
    user_key: str, agent_id: str, conversation_id: str
) -> bool:
    """Give one live turn's registration back. ``True`` when it was the last.

    Idempotent and safe when there is nothing to release: a caller whose turn
    was never registered, or whose conversation was already given back, gets
    ``False`` and leaves every other registration untouched. The emptied key is
    dropped so the registry cannot grow without bound for the life of the
    process, which is the other half of the limit ``A-052`` recorded.
    """
    key = (str(user_key), normalize_agent_id(agent_id))
    cid = (conversation_id or "").strip()
    if not cid:
        return False
    bucket = _ACTIVE.get(key)
    if not bucket or cid not in bucket:
        return False
    live = bucket[cid] - 1
    if live > 0:
        bucket[cid] = live
        return False
    bucket.pop(cid, None)
    if not bucket:
        _ACTIVE.pop(key, None)
    return True


def list_active_task_sessions(user_key: str, agent_id: str) -> list[str]:
    """Conversation ids this process holds a live turn on, for one seat.

    Only a live registration counts. A stored chat record is a conversation,
    not a running turn: unioning ``chat_store.list_sessions`` in here made every
    conversation in the seat report ``status="running"`` while
    ``GET /v1/cli-agents/runs/`` answered ``running: false``, and the picker
    sorts running rows first. A spawned CLI child's liveness is
    ``core.cli_run_registry.list_cli_runs`` (re-checked per read); the session
    list view unions that with these registrations.
    """
    key = (str(user_key), normalize_agent_id(agent_id))
    return [cid for cid, live in (_ACTIVE.get(key) or {}).items() if live > 0 and cid]


def clear_active_sessions() -> None:
    """Test helper."""
    _ACTIVE.clear()


def _persist_empty_task_record(
    user, user_key: str, agent_id: str, conversation_id: str
) -> str:
    """Write an empty chat-JSON record (and a Django row when the user is real).

    Returns the id that actually became a conversation, which is *not* always
    the one passed in: :func:`agent_sessions.persist_allocated_session`
    substitutes a fresh id for a retired one, and the caller has to report the
    substitute or the operator is sent to a thread that refuses every write.
    Falls back to the requested id whenever there is no real user to persist.
    """
    from swarm.core import chat_store

    try:
        chat_store.save(
            user_key,
            agent_id,
            [],
            conversation_id=conversation_id,
            session_id=conversation_id,
        )
    except Exception:
        pass
    if getattr(user, "is_authenticated", False) is not True:
        return conversation_id
    pk = getattr(user, "pk", None)
    if not isinstance(pk, int):
        return conversation_id
    try:
        from swarm.core.agent_sessions import persist_allocated_session

        row = persist_allocated_session(user, agent_id, conversation_id, empty=True)
    except Exception:
        return conversation_id
    return str(getattr(row, "conversation_id", "") or conversation_id)


def allocate_task_session(
    user,
    agent_id: str,
    *,
    task_id: str | None = None,
    new_chat_per_task: bool | None = None,
) -> TaskSession:
    """Pick the conversation id for one user task / CoS handoff / as_tool call.

    Off: deterministic ``conversation_id_for(user, agent)`` (reuse).
    On: mint a unique empty session and persist an empty record.

    Neither branch may hand back a **retired** id. ``task_id`` makes the
    on-mode id deterministic (``task-<pk>-<agent>-<task_id>``), so a named
    task re-derives the same id on every run — and once the operator empties
    the trash, or archives that thread, that id is retired: every write to it
    is refused and the read path hides it, so the task runs to completion with
    its turns dropped and nothing on screen.

    The substitution happens one step later, in
    :func:`agent_sessions.persist_allocated_session`, and this function takes
    the id it is given back from it. It cannot be done here: retirement lives
    in the database, and this is called from event-loop contexts where the
    synchronous ORM raises — the JSON write below already carries that
    constraint.

    **Allocating is not running, so this does not register.** It used to, and
    that was the limit ``A-052`` recorded: the websocket mints on connect
    (``chat/conversations_mixin.fetch_conversation``), ``POST
    /v1/agents/<id>/task-session/`` mints for the operator's New-session
    button, and every ``as_tool`` / cross-team handoff mints for a *target*
    seat whose turn is dispatched later — none of which is a turn, and none of
    which had anywhere to release. The websocket chat turn now calls
    :func:`register_active_session` on the conversation it runs on and
    :func:`release_active_session` in the same ``finally`` that closes the
    turn's bookends.
    """
    agent = normalize_agent_id(agent_id)
    on = is_new_chat_per_task(agent) if new_chat_per_task is None else bool(new_chat_per_task)
    if not on:
        cid = conversation_id_for(user, agent)
        return TaskSession(
            agent_id=agent,
            conversation_id=cid,
            new_chat_per_task=False,
            empty=False,
            resume_external=True,
            task_id=task_id or "",
        )
    cid = mint_task_conversation_id(user, agent, task_id)
    try:
        uk = user_key_for(user)
    except Exception:
        uk = "u0"
    cid = _persist_empty_task_record(user, uk, agent, cid) or cid
    return TaskSession(
        agent_id=agent,
        conversation_id=cid,
        new_chat_per_task=True,
        empty=True,
        resume_external=False,
        task_id=task_id or "",
    )


def resolve_on_mode_conversation(
    user, agent_id: str, requested_cid: str = "", *, persist: bool = True,
) -> TaskSession | None:
    """Mint a new on-mode session when ``requested_cid`` is missing or the reused default.

    Call this **before** loading a Django row or the default chat JSON. Returns
    the allocated session when we minted; ``None`` when the caller should use
    ``requested_cid`` as-is (off-mode, or an explicit task cid).
    """
    agent = normalize_agent_id(agent_id)
    if not is_new_chat_per_task(agent):
        return None
    requested = (requested_cid or "").strip()
    default_cid = conversation_id_for(user, agent)
    if requested and requested != default_cid:
        return None
    if not persist:
        # Hydration needs an isolated address, never a durable empty task.
        return TaskSession(agent_id=agent, conversation_id=mint_task_conversation_id(user, agent),
                           new_chat_per_task=True, empty=True, resume_external=False)
    return allocate_task_session(user, agent)


def messages_for_task(
    agent_id: str,
    messages: list[dict[str, Any]] | None,
    *,
    new_task: bool = True,
) -> list[dict[str, Any]]:
    """Transcript to feed a worker. On-mode new tasks start empty."""
    if new_task and is_new_chat_per_task(agent_id):
        return []
    return list(messages or [])


def continue_api_previous_response(agent_id: str, previous_response_id: str | None) -> str | None:
    """API agents: swarm owns session create.

    On-mode workers never continue ``previous_response_id`` — each invocation
    is a new ``resp_*`` with an empty prior transcript.
    """
    if not previous_response_id:
        return None
    aid = normalize_agent_id(agent_id)
    if is_new_chat_per_task(aid):
        return None
    return str(previous_response_id)
