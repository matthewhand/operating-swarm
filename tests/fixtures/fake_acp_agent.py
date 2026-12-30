#!/usr/bin/env python3
"""Stdio JSON-RPC stub for Agent Client Protocol tests.

Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout. Records every
request to ACP_FAKE_LOG when that path is set. Env switches:

* ACP_FAKE_LOAD_SESSION=0 — advertise no loadSession (goose-like)
* ACP_FAKE_MCP_SSE=0 — advertise no SSE MCP transport
* ACP_FAKE_MCP_HTTP=0 — advertise no HTTP MCP transport
* ACP_FAKE_SESSION_ID — deterministic native ID for overlapping clients
* ACP_FAKE_FAIL_INIT=1 — reject initialize
* ACP_FAKE_PROMPT_SLEEP — seconds to wait during session/prompt (cancel tests)
* ACP_FAKE_CANCEL_NOTE — update text emitted when that wait is cancelled
* ACP_FAKE_REPLY — assistant text (default echoes the prompt)
* ACP_FAKE_ASK_PERMISSION — toolCall kind to request (read / edit)
* ACP_FAKE_ASK_FS — path to request via fs/read_text_file
* ACP_FAKE_ASK_UNKNOWN=1 — send an unknown agent→client method
"""

from __future__ import annotations

import json
import os
import sys
import threading


def _flag(name: str, default: bool = True) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def _log(event: dict) -> None:
    path = os.environ.get("ACP_FAKE_LOG")
    if not path:
        return
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(event, sort_keys=True) + "\n")


_io_lock = threading.Lock()
_replies: dict[object, threading.Event] = {}
_reply_payloads: dict[object, dict] = {}
_next_out_id = 8000


def _send(msg: dict) -> None:
    with _io_lock:
        sys.stdout.write(json.dumps(msg) + "\n")
        sys.stdout.flush()


def _result(req_id: object, result: object) -> None:
    _send({"jsonrpc": "2.0", "id": req_id, "result": result})


def _error(req_id: object, message: str, code: int = -32000) -> None:
    _send({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}})


def _update(session_id: str, text: str) -> None:
    _send(
        {
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": text},
                },
            },
        }
    )


def _agent_request(method: str, params: dict) -> tuple[object, dict | None]:
    global _next_out_id
    with _io_lock:
        req_id = _next_out_id
        _next_out_id += 1
    event = threading.Event()
    _replies[req_id] = event
    _send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
    _log({"method": method, "id": req_id, "params": params, "direction": "agent"})
    if not event.wait(timeout=8.0):
        return req_id, None
    return req_id, _reply_payloads.get(req_id)


def main() -> int:
    sessions: dict[str, dict] = {}
    next_id = 1
    cancelled: set[str] = set()
    cancel_events: dict[str, threading.Event] = {}

    def _prompt_work(req_id: object, sid: str, text: str) -> None:
        try:
            sleep_for = float(os.environ.get("ACP_FAKE_PROMPT_SLEEP") or "0")
        except ValueError:
            sleep_for = 0.0
        event = cancel_events.setdefault(sid, threading.Event())
        perm_kind = (os.environ.get("ACP_FAKE_ASK_PERMISSION") or "").strip()
        if perm_kind:
            _agent_request(
                "session/request_permission",
                {
                    "sessionId": sid,
                    "toolCall": {
                        "toolCallId": "tc-1",
                        "kind": perm_kind,
                        "title": f"{perm_kind} something",
                    },
                    "options": [
                        {"optionId": "allow-once", "name": "Allow", "kind": "allow_once"},
                        {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"},
                    ],
                },
            )
        fs_path = (os.environ.get("ACP_FAKE_ASK_FS") or "").strip()
        if fs_path:
            _agent_request("fs/read_text_file", {"path": fs_path, "sessionId": sid})
        if _flag("ACP_FAKE_ASK_UNKNOWN", default=False):
            _agent_request("nope/thing", {"sessionId": sid})
        if sleep_for > 0:
            _update(sid, "…")
            if event.wait(timeout=sleep_for) or sid in cancelled:
                note = (os.environ.get("ACP_FAKE_CANCEL_NOTE") or "").strip()
                if note:
                    _update(sid, note)
                _result(req_id, {"stopReason": "cancelled"})
                return
        if sid in cancelled:
            _result(req_id, {"stopReason": "cancelled"})
            return
        reply = os.environ.get("ACP_FAKE_REPLY") or f"ACP:{text}"
        _update(sid, reply)
        _result(req_id, {"stopReason": "end_turn"})

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        method = str(msg.get("method") or "")
        req_id = msg.get("id")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

        if method == "" and req_id is not None:
            _log({"method": "_client_reply", "id": req_id, "params": msg})
            _reply_payloads[req_id] = msg
            event = _replies.get(req_id)
            if event is not None:
                event.set()
            continue

        _log({"method": method, "id": req_id, "params": params})

        if method == "initialize":
            if _flag("ACP_FAKE_FAIL_INIT", default=False):
                _error(req_id, "initialize failed")
                continue
            _result(
                req_id,
                {
                    "protocolVersion": params.get("protocolVersion") or 1,
                    "agentCapabilities": {
                        "loadSession": _flag("ACP_FAKE_LOAD_SESSION", default=True),
                        "mcpCapabilities": {
                            "http": _flag("ACP_FAKE_MCP_HTTP", default=True),
                            "sse": _flag("ACP_FAKE_MCP_SSE", default=True),
                        },
                        "promptCapabilities": {"image": False, "audio": False},
                    },
                    "agentInfo": {"name": "fake-acp", "title": "Fake ACP agent"},
                },
            )
            continue

        if method == "session/new":
            session_id = os.environ.get("ACP_FAKE_SESSION_ID") or f"sess-{os.getpid()}-{next_id}"
            next_id += 1
            sessions[session_id] = {
                "mcpServers": params.get("mcpServers"),
                "cwd": params.get("cwd"),
            }
            _result(req_id, {"sessionId": session_id})
            continue

        if method == "session/load":
            sid = str(params.get("sessionId") or "")
            if sid not in sessions:
                _error(req_id, f"unknown session {sid}")
                continue
            _result(req_id, {"sessionId": sid})
            continue

        if method == "session/prompt":
            sid = str(params.get("sessionId") or "")
            prompt_parts = params.get("prompt") or []
            text = ""
            if isinstance(prompt_parts, list):
                for part in prompt_parts:
                    if isinstance(part, dict) and part.get("type") == "text":
                        text += str(part.get("text") or "")
            threading.Thread(
                target=_prompt_work, args=(req_id, sid, text), daemon=True
            ).start()
            continue

        if method == "session/cancel":
            sid = str(params.get("sessionId") or "")
            cancelled.add(sid)
            cancel_events.setdefault(sid, threading.Event()).set()
            if req_id is not None:
                _result(req_id, {"ok": True})
            continue

        if method == "session/close":
            sid = str(params.get("sessionId") or "")
            sessions.pop(sid, None)
            if req_id is not None:
                _result(req_id, {"ok": True})
            continue

        if req_id is not None:
            _error(req_id, f"unknown method {method}", code=-32601)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
