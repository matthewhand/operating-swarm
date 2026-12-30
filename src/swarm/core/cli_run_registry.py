"""Bounded repair of the CLI run-owner ContextVar binding.

A ``ContextVar`` token can only be reset from the context that created it. An
async generator its consumer abandons is finalised by whoever closes it, which
is routinely another context: ``responses_views._consume_blueprint`` stops
iterating on the final chunk and the loop's shutdown hook then closes the
suspended ``CliAgentBlueprint.run`` on a task of its own.

The owner is therefore held **by reference** in a small mutable holder, so the
finalisation clears the payload in the context that bound it too. Same shape as
``core.speaker_attribution.SpeakerPointer``, for the same reason.
"""

from __future__ import annotations

import contextvars
import logging
import os
import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any

from swarm.core.cli_adapter import TERM_GRACE
from swarm.core.proc import (
    PROCESS_GROUP_ERRORS,
)
from swarm.core.proc import (
    group_id as get_pgid,
)
from swarm.core.proc import (
    kill_tree as kill_pg,
)
from swarm.core.proc import (
    termination_signals as terminate_signals,
)
from swarm.core.process_group import nt_pid_alive

logger = logging.getLogger(__name__)


class RunOwner:
    """One bound CLI turn owner, as mutable state held by reference.

    A ``ContextVar`` decides *which* turn a nested ``stream_run`` belongs to; the
    value it holds decides whether that binding is still live. Those are
    different jobs, and the second one cannot be done with ``Token.reset``:
    the token refuses a context other than the one that created it, so a
    finalisation from elsewhere could only fail or lie. Measured on this
    revision before the repair, through ``asgiref.sync.async_to_sync`` -- the
    bridge a synchronous Django view uses -- the caller's context kept
    ``{'user_key': 'u1', 'agent_id': 'echo_agent', 'conversation_id': 't1'}``
    after the turn finished, and a second turn in that same context read it.

    Clearing ``value`` works from any context, because every context that can
    observe the binding holds this same object. The token is still reset when
    the reset happens where the token lives, so a same-context finalisation
    leaves nothing behind in the ``ContextVar`` itself rather than a dead frame.
    """

    __slots__ = ("value", "token")

    def __init__(self, value: dict[str, str] | None) -> None:
        #: The owner this turn registered its children under; ``None`` once the
        #: turn has unbound, whether or not the unbind could reach its context.
        self.value = value
        #: Set by :func:`bind_run_owner`; ``None`` for a holder nobody bound.
        self.token: contextvars.Token[RunOwner | None] | None = None


#: Bound for the duration of a CLI blueprint turn so nested adapter.run /
#: consensus panelists register under the same rail agent.
_current_owner: contextvars.ContextVar[RunOwner | None] = contextvars.ContextVar(
    "cli_run_owner", default=None
)

_lock = threading.Lock()
_runs: dict[str, CliRun] = {}
_turn_claims: dict[tuple[str, str], tuple[int, bool]] = {}


@dataclass
class CliRun:
    """One tracked CLI subprocess group."""

    token: str
    user_key: str
    agent_id: str
    conversation_id: str
    pid: int
    pgid: int
    started_at: float = field(default_factory=time.monotonic)
    terminated: bool = False
    job_id: str | None = None


def reset_cli_run_registry() -> None:
    """Drop all tracked runs (tests). Does not signal processes."""
    with _lock:
        _runs.clear()


def run_owner_from_params(params: dict[str, Any] | None) -> dict[str, str]:
    """Build a registry owner from chat/blueprint request params."""
    raw = params if isinstance(params, dict) else {}
    user_key = str(raw.get("user_key") or "u0").strip() or "u0"
    agent_id = str(raw.get("agent_id") or raw.get("agent") or "cli_agent").strip() or "cli_agent"
    conversation_id = str(raw.get("conversation_id") or "").strip()
    return {
        "user_key": user_key,
        "agent_id": agent_id,
        "conversation_id": conversation_id,
    }


def bind_run_owner(owner: dict[str, str] | None) -> RunOwner:
    """Bind owner for nested ``stream_run`` calls on this task."""
    binding = RunOwner(owner)
    binding.token = _current_owner.set(binding)
    return binding


def reset_run_owner(binding: RunOwner | None) -> None:
    """Unbind the owner this turn bound, from whatever context runs this.

    The payload is cleared first and unconditionally, because that is the part
    another context can still reach. The token reset then runs only where it can
    succeed; where it cannot, the restore has already happened by reference.

    A generator's ``finally`` must not raise: during a cancellation an exception
    here **replaces** the ``CancelledError`` and leaves the turn's outcome
    unreported, which is how this reached production in the first place.
    """
    if binding is None:
        return
    binding.value = None
    token = binding.token
    if token is None:
        return
    try:
        _current_owner.reset(token)
    except ValueError:
        # Created in another context: the by-reference clear above is the
        # restore. Writing anything into *this* context would be wrong -- it is
        # not the context that bound the owner, and clearing it here could
        # unbind an unrelated turn's owner.
        logger.debug("cli run owner unbound from a foreign finalisation context")


def current_run_owner() -> dict[str, str] | None:
    """The live owner for this turn, or ``None`` -- including for a stale frame.

    A context that still holds a holder whose ``value`` is ``None`` is reporting
    a turn that has ended, and reporting it as an owner would attribute the next
    turn's children to the previous turn's seat, user and conversation.
    """
    binding = _current_owner.get()
    return binding.value if binding is not None else None


@contextmanager
def claim_cli_turn(owner: dict[str, str], *, exact: bool) -> Iterator[bool]:
    """Exclude strict continuations from other CLI turns on one owned thread."""
    key = (owner["user_key"], owner["conversation_id"])
    if not key[1]:
        yield not exact
        return

    with _lock:
        count, exclusive = _turn_claims.get(key, (0, False))
        admitted = not exclusive and not (exact and count)
        if admitted:
            _turn_claims[key] = (count + 1, exact)
    try:
        yield admitted
    finally:
        if admitted:
            with _lock:
                count, exclusive = _turn_claims[key]
                if count == 1:
                    del _turn_claims[key]
                else:
                    _turn_claims[key] = (count - 1, exclusive)


def register_cli_run(
    *,
    user_key: str,
    agent_id: str,
    conversation_id: str = "",
    pid: int,
    pgid: int | None = None,
    job_id: str | None = None,
) -> str | None:
    """Track a swarm-spawned CLI child. Returns a token, or None if unsafe."""
    if not pid or pid <= 1:
        return None
    try:
        resolved = get_pgid(pid) if pgid is None else int(pgid)
    except (*PROCESS_GROUP_ERRORS, TypeError, ValueError):
        return None
    if resolved <= 1:
        return None
    token = uuid.uuid4().hex
    run = CliRun(
        token=token,
        user_key=str(user_key or "u0"),
        agent_id=str(agent_id or "cli_agent"),
        conversation_id=str(conversation_id or ""),
        pid=int(pid),
        pgid=resolved,
        job_id=job_id,
    )
    with _lock:
        _runs[token] = run
    return token


def unregister_cli_run(token: str | None) -> bool:
    """Remove a tracked run. Returns True if it had been marked user-terminated."""
    if not token:
        return False
    with _lock:
        run = _runs.pop(token, None)
    return bool(run and run.terminated)


def was_user_terminated(token: str | None) -> bool:
    if not token:
        return False
    with _lock:
        run = _runs.get(token)
        return bool(run and run.terminated)


def _process_alive(pid: int) -> bool:
    if not pid or pid <= 1:
        return False
    # Windows waitpid ignores WNOHANG and blocks. os.kill(pid, 0) is
    # CTRL_C_EVENT, so a status poll would either hang or hide the run
    # before rail Terminate could signal it.
    if os.name == "nt":
        return nt_pid_alive(pid)
    # Reap our own zombies so kill(pid, 0) is not a false positive.
    try:
        waited, _status = os.waitpid(pid, os.WNOHANG)
        if waited == pid:
            return False
    except ChildProcessError:
        pass
    except OSError:
        return False
    try:
        os.kill(pid, 0)
        return True
    except (ProcessLookupError, PermissionError, OSError):
        return False


def _pgid_still_ours(run: CliRun) -> bool:
    try:
        return get_pgid(run.pid) == run.pgid
    except PROCESS_GROUP_ERRORS:
        return False


def _matches(
    run: CliRun,
    *,
    user_key: str,
    agent_id: str,
    conversation_id: str | None,
) -> bool:
    if run.user_key != user_key or run.agent_id != agent_id:
        return False
    if conversation_id:
        return run.conversation_id == conversation_id
    return True


def list_cli_runs(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str | None = None,
    job_id: str | None = None,
) -> list[CliRun]:
    """Alive registered runs for this user/agent (optional conversation)."""
    with _lock:
        candidates = [
            run
            for run in _runs.values()
            if _matches(run, user_key=user_key, agent_id=agent_id, conversation_id=conversation_id)
            and (job_id is None or run.job_id == job_id)
        ]
    return [run for run in candidates if _process_alive(run.pid) and _pgid_still_ours(run)]


def is_cli_run_running(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str | None = None,
) -> bool:
    return bool(list_cli_runs(user_key, agent_id, conversation_id=conversation_id))


def terminate_process_group(pid: int, pgid: int) -> bool:
    """Kill a registered process tree. Never signals pid/pgid <= 1.

    POSIX: SIGTERM, wait up to ``TERM_GRACE`` (5s), then SIGKILL.
    Windows: ``taskkill /T /F`` on the spawn pid (children included).
    """
    if not pid or pid <= 1 or not pgid or pgid <= 1:
        return False
    try:
        if get_pgid(pid) != pgid:
            return False
    except PROCESS_GROUP_ERRORS:
        return False
    sent = False
    for sig in terminate_signals():
        try:
            # kill_tree takes the spawn pid and resolves the group itself.
            # The check above already proved this pid still owns `pgid`.
            kill_pg(pid, sig)
            sent = True
        except PROCESS_GROUP_ERRORS:
            return sent
        deadline = time.monotonic() + TERM_GRACE
        while time.monotonic() < deadline:
            if not _process_alive(pid):
                return True
            time.sleep(0.05)
    return sent


def terminate_cli_runs(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str | None = None,
    job_id: str | None = None,
) -> str:
    """Kill registered CLI group(s), scoped to a job when one is supplied."""
    runs = list_cli_runs(user_key, agent_id, conversation_id=conversation_id, job_id=job_id)
    if not runs:
        return "not_running"
    killed = False
    for run in runs:
        with _lock:
            tracked = _runs.get(run.token)
            if tracked is not None:
                tracked.terminated = True
        if terminate_process_group(run.pid, run.pgid):
            killed = True
    return "terminated" if killed else "not_running"
