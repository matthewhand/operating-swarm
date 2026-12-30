"""Local OpenCode picker. Discovery and selection must use the same database."""

from __future__ import annotations

import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from swarm.core.cli_session_stores import (
    _read_opencode_db_transcript,
    _symlinked_component,
)
from swarm.core.cli_sessions import sanitize_cli_session_id


def local_database(cli: str, config: dict) -> Path | None:
    """Leave explicit commands, custom stores, and remote seats on their own routes."""
    if cli != "opencode":
        return None
    profile = (config.get("cli_agents") or {}).get(cli) or {}
    cmd = profile.get("cmd") or ["opencode"]
    if (
        profile.get("remote")
        or "list_argv" in profile
        or "list_store" in profile
        or not isinstance(cmd, list)
        or Path(str(cmd[0])).name != "opencode"
        or "--attach" in cmd
    ):
        return None
    root = profile.get("list_store_dir") or os.environ.get("SWARM_OPENCODE_SHARE_DIR")
    if not root:
        root = Path(os.environ.get("XDG_DATA_HOME") or "~/.local/share") / "opencode"
    db = Path(root).expanduser().absolute() / "opencode.db"
    # A missing local DB leaves the legacy CLI/storage route available.
    return db if db.is_file() else None


def catalogue(
    db: Path, *, titles=True, limit=50, offset=0, sid=None, folder=None
) -> tuple[list[dict], bool]:
    from swarm.core.cli_session_select import _normalize_updated_at
    from swarm.core.codex_native import redact_text

    if _symlinked_component(db):
        raise ValueError("Linked OpenCode store.")
    limit = min(max(limit, 1), 2000)
    with closing(
        sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=0.1)
    ) as con:
        # OpenCode keeps legacy copies after migration. The same identifier
        # can be present in both generations with different message bodies.
        v2 = bool(con.execute("PRAGMA table_info(session_v2)").fetchone())
        table = "session_v2" if v2 else "session"
        columns = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
        filters = ["1"]
        params = []
        if "time_archived" in columns:
            filters.append("time_archived IS NULL")
        if "parent_id" in columns:
            filters.append("parent_id IS NULL")
        if sid is not None:
            filters.append("id = ?")
            params.append(sid)
        if folder:
            # OpenCode lists by project. Old global rows can share the same
            # directory as a later project and must not be joined by path.
            projects = []
            if (
                v2
                and "project_id" in columns
                and con.execute("PRAGMA table_info(project)").fetchone()
            ):
                projects = con.execute(
                    "SELECT id FROM project WHERE worktree = ? LIMIT 2", (folder,)
                ).fetchall()
            if len(projects) > 1:
                raise ValueError("Ambiguous OpenCode project.")
            if projects:
                filters.append("project_id = ?")
                params.append(projects[0][0])
            else:
                filters.append("directory = ?")
                params.append(folder)
        title = "substr(title, 1, 200)" if titles else "NULL"
        if v2 and titles:
            title = """coalesce(nullif(trim(substr(title, 1, 200)), ''),
                (SELECT substr(json_extract(data, '$.text'), 1, 200)
                 FROM session_message m WHERE m.session_id = session_v2.id
                 AND m.type='user' AND length(data) <= 262144 AND json_valid(data)
                 ORDER BY seq LIMIT 1))"""
        cwd = "directory" if titles else "NULL"
        records = con.execute(
            f"SELECT id, {title}, {cwd}, time_updated FROM {table} WHERE {' AND '.join(filters)} "
            "ORDER BY time_updated DESC, id DESC LIMIT ? OFFSET ?",
            (*params, limit + 1, max(offset, 0)),
        ).fetchall()
    rows = []
    for key, label, path, updated in records[:limit]:
        if not sanitize_cli_session_id(key) or not key.startswith("ses_"):
            continue
        rows.append(
            {
                "id": key,
                "title": redact_text(label.strip(), limit=120) if isinstance(label, str) else key,
                "snippet": "",
                "source": "provider",
                "updated_at": _normalize_updated_at(updated),
                "cwd": path
                if isinstance(path, str) and os.path.isabs(path) and path.isprintable()
                else "",
            }
        )
    return rows, len(records) > limit


def v2_history(db: Path, sid: str, max_turns: int, max_chars: int) -> dict | None:
    """None means a legacy database. An absent V2 ID never falls back to V1."""
    from swarm.core.cli_session_select import _normalize_updated_at

    if _symlinked_component(db):
        raise ValueError("Linked OpenCode store.")
    with closing(
        sqlite3.connect(db.absolute().as_uri() + "?mode=ro", uri=True, timeout=0.1)
    ) as con:
        if not con.execute("PRAGMA table_info(session_v2)").fetchone():
            return None
        session = con.execute(
            "SELECT directory FROM session_v2 WHERE id = ? AND time_archived IS NULL AND parent_id IS NULL",
            (sid,),
        ).fetchone()
        if not session:
            return {}
        turns = []
        failed = False
        remaining = max_chars
        budget = 4 * 1024 * 1024
        for role, raw, created in con.execute(
            "SELECT type, CASE WHEN length(data) <= 262144 THEN data END, time_created "
            "FROM session_message WHERE session_id = ? AND type IN ('user','assistant') "
            "ORDER BY seq DESC LIMIT ?",
            (sid, min(max(0, max_turns) * 4, 800)),
        ):
            if remaining <= 0 or len(turns) >= max_turns:
                break
            if not raw:
                continue
            budget -= len(raw)
            if budget < 0:
                break
            try:
                message = json.loads(raw)
            except (ValueError, RecursionError):
                continue
            if not isinstance(message, dict):
                continue
            if role == "assistant" and message.get("error"):
                if not turns:
                    failed = True
                continue
            if role == "user":
                text = message.get("text")
            else:
                blocks = message.get("content")
                if not isinstance(blocks, list):
                    continue
                text = "\n".join(
                    part["text"]
                    for part in blocks
                    if isinstance(part, dict)
                    and part.get("type") == "text"
                    and not part.get("synthetic")
                    and not part.get("ignored")
                    and isinstance(part.get("text"), str)
                )
            if isinstance(text, str) and text.strip():
                text = text.strip()[:remaining]
                turns.append(
                    {
                        "role": role,
                        "content": text,
                        "ts": _normalize_updated_at(created),
                    }
                )
                remaining -= len(text)
        return {
            "turns": list(reversed(turns)),
            "cwd": session[0],
            "git_branch": None,
            "failed": failed,
        }


def selected_history(db: Path, sid: str, folder=None) -> dict:
    rows, _ = catalogue(db, sid=sid, limit=1, folder=folder)
    if not rows or rows[0]["id"] != sid:
        raise ValueError("Session unavailable.")
    history = v2_history(db, sid, 200, 60000)
    if history is None:
        history = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=60000)
    if not history or not history.get("turns") or history.get("cwd") != rows[0]["cwd"]:
        raise ValueError("No readable history.")
    return {**history, "title": rows[0]["title"]}
