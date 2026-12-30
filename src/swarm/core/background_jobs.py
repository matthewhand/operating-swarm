"""Background jobs for slow API agent tool calls (Issue #2361).

When an API-managed agent executes a tool call that exceeds a threshold or
when detached by the user (Ctrl-B or UI control), the execution moves to the
background. The LLM immediately receives a synthetic tool result naming the
job ID, and receives tools (job_status, job_output, job_list, job_wait, job_kill)
to poll and control the job. When finished, a completion notice is surfaced on
the agent's next turn.
"""

from __future__ import annotations

import asyncio
import functools
import copy
import inspect
import json
import logging
import math
import os
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from contextvars import ContextVar
from typing import Any, Callable

from agents.tool import FunctionTool, function_tool
from channels.db import database_sync_to_async

from swarm.tool_executor import emit_tool_status, redact_sensitive_data

logger = logging.getLogger(__name__)

# Constants
MAX_OUTPUT_BYTES = 512 * 1024  # 512 KB
DEFAULT_WAIT_TIMEOUT_S = 30.0
DEFAULT_JOB_LIFETIME_S = 3600.0  # 1 hour
DEFAULT_BACKGROUND_THRESHOLD_ENV = "SWARM_TOOL_BACKGROUND_TIMEOUT_S"

NON_BACKGROUNDABLE_TOOLS = frozenset({
    "ask_user",
    "submit_gate_verdict",
    "submit_belay_verdict",
    "submit_classifier_verdict",
    "handoff",
    "job_status",
    "job_output",
    "job_list",
    "job_wait",
    "job_kill",
    "message_status",
    "wait_message",
})


@dataclass
class BackgroundJob:
    """A backgrounded tool execution job owned by the session/agent."""

    job_id: str
    tool_name: str
    tool_call_id: str
    agent_id: str = ""
    session_id: str = ""
    args: dict[str, Any] = field(default_factory=dict)
    status: str = "running"  # running, finished, failed, killed, timed_out
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    exit_code: int | None = None
    output_buffer: str = ""
    result: Any = None
    error: str | None = None
    task: asyncio.Task | None = None
    detach_event: asyncio.Event = field(default_factory=asyncio.Event)
    detach_requested: bool = False
    completed_event: asyncio.Event = field(default_factory=asyncio.Event)
    backgrounded: bool = False
    notified: bool = False
    backgroundable: bool = False

    work_scope: str | None = None
    wake_route: dict[str, Any] = field(default_factory=dict)

    def append_output(self, text: str) -> None:
        """Append text to the job's output buffer with sensitive data redaction and size bounds."""
        if not text:
            return
        redacted = str(redact_sensitive_data(text))
        combined = self.output_buffer + redacted
        encoded = combined.encode("utf-8", "replace")
        if len(encoded) > MAX_OUTPUT_BYTES:
            marker = b"\n[... output truncated ...]\n"
            half = (MAX_OUTPUT_BYTES - len(marker)) // 2
            combined = (encoded[:half].decode("utf-8", "ignore") + marker.decode()
                        + encoded[-half:].decode("utf-8", "ignore"))
        self.output_buffer = combined

    def finish(self, result: Any = None, error: str | None = None, exit_code: int | None = None, *, signal: bool = True) -> None:
        """Mark the job as finished or failed."""
        if self.status != "running":
            return
        self.finished_at = time.time()
        self.result = None  # Only the bounded, redacted result is retained.
        if isinstance(result, subprocess.CompletedProcess):
            exit_code = result.returncode
            result = {"stdout": result.stdout, "stderr": result.stderr}
        self.error = str(redact_sensitive_data(error)) if error else None
        if error:
            self.status = "failed"
            self.exit_code = exit_code
            self.append_output(f"\n[Error: {error}]")
        else:
            self.status = "failed" if exit_code not in (None, 0) else "finished"
            self.exit_code = exit_code
            if result is not None:
                res_str = result if isinstance(result, str) else json.dumps(result, default=str)
                self.append_output(f"\n{res_str}")
        if signal:
            self.completed_event.set()

    def kill(self) -> None:
        """Kill the running job."""
        if self.status != "running":
            return
        self.status = "cancel_requested"
        self.exit_code = None
        if self.task is not None and not self.task.done():
            self.task.get_loop().call_soon_threadsafe(self.task.cancel)
        self.append_output("\n[Cancellation requested; external work may continue.]")

    def cancelled(self, *, signal: bool = True) -> None:
        self.status = "cancelled"
        self.exit_code = None
        self.finished_at = time.time()
        if signal:
            self.completed_event.set()


class BackgroundJobManager:
    """Manages background jobs per session and agent."""

    def __init__(self, *, durable: bool = False) -> None:
        self.durable = durable
        self.worker_id = uuid.uuid4().hex
        self._jobs: dict[str, BackgroundJob] = {}
        self._inflight: dict[tuple[str, str], BackgroundJob] = {}
        self._calls: dict[tuple[str, str], str] = {}
        self._lock = threading.Lock()

    def create_job(
        self, tool_name: str, tool_call_id: str, agent_id: str = "",
        session_id: str = "", args: dict[str, Any] | None = None,
        backgroundable: bool = False,
    ) -> BackgroundJob:
        from swarm.core.coordination import active_direct_scope, active_direct_identity

        scope = active_direct_scope()
        identity = active_direct_identity()
        if not scope or not identity:
            raise PermissionError("Background tools require an authenticated direct conversation")
        _, bound_agent, bound_session = identity
        # Factories attach the recipe id (chatbot) while this authenticated
        # conversation belongs to a rail seat (api_agent). Accept only the exact
        # server resolver's recipe for the already-admitted seat, never another
        # arbitrary agent or caller-supplied identity.
        from swarm.core.agent_kind import resolve_chat_blueprint_id
        recipe = resolve_chat_blueprint_id(bound_agent)
        if agent_id not in ("", bound_agent, recipe) or session_id not in ("", bound_session):
            raise PermissionError("Background tool identity differs from the admitted conversation")
        key = (scope, tool_call_id)
        self.cleanup_expired()
        with self._lock:
            if key in self._calls:
                raise ValueError("Tool call was already admitted; inspect the existing job instead")
            job = BackgroundJob(
                job_id=f"job_{uuid.uuid4().hex}",
                tool_name=tool_name,
                tool_call_id=tool_call_id,
                work_scope=scope,
                agent_id=bound_agent,
                session_id=bound_session,
                backgroundable=backgroundable,
            )  # Never retain tool arguments.
            from swarm.core.background_idle_wake import origin
            job.wake_route = dict(origin())
            self._jobs[job.job_id] = job
            self._inflight[key] = job
            self._calls[key] = job.job_id
            return job

    def discard_unstarted(self, job: BackgroundJob) -> None:
        key = (job.work_scope, job.tool_call_id)
        with self._lock:
            if self._inflight.get(key) is job and job.task is None:
                self._inflight.pop(key)
                self._jobs.pop(job.job_id, None)
                self._calls.pop(key, None)

    @staticmethod
    def _scope(scope=None):
        from swarm.core.coordination import active_direct_scope
        return scope or active_direct_scope()

    @staticmethod
    def _record(row, scope):
        status = row.status
        if status in ("running", "cancel_requested"):
            # Another process's coroutine cannot be observed or controlled here.
            status = ("worker_unverified" if row.lease_expires_at > time.time()
                      else "interrupted_or_unavailable")
        job = BackgroundJob(
            job_id=row.pk, tool_name=row.tool_name, tool_call_id=row.tool_call_id,
            agent_id=row.agent_id, session_id=row.conversation_id, work_scope=scope,
            status=status, started_at=row.started_at, finished_at=row.finished_at,
            exit_code=row.exit_code, output_buffer=row.output, error=row.error or None,
            backgrounded=row.backgrounded, notified=row.notice_claimed,
        )
        if status not in ("running", "cancel_requested"):
            job.completed_event.set()
        return job

    def get_job(self, job_id: str, *, scope=None) -> BackgroundJob | None:
        if not isinstance(job_id, str) or not job_id.strip():
            return None
        from swarm.core.coordination import active_direct_identity
        scope = self._scope(scope)
        if not scope:
            return None
        with self._lock:
            job = self._jobs.get(job_id)
            local = job if job and job.work_scope == scope else None
        if self.durable:
            from swarm.core import tool_job_store
            rows = tool_job_store.load(active_direct_identity(), job_id)
            if rows:
                return local or self._record(rows[0], scope)
            return None
        if local:
            return local
        return None

    def get_inflight(self, tool_call_id: str, *, scope=None) -> BackgroundJob | None:
        scope = self._scope(scope)
        with self._lock:
            return self._inflight.get((scope, tool_call_id)) if scope else None

    def pop_inflight(self, tool_call_id: str, *, scope=None) -> BackgroundJob | None:
        scope = self._scope(scope)
        with self._lock:
            return self._inflight.pop((scope, tool_call_id), None) if scope else None

    def list_jobs(self, session_id: str = "", agent_id: str = "", *, scope=None, identity=None) -> list[BackgroundJob]:
        from swarm.core.coordination import active_direct_identity
        scope = self._scope(scope)
        if not scope:
            return []
        with self._lock:
            jobs = {j.job_id: j for j in self._jobs.values() if j.work_scope == scope}
        if self.durable:
            from swarm.core import tool_job_store
            jobs = {row.pk: jobs.get(row.pk) or self._record(row, scope)
                    for row in tool_job_store.load(identity or active_direct_identity())}
        return [j for j in jobs.values() if (not session_id or session_id == j.session_id)
                and (not agent_id or agent_id == j.agent_id)]

    def detach(self, call_id_or_job_id: str | None = None, session_id: str = "", *, scope=None) -> BackgroundJob | None:
        """Accept only an admitted scoped eligible call. An implicit request must be unambiguous."""
        scope = self._scope(scope)
        if not scope or not isinstance(call_id_or_job_id, str) or not call_id_or_job_id.strip():
            return None
        with self._lock:
            candidates = [j for (key_scope, _), j in self._inflight.items()
                          if key_scope == scope and j.backgroundable and j.status == "running"
                          and not j.detach_requested
                          and (not session_id or j.session_id == session_id)
                          and (not call_id_or_job_id or call_id_or_job_id in (j.job_id, j.tool_call_id))]
            if len(candidates) != 1:
                return None
            job = candidates[0]
            job.detach_requested = True
            # A socket can run on a different event loop from the tool task.
            if job.task is not None:
                job.task.get_loop().call_soon_threadsafe(job.detach_event.set)
            else:
                job.detach_event.set()
            return job

    def kill_job(self, job_id: str) -> BackgroundJob | None:
        job = self.get_job(job_id)
        if job is not None and job.backgrounded and job.status == "running":
            job.kill()
            if self.durable:
                from swarm.core import tool_job_store
                from swarm.core.coordination import active_direct_identity
                tool_job_store.cancellation_requested(active_direct_identity(), job, self.worker_id)
        return job

    def get_pending_completions(self, session_id: str = "", agent_id: str = "") -> list[BackgroundJob]:
        scope = self._scope()
        if not scope:
            return []
        with self._lock:
            completed = []
            for j in self._jobs.values():
                if (j.work_scope == scope and j.backgrounded and j.completed_event.is_set()
                        and not j.notified and (not session_id or j.session_id == session_id)
                        and (not agent_id or j.agent_id == agent_id)):
                    j.notified = True
                    completed.append(j)
            return completed

    def cleanup_session(self, session_id: str, *, scope=None) -> None:
        scope = self._scope(scope)
        if not scope or not session_id:
            return
        with self._lock:
            for jid, job in list(self._jobs.items()):
                if job.work_scope == scope and job.session_id == session_id:
                    if job.status == "running":
                        job.kill()
                    self._jobs.pop(jid, None)
                    self._inflight.pop((scope, job.tool_call_id), None)

    def cleanup_expired(self, max_age_s: float = DEFAULT_JOB_LIFETIME_S) -> None:
        """Clean up finished jobs older than max_age_s."""
        now = time.time()
        with self._lock:
            expired = [
                jid
                for jid, job in self._jobs.items()
                if job.completed_event.is_set() and (now - (job.finished_at or job.started_at)) > max_age_s
            ]
            for jid in expired:
                job = self._jobs.pop(jid, None)
                if self.durable and job:
                    self._calls.pop((job.work_scope, job.tool_call_id), None)

    def reset(self) -> None:
        """Reset all jobs (for test isolation)."""
        with self._lock:
            for job in self._jobs.values():
                if job.status == "running":
                    job.kill()
            self._jobs.clear()
            self._inflight.clear()
            self._calls.clear()


_GLOBAL_JOB_MANAGER: BackgroundJobManager | None = None
_GLOBAL_LOCK = threading.Lock()


def get_job_manager() -> BackgroundJobManager:
    """Return the global BackgroundJobManager instance."""
    global _GLOBAL_JOB_MANAGER
    with _GLOBAL_LOCK:
        if _GLOBAL_JOB_MANAGER is None:
            _GLOBAL_JOB_MANAGER = BackgroundJobManager(durable=True)
        return _GLOBAL_JOB_MANAGER


def set_job_manager(manager: BackgroundJobManager | None) -> None:
    """Set or reset the global BackgroundJobManager instance."""
    global _GLOBAL_JOB_MANAGER
    _GLOBAL_JOB_MANAGER = manager


# ---------------------------------------------------------------------------
# Background job agent tools
# ---------------------------------------------------------------------------

def job_list() -> str:
    """List background jobs with status, elapsed time, and exit codes."""
    manager = get_job_manager()
    jobs = manager.list_jobs()
    from swarm.core.background_idle_wake import target
    if target() is not None:
        jobs=[j for j in jobs if j.job_id in target()]
    data = [
        {
            "job_id": j.job_id,
            "tool_name": j.tool_name,
            "status": j.status,
            "elapsed_s": round((j.finished_at or time.time()) - j.started_at, 2),
            "exit_code": j.exit_code,
            "error": j.error,
        }
        for j in jobs
    ]
    return json.dumps(data)


def job_status(job_id: str) -> str:
    """Get the current status, elapsed time, and exit code of a background job.

    Args:
        job_id: The ID of the background job (e.g. 'job_12345678').
    """
    from swarm.core.background_idle_wake import target
    job_id=str(job_id or "").strip()
    if target() is not None and job_id not in target():
        return json.dumps({"error":"Job not in this completion wake."})
    manager = get_job_manager()
    j = manager.get_job(job_id)
    if j is None:
        return json.dumps({"error": f"Job '{job_id}' not found."})
    return json.dumps({
        "job_id": j.job_id,
        "tool_name": j.tool_name,
        "status": j.status,
        "elapsed_s": round((j.finished_at or time.time()) - j.started_at, 2),
        "exit_code": j.exit_code,
        "error": j.error,
    })


def job_output(job_id: str, offset: int = 0, tail: int | None = None) -> str:
    """Read captured output from a background job with pagination or tail slicing.

    Args:
        job_id: The ID of the background job.
        offset: Byte offset into the output buffer (defaults to 0).
        tail: If specified, return the last N lines of output instead of offset.
    """
    from swarm.core.background_idle_wake import target
    job_id=str(job_id or "").strip()
    if target() is not None and job_id not in target():
        return json.dumps({"error":"Job not in this completion wake."})
    manager = get_job_manager()
    j = manager.get_job(job_id)
    if j is None:
        return json.dumps({"error": f"Job '{job_id}' not found."})
    raw = j.output_buffer.encode("utf-8", "replace")
    if tail is not None and tail > 0:
        chunk = b"".join(raw.splitlines(keepends=True)[-tail:])
        offset = max(0, len(raw) - len(chunk))
    else:
        offset = min(max(0, offset), len(raw))
        chunk = raw[offset:offset + 64 * 1024]
        # Do not split a multibyte codepoint at the outgoing chunk boundary.
        while chunk and offset + len(chunk) < len(raw) and raw[offset + len(chunk)] & 0xC0 == 0x80:
            chunk = chunk[:-1]
    return json.dumps({
        "job_id": j.job_id,
        "status": j.status,
        "total_bytes": len(raw),
        "offset": offset,
        "next_offset": offset + len(chunk),
        "output": chunk.decode("utf-8", "replace"),
        "eof": (offset + len(chunk)) >= len(raw),
    })


async def job_wait(job_id: str, timeout_s: float = DEFAULT_WAIT_TIMEOUT_S) -> str:
    """Wait for a background job to complete, up to timeout_s seconds.

    Args:
        job_id: The ID of the background job.
        timeout_s: Maximum seconds to wait (default 30).
    """
    manager = get_job_manager()
    target = str(job_id or "").strip()
    if manager.durable:
        j = await database_sync_to_async(manager.get_job)(target)
    else:
        j = manager.get_job(target)
    if j is None:
        return json.dumps({"error": f"Job '{job_id}' not found."})
    if j.completed_event.is_set():
        return json.dumps({
            "job_id": j.job_id,
            "status": j.status,
            "exit_code": j.exit_code,
            "elapsed_s": round((j.finished_at or time.time()) - j.started_at, 2),
        })
    try:
        # The job may be running on a socket loop other than this turn.
        seconds = float(timeout_s)
        if not math.isfinite(seconds):
            seconds = DEFAULT_WAIT_TIMEOUT_S
        deadline = time.monotonic() + min(max(seconds, 0), 300)
        while not j.completed_event.is_set():
            if time.monotonic() >= deadline:
                raise TimeoutError
            await asyncio.sleep(min(0.1, max(0, deadline - time.monotonic())))
        return json.dumps({
            "job_id": j.job_id,
            "status": j.status,
            "exit_code": j.exit_code,
            "elapsed_s": round((j.finished_at or time.time()) - j.started_at, 2),
        })
    except TimeoutError:
        return json.dumps({
            "job_id": j.job_id,
            "status": j.status,
            "timed_out": True,
            "elapsed_s": round(time.time() - j.started_at, 2),
        })


def job_kill(job_id: str) -> str:
    """Terminate a running background job.

    Args:
        job_id: The ID of the background job to kill.
    """
    manager = get_job_manager()
    j = manager.get_job(str(job_id or "").strip())
    if j is None:
        return json.dumps({"error": f"Job '{job_id}' not found."})
    if not j.backgrounded or j.status != "running":
        return json.dumps({"job_id": j.job_id, "status": j.status, "error": "No cancellable detached execution."})
    manager.kill_job(j.job_id)
    return json.dumps({
        "job_id": j.job_id,
        "status": j.status,
        "exit_code": j.exit_code,
    })


def _database_tool(fn):
    # SDK sync functions execute on the event loop. Keep its introspected
    # signature but offload the Django DB query safely.
    @functools.wraps(fn)
    async def wrapped(*args, **kwargs):
        return await database_sync_to_async(fn)(*args, **kwargs)
    return function_tool(wrapped)


def get_background_job_tools() -> list[FunctionTool]:
    """The five scoped background-job management tools."""
    return [_database_tool(job_list), _database_tool(job_status),
            _database_tool(job_output), function_tool(job_wait), _database_tool(job_kill)]


# ---------------------------------------------------------------------------
# Tool wrapping & detach mechanics
# ---------------------------------------------------------------------------

def is_tool_backgroundable(tool: Any) -> bool:
    """Check whether a tool can be moved to the background."""
    name = getattr(tool, "name", None) or getattr(tool, "__name__", "")
    if name in NON_BACKGROUNDABLE_TOOLS:
        return False
    if getattr(tool, "backgroundable", False) is not True:
        return False
    return True


def wrap_tool_for_backgrounding(
    tool: Any,
    agent_id: str = "",
    session_id: str = "",
    default_timeout: float | None = None,
    *, start_background: bool = False,
) -> Any:
    """Wrap a FunctionTool (or callable) so long calls can detach to the background."""
    if not is_tool_backgroundable(tool) or getattr(tool, "tool_input_guardrails", None) or getattr(tool, "tool_output_guardrails", None):
        return tool

    target_tool = copy.copy(tool)
    if not isinstance(target_tool, FunctionTool) and callable(target_tool):
        try:
            target_tool = function_tool(target_tool)
        except Exception:
            return tool

    if not isinstance(target_tool, FunctionTool):
        return tool

    original_invoke = target_tool.on_invoke_tool
    tool_name = target_tool.name

    @functools.wraps(original_invoke)
    async def wrapped_invoke(tool_context: Any, args_str: str) -> Any:
        call_id = getattr(tool_context, "tool_call_id", None)
        from swarm.core.coordination import active_direct_scope, active_direct_identity
        from swarm.core.job_lifecycle import current_job_id
        if current_job_id() is not None:
            # Durable whole-turn workers currently use asyncio.run(), whose loop
            # cancels pending tasks at exit. Never promise nested detach survives.
            if start_background:
                return json.dumps({"error": "Nested tool backgrounding is not supported by this transient turn worker."})
            return await original_invoke(tool_context, args_str)
        scope = active_direct_scope()
        identity = active_direct_identity()
        if not scope:
            if start_background:
                return json.dumps({"error": "Background tools require an authenticated direct conversation."})
            return await original_invoke(tool_context, args_str)
        if not isinstance(call_id, str) or not call_id.strip():
            return json.dumps({"error": "Tool was not run: no stable SDK call identity."})
        manager = get_job_manager()
        try:
            job = manager.create_job(
                tool_name=target_tool.name, tool_call_id=str(call_id),
                agent_id=agent_id, session_id=session_id, backgroundable=True,
            )
        except (ValueError, PermissionError) as exc:
            return json.dumps({"error": str(exc)})

        if manager.durable:
            from swarm.core import tool_job_store
            try:
                admitted = await database_sync_to_async(tool_job_store.reserve)(identity, job, manager.worker_id)
            except asyncio.CancelledError:
                # Reservation may have committed in the database thread, but
                # this process never created a worker. Its lease can expire.
                manager.discard_unstarted(job)
                raise
            except Exception:
                logger.exception("Could not reserve durable tool receipt")
                admitted = False
            if not admitted:
                manager.pop_inflight(str(call_id), scope=scope)
                job.finish(error="Durable receipt was not admitted; tool was not executed.")
                return json.dumps({"error": "Tool was not run: durable receipt could not be admitted or is a duplicate."})

        # Resolve threshold: tool attribute > default_timeout arg > environment
        threshold = getattr(target_tool, "background_timeout_s", None)
        if threshold is None:
            threshold = default_timeout
        if threshold is None:
            env_val = os.environ.get(DEFAULT_BACKGROUND_THRESHOLD_ENV)
            if env_val:
                try:
                    threshold = float(env_val)
                except ValueError:
                    threshold = None

        policy = getattr(target_tool, "background_decision_policy", None)
        if policy is not None:
            threshold = policy.after_seconds
        elif getattr(target_tool, "background_decision_opt_in", False) is True:
            # Explicitly selected classifier but config is absent/invalid: manual only.
            threshold = None
        timeout_to_use = 0 if start_background else threshold if (threshold is not None and threshold > 0) else None

        # The worker records terminal metadata before its task completes. This
        # is not a replayable queue; a crashed worker leaves an unverified receipt.
        async def record_completion():
            if manager.durable:
                try:
                    recorded = await database_sync_to_async(tool_job_store.complete)(identity, job, manager.worker_id)
                    if not recorded:
                        job.status = "result_not_persisted"
                except Exception:
                    job.status = "result_not_persisted"
                    logger.exception("Background tool completion could not be persisted")
            job.completed_event.set()

        async def heartbeat():
            while True:
                await asyncio.sleep(15)
                try:
                    if not await database_sync_to_async(tool_job_store.touch)(identity, job, manager.worker_id):
                        return
                except Exception:
                    logger.exception("Background tool lease could not be refreshed")
                    return

        async def execute():
            pulse = asyncio.create_task(heartbeat()) if manager.durable else None
            try:
                result = await original_invoke(tool_context, args_str)
                if job.status == "cancel_requested":
                    job.status = "running"
                job.finish(result=result, signal=not manager.durable)
                await record_completion()
                return result
            except asyncio.CancelledError:
                if job.status in ("running", "cancel_requested"):
                    job.cancelled(signal=not manager.durable)
                # Once this coroutine receives cancellation, persist if the event loop is alive.
                await record_completion()
                raise
            except Exception as exc:
                if job.status == "cancel_requested":
                    job.status = "running"
                job.finish(error=str(exc), signal=not manager.durable)
                await record_completion()
                raise
            finally:
                if pulse:
                    pulse.cancel()
                    await asyncio.gather(pulse, return_exceptions=True)

        task = asyncio.create_task(execute())
        job.task = task
        if not start_background:
            # Eligibility is advertised after durable admission, not during approval.
            try:
                await emit_tool_status(str(call_id), target_tool.name, "running", backgroundable=True)
            except Exception:
                logger.debug("Could not emit background eligibility", exc_info=True)

        detach_waiter = asyncio.create_task(job.detach_event.wait())
        decision_task = None
        try:
            done, _ = await asyncio.wait(
                [task, detach_waiter], timeout=timeout_to_use,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done and not start_background and policy is not None:
                async def decide():
                    try:
                        return await asyncio.wait_for(policy.decide(tool_name, time.time()-job.started_at), 8) is True
                    except Exception:
                        logger.warning("Background timer decision failed; keeping foreground")
                        return False
                decision_task = asyncio.create_task(decide())
                done, _ = await asyncio.wait([task, detach_waiter, decision_task], return_when=asyncio.FIRST_COMPLETED)
                if decision_task in done and task not in done and detach_waiter not in done:
                    if not decision_task.result():
                        done, _ = await asyncio.wait([task, detach_waiter], return_when=asyncio.FIRST_COMPLETED)
        except asyncio.CancelledError:
            detach_waiter.cancel()
            task.cancel()
            manager.pop_inflight(str(call_id), scope=scope)
            raise
        finally:
            if decision_task is not None and not decision_task.done():
                decision_task.cancel()
                await asyncio.gather(decision_task, return_exceptions=True)

        if task in done:
            detach_waiter.cancel()
            manager.pop_inflight(str(call_id), scope=scope)
            return task.result()

        detach_waiter.cancel()
        job.backgrounded = True
        manager.pop_inflight(str(call_id), scope=scope)
        if manager.durable:
            try:
                recorded = await database_sync_to_async(tool_job_store.detach)(identity, job, manager.worker_id)
            except Exception:
                logger.exception("Background tool detach receipt could not be persisted")
                recorded = False
            if not recorded:
                # Fail closed for detaching; the already-running call is awaited, not repeated.
                job.backgrounded = False
                return await task

        # Emit tool_status backgrounded
        try:
            await emit_tool_status(str(call_id), target_tool.name, "backgrounded")
        except Exception:
            logger.debug("Failed to emit backgrounded tool_status", exc_info=True)

        # Consume detached exceptions; execute() already recorded the actual terminal state.
        def _on_done(fut: asyncio.Future) -> None:
            if not fut.cancelled():
                fut.exception()

        task.add_done_callback(_on_done)

        elapsed = time.time() - job.started_at
        synthetic_result = {
            "status": "backgrounded",
            "job_id": job.job_id,
            "tool_name": target_tool.name,
            "elapsed_s": round(elapsed, 2),
            "message": f"Tool '{tool_name}' execution moved to background (job_id: {job.job_id}). Use job_status or job_output to check on it.",
        }
        return json.dumps(synthetic_result)

    target_tool.on_invoke_tool = wrapped_invoke
    target_tool._os_background_wrapped = True
    if start_background:
        original_enabled = target_tool.is_enabled
        async def eligible(context, agent):
            from swarm.core.coordination import active_direct_identity
            from swarm.core.job_lifecycle import current_job_id
            if not active_direct_identity() or current_job_id() is not None:
                return False
            value = original_enabled(context, agent) if callable(original_enabled) else original_enabled
            return bool(await value) if inspect.isawaitable(value) else bool(value)
        target_tool.is_enabled = eligible
        target_tool.name = f"bg_{tool_name}"
        target_tool.description = f"Start {tool_name} in background. " + target_tool.description
    return target_tool


def attach_background_jobs_to_agent(
    agent: Any,
    agent_id: str = "",
    session_id: str = "",
    default_timeout: float | None = None,
    config: dict[str, Any] | None = None,
) -> Any:
    """Idempotently equip an Agent with background job wrapping and management tools."""
    if agent is None:
        return agent
    agent_id = agent_id or getattr(agent, "name", "") or ""
    current_tools = list(getattr(agent, "tools", None) or [])
    existing_names = {getattr(t, "name", None) or getattr(t, "__name__", "") for t in current_tools}

    # Explicit opt-in only. A background variant retains the same function schema and
    # enabled policy; tools with SDK guardrails must never evade their output checks.
    wrapped_tools: list[Any] = []
    for t in current_tools:
        name = getattr(t, "name", None) or getattr(t, "__name__", "")
        if (is_tool_backgroundable(t) and isinstance(t, FunctionTool)
                and not getattr(t, "_os_background_wrapped", False)
                and not t.tool_input_guardrails and not t.tool_output_guardrails):
            if getattr(t, "background_decision_opt_in", False) is True and getattr(t, "background_decision_policy", None) is None:
                from swarm.core.tool_background_decision import configured_timer_decision
                t = copy.copy(t)
                t.background_decision_policy = configured_timer_decision(config)
            wrapped_tools.append(wrap_tool_for_backgrounding(t, agent_id=agent_id, session_id=session_id, default_timeout=default_timeout))
            if f"bg_{name}" not in existing_names and len(name) <= 61:
                wrapped_tools.append(wrap_tool_for_backgrounding(t, agent_id=agent_id, session_id=session_id, start_background=True))
        else:
            wrapped_tools.append(t)

    # Attach the 5 job management tools if not already present
    job_tools = get_background_job_tools()
    for jt in job_tools:
        if jt.name not in existing_names:
            wrapped_tools.append(jt)

    agent.tools = wrapped_tools
    agent._os_background_jobs_attached = True
    return agent


# ---------------------------------------------------------------------------
# Turn completion notice injection
# ---------------------------------------------------------------------------

def format_job_completion_notice(job: BackgroundJob) -> str:
    """Format a completion notice for a finished background job."""
    return (
        f"[Background job notice: job '{job.job_id}' ({job.tool_name}) finished with "
        f"status '{job.status}' (exit code {job.exit_code if job.exit_code is not None else 'not reported'}). "
        f"Use job_output('{job.job_id}') to view its output or job_status('{job.job_id}') for details.]"
    )


def inject_background_job_notices_into_turn(
    messages: list[dict[str, Any]],
    *,
    session_id: str = "",
    agent_id: str = "",
) -> list[dict[str, Any]]:
    """Pop finished background jobs and inject completion notices into the turn messages."""
    manager = get_job_manager()
    # Durable events are injected only by the SDK's actual model input filter,
    # not by speculative turn preparation.
    completed = [] if manager.durable else manager.get_pending_completions(
        session_id=session_id, agent_id=agent_id)
    if not completed:
        return list(messages or [])

    notices: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": format_job_completion_notice(job),
            "background_job_notice": True,
            "job_id": job.job_id,
        }
        for job in completed
    ]
    return notices + list(messages or [])


def apply_background_job_notices_to_agent(
    agent: Any,
    messages: list[dict[str, Any]] | None,
) -> Any:
    """Return a turn-private agent copy; never mutate reusable instructions."""
    if agent is None or not messages:
        return agent
    notices = [str(m.get("content") or "") for m in messages
               if m.get("role") == "system" and m.get("background_job_notice") is True]
    if not notices:
        return agent
    existing = getattr(agent, "instructions", "") or ""
    prefix = "\n\n".join(notices)
    scoped_agent = copy.copy(agent)
    if isinstance(existing, str):
        scoped_agent.instructions = f"{existing}\n\n{prefix}"
    elif callable(existing):
        async def wrapped_instructions(*args: Any, **kwargs: Any) -> str:
            result = existing(*args, **kwargs)
            if inspect.isawaitable(result):
                result = await result
            return f"{result}\n\n{prefix}"
        scoped_agent.instructions = wrapped_instructions
    return scoped_agent
