"""Headless Pi RPC driver (prototype).

Speaks the JSONL stdio protocol of ``pi --mode rpc``
(``@earendil-works/pi-coding-agent``) so a future ``PiAgentKind`` seat can
outsource the inference/tool loop to the Pi harness. Prototype status:
nothing routes to this yet and nothing can select it — see
``docs/adr/pi-harness-evaluation.md`` for the phased gate (Belay ToolGate
must cover Pi tool execution before any production use).

Protocol notes that shape this code (rpc.md, verified 2026-09-23). The last
one is **not** a note about Pi's protocol — read its sub-paragraph before
relying on it:

- Strict LF framing on raw bytes. Do NOT use ``readline`` on text mode: it
  also splits on U+2028/U+2029, which are legal inside JSON strings.
- A ``prompt`` command's ``response`` (success) only means *accepted* —
  the run completes at the ``agent_settled`` event.
- ``message_update`` records carry ``assistantMessageEvent``; ``text_delta``
  events stream assistant text.
- Correlate commands to responses via the optional ``id`` we supply.
- Phase 3 control channel: the child may send ``belay_gate_request`` records
  (its own ``id``). The parent answers through the REQ-55 Belay gate via a
  ``response`` record ``{"approved": bool, "verdict": str}`` — fail-closed
  on any gate error or timeout.

  **That record is ours, not Pi's.** ``belay_gate_request`` is not in the
  published RPC protocol: re-read against the shipped ``docs/rpc.md`` on
  2026-10-01 (1618 lines) the string does not occur, and the only
  documented child-to-host channel is the Extension UI sub-protocol —
  ``extension_ui_request`` out, ``extension_ui_response`` back. Nothing in
  this tree writes the record either; ``tests/core/test_pi_rpc_driver.py``
  is its only producer, so the reader below has no writer but its own test.
  The parent side is therefore real and tested while the wire is
  hypothetical, and the shape is load-bearing for a security decision:
  ``extensions/pi-operating-swarm`` asks the parent for a verdict through
  ``SwarmContext.belayGate``, and if that call cannot be carried over a
  channel Pi does not have, the Belay barrier reads as enforced and is not
  reachable. Do not treat a passing ``belay_gate_request`` test as evidence
  that the gate closes. Closing this needs either a Pi-side extension that
  emits the record, or a rewrite onto ``extension_ui_request`` /
  ``extension_ui_response`` — both are Phase 3 work, ahead of which nothing
  routes a seat through here (see ``docs/adr/pi-harness-evaluation.md``).
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import threading
import time
from collections.abc import Awaitable, Callable, Iterable, Iterator
from dataclasses import dataclass, field
from typing import Any

__all__ = [
    "PiRpcError",
    "PiRpcProcessError",
    "PiSession",
    "chunk_events_from_records",
    "default_pi_command",
]

_DEFAULT_PROMPT_TIMEOUT_S = 600.0


class PiRpcError(RuntimeError):
    """A Pi RPC command failed or the protocol was violated."""


class PiRpcProcessError(PiRpcError):
    """The ``pi`` subprocess could not be started or died unexpectedly."""


def default_pi_command() -> list[str]:
    """Resolve the Pi CLI command, honouring ``SWARM_PI_BIN``.

    Resolution goes through ``host_cli_path()``, the same PATH every other
    CLI launch site in ``swarm.core`` builds (``cli_adapter``,
    ``cli_driver``, ``cli_mcp``, ``cli_models``, ``cli_session_select``).
    That matters because a Node CLI is often installed twice — a stale
    user-bin copy beside the current one under an nvm prefix — and
    ``extra_cli_path_dirs`` orders the nvm prefixes first on purpose. Bare
    ``shutil.which`` would resolve the *other* pi from the one every pi seat
    in this product runs, so a ``PiAgentKind`` would spawn a different
    version than the catalog was verified against.

    Kept dependency-free on purpose: the driver must import cleanly (and its
    tests must run hermetically) on hosts without Node/Pi installed.
    """
    override = os.environ.get("SWARM_PI_BIN", "").strip()
    if override:
        return override.split()
    from swarm.utils.cli_path import host_cli_path

    found = shutil.which("pi", path=host_cli_path())
    return [found] if found else []


@dataclass
class _PendingCall:
    event: threading.Event = field(default_factory=threading.Event)
    response: dict[str, Any] | None = None


class PiSession:
    """One long-lived ``pi --mode rpc`` child process.

    A reader thread turns stdout into protocol records: responses resolve
    their pending call, session events fan out to ``on_event`` subscribers.

    Commands resolve on *acceptance*; the records behind a response land on
    the reader thread afterwards. Callers that need a property of the stream
    await it with :meth:`wait_for` instead of assuming it is already there.
    """

    def __init__(
        self,
        command: list[str] | None = None,
        cwd: str | None = None,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        belay_gate: Callable[..., Awaitable[Any]] | None = None,
    ) -> None:
        cmd = command if command is not None else default_pi_command()
        if not cmd:
            raise PiRpcProcessError(
                "Pi CLI not found. Install @earendil-works/pi-coding-agent "
                "(npm i -g @earendil-works/pi-coding-agent) or set SWARM_PI_BIN."
            )
        cmd = [*cmd, "--mode", "rpc", "--no-session"]
        try:
            self._proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
        except OSError as exc:  # pragma: no cover - surfaced via message
            raise PiRpcProcessError(f"Failed to spawn Pi RPC process: {exc}") from exc
        self._on_event = on_event
        self._belay_gate = belay_gate
        self._lock = threading.Lock()
        self._stdin_lock = threading.Lock()
        # Stream quiescence signal. The reader thread notifies this after every
        # dispatch and only *after* on_event() has returned, so a waiter that
        # wakes always observes the record that woke it — no lost wakeups, and
        # no sleeping-and-hoping in wait_for().
        self._dispatch_cv = threading.Condition()
        self._pending: dict[str, _PendingCall] = {}
        self._next_id = 0
        # Child→parent control channel: the reader thread needs to await the
        # (possibly websocket-eliciting) Belay gate, but must never block on
        # the chat loop. A dedicated loop + RendezvousHook bridges the two.
        self._gate_loop: asyncio.AbstractEventLoop | None = None
        if belay_gate is not None:
            self._gate_loop = asyncio.new_event_loop()
            self._gate_thread = threading.Thread(
                target=self._gate_loop.run_forever, daemon=True
            )
            self._gate_thread.start()
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    # -- protocol plumbing -------------------------------------------------

    def _read_loop(self) -> None:  # pragma: no cover - thread body
        assert self._proc.stdout is not None
        while True:
            # Strict LF framing on bytes (see module docstring).
            line = self._proc.stdout.readline()
            if not line:
                break
            line = line.strip(b"\r\n")
            if not line:
                continue
            try:
                record = json.loads(line.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                continue  # diagnostics belong on stderr, never parsed
            if not isinstance(record, dict):
                continue
            self._dispatch(record)

    def _dispatch(self, record: dict[str, Any]) -> None:
        try:
            self._handle(record)
        finally:
            with self._dispatch_cv:
                self._dispatch_cv.notify_all()

    def _handle(self, record: dict[str, Any]) -> None:
        if record.get("type") == "response":
            rid = record.get("id")
            with self._lock:
                pending = self._pending.pop(str(rid), None) if rid is not None else None
            if pending is not None:
                pending.response = record
                pending.event.set()
            return
        if record.get("type") == "belay_gate_request":
            # Not a Pi record — see the module docstring. If Pi ever grows a
            # real gate channel this branch is where it will be recognised.
            self._answer_belay_gate(record)
            return
        if self._on_event is not None:
            try:
                self._on_event(record)
            except Exception:  # noqa: BLE001 - subscriber bugs must not kill the reader
                pass

    def wait_for(self, predicate: Callable[[], bool], timeout: float = 10.0) -> bool:
        """Block until ``predicate()`` holds; return False if ``timeout`` elapses.

        ``prompt()`` and friends return when the child *accepts* the command,
        while the stream records behind that response are still being read.
        Anything asserting on the event stream must therefore wait for the
        property it depends on rather than for the call to return: a bare
        sleep or a synchronous assert after the call returns is a race that
        resolves differently per interpreter version and per machine load.

        ``predicate`` runs while this method holds an internal lock, so it
        must be cheap and must not call back into the session.
        """
        deadline = time.monotonic() + timeout
        with self._dispatch_cv:
            while not predicate():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._dispatch_cv.wait(remaining)
        return True

    # -- child→parent control channel (Belay ToolGate) --------------------

    _BELAY_GATE_TIMEOUT_S = 120.0  # websocket elicitation can legitimately wait on a human

    def _answer_belay_gate(self, request: dict[str, Any]) -> None:
        """Run the REQ-55 gate on the gate loop, then reply to the child.

        Fail-closed: unwired gate, gate exception, timeout, or dead child →
        a denial response goes back (or no response at all, which the
        extension also treats as denial).

        The record this reads is not part of Pi's protocol — see the module
        docstring. A real ``pi --mode rpc`` child never emits it, so this is a
        seam with no writer, not a working channel. It stays because the
        policy it wraps (``swarm.core.pi_belay_gate``) is the surface a future
        transport would carry, and because the fail-closed contract below is
        what that transport must preserve.
        """
        rid = str(request.get("id") or "")
        payload = request.get("payload") or {}
        tool_name = str(payload.get("tool") or "")
        arguments = payload.get("arguments")
        if not isinstance(arguments, dict):
            arguments = {}

        def _deny(reason: str) -> dict[str, Any]:
            return {"type": "response", "id": rid, "success": True, "approved": False, "verdict": reason}

        if self._gate_loop is None or self._belay_gate is None:
            self._write_record(_deny("unwired"))
            return

        async def _run() -> None:
            # Every path below must end in exactly one _write_record — the
            # child blocks on this answer, so dropping it deadlocks the gate.
            try:
                verdict = await asyncio.wait_for(
                    self._belay_gate(
                        tool=tool_name,
                        arguments=arguments,
                        agent_id=str(request.get("agent_id") or ""),
                    ),
                    timeout=self._BELAY_GATE_TIMEOUT_S,
                )
            except asyncio.TimeoutError:
                self._write_record(_deny("timeout"))
                return
            except Exception as exc:  # noqa: BLE001 - fail-closed by contract
                self._write_record(_deny(f"gate-error: {exc}"))
                return
            if isinstance(verdict, dict) and verdict.get("approved") is True:
                self._write_record(
                    {
                        "type": "response",
                        "id": rid,
                        "success": True,
                        "approved": True,
                        "verdict": str(verdict.get("verdict") or "approved"),
                    }
                )
                return
            self._write_record(
                _deny(str(verdict.get("verdict") or "denied") if isinstance(verdict, dict) else "denied")
            )

        asyncio.run_coroutine_threadsafe(_run(), self._gate_loop)

    def _call(self, command: dict[str, Any], timeout: float) -> dict[str, Any]:
        if self._proc.stdin is None or self._proc.poll() is not None:
            raise PiRpcProcessError("Pi RPC process is not running")
        rid = f"swarm-{self._next_id}"
        self._next_id += 1
        payload = {"id": rid, **command}
        pending = _PendingCall()
        with self._lock:
            self._pending[rid] = pending
        try:
            with self._stdin_lock:
                self._proc.stdin.write((json.dumps(payload) + "\n").encode("utf-8"))
                self._proc.stdin.flush()
        except (BrokenPipeError, ValueError, OSError) as exc:
            with self._lock:
                self._pending.pop(rid, None)
            raise PiRpcProcessError(f"Failed to write to Pi RPC stdin: {exc}") from exc
        if not pending.event.wait(timeout):
            with self._lock:
                self._pending.pop(rid, None)
            raise PiRpcError(f"Pi RPC command timed out after {timeout}s: {command.get('type')}")
        response = pending.response or {}
        if not response.get("success", False):
            raise PiRpcError(
                f"Pi RPC command '{command.get('type')}' failed: {response.get('error', 'unknown')}"
            )
        return response

    # -- public surface ----------------------------------------------------

    def _write_record(self, record: dict[str, Any]) -> None:
        """Write one JSONL record to the child's stdin (gate thread + callers)."""
        if self._proc.stdin is None or self._proc.poll() is not None:
            return  # dead child cannot be answered; extension treats silence as denial
        try:
            with self._stdin_lock:
                self._proc.stdin.write((json.dumps(record) + "\n").encode("utf-8"))
                self._proc.stdin.flush()
        except (BrokenPipeError, ValueError, OSError):
            pass

    def prompt(self, message: str, timeout: float = _DEFAULT_PROMPT_TIMEOUT_S) -> None:
        """Accept a prompt. Returns once *accepted* — stream events after.

        The turn itself ends at the ``agent_settled`` record, which this call
        does not wait for; use :meth:`wait_for` to block on that.
        """
        self._call({"type": "prompt", "message": message}, timeout)

    def abort(self, timeout: float = 15.0) -> None:
        self._call({"type": "abort"}, timeout)

    def get_state(self, timeout: float = 15.0) -> dict[str, Any]:
        return self._call({"type": "get_state"}, timeout).get("data") or {}

    def set_model(self, provider: str, model_id: str, timeout: float = 15.0) -> None:
        self._call({"type": "set_model", "provider": provider, "id": model_id}, timeout)

    def compact(self, timeout: float = 120.0) -> None:
        self._call({"type": "compact"}, timeout)

    def close(self) -> None:
        """Close stdin for an orderly Pi shutdown, then reap the child."""
        if self._proc.stdin is not None and self._proc.poll() is None:
            try:
                self._proc.stdin.close()
            except OSError:
                pass
        try:
            self._proc.wait(timeout=10)
        except subprocess.TimeoutExpired:  # pragma: no cover - stubborn child
            self._proc.kill()
            self._proc.wait(timeout=5)
        if self._gate_loop is not None:
            self._gate_loop.call_soon_threadsafe(self._gate_loop.stop)
            self._gate_thread.join(timeout=5)
            self._gate_loop.close()
            self._gate_loop = None


def chunk_events_from_records(records: Iterable[dict[str, Any]]) -> Iterator[dict[str, Any]]:
    """Map Pi session events onto Swarm's chunk vocabulary.

    One mapping table, in one place (ADR: "duplicated event models" risk):
    ``message_update``/``text_delta`` → ``{"type": "text", "text": …}``,
    ``agent_end`` → ``{"type": "end"}``. Unknown events are dropped here —
    richer mapping (tool events, compaction) lands with Phase 4, not before.
    """
    for record in records:
        if record.get("type") == "message_update":
            update = record.get("assistantMessageEvent") or {}
            if update.get("type") == "text_delta":
                text = update.get("delta", "")
                if text:
                    yield {"type": "text", "text": text}
        elif record.get("type") == "agent_end":
            yield {"type": "end"}
