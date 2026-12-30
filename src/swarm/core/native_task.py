"""Resolve explicit native task targets from owned Swarm conversation bindings."""

import asyncio
import threading
from dataclasses import dataclass

from rest_framework.exceptions import NotFound, ValidationError

from swarm.core import chat_store
from swarm.core.cli_sessions import sanitize_cli_session_id

NATIVE_TASK_PARAM = "strict_native_task"
MISSING_BINDING = "No matching native session is bound to this seat."


class NativeTaskRefused(RuntimeError):
    """A dispatch refusal safe to retain on the owner's job receipt."""


@dataclass(frozen=True)
class NativeTaskTarget:
    conversation_id: str
    session_id: str
    workspace: str | None
    job_id: str | None = None


def validate_exact_mode(provider: str, entry: dict) -> None:
    """Discovery and execution must agree on whether the route would start ACP."""
    from swarm.core.acp_launch import acp_launch_readiness
    from swarm.core.acp_mode import acpx_is_available, normalize_acp_mode

    mode = normalize_acp_mode(entry.get("acp_mode") or entry.get("cli_mode") or "auto")
    if provider == "omp" and mode == "raw":
        raise ValidationError("Exact OMP selection needs the live ACP session.")
    if provider != "omp" and (mode == "acp" or (
        mode != "raw" and acpx_is_available() and acp_launch_readiness(provider).get("ok")
    )):
        raise ValidationError("This ACP route cannot guarantee an exact native resume.")


def exact_provider(agent: str, configured: dict, selection: dict) -> str:
    """Resolve the same seat and provider for the picker and for job submission."""
    from swarm.core.agent_kind import resolve_chat_blueprint_id
    from swarm.core.cli_catalog import cli_from_rail_id

    if not isinstance(configured, dict):
        raise ValidationError("An exact configured CLI provider is required.")
    exact = agent.removesuffix("_agent")
    mapped = None
    if agent != "cli_agent":
        mapped = exact if exact in configured else cli_from_rail_id(agent)
    if mapped is None and resolve_chat_blueprint_id(agent) != "cli_agent":
        raise ValidationError("This seat does not support explicit native tasks.")
    provider = selection.get("provider") if "provider" in selection else mapped
    if not isinstance(provider, str) or provider not in configured:
        raise ValidationError("An exact configured CLI provider is required.")
    if mapped and mapped != provider:
        raise NotFound("No matching native session is bound to this seat.")
    return provider


def owned_conversations(user, agent: str) -> set[str]:
    from swarm.models import ChatConversation

    return set(ChatConversation.objects.filter(
        student=user, agent_id=agent, trashed_at=None, purged_at=None,
    ).values_list("conversation_id", flat=True))


def owned_records(key: str, agent: str, canonical_ids: set[str]):
    """Read each eligible transcript once, ignoring shared webhook mirrors."""
    for row in chat_store.list_sessions(key, agent):
        cid = row["conversation_id"]
        if cid not in canonical_ids:
            continue
        record = chat_store.load(
            key, agent, conversation_id=cid, session_id=row["session_id"],
            allow_shared_webhook=False,
        )
        if not record or record.get("conversation_id") != cid:
            continue
        yield cid, record


def has_readonly_history(record: dict) -> bool:
    return any(
        isinstance(event, dict) and event.get("kind") == "native_history_readonly"
        for event in record.get("ui_events", [])
    )


def checked_target(
    cid: str, record: dict, provider: str, session_id: str, live_omp=None,
    *, for_history: bool = False,
) -> NativeTaskTarget:
    from swarm.core.room_routing import conversation_has_room

    if not for_history and has_readonly_history(record):
        raise ValidationError("This imported native history is read-only.")
    if conversation_has_room(cid):
        raise ValidationError("Explicit native tasks are unavailable for shared rooms.")
    if (record.get("active_cli") or provider) != provider:
        raise ValidationError("The conversation is using a different CLI provider.")
    hop = record.get("cli_hop")
    if isinstance(hop, dict) and hop.get("pending"):
        raise ValidationError("The conversation has a pending provider handoff.")
    workspace = live_omp[1] if live_omp else record["cli_session_workspaces"].get(provider)
    return NativeTaskTarget(cid, session_id, workspace)


def resolve_native_task(user, agent: str, provider: str, session_id: str, *, for_history: bool = False) -> NativeTaskTarget:
    if not isinstance(session_id, str) or sanitize_cli_session_id(session_id) != session_id:
        raise ValidationError("A valid native session id is required.")
    key = chat_store.user_key_for(user)
    if not user.is_authenticated or not user.is_active or key == chat_store.OWNERLESS_USER_KEY:
        raise NotFound(MISSING_BINDING)

    # Start with the seat's owned Swarm records. Do not consult the provider's
    # store, the default selection, old recents or shared webhook mirrors.
    canonical_ids = owned_conversations(user, agent)
    # OMP lives in the owning ACP pool. Native ACP identifiers must never
    # be copied to the raw provider resume store.
    live_omp = None
    if provider == "omp":
        from swarm.core.acp_adapter import owned_omp_workspace

        live_omp = owned_omp_workspace(key, agent, session_id)
        if live_omp is None or live_omp[0] not in canonical_ids:
            raise NotFound("No unique, available live OMP binding for this seat.")

    matches = []
    for cid, record in owned_records(key, agent, canonical_ids):
        if live_omp and cid == live_omp[0]:
            if record["cli_sessions"].get(provider) not in (None, "", session_id):
                raise ValidationError("The live session differs from the stored binding.")
            if record["cli_session_workspaces"].get(provider) not in (None, "", live_omp[1]):
                raise ValidationError("The live workspace differs from the stored binding.")
        if (live_omp and cid == live_omp[0]) or record["cli_sessions"].get(provider) == session_id:
            matches.append((cid, record))
            if len(matches) > 1:
                raise ValidationError("Native session binding is ambiguous for this seat.")
    if live_omp and not matches:
        matches.append((live_omp[0], {}))
    if not matches or (live_omp and matches[0][0] != live_omp[0]):
        raise NotFound(MISSING_BINDING)
    cid, record = matches[0]
    return checked_target(cid, record, provider, session_id, live_omp, for_history=for_history)


# A pooled process outlives individual jobs. Stop only this job's coroutine,
# including while it waits for the event loop that owns the live client.
_OMP_JOBS: dict[str, tuple[asyncio.Task, threading.Event]] = {}
_OMP_LOCK = threading.Lock()


def stop_omp_job(job_id: str) -> str:
    with _OMP_LOCK:
        entry = _OMP_JOBS.get(job_id)
        if entry is None:
            return "not_running"
        turn, stopped = entry
        if not stopped.is_set():
            stopped.set()
            try:
                turn.get_loop().call_soon_threadsafe(turn.cancel)
            except RuntimeError:
                pass
        return "requested"


async def run_omp_job(target: NativeTaskTarget, config, prompt: str, **scope):
    """Register before the final DB read to cover cancellation during filtering."""
    from channels.db import database_sync_to_async

    from swarm.core.acp_adapter import AcpAdapter
    from swarm.models import ChatJob

    job_id = target.job_id
    if not job_id or not target.workspace:
        raise NativeTaskRefused("The live session requires a job and a workspace.")
    stopped = threading.Event()

    async def dispatch():
        active = await database_sync_to_async(
            ChatJob.objects.filter(pk=job_id, status="running", cancel_requested=False).exists
        )()
        if not active or stopped.is_set():
            raise NativeTaskRefused("The native job is no longer active.")
        adapter = AcpAdapter(
            config, conversation_id=target.conversation_id, exact_stop=stopped, **scope,
        )
        return await adapter.run(
            prompt, workdir=target.workspace, session_id=target.session_id, session_mode="exact",
        )

    with _OMP_LOCK:
        if job_id in _OMP_JOBS:
            raise NativeTaskRefused("The native job is already active.")
        turn = asyncio.create_task(dispatch())
        _OMP_JOBS[job_id] = turn, stopped
    try:
        return await turn
    except asyncio.CancelledError:
        if stopped.is_set():
            raise NativeTaskRefused("The native job was stopped.") from None
        raise
    finally:
        with _OMP_LOCK:
            _OMP_JOBS.pop(job_id, None)
