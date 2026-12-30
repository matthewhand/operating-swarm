"""Explicitly assigned, local Orca chats. The generic inventory stays read-only."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from uuid import UUID

from swarm.core import orca_metadata
from swarm.core.remotes import OperateResult


def _uuid(value: object) -> str:
    if not isinstance(value, str) or str(UUID(value)) != value:
        raise ValueError("Expected a canonical identifier")
    return value


def assigned_chats(user, remote_id: str) -> dict[str, str]:
    """Only the host controls the binding from a Django principal to local chats."""
    root = os.environ.get("SWARM_ORCA_CHAT_ROOT")
    if (
        not root
        or not getattr(user, "is_authenticated", False)
        or not getattr(user, "pk", None)
    ):
        return {}
    try:
        assignments = json.loads((Path(root) / "assignments.json").read_text())
        rows = assignments[str(user.pk)][remote_id]
        chats = {_uuid(chat): _uuid(runtime) for chat, runtime in rows.items()}
        if os.environ.get(orca_metadata.ROUTES_FILE_ENV):
            _, expected_runtime = orca_metadata.resolve_instance_route(remote_id, os.environ)
            return {chat: runtime for chat, runtime in chats.items() if runtime == expected_runtime}
        return chats
    except (OSError, AttributeError, TypeError, KeyError, ValueError, orca_metadata.MetadataError):
        return {}


def _command(runtime: str, *args: str, timeout: int = 10, remote_id: str) -> dict:
    if os.environ.get(orca_metadata.ROUTES_FILE_ENV):
        launcher, expected_runtime = orca_metadata.resolve_instance_route(remote_id, os.environ)
        if expected_runtime != runtime:
            raise ValueError("Orca route changed")
    else:
        launcher = orca_metadata.resolve_host_orca_binary()
    argv = [
        launcher,
        "agent",
        *args,
        "--environment",
        "local",
        "--json",
    ]
    clean = orca_metadata.child_environment(os.environ)
    env = {
        key: clean[key]
        for key in (
            "HOME",
            "PATH",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "XDG_RUNTIME_DIR",
            "LANG",
            "LC_ALL",
        )
        if key in clean
    }
    result = orca_metadata.run_bounded(
        argv, time.monotonic() + timeout, 512 * 1024, env
    )
    envelope = json.loads(result.stdout)
    if (
        result.returncode
        or envelope.get("ok") is not True
        or envelope.get("_meta", {}).get("runtimeId") != runtime
    ):
        raise ValueError("Native runtime did not confirm this operation")
    data = envelope["result"]
    if not isinstance(data, dict):
        raise ValueError("Invalid native receipt")
    return data


def _read(runtime: str, chat: str, remote_id: str, *, limit: int = 40) -> list[dict]:
    result = _command(runtime, "read", f"orca_session_id:{chat}", "--limit", str(limit), remote_id=remote_id)
    if result.get("kind") != "chat" or result.get("orcaSessionId") != chat:
        raise ValueError("Chat identity changed")
    rows = []
    partial_reply = False
    for row in result["entries"]:
        if row.get("role") in ("user", "assistant") and row.get("kind", "message") == "message" and isinstance(row.get("text"), str):
            rows.append({"role": row["role"], "text": row["text"]})
            if row["role"] == "user":
                partial_reply = False
            elif row["text"].strip():
                partial_reply = True
        elif row.get("kind") in ("question", "approval") and isinstance(row.get("text"), str):
            # The supported Orca read endpoint deliberately projects only text
            # and a pending flag. It does not return actionable prompt identity,
            # options or revision. Never infer them or accept a generic send
            # as an answer to a native question/approval.
            state = row.get("pending")
            rows.append({
                "role": row["kind"], "text": row["text"],
                "pending": state if type(state) is bool else None,
            })
        elif row.get("kind") == "error":
            # Native typed provider errors are not model-authored messages.
            # The one known Orca diagnostic is translated into curated copy;
            # arbitrary provider payloads are never exposed.
            if row.get("text") == "Compaction summary reached the output token limit":
                rows.append({
                    "role": "status", "code": "compaction_output_limit",
                    "text": (
                        "Orca could not compact the conversation within the output token limit. Partial output is shown above."
                        if partial_reply else "Orca could not compact the conversation within the output token limit. No model reply was received."
                    ),
                })
            else:
                rows.append({
                    "role": "status", "code": "native_error",
                    "text": (
                        "Orca reported a provider error before the turn completed. Partial output is shown above."
                        if partial_reply else "Orca reported a provider error. No model reply was received."
                    ),
                })
    return rows


def _message_rows(rows):
    # Older admission baseline digests contained only native chat messages.
    # Preserve that format; the visible view/completed digests retain status.
    return [row for row in rows if row["role"] in ("user", "assistant")]


def _native_prompt_pending(rows) -> bool:
    return any(row["role"] in ("question", "approval") and row.get("pending") is not False for row in rows)


def _digest(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def _still_assigned(user, remote_id: str, chat: str, runtime: str) -> None:
    if assigned_chats(user, remote_id).get(chat) != runtime:
        raise ValueError("Chat assignment changed")


def _view(scope, attempt, rows):
    """The client must have seen this exact transcript and preceding attempt."""
    if not attempt and not rows:
        return ""
    return _digest([scope, attempt, rows])


def _baseline(rows):
    # Match the stored admission digest. Status and prompt rows occupy slots
    # in the 38-row window even though only messages enter the digest.
    return _digest(_message_rows(rows[-38:]))


def _reserve(db, scope, attempt, prompt, rows, previous):
    """Commit a claim before admission. A remount must reconcile the previous turn."""
    with db:
        db.execute("BEGIN IMMEDIATE")
        known = db.execute("SELECT * FROM sends WHERE attempt=?", (attempt,)).fetchone()
        if known:
            if known["scope"] != scope or known["message"] != _digest(prompt):
                raise ValueError("Attempt already used")
            return known
        last = _latest(db, scope)
        if last and not last["completed"]:
            raise ValueError("A previous admission is unresolved")
        if _view(scope, last["attempt"] if last else "", rows) != previous:
            raise ValueError("Reopen the chat before starting a new turn")
        db.execute(
            "INSERT INTO sends (attempt, scope, message, baseline) VALUES (?,?,?,?)",
            (attempt, scope, _digest(prompt), _baseline(rows)),
        )
    return None


def _latest(db, scope):
    return db.execute(
        "SELECT * FROM sends WHERE scope=? ORDER BY rowid DESC LIMIT 1", (scope,)
    ).fetchone()


def _terminal_user_index(rows, terminal_role, message_digest):
    user_index = len(rows) - 2
    # A single native turn can emit multiple assistant chunks interleaved
    # with tool calls (not projected), or resolved native prompts. The exact
    # own receipt and admission baseline below bind those chunks to this send.
    # Never skip another user, a status boundary, or an unresolved prompt.
    while user_index >= 0:
        row = rows[user_index]
        if row["role"] == "assistant" or (
            row["role"] in ("question", "approval") and row.get("pending") is False
        ):
            user_index -= 1
            continue
        break
    if (
        user_index >= 0
        and rows[user_index]["role"] == "user"
        and _digest(rows[user_index]["text"]) == message_digest
        and rows[-1]["role"] == terminal_role
        and rows[-1]["text"].strip()
        and not _native_prompt_pending(rows)
    ):
        return user_index
    return None


def _failure_detail(rows):
    # Settlement can be a typed failure after useful assistant output, not
    # necessarily a turn with no reply at all.
    for row in reversed(rows[:-1]):
        if row["role"] == "user":
            break
        if row["role"] == "assistant" and row["text"].strip():
            return "Orca received your message, but the turn ended with a provider error. Partial output is preserved."
    return "Orca received your message, but no model reply was returned."


def _confirm(db, record, runtime, chat, timeout, remote_id):
    request_id = _uuid(record["request"])
    turn = _command(
        runtime, "wait", request_id, "--timeout", str(timeout), timeout=timeout + 5, remote_id=remote_id
    )
    outcome = turn.get("outcome")
    if (
        turn.get("requestId"),
        turn.get("orcaSessionId"),
        turn.get("status"),
        turn.get("turn"),
    ) != (request_id, chat, "done", "own") or outcome not in ("success", "failure"):
        raise ValueError("Turn unconfirmed")
    rows = _read(runtime, chat, remote_id)
    terminal_role = "assistant" if outcome == "success" else "status"
    user_index = _terminal_user_index(rows, terminal_role, record["message"])
    if user_index is None:
        raise ValueError("Transcript changed")
    if _baseline(rows[:user_index]) != record["baseline"]:
        # A resolved prompt shares the provider's bounded display window with
        # messages and can displace an older baseline entry. Compare a deeper
        # read only after an exact native receipt and matching visible tail.
        longer = _read(runtime, chat, remote_id, limit=80)
        if longer[-len(rows):] != rows:
            raise ValueError("Transcript changed")
        prior = len(longer) - len(rows) + user_index
        if _baseline(longer[:prior]) != record["baseline"]:
            raise ValueError("Transcript changed")
    with db:
        db.execute(
            "UPDATE sends SET completed=?, outcome=? WHERE attempt=?",
            (_digest(rows), outcome, record["attempt"]),
        )
    return rows, outcome


def _operate(user, remote_id, chat, runtime, op, body, db):
    scope = _digest([str(user.pk), remote_id, runtime, chat])
    db.row_factory = sqlite3.Row
    with db:
        # Serialize the one-time schema upgrade across simultaneous opens.
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS sends (
            attempt TEXT PRIMARY KEY, scope TEXT NOT NULL, message TEXT NOT NULL,
            baseline TEXT NOT NULL, request TEXT, completed TEXT, outcome TEXT
        )""")
        if "outcome" not in {row[1] for row in db.execute("PRAGMA table_info(sends)")}:
            db.execute("ALTER TABLE sends ADD COLUMN outcome TEXT")
    rows = _read(runtime, chat, remote_id)
    _still_assigned(user, remote_id, chat, runtime)
    if op == "orca-open":
        last = _latest(db, scope)
        pending = bool(last and not last["completed"])
        outcome = (last["outcome"] or "success") if last and not pending else ""
        if pending and last["request"]:
            try:
                rows, outcome = _confirm(db, last, runtime, chat, 1, remote_id)
                pending = False
            except (ValueError, orca_metadata.MetadataError):
                pass
        _still_assigned(user, remote_id, chat, runtime)
        detail = "Chat opened."
        native_prompt_pending = _native_prompt_pending(rows)
        if native_prompt_pending:
            detail = "Answer the pending native prompt in Orca and reopen this chat to check its status."
            if pending:
                detail += " A prior send is still unconfirmed."
        elif pending:
            detail = "A prior send is unconfirmed. Check its native receipt before sending again."
        elif outcome == "failure":
            detail = _failure_detail(rows)
        return OperateResult(
            remote_id,
            op,
            True,
            detail,
            data={
                "thread_id": chat,
                "entries": rows,
                "pending": pending,
                "native_prompt_pending": native_prompt_pending,
                "view": _view(scope, last["attempt"] if last else "", rows),
                "confirmed_send": last["attempt"] if last and outcome == "success" else "",
                "failed_send": last["attempt"] if last and outcome == "failure" else "",
            },
        )
    prompt = body.get("prompt")
    if (
        op != "orca-send"
        or not isinstance(prompt, str)
        or not prompt.strip()
        or "\x00" in prompt
        or len(prompt) > 8000
    ):
        return OperateResult(
            remote_id, op, False, "Enter a message up to 8,000 characters."
        )
    attempt = body.get("send_id")
    if not isinstance(attempt, str) or not re.fullmatch("[a-f0-9]{32}", attempt):
        return OperateResult(remote_id, op, False, "A valid send ID is required.")
    if _native_prompt_pending(rows):
        return OperateResult(remote_id, op, False, "Answer the pending native prompt in Orca and reopen this chat; this composer cannot answer native prompts.")
    record = _reserve(db, scope, attempt, prompt, rows, body.get("view", ""))
    if record is None:
        _still_assigned(user, remote_id, chat, runtime)
        response = _command(
            runtime, "send", f"orca_session_id:{chat}", f"--text={prompt}", remote_id=remote_id
        )
        receipt = response["receipt"]
        if (
            response["status"] != "accepted"
            or receipt["orcaSessionId"] != chat
            or receipt["kind"] != "chat"
        ):
            raise ValueError("Unconfirmed admission")
        request_id = _uuid(receipt["requestId"])
        with db:
            db.execute(
                "UPDATE sends SET request=? WHERE attempt=? AND scope=?",
                (request_id, attempt, scope),
            )
            # Bind the reply to this admission, even if another browser reopens
            # and completes the same attempt before this worker resumes.
            record = db.execute(
                "SELECT * FROM sends WHERE attempt=? AND scope=?", (attempt, scope)
            ).fetchone()
    if not record or not record["request"]:
        raise ValueError("Missing native admission")
    if record["completed"]:
        if record["completed"] != _digest(rows):
            raise ValueError("This receipt belongs to an earlier transcript")
        outcome = record["outcome"] or "success"
    else:
        rows, outcome = _confirm(db, record, runtime, chat, 75, remote_id)
    _still_assigned(user, remote_id, chat, runtime)
    return OperateResult(
        remote_id,
        op,
        True,
        "Reply confirmed in this chat." if outcome == "success" else _failure_detail(rows),
        data={
            "thread_id": chat,
            "entries": rows,
            "request_id": record["request"],
            "view": _view(scope, attempt, rows),
            "confirmed_send": attempt if outcome == "success" else "",
            "failed_send": attempt if outcome == "failure" else "",
            "pending": False,
            "native_prompt_pending": False,
            "status": "done",
            "outcome": outcome,
            "turn": "own",
        },
    )


def operate_chat(user, remote_id: str, op: str, body: dict) -> OperateResult:
    """Pin admission and readback to the same user, runtime and chat."""
    try:
        chat = _uuid(body.get("thread_id"))
        runtime = assigned_chats(user, remote_id)[chat]
    except (KeyError, ValueError):
        return OperateResult(
            remote_id, op, False, "Select a chat assigned to this account."
        )
    try:
        path = Path(os.environ["SWARM_ORCA_CHAT_ROOT"]) / "receipts.sqlite3"
        with closing(sqlite3.connect(path, timeout=2)) as db:
            return _operate(user, remote_id, chat, runtime, op, body, db)
    except (
        OSError,
        TypeError,
        ValueError,
        KeyError,
        AttributeError,
        sqlite3.Error,
        orca_metadata.MetadataError,
    ):
        return OperateResult(
            remote_id,
            op,
            False,
            "Could not confirm this operation. Reopen the chat to check its history.",
        )
