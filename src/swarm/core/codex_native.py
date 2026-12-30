"""Read Codex's own session stores. Swarm does not invent a second session DB.

The current Codex CLI keeps two native layouts under its home directory:

* ``state_<n>.sqlite`` table ``threads`` (legacy and paginated history).
* ``thread_history_<n>.sqlite`` table ``thread_items`` for paginated threads.
* legacy rollout JSONL under ``sessions/``.

``session_index.jsonl`` is a partial title index, not the session list.
Auth files, hidden reasoning items, and command output that can carry
secrets are never copied into Swarm rows.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from swarm.core.cli_sessions import sanitize_cli_session_id

CODEX_SESSIONS_STORE = "codex_sessions"
DEFAULT_CODEX_HOME = "~/.codex"
CODEX_HOME_ENV = "SWARM_CODEX_HOME"

CONTINUATION_OBSERVE = "observe"
CONTINUATION_RESUME = "resume"
CONTINUATION_FORK = "fork"
CONTINUATION_JOIN = "join"
CONTINUATIONS = frozenset(
    {
        CONTINUATION_OBSERVE,
        CONTINUATION_RESUME,
        CONTINUATION_FORK,
        CONTINUATION_JOIN,
    }
)

_SECRET_RE = re.compile(
    r"(?i)(sk-[a-z0-9]{8,}|bearer\s+\S+|api[_-]?key\s*[:=]\s*\S+|"
    r"token\s*=\s*\S+|ghp_[a-z0-9]+|github_pat_\S+)"
)
_SKIP_ITEM_TYPES = frozenset(
    {"reasoning", "contextcompaction", "imageview", "token_count"}
)
_VISIBLE_ITEM_TYPES = frozenset(
    {"usermessage", "agentmessage", "commandexecution", "websearch", "filechange"}
)
_MAX_TURNS = 200
_MAX_CHARS = 60000
_SNIPPET = 240


def redact_text(value: Any, *, limit: int = 4000) -> str:
    """Drop secret-shaped substrings. Empty when nothing visible remains."""
    text = str(value or "")
    if not text:
        return ""
    cleaned = _SECRET_RE.sub("[redacted]", text)
    cleaned = cleaned.replace("\x00", "")
    return cleaned[:limit]


def _looks_secret_command(command: str) -> bool:
    lowered = command.lower()
    if _SECRET_RE.search(command):
        return True
    return any(token in lowered for token in ("api_key", "authorization:", "begin private key"))


def normalize_continuation(raw: Any) -> str | None:
    text = str(raw or "").strip().lower()
    if not text:
        return None
    if text not in CONTINUATIONS:
        raise ValueError(
            "continuation must be observe, resume, fork, or join"
        )
    return text


def resolve_codex_home(config: dict[str, Any] | None = None) -> str | None:
    """Store root: config dir, else ``SWARM_CODEX_HOME``, else ``~/.codex``."""
    from swarm.core import cli_catalog

    return cli_catalog.list_sessions_store_dir("codex", config)


def writer_lock_path(store_dir: str | Path | None, session_id: str) -> Path | None:
    sid = sanitize_cli_session_id(session_id)
    if not store_dir or not sid:
        return None
    return Path(store_dir) / "thread-writer-locks" / f"{sid}.lock"


def writer_lock_held(store_dir: str | Path | None, session_id: str) -> bool:
    """True when Codex still holds the native writer lock for this thread.

    The lock file is only tested for existence. Its contents are not read.
    """
    path = writer_lock_path(store_dir, session_id)
    if path is None:
        return False
    try:
        return path.is_file()
    except OSError:
        return False


def resolve_select_continuation(
    requested: str | None, *, locked: bool
) -> str:
    """Continuation stored by the picker. Raises when a second writer is asked for.

    An unlocked thread defaults to ``resume``. A locked thread defaults to
    ``observe`` (import and bind, no writer). ``fork`` is allowed while the
    lock is held because it starts a new thread. ``join`` and ``resume``
    while the lock is held fail closed.
    """
    mode = requested or (CONTINUATION_OBSERVE if locked else CONTINUATION_RESUME)
    if mode in {CONTINUATION_RESUME, CONTINUATION_JOIN} and locked:
        raise ValueError(
            "Codex already has a writer on this thread. "
            "Observe it, or fork a new thread. Join is refused while the lock is held."
        )
    if mode == CONTINUATION_JOIN and not locked:
        return CONTINUATION_RESUME
    return mode


def launch_continuation(
    requested: str | None, *, locked: bool
) -> tuple[str, str | None]:
    """Decide the argv mode for a real launch. ``(mode, error)``.

    ``observe`` never spawns. A locked thread refuses ``resume`` and ``join``.
    ``fork`` is allowed. No explicit mode on a locked thread also refuses,
    so a send cannot become a competing writer by default.
    """
    mode = requested or CONTINUATION_RESUME
    if mode == CONTINUATION_OBSERVE:
        return mode, (
            "continuation observe does not start a writer; "
            "fork to continue on a new thread"
        )
    if mode in {CONTINUATION_RESUME, CONTINUATION_JOIN} and locked:
        return mode, (
            "Codex writer lock is held; refusing a second writer. "
            "Select observe, or fork."
        )
    if mode == CONTINUATION_JOIN:
        return CONTINUATION_RESUME, None
    if mode == CONTINUATION_FORK:
        return CONTINUATION_FORK, None
    return CONTINUATION_RESUME, None


def _under_root(root: Path, candidate: Path) -> bool:
    try:
        candidate.resolve().relative_to(root.resolve())
    except (OSError, ValueError):
        return False
    return True


def _iso(value: Any) -> str:
    if isinstance(value, (int, float)) and value > 0:
        stamp = float(value)
        if stamp > 10_000_000_000:
            stamp = stamp / 1000.0
        try:
            return datetime.fromtimestamp(stamp, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (OverflowError, OSError, ValueError):
            return ""
    text = str(value or "").strip()
    return text[:40]


def _numbered_sqlite(root: Path, prefix: str) -> Path | None:
    best: Path | None = None
    best_n = -1
    try:
        paths = list(root.glob(f"{prefix}_*.sqlite"))
    except OSError:
        return None
    pattern = re.compile(rf"{re.escape(prefix)}_(\d+)\.sqlite$")
    for path in paths:
        match = pattern.match(path.name)
        if not match:
            continue
        number = int(match.group(1))
        if number >= best_n:
            best_n = number
            best = path
    return best


def _connect_ro(path: Path) -> sqlite3.Connection | None:
    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        return sqlite3.connect(uri, uri=True)
    except (sqlite3.Error, OSError, ValueError):
        return None


def _columns(con: sqlite3.Connection, table: str) -> set[str]:
    if table not in {"threads", "thread_items"}:
        return set()
    try:
        rows = con.execute(f"PRAGMA table_info({table})").fetchall()
    except sqlite3.Error:
        return set()
    return {str(row[1]) for row in rows}


def _skipped_archived(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return int(value) != 0
    return str(value).strip().lower() in {"1", "true", "yes", "archived"}


def list_codex_sessions(
    store_dir: str | Path | None,
    *,
    with_titles: bool = True,
) -> list[dict[str, Any]]:
    """List native Codex threads. Empty when the store is missing. Never invents rows."""
    if not store_dir:
        return []
    root = Path(store_dir).expanduser()
    try:
        if not root.is_dir():
            return []
    except OSError:
        return []
    rows: dict[str, dict[str, Any]] = {}
    state = _numbered_sqlite(root, "state")
    indexed: set[str] = set()
    if state is not None:
        _list_state_threads(root, state, rows, indexed, with_titles)
    _list_legacy_jsonl(root, rows, indexed, with_titles)
    if with_titles:
        _apply_session_index_titles(root, rows)
    for row in rows.values():
        row.pop("_named", None)
    listed = list(rows.values())
    listed.sort(key=lambda row: str(row.get("updated_at") or ""), reverse=True)
    return listed


def _attachment(store: Path, sid: str) -> tuple[str, str]:
    locked = writer_lock_held(store, sid)
    if locked:
        return "observe", CONTINUATION_FORK
    return "resume", CONTINUATION_RESUME


def _list_state_threads(
    root: Path,
    state: Path,
    rows: dict[str, dict[str, Any]],
    indexed: set[str],
    with_titles: bool,
) -> None:
    con = _connect_ro(state)
    if con is None:
        return
    try:
        columns = _columns(con, "threads")
        if "id" not in columns:
            return
        wanted = [
            name
            for name in (
                "id",
                *(("name", "title", "preview", "first_user_message") if with_titles else ()),
                "updated_at",
                "cwd",
                "history_mode",
                "archived",
                "rollout_path",
            )
            if name in columns
        ]
        fields = [
            f"substr({name}, 1, 512)" if name in {"name", "title", "preview", "first_user_message"} else name
            for name in wanted
        ]
        query = "SELECT " + ", ".join(fields) + " FROM threads"
        try:
            fetched = con.execute(query).fetchall()
        except sqlite3.Error:
            return
        index = {name: pos for pos, name in enumerate(wanted)}
        for record in fetched:
            sid = sanitize_cli_session_id(record[index["id"]])
            if not sid:
                continue
            if "rollout_path" in index:
                path = record[index["rollout_path"]]
                if isinstance(path, str) and path:
                    indexed.add(path)
            if "archived" in index and _skipped_archived(record[index["archived"]]):
                continue
            mode = ""
            if "history_mode" in index:
                raw_mode = str(record[index["history_mode"]] or "").strip().lower()
                if raw_mode in {"legacy", "paginated"}:
                    mode = raw_mode

            values = dict(zip(wanted, record, strict=True))
            # Codex often mirrors first_user_message into title and preview.
            # User-assigned names outrank those copies.
            name = str(values.get("name") or "").strip()
            title = str(values.get("title") or "").strip()
            if name == sid:
                name = ""
            if title == sid:
                title = ""
            prompt = str(values.get("first_user_message") or "").strip()
            preview = str(values.get("preview") or "").strip()
            cwd = str(values.get("cwd") or "")
            updated = _iso(record[index["updated_at"]]) if "updated_at" in index else ""
            attachment, continuation = _attachment(root, sid)
            rows[sid] = {
                "id": sid,
                "title": redact_text(name or title or prompt, limit=200) or sid,
                "_named": bool(name),
                "snippet": redact_text(preview or prompt, limit=_SNIPPET),
                "updated_at": updated,
                "cwd": _display_cwd(cwd),
                "source": "provider",
                "history_mode": mode or "unknown",
                "attachment": attachment,
                "continuation": continuation,
            }
    finally:
        con.close()


def _display_cwd(value: Any) -> str:
    # A shortened or redacted prefix is not a directory identity.
    if not isinstance(value, str) or len(value) > 400 or not value.isprintable():
        return ""
    return value if redact_text(value, limit=400) == value else ""


def _list_legacy_jsonl(
    root: Path, rows: dict[str, dict[str, Any]], indexed: set[str], with_titles: bool
) -> None:
    sessions = root / "sessions"
    try:
        if not sessions.is_dir():
            return
        paths = sessions.rglob("*.jsonl")
    except OSError:
        return
    for path in paths:
        if str(path) in indexed:
            continue
        if path.name.lower() == "auth.json" or not _under_root(root, path):
            continue
        meta = _rollout_header(path, with_titles)
        if not meta:
            continue
        sid = sanitize_cli_session_id(meta.get("id"))
        if not sid or sid in rows:
            continue
        try:
            updated = datetime.fromtimestamp(path.stat().st_mtime, tz=UTC).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
        except OSError:
            updated = ""
        attachment, continuation = _attachment(root, sid)
        rows[sid] = {
            "id": sid,
            "title": redact_text(meta.get("title") or sid, limit=200) if with_titles else sid,
            "snippet": "",
            "updated_at": _iso(meta.get("timestamp")) or updated,
            "cwd": _display_cwd(meta.get("cwd")),
            "source": "provider",
            "history_mode": "legacy",
            "attachment": attachment,
            "continuation": continuation,
        }


def _rollout_header(path: Path, with_titles: bool) -> dict[str, Any] | None:
    """Bound discovery even for a damaged or very large legacy rollout."""
    meta = None
    try:
        with path.open("rb") as stream:
            budget = 256 * 1024
            for _ in range(32):
                line = stream.readline(budget)
                if not line:
                    break
                budget -= len(line)
                try:
                    item = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(item, dict) or not isinstance(item.get("payload"), dict):
                    continue
                payload = item["payload"]
                if item.get("type") == "session_meta":
                    if meta is not None:
                        break
                    meta = payload
                    if not with_titles or meta.get("title"):
                        break
                elif meta and item.get("type") == "event_msg" and payload.get("type") == "user_message":
                    message = payload.get("message")
                    if isinstance(message, str) and message.strip():
                        meta["title"] = message.strip()
                        break
    except OSError:
        return None
    return meta


def _session_meta(path: Path) -> dict[str, Any] | None:
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if len(line) > 2_000_000:
                    continue
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(row, dict):
                    continue
                if row.get("type") != "session_meta":
                    continue
                payload = row.get("payload")
                if isinstance(payload, dict):
                    return payload
                return None
    except OSError:
        return None
    return None


def _apply_session_index_titles(root: Path, rows: dict[str, dict[str, Any]]) -> None:
    """Fill titles for ids already discovered. The index is not a session list."""
    index = root / "session_index.jsonl"
    try:
        if not index.is_file() or index.is_symlink():
            return
        with index.open("rb") as stream:
            offset = max(0, stream.seek(0, 2) - 1024 * 1024)
            stream.seek(offset)
            lines = stream.read(1024 * 1024).splitlines()
            if offset:
                lines = lines[1:]
    except OSError:
        return
    for line in lines:
        try:
            row = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(row, dict):
            continue
        sid = sanitize_cli_session_id(row.get("id"))
        if not sid or sid not in rows:
            continue
        title = redact_text(row.get("thread_name") or "", limit=200)
        if title.strip() and title != sid and not rows[sid].get("_named"):
            rows[sid]["title"] = title


def read_codex_transcript(
    store_dir: str | Path | None,
    session_id: str | None,
) -> dict[str, Any] | None:
    """Import user, assistant, and tool turns. Reasoning and auth records stay out."""
    sid = sanitize_cli_session_id(session_id)
    if not store_dir or not sid:
        return None
    root = Path(store_dir).expanduser()
    try:
        if not root.is_dir():
            return None
    except OSError:
        return None
    history = _numbered_sqlite(root, "thread_history")
    turns: list[dict[str, str]] = []
    cwd = ""
    if history is not None:
        turns = _turns_from_items(history, sid)
    if not turns:
        turns, cwd = _turns_from_jsonl(root, sid)
    else:
        cwd = _cwd_for_thread(root, sid)
    if not turns and not cwd:
        return None
    return {"turns": turns[:_MAX_TURNS], "cwd": cwd or None, "git_branch": None}


def _turns_from_items(path: Path, sid: str) -> list[dict[str, str]]:
    con = _connect_ro(path)
    if con is None:
        return []
    turns: list[dict[str, str]] = []
    used = 0
    try:
        columns = _columns(con, "thread_items")
        if not {"thread_id", "item_type", "item_json"} <= columns:
            return []
        try:
            fetched = con.execute(
                "SELECT item_type, item_json FROM thread_items "
                "WHERE thread_id = ? ORDER BY rowid ASC",
                (sid,),
            ).fetchall()
        except sqlite3.Error:
            return []
        for item_type, blob in fetched:
            kind = str(item_type or "").strip().lower()
            if kind in _SKIP_ITEM_TYPES or kind not in _VISIBLE_ITEM_TYPES:
                continue
            try:
                payload = json.loads(blob) if isinstance(blob, str) else {}
            except json.JSONDecodeError:
                continue
            if not isinstance(payload, dict):
                continue
            row = _turn_from_item(kind, payload)
            if not row:
                continue
            used += len(row["content"])
            if used > _MAX_CHARS:
                break
            turns.append(row)
            if len(turns) >= _MAX_TURNS:
                break
    finally:
        con.close()
    return turns


def _text_from_content(value: Any) -> str:
    if isinstance(value, str):
        return redact_text(value)
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            if isinstance(item, str):
                parts.append(redact_text(item))
            elif isinstance(item, dict):
                part_type = str(item.get("type") or "").lower()
                if "reason" in part_type:
                    continue
                parts.append(redact_text(item.get("text") or item.get("content") or ""))
        return "\n".join(part for part in parts if part).strip()
    if isinstance(value, dict):
        return redact_text(value.get("text") or "")
    return ""


def _assistant_payload_visible(payload: dict[str, Any]) -> bool:
    """Private or unknown channel metadata never becomes a visible assistant turn.

    Older records omit these fields. Both store formats may carry channel or
    phase, so the same visibility rule governs their projection.
    """
    visible = {"commentary", "final", "final_answer", "finalanswer"}
    for field in ("channel", "phase"):
        value = payload.get(field)
        if value is None or value == "":
            continue
        if not isinstance(value, str) or value.strip().lower() not in visible:
            return False
    return True


def _turn_from_item(kind: str, payload: dict[str, Any]) -> dict[str, str] | None:
    if kind == "usermessage":
        content = _text_from_content(payload.get("content") or payload.get("text"))
        if not content.strip():
            return None
        return {"role": "user", "content": content}
    if kind == "agentmessage":
        if not _assistant_payload_visible(payload):
            return None
        content = _text_from_content(payload.get("text") or payload.get("content"))
        if not content.strip():
            return None
        return {"role": "assistant", "content": content}
    if kind == "commandexecution":
        command = str(payload.get("command") or "")
        shown = "[redacted command]" if _looks_secret_command(command) else redact_text(command, limit=200)
        status = redact_text(payload.get("status") or "", limit=40)
        exit_code = payload.get("exitCode")
        content = f"$ {shown} (status={status}, exit={exit_code})"
        return {"role": "tool", "content": content}
    if kind == "websearch":
        query = redact_text(payload.get("query") or payload.get("text") or "", limit=300)
        if not query.strip():
            return None
        return {"role": "tool", "content": f"web search: {query}"}
    if kind == "filechange":
        path = redact_text(payload.get("path") or payload.get("file") or "", limit=300)
        if not path.strip():
            return None
        return {"role": "tool", "content": f"file change: {path}"}
    return None


def _cwd_for_thread(root: Path, sid: str) -> str:
    state = _numbered_sqlite(root, "state")
    if state is None:
        return ""
    con = _connect_ro(state)
    if con is None:
        return ""
    try:
        columns = _columns(con, "threads")
        if "cwd" not in columns or "id" not in columns:
            return ""
        try:
            row = con.execute("SELECT cwd FROM threads WHERE id = ?", (sid,)).fetchone()
        except sqlite3.Error:
            return ""
        if not row:
            return ""
        return redact_text(row[0], limit=400)
    finally:
        con.close()


def _turns_from_jsonl(root: Path, sid: str) -> tuple[list[dict[str, str]], str]:
    sessions = root / "sessions"
    try:
        if not sessions.is_dir():
            return [], ""
        paths = list(sessions.rglob("*.jsonl"))
    except OSError:
        return [], ""
    for path in paths:
        if not _under_root(root, path):
            continue
        meta = _session_meta(path)
        if not meta or sanitize_cli_session_id(meta.get("id")) != sid:
            continue
        return _jsonl_turns(path), redact_text(meta.get("cwd") or "", limit=400)
    return [], ""


def _jsonl_turns(path: Path) -> list[dict[str, str]]:
    turns: list[dict[str, str]] = []
    used = 0
    try:
        handle = path.open("r", encoding="utf-8", errors="replace")
    except OSError:
        return []
    with handle:
        for line in handle:
            if len(line) > 2_000_000:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(row, dict) or row.get("type") != "response_item":
                continue
            payload = row.get("payload")
            if not isinstance(payload, dict):
                continue
            role = str(payload.get("role") or payload.get("type") or "").strip().lower()
            if role in {"developer", "system", "reasoning"} or "reason" in role:
                continue
            if role in {"user", "assistant"}:
                if role == "assistant" and not _assistant_payload_visible(payload):
                    continue
                content = _text_from_content(payload.get("content") or payload.get("text"))
                if not content.strip():
                    continue
                mapped = {"role": role, "content": content}
            elif role in {"function_call", "tool", "tool_call", "command"}:
                content = _text_from_content(
                    payload.get("name") or payload.get("command") or payload.get("content")
                )
                if not content.strip():
                    continue
                mapped = {"role": "tool", "content": content}
            else:
                continue
            used += len(mapped["content"])
            if used > _MAX_CHARS:
                break
            turns.append(mapped)
            if len(turns) >= _MAX_TURNS:
                break
    return turns


def codex_home_from_env() -> str:
    raw = os.environ.get(CODEX_HOME_ENV, "").strip()
    if raw:
        return os.path.expanduser(raw)
    return os.path.expanduser(DEFAULT_CODEX_HOME)
