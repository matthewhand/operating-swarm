#!/usr/bin/env python3
"""Collect a bounded, redacted snapshot from the local Orca runtime.

This separate entrypoint never forwards the legacy driver's raw JSON. Its
contract is pinned to Orca v1.4.299; it does not launch, pair or dispatch work.
"""

from __future__ import annotations

import json
import math
import os
import re
import selectors
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

MAX_SECONDS = 15.0
MAX_OUTPUT_BYTES = 256 * 1024
WORKSPACE_LIMIT = 100
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
_VERSION = re.compile(
    r"(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\."
    r"(?:0|[1-9][0-9]{0,5})"
    r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\Z"
)
_REMOTE_CONTEXT = {
    "ORCA_AGENT_SESSION_ID",
    "ORCA_PAIRING_CODE", "ORCA_REMOTE_PAIRING", "ORCA_ENVIRONMENT",
    "ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY",
}
_TOOL_CONTEXT = {
    "ORCA_AGENT_SESSION_SPAWN_TOKEN", "ORCA_AGENT_SESSION_TOOL_TOKEN",
    "ORCA_BOT_TOOLS_TOKEN", "ORCA_MCP_TOKEN",
    "ORCA_SHARED_TOOL_PROCESS_PROVIDER", "ORCA_ACP_DIRECT_MCP_AGENT",
}
_FAILURES = {
    "binary_unavailable", "invalid_binary", "unsupported_platform",
    "caller_context_unsupported", "timeout", "output_limit", "command_failed",
    "command_unavailable", "invalid_json", "invalid_response", "cli_error",
    "invalid_status", "runtime_identity_missing", "runtime_mismatch",
    "invalid_inventory", "scope_incomplete", "inventory_truncated",
    "duplicate_identity", "activity_unknown", "collection_failed",
}


class MetadataError(Exception):
    """Only allowlisted codes cross the collector boundary."""

    def __init__(self, code: str) -> None:
        self.code = code if code in _FAILURES else "collection_failed"
        super().__init__(self.code)


@dataclass(frozen=True)
class CommandResult:
    returncode: int
    stdout: bytes = b""
    stderr: bytes = b""


Runner = Callable[[list[str], float, int, Mapping[str, str]], CommandResult]


def _stop_process(process: subprocess.Popen[bytes], deadline: float,
                  clock: Callable[[], float]) -> None:
    # Each probe owns a new process group, including descendants holding pipes.
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except OSError:
        if process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass
    try:
        process.wait(timeout=max(0.0, deadline - clock()))
    except (OSError, subprocess.TimeoutExpired):
        pass


def run_bounded(argv: list[str], deadline: float, max_bytes: int,
                env: Mapping[str, str], *,
                clock: Callable[[], float] = time.monotonic) -> CommandResult:
    """Drain both pipes within one deadline/cap, killing on timeout or overflow.

    Linux/Unix only. Reserve part of the existing budget for kill/reap; cleanup
    never starts another timeout budget. No shell and no communicate() buffering.
    """
    if os.name != "posix":
        raise MetadataError("unsupported_platform")
    remaining = deadline - clock()
    if remaining <= 0:
        raise MetadataError("timeout")
    if max_bytes <= 0:
        raise MetadataError("output_limit")
    read_deadline = deadline - min(0.25, remaining / 10)
    try:
        process = subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, env=dict(env), shell=False,
            start_new_session=True, close_fds=True,
        )
    except OSError:
        raise MetadataError("command_unavailable") from None
    selector = None
    buffers = {"stdout": bytearray(), "stderr": bytearray()}
    size = 0
    complete = False
    try:
        selector = selectors.DefaultSelector()
        for name in buffers:
            stream = getattr(process, name)
            os.set_blocking(stream.fileno(), False)
            selector.register(stream, selectors.EVENT_READ, name)
        while selector.get_map():
            remaining = read_deadline - clock()
            if remaining <= 0:
                raise MetadataError("timeout")
            for key, _ in selector.select(remaining):
                # The extra byte detects overflow without unbounded allocation.
                try:
                    chunk = os.read(key.fd, min(65536, max_bytes - size + 1))
                except BlockingIOError:
                    continue
                if not chunk:
                    selector.unregister(key.fileobj)
                    continue
                size += len(chunk)
                if size > max_bytes:
                    raise MetadataError("output_limit")
                buffers[key.data].extend(chunk)
        remaining = read_deadline - clock()
        if remaining <= 0:
            raise MetadataError("timeout")
        returncode = process.wait(timeout=remaining)
        complete = True
        return CommandResult(returncode, bytes(buffers["stdout"]),
                             bytes(buffers["stderr"]))
    except subprocess.TimeoutExpired:
        raise MetadataError("timeout") from None
    except OSError:
        raise MetadataError("command_failed") from None
    finally:
        if not complete:
            _stop_process(process, deadline, clock)
        if selector is not None:
            selector.close()
        for stream in (process.stdout, process.stderr):
            if stream is not None:
                stream.close()


def resolve_binary(binary: str | None, which: Callable[[str], str | None]) -> str:
    if binary is None:
        binary = which("orca-ide")
        if not binary:
            raise MetadataError("binary_unavailable")
    # Explicit paths are operator configuration, never browser-provided commands.
    if not isinstance(binary, str) or not binary or "\x00" in binary:
        raise MetadataError("invalid_binary")
    if not os.path.dirname(binary):
        raise MetadataError("invalid_binary")
    path = os.path.abspath(os.path.expanduser(binary))
    if not os.path.isfile(path) or not os.access(path, os.X_OK):
        raise MetadataError("invalid_binary")
    return path


def child_environment(env: Mapping[str, str]) -> dict[str, str]:
    # Do not trade a session tool token, or silently turn its restricted caller
    # into an owner. Plain terminal context and remote selectors can be omitted.
    if any(env.get(key) for key in _TOOL_CONTEXT):
        raise MetadataError("caller_context_unsupported")
    return {key: value for key, value in env.items() if key not in _REMOTE_CONTEXT}


def _counts(reason: str) -> dict[str, Any]:
    return {"total": None, "active": None, "idle": None, "attention": None,
            "complete": False, "reason": reason}


def _summary(reason: str = "not_observed") -> dict[str, Any]:
    return {
        "schema_version": 1, "integration": "orca", "scope": "local",
        "status": "unknown", "readiness": "unknown", "checked_at": None,
        "runtime_id": None, "runtime_version": None,
        "agents": _counts(reason), "reason": reason,
    }


def _identifier(value: Any) -> str | None:
    return value if isinstance(value, str) and _ID.fullmatch(value) else None


def _version(value: Any) -> str | None:
    return (value if isinstance(value, str) and len(value) <= 128
            and _VERSION.fullmatch(value) else None)


def _object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate_key")
        result[key] = value
    return result


def _constant(_value: str) -> None:
    raise ValueError("non_json_number")


def _decode(stdout: bytes) -> dict[str, Any]:
    try:
        data = json.loads(stdout.decode("utf-8"), object_pairs_hook=_object,
                          parse_constant=_constant)
    except (ValueError, UnicodeError, RecursionError):
        raise MetadataError("invalid_json") from None
    if not isinstance(data, dict):
        raise MetadataError("invalid_response")
    if data.get("ok") is False:
        raise MetadataError("cli_error")
    if data.get("ok") is not True or not isinstance(data.get("result"), dict):
        raise MetadataError("invalid_response")
    return data


def _metadata_id(envelope: dict[str, Any]) -> str | None:
    meta = envelope.get("_meta")
    return _identifier(meta.get("runtimeId")) if isinstance(meta, dict) else None


def _observe_status(envelope: dict[str, Any], result: dict[str, Any]) -> None:
    value = envelope["result"]
    target = value.get("target")
    if "target" in value and (
        not isinstance(target, dict) or target.get("kind") != "local"
    ):
        raise MetadataError("invalid_status")
    runtime = value.get("runtime")
    if not isinstance(runtime, dict) or type(runtime.get("reachable")) is not bool:
        raise MetadataError("invalid_status")
    reachable, state = runtime["reachable"], runtime.get("state")
    if reachable and state in ("ready", "graph_not_ready", "starting"):
        status = "online"
        readiness = {"ready": "ready", "graph_not_ready": "degraded",
                     "starting": "starting"}[state]
    elif not reachable and state in ("not_running", "stale_bootstrap"):
        status, readiness = "offline", "not_running"
    else:
        raise MetadataError("invalid_status")
    runtime_id = _identifier(runtime.get("runtimeId"))
    meta_id = _metadata_id(envelope)
    if runtime_id and meta_id and runtime_id != meta_id:
        raise MetadataError("runtime_mismatch")
    result.update(status=status, readiness=readiness, runtime_id=runtime_id,
                  runtime_version=_version(runtime.get("appVersion")),
                  reason="ok" if state == "ready" else state)


def _text_id(value: Any) -> bool:
    # Internal deduplication only: paths/pane/session identities never leave here.
    return (isinstance(value, str) and 0 < len(value) <= 4096
            and value.strip() == value and not any(ord(char) < 32 for char in value))


def _inventory(envelope: dict[str, Any], runtime_id: str) -> dict[str, Any]:
    observed_id = _metadata_id(envelope)
    if not observed_id:
        raise MetadataError("runtime_identity_missing")
    if observed_id != runtime_id:
        raise MetadataError("runtime_mismatch")
    value = envelope["result"]
    scope = value.get("hostScope")
    if not isinstance(scope, dict) or scope.get("hostIds") != ["local"]:
        raise MetadataError("scope_incomplete")
    omitted = scope.get("omittedHostIds")
    if not isinstance(omitted, list) or any(
        not isinstance(host, str) or not host.startswith("runtime:")
        or not _identifier(host[8:]) or host[8:] == runtime_id for host in omitted
    ) or len(set(omitted)) != len(omitted):
        raise MetadataError("scope_incomplete")
    if value.get("truncated") is True:
        raise MetadataError("inventory_truncated")
    worktrees, total = value.get("worktrees"), value.get("totalCount")
    if (value.get("truncated") is not False or not isinstance(worktrees, list)
            or type(total) is not int or total != len(worktrees)
            or len(worktrees) > WORKSPACE_LIMIT):
        raise MetadataError("invalid_inventory")
    counts = {"total": 0, "active": 0, "idle": 0, "attention": 0,
              "complete": True, "reason": "ok"}
    seen_workspaces: set[str] = set()
    seen_panes: set[tuple[str, str]] = set()
    seen_sessions: set[str] = set()
    for workspace in worktrees:
        if not isinstance(workspace, dict) or not _text_id(workspace.get("worktreeId")):
            raise MetadataError("invalid_inventory")
        workspace_id = workspace["worktreeId"]
        if workspace_id in seen_workspaces:
            raise MetadataError("duplicate_identity")
        seen_workspaces.add(workspace_id)
        if "hostId" in workspace and workspace["hostId"] != "local":
            raise MetadataError("scope_incomplete")
        rows = workspace.get("agents")
        if not isinstance(rows, list):
            raise MetadataError("invalid_inventory")
        for row in rows:
            if (not isinstance(row, dict) or not _text_id(row.get("paneKey"))
                    or row.get("state") not in (
                        "working", "waiting", "blocked", "done"
                    )):
                raise MetadataError("invalid_inventory")
            pane = (workspace_id, row["paneKey"])
            session = row.get("orcaSessionId")
            if session == "":
                session = None
            if session is not None and not _text_id(session):
                raise MetadataError("invalid_inventory")
            if pane in seen_panes or (session is not None and session in seen_sessions):
                raise MetadataError("duplicate_identity")
            seen_panes.add(pane)
            if session is not None:
                seen_sessions.add(session)
            for key in ("restoredUnconfirmed", "structuredHostOwned", "hasLivePty"):
                if key in row and type(row[key]) is not bool:
                    raise MetadataError("invalid_inventory")
            activity = row.get("activity")
            if (not isinstance(activity, dict)
                    or type(activity.get("listed")) is not bool):
                raise MetadataError("activity_unknown")
            if not activity["listed"]:
                continue
            state = activity.get("status")
            if (row.get("restoredUnconfirmed")
                    or state in ("unconfirmed", "unverifiable")):
                raise MetadataError("activity_unknown")
            if state not in ("working", "monitoring", "idle", "waiting", "blocked",
                             "permission", "done", "failed", "interrupted"):
                raise MetadataError("activity_unknown")
            counts["total"] += 1
            if state in ("working", "monitoring"):
                counts["active"] += 1
            elif state == "idle":
                counts["idle"] += 1
            elif state in ("waiting", "blocked", "permission"):
                counts["attention"] += 1
    return counts


def collect_metadata(binary: str | None = None, *, runner: Runner | None = None,
                     clock: Callable[[], float] = time.monotonic,
                     wall_clock: Callable[[], float] = time.time,
                     which: Callable[[str], str | None] = shutil.which,
                     env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Observe health, then inventory with a shared 15-second/256-KiB budget.

    Only an authoritative health observation sets checked_at. Consumers may
    retain that timestamp as their own last-seen history; this function does not.
    """
    result = _summary()
    deadline = clock() + MAX_SECONDS
    remaining_bytes = MAX_OUTPUT_BYTES
    if runner is None:
        def runner(argv: list[str], end: float, cap: int,
                   child_env: Mapping[str, str]) -> CommandResult:
            return run_bounded(argv, end, cap, child_env, clock=clock)

    def query(command: list[str]) -> dict[str, Any]:
        nonlocal remaining_bytes
        if clock() >= deadline:
            raise MetadataError("timeout")
        if remaining_bytes <= 0:
            raise MetadataError("output_limit")
        completed = runner([launcher, *command], deadline, remaining_bytes, child_env)
        if clock() >= deadline:
            raise MetadataError("timeout")
        if (not isinstance(completed, CommandResult)
                or type(completed.returncode) is not int
                or not isinstance(completed.stdout, bytes)
                or not isinstance(completed.stderr, bytes)):
            raise MetadataError("invalid_response")
        remaining_bytes -= len(completed.stdout) + len(completed.stderr)
        if remaining_bytes < 0:
            raise MetadataError("output_limit")
        if completed.returncode != 0:
            raise MetadataError("command_failed")
        payload = _decode(completed.stdout)
        if clock() >= deadline:
            raise MetadataError("timeout")
        return payload

    try:
        launcher = resolve_binary(binary, which)
        child_env = child_environment(os.environ if env is None else env)
        _observe_status(query(["status", "--environment", "local", "--json"]), result)
        observed_at = wall_clock()
        if math.isfinite(observed_at) and 0 <= observed_at < 2**53 / 1000:
            result["checked_at"] = int(observed_at * 1000)
        if result["status"] == "offline":
            result["agents"] = _counts("runtime_offline")
            return result
        if not result["runtime_id"]:
            raise MetadataError("runtime_identity_missing")
        result["agents"] = _inventory(query([
            "worktree", "ps", "--environment", "local", "--limit",
            str(WORKSPACE_LIMIT), "--json",
        ]), result["runtime_id"])
        if clock() >= deadline:
            raise MetadataError("timeout")
    except Exception as error:
        if isinstance(error, MetadataError):
            reason = error.code
        elif isinstance(error, subprocess.TimeoutExpired):
            reason = "timeout"
        elif isinstance(error, OSError):
            reason = "command_unavailable"
        else:
            reason = "collection_failed"
        result["agents"] = _counts(reason)
        result["reason"] = (
            "inventory_incomplete" if result["status"] == "online" else reason
        )
    return result


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args:
        result = collect_metadata()
    elif len(args) == 2 and args[0] == "--binary":
        result = collect_metadata(args[1])
    else:
        result = _summary("invalid_arguments")
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
    return 0 if result["status"] != "unknown" else 1


if __name__ == "__main__":
    raise SystemExit(main())
