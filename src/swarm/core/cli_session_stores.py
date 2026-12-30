"""Provider-owned session stores (ids + display metadata + transcript readers).

Used when a CLI has no official non-interactive list argv but still owns
sessions on disk. Operating Swarm does **not** invent a parallel session DB —
we only enumerate / read the CLI's own files.

Transcript import: ``read_provider_transcript`` dispatches through a
pluggable reader map so WebUI select can hydrate agy / grok / opencode / qwen.
Agy conversation sqlite stores protobuf blobs; the agy reader extracts
user/assistant printable text heuristically and never treats the DB as a
swarm SoT. Never open secret-shaped payloads.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
import sqlite3
import stat
import time
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from swarm.core.agent_question import (
    AGENT_QUESTION_KIND as _AGENT_QUESTION_KIND,
)
from swarm.core.agent_question import (
    AGENT_QUESTION_ROLE as _AGENT_QUESTION_ROLE,
)
from swarm.core.cli_catalog import (
    AGY_CONVERSATIONS_STORE,
    CLAUDE_PROJECTS_STORE,
    CODEX_SESSIONS_STORE,
    DEFAULT_CODEX_HOME,
    DEFAULT_OMP_SESSIONS_DIR,
    GEMINI_SESSIONS_STORE,
    OMP_SESSIONS_STORE,
    PI_SESSIONS_STORE,
    QWEN_SESSIONS_STORE,
)
from swarm.core.cli_sessions import sanitize_cli_session_id

logger = logging.getLogger(__name__)

TranscriptReader = Callable[..., dict[str, Any] | None]

DEFAULT_GROK_SESSIONS_DIR = "~/.grok/sessions"
# omp's own store: ~/.omp/agent/sessions/<encoded-cwd>/<timestamp>_<sid>.jsonl
DEFAULT_OMP_HOST_SESSIONS_DIR = DEFAULT_OMP_SESSIONS_DIR
DEFAULT_OPENCODE_SHARE_DIR = "~/.local/share/opencode"
DEFAULT_AGY_CONVERSATIONS_DIR = "~/.gemini/antigravity-cli/conversations"
DEFAULT_QWEN_PROJECTS_DIR = "~/.qwen/projects"
DEFAULT_CLAUDE_PROJECTS_DIR = "~/.claude/projects"
DEFAULT_GEMINI_SESSIONS_DIR = "~/.gemini/tmp"
DEFAULT_PI_SESSIONS_DIR = "~/.pi/agent/sessions"

_TRANSCRIPT_MAX_TURNS = 200
_TRANSCRIPT_MAX_CHARS = 60000


def list_store_sessions(
    kind: str,
    store_dir: str | Path | None,
    *,
    with_titles: bool = True,
    project_cwd: str | None = None,
) -> list[dict[str, Any]]:
    """Enumerate one provider store. Unknown kind → empty (no fake rows).

    ``with_titles`` is forwarded to every lister so callers can ask for
    metadata-only rows without special-casing the provider. Only qwen builds
    titles, and it is the only lister that opens a file to do it; the other two
    accept the flag and ignore it.
    """
    if kind == AGY_CONVERSATIONS_STORE:
        return list_agy_conversations(store_dir, with_titles=with_titles)
    if kind == QWEN_SESSIONS_STORE:
        return list_qwen_sessions(store_dir, with_titles=with_titles)
    if kind == OMP_SESSIONS_STORE:
        return list_omp_sessions(store_dir, with_titles=with_titles)
    if kind == CODEX_SESSIONS_STORE:
        from swarm.core.codex_native import list_codex_sessions

        return list_codex_sessions(store_dir, with_titles=with_titles)
    if kind == CLAUDE_PROJECTS_STORE:
        return list_claude_sessions(store_dir, with_titles=with_titles)
    if kind == GEMINI_SESSIONS_STORE:
        return list_gemini_sessions(
            store_dir, project_cwd=project_cwd, with_titles=with_titles
        )
    if kind == PI_SESSIONS_STORE:
        return list_pi_sessions(store_dir, with_titles=with_titles, project_cwd=project_cwd)
    logger.warning("Unknown CLI session store %r — not listing", kind)
    return []


# Only the newest 50 provider rows can reach merge_session_rows' picker page.
_AGY_PICKER_LIMIT = 50


def _agy_label(value: object, sid: str) -> str:
    if not isinstance(value, str):
        return ""
    text = " ".join(value.split())
    if (
        not text
        or text == sid
        or not text.isprintable()
        or re.fullmatch(
            r"[0-9a-f-]{36}|[0-9a-f]{32}|untitled(?: session| conversation)?"
            r"|new (?:session|conversation|chat)|empty session|session [0-9]+",
            text,
            re.I,
        )
        or (len(text) >= 8 and _agy_is_noise(text))
    ):
        return ""
    from swarm.core.codex_native import redact_text

    return redact_text(text, limit=120)


def _agy_title_db(path: Path) -> sqlite3.Connection:
    # Read the checkpoint only, without creating SQLite journals or shared
    # memory in a provider directory. A later list can pick up newer titles.
    con = sqlite3.connect(
        path.absolute().as_uri() + "?mode=ro&immutable=1", uri=True, timeout=0
    )
    # Bound even a damaged / unindexed store that would scan before LIMIT.
    con.set_progress_handler(lambda: 1, 50_000)
    return con


def _agy_first_prompt(path: Path) -> str:
    try:
        with contextlib.closing(_agy_title_db(path)) as con:
            for (blob,) in con.execute(
                "SELECT CASE WHEN typeof(step_payload) = 'blob' AND length(step_payload) <= 65536 THEN step_payload END "
                "FROM steps WHERE step_type = ? ORDER BY idx LIMIT 4",
                (_AGY_STEP_USER,),
            ):
                if not isinstance(blob, bytes):
                    continue
                # Never guess from printable strings, tool output or previews.
                prompt = _agy_proto_text(blob, _AGY_USER_PAYLOAD_FIELD, _AGY_USER_TEXT_FIELD)
                label = _agy_label(prompt, path.stem)
                if label:
                    return label
    except sqlite3.Error:
        pass
    return ""


def _agy_picker_titles(root: Path, rows: list[dict[str, Any]]) -> None:
    if not rows or _symlinked_component(root):
        return
    page = {row["id"]: row for row in rows if not (root / f"{row['id']}.db").is_symlink()}
    index = root.parent / "conversation_summaries.db"
    if page and index.is_file() and not index.is_symlink():
        placeholders = ",".join("?" for _ in page)
        try:
            with contextlib.closing(_agy_title_db(index)) as con:
                for sid, title in con.execute(
                    "SELECT conversation_id, substr(title, 1, 512) "
                    f"FROM conversation_summaries WHERE conversation_id IN ({placeholders}) "
                    "LIMIT ?",
                    (*page, len(page)),
                ):
                    if sid in page:
                        page[sid]["title"] = _agy_label(title, sid)
        except sqlite3.Error:
            pass  # Older AGY stores may lack the title column.
    for sid, row in page.items():
        if not row["title"]:
            row["title"] = _agy_first_prompt(root / f"{sid}.db")


def list_agy_conversations(
    store_dir: str | Path | None,
    *,
    with_titles: bool = True,
) -> list[dict[str, Any]]:
    """List IDs and mtimes, enriching only the picker page when requested."""
    if not store_dir:
        return []
    root = Path(store_dir).expanduser()
    if not root.is_dir():
        return []
    rows: list[dict[str, Any]] = []
    try:
        entries = list(root.iterdir())
    except OSError:
        logger.warning("Could not read agy conversations dir %s", root)
        return []
    for path in entries:
        if not path.is_file() or path.suffix != ".db":
            continue
        sid = sanitize_cli_session_id(path.stem)
        if not sid:
            continue
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        updated = datetime.fromtimestamp(mtime, tz=UTC).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        rows.append(
            {
                "id": sid,
                "title": "" if with_titles else sid,
                "snippet": "",
                "updated_at": updated,
                "source": "provider",
            }
        )
    rows.sort(key=lambda row: str(row.get("updated_at") or ""), reverse=True)
    if with_titles:
        _agy_picker_titles(root, rows[:_AGY_PICKER_LIMIT])
    return rows


_QWEN_FIRST_USER_SCAN_LINES = 40


def _qwen_first_user_text(path: Path) -> str:
    """First real user prompt in a qwen JSONL, or "" (metadata only, cheap scan)."""
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            for index, line in enumerate(handle):
                if index >= _QWEN_FIRST_USER_SCAN_LINES:
                    break
                line = line.strip()
                if not line:
                    continue
                try:
                    blob = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(blob, dict) or blob.get("type") != "user":
                    continue
                message = blob.get("message") or {}
                for part in (message.get("parts") or []):
                    text = part.get("text") if isinstance(part, dict) else None
                    if isinstance(text, str) and text.strip():
                        return text.strip()
    except OSError:
        return ""
    return ""


_QWEN_TRANSCRIPT_MAX_TURNS = _TRANSCRIPT_MAX_TURNS
_QWEN_TRANSCRIPT_MAX_CHARS = _TRANSCRIPT_MAX_CHARS


def _qwen_session_file(store_dir: str | Path | None, session_id: str) -> Path | None:
    sid = sanitize_cli_session_id(session_id)
    if not sid or not store_dir:
        return None
    root = Path(store_dir).expanduser()
    try:
        matches = list(root.glob(f"*/chats/{sid}.jsonl"))
    except OSError:
        return None
    return matches[0] if matches else None


def read_qwen_transcript(
    store_dir: str | Path | None,
    session_id: str,
    *,
    max_turns: int = _QWEN_TRANSCRIPT_MAX_TURNS,
    max_chars: int = _QWEN_TRANSCRIPT_MAX_CHARS,
    exact_path: Path | None = None,
) -> dict[str, Any] | None:
    """Provider transcript for a qwen session: turns + real cwd/branch.

    Turns are ``{role, content}`` (user/model text only — thought parts,
    tool calls/results, and system chrome are skipped). Bounded scan so a
    huge JSONL cannot blow up the select path. Returns ``None`` when the
    session file is missing or unreadable (caller proceeds without import).
    """
    path = exact_path if exact_path is not None else _qwen_session_file(store_dir, session_id)
    if path is None:
        return None
    turns: list[dict[str, str]] = []
    chars = 0
    cwd: str | None = None
    branch: str | None = None
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return None
    with handle:
        # Exact native selection is bounded even if a corrupted recording
        # consists of one huge line. Never import a truncated partial event.
        remaining = 8 * 1024 * 1024
        for line in iter(lambda: handle.readline(262145) if exact_path is not None else handle.readline(), ""):
            if exact_path is not None:
                remaining -= len(line.encode("utf-8"))
                if remaining < 0 or len(line) > 262144:
                    return None
            if len(turns) >= max_turns or chars >= max_chars:
                break
            line = line.strip()
            if not line:
                continue
            try:
                blob = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(blob, dict):
                continue
            if exact_path is not None and (blob.get("sessionId") != session_id or (cwd and blob.get("cwd") and blob.get("cwd") != cwd)):
                return None
            if cwd is None and isinstance(blob.get("cwd"), str) and blob["cwd"].strip():
                cwd = blob["cwd"].strip()
            if branch is None and isinstance(blob.get("gitBranch"), str) and blob["gitBranch"].strip():
                branch = blob["gitBranch"].strip()
            kind = blob.get("type")
            message = blob.get("message")
            if not isinstance(message, dict):
                continue
            parts = message.get("parts")
            if not isinstance(parts, list):
                continue
            if kind == "user":
                role = "user"
            elif kind == "assistant" and message.get("role") == "model":
                role = "assistant"
            else:
                continue
            texts = [
                str(part.get("text")).strip()
                for part in parts
                if isinstance(part, dict)
                and isinstance(part.get("text"), str)
                and part.get("text").strip()
                and not part.get("thought")
            ]
            content = "\n".join(texts).strip()
            if not content:
                continue
            turns.append({"role": role, "content": content})
            chars += len(content)
    if not turns and cwd is None and branch is None:
        return None
    return {"turns": turns, "cwd": cwd, "git_branch": branch}


# --- omp --------------------------------------------------------------------

# omp session ids are hex strings (16 chars in current builds; accept 8+ so
# older/shorter schemes still resolve without letting prose through).
# omp session ids are hyphenated UUIDs (e.g. 01a0b694-440e-740c-aa3a-
# cfa4e89c4847, seen live in ~/.omp/agent/sessions). The original fullmatch on
# [0-9a-f]{8,} rejected every real id (hyphens), so the lister filtered out all
# sessions and never resumed. Accept compact hex too — fixture shape and
# tolerant of omp id-format drift — but still demand hex-only segments so junk
# stems ("partial", "not-an-id") never look like ids.
_OMP_ID_RE = re.compile(r"[0-9a-fA-F]{8,}(?:-[0-9a-fA-F]{4,})*")


def list_omp_sessions(
    store_dir: str | Path | None,
    *,
    with_titles: bool = True,
) -> list[dict[str, Any]]:
    """List omp session ids from ``<dir>/<encoded-cwd>/<timestamp>_<sid>.jsonl``.

    omp (Oh My Pi) prints plain text under ``-p`` — no id reaches stdout — but
    it persists every session as JSONL whose stem ends in the session id
    (can1357/oh-my-pi ``docs/session.md``). Metadata only: id + mtime; the
    body is never parsed here.

    ``with_titles`` is accepted for signature parity with the qwen lister and
    ignored: the title here *is* the id and costs nothing to produce, so there
    is no per-entry read to skip.
    """
    del with_titles  # no per-entry read to skip; see docstring
    if not store_dir:
        return []
    root = Path(store_dir).expanduser()
    if not root.is_dir():
        return []
    rows: list[dict[str, Any]] = []
    try:
        files = list(root.glob("*/*.jsonl"))
    except OSError:
        logger.warning("Could not read omp sessions dir %s", root)
        return []
    for path in files:
        stem = path.stem
        # <timestamp>_<sessionId>.jsonl — the id is the last underscore token.
        # omp ids are hex (uuid-derived per its session.md), so demand hex shape
        # after the generic sanitize pass — junk stems must never look like ids.
        token = stem.rsplit("_", 1)[-1] if stem else ""
        sid = sanitize_cli_session_id(token)
        if not sid or not _OMP_ID_RE.fullmatch(sid):
            continue
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        updated = datetime.fromtimestamp(mtime, tz=UTC).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        rows.append(
            {
                "id": sid,
                "title": sid,
                "snippet": "",
                "updated_at": updated,
                "source": "provider",
            }
        )
    rows.sort(key=lambda row: str(row.get("updated_at") or ""), reverse=True)
    return rows


def latest_omp_session_id(store_dir: str | Path | None) -> str | None:
    """Newest omp session id in the store, or None (never invents one)."""
    rows = list_omp_sessions(store_dir)
    return str(rows[0]["id"]) if rows else None


# --- grok ------------------------------------------------------------------

def _grok_content_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str) and item.strip():
                parts.append(item.strip())
            elif isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str) and text.strip() and item.get("type", "text") == "text":
                    parts.append(text.strip())
        return "\n".join(parts).strip()
    return ""


def _grok_session_file(store_dir: str | Path | None, session_id: str, *, exact: bool = False) -> Path | None:
    sid = sanitize_cli_session_id(session_id)
    if not sid or not store_dir:
        return None
    root = Path(store_dir).expanduser()
    if not root.is_dir():
        return None
    try:
        matches = list(root.glob(f"*/{sid}/chat_history.jsonl"))
    except OSError:
        return None
    if matches and not exact:
        return matches[0]
    # Nested worktree / subagent layouts: */*/<sid>/chat_history.jsonl
    try:
        deep = list(root.glob(f"*/*/{sid}/chat_history.jsonl"))
    except OSError:
        return None
    if not exact:
        return deep[0] if deep else None
    candidates = matches + deep
    return candidates[0] if len(candidates) == 1 and not _symlinked_component(candidates[0]) else None


def read_grok_transcript(
    store_dir: str | Path | None,
    session_id: str,
    *,
    max_turns: int = _TRANSCRIPT_MAX_TURNS,
    max_chars: int = _TRANSCRIPT_MAX_CHARS,
) -> dict[str, Any] | None:
    """Read ``~/.grok/sessions/<cwd-enc>/<sid>/chat_history.jsonl`` turns."""
    path = _grok_session_file(store_dir, session_id)
    if path is None:
        return None
    turns: list[dict[str, str]] = []
    chars = 0
    cwd: str | None = None
    # Parent of sid dir is URL-encoded cwd (%2Fhome%2F...)
    try:
        encoded = path.parent.parent.name
        decoded = unquote(encoded)
        if os.path.isabs(decoded) and "\x00" not in decoded:
            cwd = decoded
    except Exception:
        cwd = None
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return None
    with handle:
        for line in handle:
            if len(turns) >= max_turns or chars >= max_chars:
                break
            line = line.strip()
            if not line:
                continue
            try:
                blob = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(blob, dict):
                continue
            # Skip synthetic chrome / system reminders.
            if blob.get("synthetic_reason"):
                continue
            kind = str(blob.get("type") or "").lower()
            if kind == "user":
                role = "user"
            elif kind == "assistant":
                role = "assistant"
            else:
                continue
            content = _grok_content_text(blob.get("content"))
            if not content:
                continue
            turns.append({"role": role, "content": content})
            chars += len(content)
    if not turns and cwd is None:
        return None
    return {"turns": turns, "cwd": cwd, "git_branch": None}


# --- opencode --------------------------------------------------------------

# Stored rows the sqlite transcript read may pull per turn it can keep. The
# ``message`` table is already turn-shaped — every row is a candidate user or
# assistant turn — but a message with no text part yields nothing, so the
# read is sized above ``max_turns`` to cover the sparse case. It is read
# newest-window-first, so an over-large window costs a little I/O and never
# the wrong end of the conversation.
OPENCODE_STEPS_PER_TURN = 8

# Chunks per ``part`` ``IN (...)`` list. Older sqlite builds cap bound
# variables at 999; chunking keeps a page from raising on one, and a raise
# inside the ``except sqlite3.Error`` below would silently yield no text at
# all rather than an error.
OPENCODE_PART_CHUNK = 400

def _opencode_db_path(store_dir: str | Path | None) -> Path | None:
    if not store_dir:
        return None
    root = Path(store_dir).expanduser()
    db = root / "opencode.db"
    return db if db.is_file() else None


def _opencode_part_text(pdata: dict[str, Any]) -> str:
    """Transcript text for one part, or ``""`` when it cannot render.

    Kept as the single text filter so the synthetic rule stays in one place;
    :func:`_opencode_part_classify` is what says *why* a part produced nothing.
    """
    _, rendered = _opencode_part_classify(pdata)
    return rendered if rendered not in OPENCODE_DROP_REASONS else ""


# Drop reasons. A part that cannot render used to leave no trace at all, which
# made "the agent said nothing" and "we discarded the agent's question" the
# same observation. Each reason is counted separately because they mean
# different things: ``synthetic`` is deliberate filler, ``non_text`` is a tool
# or a reasoning trace, and ``empty`` is a text part with nothing in it.
OPENCODE_DROP_SYNTHETIC = "synthetic"
OPENCODE_DROP_NON_TEXT = "non_text"
OPENCODE_DROP_EMPTY = "empty"
OPENCODE_DROP_UNREADABLE = "unreadable"

OPENCODE_DROP_REASONS = (
    OPENCODE_DROP_NON_TEXT,
    OPENCODE_DROP_SYNTHETIC,
    OPENCODE_DROP_EMPTY,
    OPENCODE_DROP_UNREADABLE,
)

# The transcript role for a request the agent is blocked on. Not ``user`` and
# not ``assistant``: it is a prompt awaiting an operator decision, and the UI
# has to be able to branch on that without matching the content text.
# Imported, not redefined — ``transcript_roles`` and the three persistence
# whitelists have to agree on this name or the row is re-classified in
# transit.
AGENT_QUESTION_ROLE = _AGENT_QUESTION_ROLE
AGENT_QUESTION_KIND = _AGENT_QUESTION_KIND


def _empty_drop_tally() -> dict[str, int]:
    tally = dict.fromkeys(OPENCODE_DROP_REASONS, 0)
    tally["total"] = 0
    return tally


def _tally_drop(tally: dict[str, int], reason: str) -> None:
    tally[reason] = tally.get(reason, 0) + 1
    tally["total"] = tally.get("total", 0) + 1


def _opencode_options(raw: Any) -> list[dict[str, str]]:
    """``[{label, description}]`` from either shape opencode writes.

    A live store holds both: the plain list, and a ``{"item": [...]}`` wrapper
    that is how a ``Set`` survives serialisation. Reading only the list would
    silently render some questions with no options at all.
    """
    if isinstance(raw, dict):
        raw = raw.get("item")
    if not isinstance(raw, list):
        return []
    out: list[dict[str, str]] = []
    for entry in raw:
        if isinstance(entry, str):
            label = entry.strip()
            if label:
                out.append({"label": label, "description": ""})
            continue
        if not isinstance(entry, dict):
            continue
        label = str(entry.get("label") or "").strip()
        if not label:
            continue
        out.append(
            {
                "label": label[:512],
                "description": str(entry.get("description") or "").strip()[:2048],
            }
        )
    return out


def _opencode_question_from_tool(
    pdata: dict[str, Any]
) -> dict[str, Any] | None:
    """The prompt payload for a part the agent is blocked on, else ``None``.

    Read off a live store (opencode v2.0.18), where a question or a permission
    request is a ``part`` with ``type: "tool"`` — never ``type: "text"``. The
    two shapes that block are:

    * ``tool: "question"`` with ``state.input.questions[]`` carrying the
      options, and
    * any tool whose ``state.status`` is still ``"pending"`` — the permission
      decision, with an empty input and the run halted.

    ``completed`` and ``error`` are past tense: the decision already happened
    (or failed to), so they are not prompts and must not be re-rendered as one.
    """
    if pdata.get("type") != "tool":
        return None
    state = pdata.get("state")
    state = state if isinstance(state, dict) else {}
    status = str(state.get("status") or "").strip().lower()
    tool = str(pdata.get("tool") or "").strip()
    if status != "pending":
        return None

    questions: list[dict[str, Any]] = []
    raw_input = state.get("input")
    raw_input = raw_input if isinstance(raw_input, dict) else {}
    entries = raw_input.get("questions")
    if isinstance(entries, list):
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            ask = str(entry.get("question") or "").strip()
            if not ask:
                continue
            questions.append(
                {
                    "question": ask[:4000],
                    "header": str(entry.get("header") or "").strip()[:200],
                    "options": _opencode_options(entry.get("options")),
                }
            )

    if tool == "question" and not questions:
        # A ``question`` tool part with no usable input is malformed. Inventing
        # a permission prompt for it would put a decision in front of the
        # operator that the agent never asked for.
        return None

    if tool == "question" and questions:
        kind = "question"
        prompt = "\n\n".join(
            f"{item['header']}: {item['question']}" if item["header"] else item["question"]
            for item in questions
        )
        payload: dict[str, Any] = {
            "kind": kind,
            "call_id": str(pdata.get("callID") or "")[:200],
            "pending": True,
            "decline_label": "Neither of these — skip this and continue",
            "questions": questions,
        }
    else:
        # A tool parked on ``pending`` with nothing to ask is the permission
        # decision. opencode halts the run until it is answered, so "no" has to
        # be as reachable as "always" or the operator cannot escape it.
        kind = "permission"
        prompt = str(
            state.get("title")
            or pdata.get("tool")
            or "This tool call is waiting for your permission"
        ).strip()
        payload = {
            "kind": kind,
            "call_id": str(pdata.get("callID") or "")[:200],
            "pending": True,
            "decline_label": "No — deny and stop",
            "questions": [
                {
                    "question": prompt[:4000],
                    "header": "Permission",
                    "options": [
                        {"label": "Yes — allow once", "description": ""},
                        {"label": "Always allow", "description": ""},
                    ],
                }
            ],
        }
    if not prompt:
        return None
    # The one-line prompt is duplicated into the turn's ``content`` so a
    # reader that only knows about text still shows the agent asking, rather
    # than the card rendering next to an empty bubble.
    payload["prompt"] = prompt
    return payload


def _opencode_part_classify(
    pdata: Any,
) -> tuple[dict[str, Any] | None, str]:
    """``(question_payload_or_None, text_or_drop_reason)`` for one part.

    The second element is the rendered text when the part rendered, and the
    drop reason when it did not — one return, because the reader has to know
    both things and had to guess at the second one before.
    """
    if not isinstance(pdata, dict):
        return None, OPENCODE_DROP_UNREADABLE
    question = _opencode_question_from_tool(pdata)
    if question is not None:
        return question, ""
    if pdata.get("type") != "text":
        return None, OPENCODE_DROP_NON_TEXT
    if pdata.get("synthetic") is True:
        return None, OPENCODE_DROP_SYNTHETIC
    text = pdata.get("text")
    if not isinstance(text, str):
        return None, OPENCODE_DROP_EMPTY
    text = text.strip()
    if not text:
        return None, OPENCODE_DROP_EMPTY
    return None, text


def _opencode_page_size(max_turns: int) -> int:
    """Rows the ``message`` read may pull for ``max_turns`` turns it can keep.

    Clamped at zero: sqlite reads a negative ``LIMIT`` as *no* limit, which
    would turn the bound back into the unbounded read it replaced.
    """
    try:
        turns = int(max_turns)
    except (TypeError, ValueError):
        turns = 0
    return max(0, turns) * OPENCODE_STEPS_PER_TURN


def _opencode_part_window(max_turns: int) -> int:
    """How many candidate messages one batched ``part`` read covers.

    A message only becomes a turn when it has text, so the loop may walk past
    ``max_turns`` candidates before the budget is met. Reading parts for the
    whole page instead would reintroduce the waste the page bound just removed;
    reading them per row is the N+1 this replaced. A window keeps the read
    proportional to the candidates actually consumed, and a second window is
    only issued when the first one did not fill the budget.
    """
    try:
        turns = int(max_turns)
    except (TypeError, ValueError):
        turns = 0
    return max(1, turns)


def _opencode_parts_by_message(
    con: sqlite3.Connection, message_ids: list[Any]
) -> dict[Any, list[Any]]:
    """All the given messages' parts in one (chunked) read, grouped by id.

    ``ORDER BY message_id, time_created`` reproduces the per-message ordering
    the one-row-at-a-time read relied on; ``time_created`` alone is not safe
    across messages. A chunk that cannot be read degrades to "no text for
    those messages" — the same floor the per-message guard had, and never
    ``None`` for the session.
    """
    grouped: dict[Any, list[Any]] = {}
    ids = [mid for mid in message_ids if mid]
    for start in range(0, len(ids), OPENCODE_PART_CHUNK):
        chunk = ids[start : start + OPENCODE_PART_CHUNK]
        placeholders = ",".join("?" * len(chunk))
        try:
            rows = con.execute(
                "SELECT message_id, data FROM part "
                f"WHERE message_id IN ({placeholders}) "
                "ORDER BY message_id, time_created ASC",
                tuple(chunk),
            ).fetchall()
        except sqlite3.Error:
            for mid in chunk:
                grouped.setdefault(mid, [])
            continue
        for mid, raw in rows:
            grouped.setdefault(mid, []).append(raw)
    return grouped


def _read_opencode_v2_transcript(
    con: sqlite3.Connection, sid: str, *, max_turns: int, max_chars: int,
) -> dict[str, Any] | None:
    """OpenCode 2 stores visible text inline with the native message."""
    try:
        session = con.execute("SELECT directory FROM session_v2 WHERE id = ?", (sid,)).fetchone()
        if session is None:
            return None
        rows = con.execute(
            "SELECT type,data,time_created FROM session_message WHERE session_id = ? "
            "AND type IN ('user','assistant') ORDER BY seq DESC LIMIT ?",
            (sid, max_turns),
        ).fetchall()
    except sqlite3.Error:
        return None
    turns = []
    used = 0
    for role, raw, created in rows:
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        if role == "user":
            text = data.get("text")
        else:
            parts = data.get("content")
            text = "\n".join(
                part["text"] for part in (parts if isinstance(parts, list) else [])
                if isinstance(part, dict) and part.get("type") == "text"
                and isinstance(part.get("text"), str) and not part.get("synthetic")
            )
        if not isinstance(text, str) or not text.strip():
            continue
        remaining = max_chars - used
        if remaining <= 0:
            break
        text = text.strip()[:remaining]
        turns.append({"role": role, "content": text})
        used += len(text)
    return {"turns": list(reversed(turns)), "cwd": session[0], "git_branch": None}


def _read_opencode_db_transcript(
    db_path: Path,
    session_id: str,
    *,
    max_turns: int,
    max_chars: int,
) -> dict[str, Any] | None:
    """Turns from the opencode sqlite store, bounded in both reads.

    The ``message`` read is a bounded page of the newest rows re-``ORDER BY``ed
    ascending: a resume wants the tail of the conversation, and an
    ascending-only ``LIMIT`` would import its head. The ``part`` read is one
    statement per window of candidate messages rather than one per message.
    ``max_turns`` and ``max_chars`` still apply in Python as the safety net.
    """
    sid = sanitize_cli_session_id(session_id)
    if not sid:
        return None
    try:
        con = sqlite3.connect(f"{db_path.absolute().as_uri()}?mode=ro", uri=True)
    except (sqlite3.Error, ValueError):
        return None
    try:
        cwd: str | None = None
        try:
            row = con.execute(
                "SELECT directory FROM session WHERE id = ? LIMIT 1", (sid,)
            ).fetchone()
            if row and isinstance(row[0], str) and row[0].strip():
                cwd = row[0].strip()
        except sqlite3.Error:
            pass
        try:
            messages = con.execute(
                "SELECT id, data, time_created FROM ("
                "  SELECT id, data, time_created FROM message"
                "  WHERE session_id = ?"
                "  ORDER BY time_created DESC LIMIT ?"
                ") ORDER BY time_created ASC",
                (sid, _opencode_page_size(max_turns)),
            ).fetchall()
        except sqlite3.Error:
            return _read_opencode_v2_transcript(con, sid, max_turns=max_turns, max_chars=max_chars)
        # Cheap pre-scan of the page: parse the ``data`` blobs (no parts) and
        # keep the rows whose role can render. The part reads below are per
        # window, so this decides what the batched read has to cover.
        candidates: list[tuple[Any, dict[str, Any]]] = []
        for mid, data, _tc in messages:
            try:
                meta = json.loads(data) if data else {}
            except json.JSONDecodeError:
                meta = {}
            if not isinstance(meta, dict):
                continue
            if str(meta.get("role") or "").lower() not in ("user", "assistant"):
                continue
            candidates.append((mid, meta))
        window = _opencode_part_window(max_turns)
        turns: list[dict[str, Any]] = []
        dropped = _empty_drop_tally()
        chars = 0
        for start in range(0, len(candidates), window):
            if len(turns) >= max_turns or chars >= max_chars:
                break
            batch = candidates[start : start + window]
            parts_by_message = _opencode_parts_by_message(
                con, [mid for mid, _meta in batch]
            )
            for mid, meta in batch:
                if len(turns) >= max_turns or chars >= max_chars:
                    break
                role = str(meta.get("role") or "").lower()
                if cwd is None:
                    path_meta = meta.get("path")
                    if isinstance(path_meta, dict):
                        for key in ("cwd", "root"):
                            raw = path_meta.get(key)
                            if isinstance(raw, str) and raw.strip():
                                cwd = raw.strip()
                                break
                texts: list[str] = []
                asked: list[dict[str, Any]] = []
                for pdata_raw in parts_by_message.get(mid, ()):
                    try:
                        pdata = json.loads(pdata_raw) if pdata_raw else {}
                    except json.JSONDecodeError:
                        pdata = None
                    question, rendered = _opencode_part_classify(pdata)
                    if question is not None:
                        asked.append(question)
                        continue
                    if rendered in OPENCODE_DROP_REASONS:
                        _tally_drop(dropped, rendered)
                        continue
                    texts.append(rendered)
                content = "\n".join(texts).strip()
                # The message's own text comes first: an agent that said
                # "here is what I found, which do you want?" produced two
                # parts, and rendering the question above the sentence that
                # gives it meaning inverts what was said.
                if content:
                    turns.append({"role": role, "content": content})
                    chars += len(content)
                for question in asked:
                    if len(turns) >= max_turns or chars >= max_chars:
                        break
                    prompt = str(question.get("prompt") or "")
                    turns.append(
                        {
                            "role": AGENT_QUESTION_ROLE,
                            "kind": AGENT_QUESTION_KIND,
                            "content": prompt,
                            "question": {
                                key: value
                                for key, value in question.items()
                                if key != "prompt"
                            },
                        }
                    )
                    chars += len(prompt)
        if not turns and cwd is None:
            return None
        return {
            "turns": turns,
            "cwd": cwd,
            "git_branch": None,
            "dropped_parts": dropped,
        }
    finally:
        con.close()


def _read_opencode_fs_transcript(
    store_dir: Path,
    session_id: str,
    *,
    max_turns: int,
    max_chars: int,
) -> dict[str, Any] | None:
    sid = sanitize_cli_session_id(session_id)
    if not sid:
        return None
    # Filesystem fallback for the same store. Its per-message part read is the
    # same shape the sqlite reader above no longer has — a glob, a file read
    # and a parse per message, over an unbounded list of every message in the
    # session. It is not the path the current opencode layout takes, so it is
    # left alone here; whoever bounds it next should bound both reads.
    msg_dir = store_dir / "storage" / "message" / sid
    if not msg_dir.is_dir():
        return None
    cwd: str | None = None
    # session metadata may live under storage/session/<project>/<sid>
    try:
        for meta_path in store_dir.glob(f"storage/session/*/{sid}"):
            if meta_path.is_file():
                try:
                    meta = json.loads(meta_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                if isinstance(meta, dict):
                    raw = meta.get("directory")
                    if isinstance(raw, str) and raw.strip():
                        cwd = raw.strip()
                        break
    except OSError:
        pass
    files = sorted(msg_dir.glob("*.json"), key=lambda p: p.stat().st_mtime)
    # Prefer time.created inside JSON when present.
    loaded: list[tuple[int, dict[str, Any], Path]] = []
    for path in files:
        try:
            blob = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(blob, dict):
            continue
        created = 0
        t = blob.get("time")
        if isinstance(t, dict) and isinstance(t.get("created"), (int, float)):
            created = int(t["created"])
        loaded.append((created, blob, path))
    loaded.sort(key=lambda row: row[0])
    turns: list[dict[str, Any]] = []
    dropped = _empty_drop_tally()
    chars = 0
    part_root = store_dir / "storage" / "part"
    for _created, blob, _path in loaded:
        if len(turns) >= max_turns or chars >= max_chars:
            break
        role = str(blob.get("role") or "").lower()
        if role not in ("user", "assistant"):
            continue
        mid = str(blob.get("id") or "")
        texts: list[str] = []
        asked: list[dict[str, Any]] = []
        if mid:
            pdir = part_root / mid
            if pdir.is_dir():
                part_files = sorted(pdir.glob("*.json"))
                part_loaded: list[tuple[int, dict[str, Any]]] = []
                for pf in part_files:
                    try:
                        pdata = json.loads(pf.read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError):
                        pdata = None
                    if not isinstance(pdata, dict):
                        _tally_drop(dropped, OPENCODE_DROP_UNREADABLE)
                        continue
                    pc = 0
                    pt = pdata.get("time")
                    if isinstance(pt, dict) and isinstance(pt.get("start"), (int, float)):
                        pc = int(pt["start"])
                    part_loaded.append((pc, pdata))
                part_loaded.sort(key=lambda row: row[0])
                for _pc, pdata in part_loaded:
                    question, rendered = _opencode_part_classify(pdata)
                    if question is not None:
                        asked.append(question)
                        continue
                    if rendered in OPENCODE_DROP_REASONS:
                        _tally_drop(dropped, rendered)
                        continue
                    texts.append(rendered)
        content = "\n".join(texts).strip()
        if content:
            turns.append({"role": role, "content": content})
            chars += len(content)
        for question in asked:
            if len(turns) >= max_turns or chars >= max_chars:
                break
            prompt = str(question.get("prompt") or "")
            turns.append(
                {
                    "role": AGENT_QUESTION_ROLE,
                    "kind": AGENT_QUESTION_KIND,
                    "content": prompt,
                    "question": {
                        key: value for key, value in question.items() if key != "prompt"
                    },
                }
            )
            chars += len(prompt)
    if not turns and cwd is None:
        return None
    return {
        "turns": turns,
        "cwd": cwd,
        "git_branch": None,
        "dropped_parts": dropped,
    }


def read_opencode_transcript(
    store_dir: str | Path | None,
    session_id: str,
    *,
    max_turns: int = _TRANSCRIPT_MAX_TURNS,
    max_chars: int = _TRANSCRIPT_MAX_CHARS,
) -> dict[str, Any] | None:
    """Read opencode turns from ``opencode.db`` (preferred) or storage/ JSON."""
    if not store_dir:
        return None
    root = Path(store_dir).expanduser()
    db = _opencode_db_path(root)
    if db is not None:
        from swarm.core.opencode_picker import v2_history

        try:
            v2 = v2_history(db, session_id, max_turns, max_chars)
        except (sqlite3.Error, OSError, ValueError):
            return None
        if v2 is not None:
            return v2 or None
        got = _read_opencode_db_transcript(
            db, session_id, max_turns=max_turns, max_chars=max_chars
        )
        if got is not None:
            return got
    return _read_opencode_fs_transcript(
        root, session_id, max_turns=max_turns, max_chars=max_chars
    )


# --- agy (protobuf-in-sqlite heuristic) ------------------------------------

# Observed antigravity-cli protobuf step types and length-delimited fields.
_AGY_STEP_USER = 14
_AGY_STEP_MODEL = 15
_AGY_STEP_ASSISTANT_FINAL = 132  # Legacy notify rows
_AGY_USER_PAYLOAD_FIELD = 19
_AGY_USER_TEXT_FIELD = 2
_AGY_MODEL_PAYLOAD_FIELD = 20
_AGY_MODEL_TEXT_FIELD = 1
_AGY_PRINTABLE_RE = re.compile(rb"[\x09\x0a\x0d\x20-\x7e]{16,}")

# A candidate can be empty, duplicate, or a model step that only made tool
# calls. Keep a bounded window for each role so a tool-heavy run cannot crowd
# all user prompts out of the candidate page.
AGY_STEPS_PER_TURN = 8


def _agy_proto_varint(payload: memoryview, offset: int) -> tuple[int, int]:
    value = 0
    for shift in range(0, 70, 7):
        octet = payload[offset]
        offset += 1
        value |= (octet & 127) << shift
        if octet < 128:
            return value, offset
    raise ValueError("Invalid protobuf varint")


def _agy_proto_fields(payload: memoryview) -> Iterator[tuple[int, memoryview]]:
    """Yield length-delimited fields without copying unrelated payloads."""
    offset = 0
    try:
        while offset < len(payload):
            tag, offset = _agy_proto_varint(payload, offset)
            field, wire_type = divmod(tag, 8)
            if not field:
                return
            if wire_type == 0:
                _, offset = _agy_proto_varint(payload, offset)
            elif wire_type == 1:
                offset += 8
            elif wire_type == 2:
                size, offset = _agy_proto_varint(payload, offset)
                end = offset + size
                if end > len(payload):
                    return
                yield field, payload[offset:end]
                offset = end
            elif wire_type == 5:
                offset += 4
            else:
                return
    except (IndexError, ValueError):
        return


def _agy_proto_text(
    payload: bytes, payload_field: int, text_field: int
) -> str | None:
    """Return None for an unrecognized envelope and empty for an absent text."""
    for field, body in _agy_proto_fields(memoryview(payload)):
        if field != payload_field:
            continue
        for key, value in _agy_proto_fields(body):
            if key == text_field:
                try:
                    return bytes(value).decode("utf-8").strip()
                except UnicodeDecodeError:
                    return ""
        return ""
    return None


def _agy_printable_strings(blob: bytes | None) -> list[str]:
    if not blob:
        return []
    out: list[str] = []
    for match in _AGY_PRINTABLE_RE.finditer(blob):
        text = match.group().decode("utf-8", errors="replace").strip()
        if text:
            out.append(text)
    return out


def _agy_is_noise(text: str) -> bool:
    if not text or len(text) < 8:
        return True
    if text.startswith(("command(", "file:///", "http://", "https://", "$", "b$", "I/home")):
        return True
    if text.startswith(("{", "[")) and ("toolAction" in text or "AbsolutePath" in text):
        return True
    if "conversation_transcript" in text or text.endswith("/skills"):
        return True
    if re.fullmatch(r"[0-9a-fA-F-]{36}", text.strip("\"$")):
        return True
    if text.startswith("IThe stream was interrupted"):
        return True
    if re.fullmatch(r"-?\d{10,}", text):
        return True
    return False


def _agy_longest_repeated_chunk(text: str) -> str | None:
    """Recover a duplicated legacy prompt with a small framing prefix."""
    minimum = 20
    best = ""
    # Legacy protobuf framing can leave a few printable prefix bytes. A
    # fixed number of anchor searches avoids enumerating arbitrary substrings.
    for start in range(min(16, max(0, len(text) - 2 * minimum + 1))):
        anchor = text[start : start + minimum]
        second = text.find(anchor, start + minimum)
        if second == -1:
            continue
        limit = min(second - start, len(text) - second, 4000)
        size = minimum
        while size < limit and text[start + size] == text[second + size]:
            size += 1
        chunk = text[start : start + size]
        if size > len(best) and not _agy_is_noise(chunk):
            best = chunk
    return best or None


def _agy_user_text(strings: list[str]) -> str | None:
    cands = [s for s in strings if not _agy_is_noise(s) and len(s) >= 20]
    if not cands:
        return None
    # Prefer a chunk that appears twice (common agy protobuf shape).
    for s in sorted(cands, key=len, reverse=True):
        repeated = _agy_longest_repeated_chunk(s)
        if repeated:
            return repeated.strip() or None
    # Otherwise longest clean candidate.
    best = max(cands, key=len)
    return best.strip() or None


def _agy_assistant_text(strings: list[str]) -> str | None:
    for s in strings:
        # Final notify payload: {"Message":"..."}
        if '"Message"' in s or s.lstrip().startswith("{"):
            try:
                # May have leading junk before JSON object.
                start = s.find("{")
                end = s.rfind("}")
                if start >= 0 and end > start:
                    blob = json.loads(s[start : end + 1])
                    if isinstance(blob, dict):
                        msg = blob.get("Message") or blob.get("message")
                        if isinstance(msg, str):
                            recipient = blob.get("Recipient", blob.get("recipient"))
                            if recipient not in (None, "user"):
                                return None
                            if msg.strip() and not _agy_is_noise(msg):
                                return msg.strip()
            except json.JSONDecodeError:
                pass
    cands = [s for s in strings if not _agy_is_noise(s) and len(s) >= 20]
    if not cands:
        return None
    best = max(cands, key=len)
    # Strip leading quote/markdown quote noise from notify formatting.
    best = best.lstrip("> ").strip()
    return best or None


def _agy_cwd_from_summary(path: Path, session_id: str, *, exact: bool = False) -> str | None:
    index = path.parent.parent / "conversation_summaries.db"
    if not index.is_file():
        return None
    try:
        with contextlib.closing(
            sqlite3.connect(index.absolute().as_uri() + "?mode=ro", uri=True)
        ) as con:
            row = con.execute(
                "SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?",
                (session_id,),
            ).fetchone()
        uris = json.loads(row[0]) if row else None
    except (sqlite3.Error, TypeError, ValueError):
        return None
    if not isinstance(uris, list):
        return None
    paths = set()
    for uri in uris:
        if not isinstance(uri, str) or not uri.startswith("file:///"):
            continue
        try:
            parts = urlsplit(uri)
            cwd = unquote(parts.path, errors="strict")
        except ValueError:
            continue
        if parts.netloc or parts.query or parts.fragment:
            continue
        # Decode Windows drive URIs like file:///C:/work -> C:\work on win32.
        if os.name == "nt" and len(cwd) >= 3 and cwd[0] == "/" and cwd[2] == ":":
            cwd = cwd[1:].replace("/", "\\")
        if not os.path.isabs(cwd):
            continue
        if not any(ord(char) < 32 or ord(char) == 127 for char in cwd):
            if not exact:
                return cwd
            paths.add(cwd)
    return paths.pop() if len(paths) == 1 else None


def _agy_cwd_from_meta(con: sqlite3.Connection) -> str | None:
    try:
        row = con.execute(
            "SELECT data FROM trajectory_metadata_blob WHERE id = ? LIMIT 1",
            ("main",),
        ).fetchone()
    except sqlite3.Error:
        return None
    if not row or not row[0]:
        return None
    blob = row[0] if isinstance(row[0], (bytes, bytearray)) else bytes(str(row[0]), "utf-8")
    # Prefer explicit file:///home/... markers inside protobuf blobs.
    for match in re.finditer(rb"file://(/[A-Za-z0-9._/-]+)", blob):
        path = match.group(1).decode("utf-8", errors="replace")
        if path.startswith("/") and len(path) >= 2:
            return path
    return None


def _agy_step_page_size(max_turns: int) -> int:
    """Rows the step read may pull for ``max_turns`` turns it can keep.

    Clamped at zero: sqlite reads a negative ``LIMIT`` as *no* limit, which
    would turn the bound back into the unbounded read it replaced.
    """
    try:
        turns = int(max_turns)
    except (TypeError, ValueError):
        turns = 0
    return max(0, turns) * AGY_STEPS_PER_TURN


def read_agy_transcript(
    store_dir: str | Path | None,
    session_id: str,
    *,
    max_turns: int = _TRANSCRIPT_MAX_TURNS,
    max_chars: int = _TRANSCRIPT_MAX_CHARS,
) -> dict[str, Any] | None:
    """Best-effort turns from agy ``<uuid>.db`` protobuf step payloads.

    Opens the sqlite read-only. Extracts printable user (step_type 14) and
    model (step_type 15) or legacy notify text. Tool outputs are skipped.

    SQLite supplies a bounded newest-first window of candidates for each role.
    Decode recent text first so the turn and character limits keep the tail,
    then return the kept turns in chronological order.
    """
    sid = sanitize_cli_session_id(session_id)
    if not sid or not store_dir:
        return None
    path = Path(store_dir).expanduser() / f"{sid}.db"
    if not path.is_file():
        return None
    try:
        con = sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)
    except sqlite3.Error:
        return None
    try:
        cwd = _agy_cwd_from_summary(path, sid) or _agy_cwd_from_meta(con)
        page = _agy_step_page_size(max_turns) if max_chars > 0 else 0
        turns: list[dict[str, str]] = []
        remaining = max_chars
        if page:
            try:
                native_model = con.execute(
                    "SELECT 1 FROM steps WHERE step_type = ? LIMIT 1",
                    (_AGY_STEP_MODEL,),
                ).fetchone()
                assistant_type = (
                    _AGY_STEP_MODEL if native_model else _AGY_STEP_ASSISTANT_FINAL
                )
                query = (
                    "SELECT idx, step_type, step_payload FROM steps"
                    " WHERE step_type = ? ORDER BY idx DESC LIMIT ?"
                )
                users = con.execute(query, (_AGY_STEP_USER, page)).fetchall()
                assistants = con.execute(query, (assistant_type, page)).fetchall()
            except sqlite3.Error:
                return None

            for _, step_type, payload in sorted(
                users + assistants, key=lambda row: row[0], reverse=True
            ):
                if len(turns) >= max_turns or remaining <= 0:
                    break
                if not payload:
                    continue
                if step_type == _AGY_STEP_USER:
                    role = "user"
                    text = _agy_proto_text(
                        payload, _AGY_USER_PAYLOAD_FIELD, _AGY_USER_TEXT_FIELD
                    )
                    if text is None:
                        text = _agy_user_text(_agy_printable_strings(payload))
                else:
                    role = "assistant"
                    if step_type == _AGY_STEP_MODEL:
                        text = _agy_proto_text(
                            payload, _AGY_MODEL_PAYLOAD_FIELD, _AGY_MODEL_TEXT_FIELD
                        )
                    else:
                        text = _agy_assistant_text(_agy_printable_strings(payload))
                if not text or "\0" in text:
                    continue
                if turns and turns[-1] == {"role": role, "content": text}:
                    continue
                text = text[:remaining]
                turns.append({"role": role, "content": text})
                remaining -= len(text)

            if (
                remaining > 0
                and len(turns) < max_turns
                and max(len(users), len(assistants)) >= page
            ):
                logger.warning(
                    "agy transcript %s truncated at the step bound: read %d steps,"
                    " kept %d of %d turns",
                    sid, len(users) + len(assistants), len(turns), max_turns,
                )
        turns.reverse()
        if not turns and cwd is None:
            return None
        return {"turns": turns, "cwd": cwd, "git_branch": None}
    finally:
        con.close()


def agy_selected_history(store_dir: str | Path | None, session_id: str) -> dict[str, Any]:
    """Strict picker read: an absent/unreadable native file cannot create a binding."""
    sid = sanitize_cli_session_id(session_id)
    if not sid or not store_dir:
        raise ValueError("AGY session unavailable. Refresh the session list.")
    path = Path(store_dir).expanduser() / f"{sid}.db"
    if not path.is_file() or path.is_symlink():
        raise ValueError("AGY session unavailable. Refresh the session list.")
    try:
        with contextlib.closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=0)) as con:
            has_text_steps = con.execute(
                "SELECT 1 FROM steps WHERE step_type IN (?,?,?) LIMIT 1",
                (_AGY_STEP_USER, _AGY_STEP_MODEL, _AGY_STEP_ASSISTANT_FINAL),
            ).fetchone()
    except sqlite3.Error as exc:
        raise ValueError("AGY history unavailable. Refresh the session list.") from exc
    history = read_agy_transcript(store_dir, sid)
    if has_text_steps and not (history or {}).get("turns"):
        raise ValueError("AGY history could not be decoded. Refresh the session list.")
    return history or {"turns": [], "cwd": None, "git_branch": None}


def agy_native_last_model(store_dir: str | Path | None, session_id: str) -> str | None:
    """Read the native generation metadata model ID, never infer from prompt text."""
    sid = sanitize_cli_session_id(session_id)
    if not sid or not store_dir:
        return None
    path = Path(store_dir).expanduser() / f"{sid}.db"
    if not path.is_file() or path.is_symlink():
        return None
    try:
        with contextlib.closing(_agy_title_db(path)) as con:
            row = con.execute("SELECT data FROM gen_metadata WHERE length(data)<=262144 ORDER BY idx DESC LIMIT 1").fetchone()
            model = _agy_proto_text(row[0], 3, 28) if row and isinstance(row[0], bytes) else None
    except (sqlite3.Error, ValueError):
        return None
    return model if model and not re.match(r"(?i)(?:sk-|bearer[-_]|api[-_]key|token[-_])", model) and re.fullmatch(
        r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}", model
    ) else None


# --- registry / dispatch ---------------------------------------------------

def _default_provider_store_dir(cli_name: str) -> str | Path | None:
    """Resolve on-disk store root for transcript readers (not list_argv gated)."""
    name = str(cli_name or "").strip().lower()
    env_map = {
        "agy": "SWARM_AGY_CONVERSATIONS_DIR",
        "qwen": "SWARM_QWEN_PROJECTS_DIR",
        "grok": "SWARM_GROK_SESSIONS_DIR",
        "opencode": "SWARM_OPENCODE_SHARE_DIR",
        "omp": "SWARM_OMP_SESSIONS_DIR",
        "codex": "SWARM_CODEX_HOME",
        "claude": "SWARM_CLAUDE_PROJECTS_DIR",
        "gemini": "SWARM_GEMINI_SESSIONS_DIR",
        "pi": "SWARM_PI_SESSIONS_DIR",
    }
    env_key = env_map.get(name)
    if env_key:
        env = os.environ.get(env_key, "").strip()
        if env:
            return os.path.expanduser(env)
    # Prefer catalog helper when it knows a store dir (agy / qwen).
    try:
        from swarm.core import cli_catalog

        catalog_dir = cli_catalog.list_sessions_store_dir(name, None)
        if catalog_dir:
            return catalog_dir
    except Exception:
        pass
    defaults = {
        "agy": DEFAULT_AGY_CONVERSATIONS_DIR,
        "qwen": DEFAULT_QWEN_PROJECTS_DIR,
        "grok": DEFAULT_GROK_SESSIONS_DIR,
        "opencode": DEFAULT_OPENCODE_SHARE_DIR,
        "omp": DEFAULT_OMP_HOST_SESSIONS_DIR,
        "codex": DEFAULT_CODEX_HOME,
        "claude": DEFAULT_CLAUDE_PROJECTS_DIR,
        "gemini": DEFAULT_GEMINI_SESSIONS_DIR,
        "pi": DEFAULT_PI_SESSIONS_DIR,
    }
    raw = defaults.get(name)
    return os.path.expanduser(raw) if raw else None


def provider_store_dir(cli_name: str) -> str | None:
    """On-disk session-store root for a provider CLI, or ``None`` when unknown."""
    raw = _default_provider_store_dir(cli_name)
    return str(raw) if raw else None


def latest_session_id_from_store(cli_name: str, store_dir: str | Path | None) -> str | None:
    """Newest session id in ``cli_name``'s provider store, or None.

    companion to ``list_store_sessions``: the blueprint stamps this after
    a successful turn when stdout carried no id (text-parse CLIs like omp).
    Unknown CLIs return None — never invent an id.
    """
    name = str(cli_name or "").strip().lower()
    if name == "omp":
        return latest_omp_session_id(store_dir)
    if name == "qwen":
        # Only the newest id is wanted here, so the title scan is pure waste.
        rows = list_qwen_sessions(store_dir, with_titles=False)
        return str(rows[0]["id"]) if rows else None
    if name == "agy":
        rows = list_agy_conversations(store_dir, with_titles=False)
        return str(rows[0]["id"]) if rows else None
    if name == "codex":
        # A fresh turn must not adopt the newest native thread. That id can
        # be an operator session this process did not create. Codex resume
        # uses an id the picker or stdout already bound.
        return None
    return None


def _walk_existing_dir(base: Path, segments: list[str]) -> str | None:
    """Longest-first filesystem walk with backtracking (see below)."""
    if not segments:
        return str(base)
    for take in range(len(segments), 0, -1):
        candidate = base / "-".join(segments[:take])
        try:
            if candidate.is_dir():
                resolved = _walk_existing_dir(candidate, segments[take:])
                if resolved:
                    return resolved
        except OSError:
            continue
    return None


def resolve_escaped_project_dir(
    hint: str | None, store_dir: str | Path | None
) -> str | None:
    """Resolve a provider's escaped project-dir hint to a real directory.

    qwen names each project directory after the session cwd with every
    non-alphanumeric replaced by ``-`` (``-home-me-proj``), which is ambiguous
    on its own — literal hyphens are indistinguishable from separators. Resolve
    it against the filesystem instead of guessing: walk from ``/`` preferring
    the longest existing directory name at each step, with backtracking.

    ``store_dir`` must be the provider's own store root and the hint must name
    a directory inside it, so we never invent a path for an unrelated provider.
    Returns ``None`` when nothing matches — callers fall back to the agent
    folder / temp rather than erroring.
    """
    raw = str(hint or "").strip()
    if not raw or raw.startswith(("/", "~", ".")) or os.path.isabs(raw):
        return None
    if not store_dir:
        return None
    try:
        if not (Path(store_dir).expanduser() / raw).is_dir():
            return None
    except OSError:
        return None
    segments = [part for part in raw.strip("-").split("-") if part]
    if not segments:
        return None
    if os.name == "nt" and len(segments[0]) == 1 and segments[0].isalpha():
        return _walk_existing_dir(Path(f"{segments[0].upper()}:\\"), segments[1:])
    return _walk_existing_dir(Path("/"), segments)


def read_codex_transcript(store_dir: str | Path | None, session_id: str | None) -> dict[str, Any] | None:
    from swarm.core.codex_native import read_codex_transcript as _read

    return _read(store_dir, session_id)


PROVIDER_TRANSCRIPT_READERS: dict[str, TranscriptReader] = {
    "qwen": read_qwen_transcript,
    "agy": read_agy_transcript,
    "grok": read_grok_transcript,
    "opencode": read_opencode_transcript,
    "codex": read_codex_transcript,
}


def read_provider_transcript(
    cli_name: str,
    session_id: str | None,
    store_dir: str | Path | None = None,
) -> dict[str, Any] | None:
    """Best-effort provider transcript via the pluggable reader registry.

    Unknown CLIs (pi / kilo / …) return ``None`` — select proceeds without
    import (honest empty / unsupported). Registered readers return
    ``{turns, cwd, git_branch}`` or ``None`` when the native file is missing.
    """
    if not session_id:
        return None
    name = str(cli_name or "").strip().lower()
    reader = PROVIDER_TRANSCRIPT_READERS.get(name)
    if reader is None:
        return None
    if store_dir is None:
        store_dir = _default_provider_store_dir(name)
    try:
        return reader(store_dir, session_id)
    except Exception:
        logger.exception("Could not read %s transcript for %s", name, session_id)
        return None


def list_qwen_sessions(
    store_dir: str | Path | None,
    *,
    with_titles: bool = True,
) -> list[dict[str, Any]]:
    """List qwen session ids from ``<dir>/<escaped-cwd>/chats/<uuid>.jsonl``.

    Display metadata (id + mtime + owning project folder) comes from the
    filesystem; ``folder`` is the escaped project dir qwen created from the
    session's cwd (non-alphanumerics → ``-``).

    ``with_titles=True`` adds the first real user prompt as ``title``, which
    costs one ``open`` plus a bounded scan of the first
    ``_QWEN_FIRST_USER_SCAN_LINES`` lines *per session file*. That is a
    per-directory-entry cost on a walk, so a caller that only wants ordering
    metadata — the rail's activity column reads nothing but ``updated_at``, and
    the post-turn id stamp reads nothing but the newest ``id`` — passes
    ``with_titles=False`` and gets the session id as the title, exactly what
    :func:`list_agy_conversations` and :func:`list_omp_sessions` return. The
    mtime is read either way; only the body parse is skipped.

    The flag defaults to on because the session picker renders these titles.
    """
    if not store_dir:
        return []
    root = Path(store_dir).expanduser()
    if not root.is_dir():
        return []
    rows: list[dict[str, Any]] = []
    try:
        chats_dirs = list(root.glob("*/chats"))
    except OSError:
        logger.warning("Could not read qwen projects dir %s", root)
        return []
    for chats in chats_dirs:
        try:
            files = list(chats.glob("*.jsonl"))
        except OSError:
            continue
        for path in files:
            sid = sanitize_cli_session_id(path.stem)
            if not sid:
                continue
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue
            updated = datetime.fromtimestamp(mtime, tz=UTC).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
            title = _qwen_first_user_text(path) if with_titles else ""
            rows.append(
                {
                    "id": sid,
                    "title": title or sid,
                    "snippet": "",
                    "updated_at": updated,
                    "source": "provider",
                    "folder": chats.parent.name,
                }
            )
    rows.sort(key=lambda row: str(row.get("updated_at") or ""), reverse=True)
    return rows


# --- bounded store walk (claude / gemini / pi) --------------------------------
#
# The three stores below are metadata-only: an id, an mtime, and the folder the
# session sits in. Nothing here opens a session body to build a title, so no
# prompt, token or secret can reach a caller through a listing. The walk is
# bounded by entries seen, directories seen, rows returned, and wall-clock,
# because these roots are user home directories that grow without limit and a
# listing runs on a request path. Nesting is not recursive: each lister reads
# one project directory and the files directly inside it.
#
# Symlinks are refused at every step (root components, directories, entries).
# A provider store is a plain directory tree; a link inside one is either a
# confused-deputy hook to somewhere else on the host or a loop, and neither is
# something a session picker should follow.
_STORE_MAX_ENTRIES = 500
_STORE_MAX_DIRS = 200
_STORE_MAX_SECONDS = 2.0
# Rows returned per store. ``_STORE_MAX_ENTRIES`` bounds one directory, so a
# root with many project folders could still multiply that into thousands of
# rows on the request path; this bounds the whole answer.
_STORE_MAX_ROWS = 500

# Canonical RFC 4122 shape. ``sanitize_cli_session_id`` rejects secrets, flag
# and path shapes but happily accepts ``agent-af33cfa`` or ``session-2026-…``;
# these three harnesses resume on a uuid, so anything else is a file we must
# not present as resumable.
_STORE_UUID_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
    re.IGNORECASE,
)

# Gemini native files must pass complete JSON validation; see per-file and
# aggregate read caps near _store_payload_session_id below.


def canonical_uuid_session_id(raw: Any) -> str | None:
    """``raw`` when it is a storeable canonical UUID, else ``None``.

    Two gates, both required: :func:`sanitize_cli_session_id` for the security
    shape (no path hops, no secret-looking prefixes) and the uuid regex for the
    *native resumable* shape. A filename that fails either is not a session id
    — it is listed as nothing rather than as a plausible wrong id.
    """
    sid = sanitize_cli_session_id(raw)
    if not sid or not _STORE_UUID_RE.fullmatch(sid):
        return None
    return sid


def _symlinked_component(path: Path) -> Path | None:
    """First component of ``path`` that is a symlink, or ``None``.

    Resolved one component at a time without following links, so a store root
    reached through a linked parent is refused instead of silently read from
    its target.
    """
    parts = path.parts
    current = Path(path.anchor) if path.is_absolute() else Path()
    for part in (parts[1:] if path.is_absolute() else parts):
        if part in ("", "."):
            continue
        current = current / part
        try:
            if current.is_symlink():
                return current
        except OSError:
            # Unreadable component: treat as untrusted rather than guessing.
            return current
    return None


def _store_root(store_dir: str | Path | None) -> Path | None:
    """The directory a store walk may read, or ``None``.

    ``None`` for an unconfigured root, a missing directory, and a root reached
    through a symlinked component — the three cases that must not become an
    enumeration of somewhere else.
    """
    if not store_dir:
        return None
    try:
        root = Path(store_dir).expanduser()
    except (OSError, RuntimeError, ValueError):
        return None
    try:
        if _symlinked_component(root) is not None:
            logger.warning("Refusing CLI session store root reached via a symlink")
            return None
        return root if root.is_dir() else None
    except OSError:
        return None


def _store_deadline() -> float:
    return time.monotonic() + _STORE_MAX_SECONDS


def _store_expired(deadline: float) -> bool:
    return time.monotonic() >= deadline


def _store_subdirs(path: Path, deadline: float) -> list[Path]:
    """Non-symlink subdirectories of ``path``, at most ``_STORE_MAX_DIRS``."""
    out: list[Path] = []
    try:
        with os.scandir(path) as it:
            for entry in it:
                if len(out) >= _STORE_MAX_DIRS or _store_expired(deadline):
                    break
                try:
                    if entry.is_dir(follow_symlinks=False):
                        out.append(Path(entry.path))
                except OSError:
                    continue
    except (OSError, PermissionError):
        logger.warning("Could not read CLI session store directory")
    return out


def _store_files(path: Path, deadline: float) -> list[tuple[Path, float]]:
    """Non-symlink regular files of ``path`` with their mtime, bounded.

    ``entry.is_file(follow_symlinks=False)`` and ``follow_symlinks=False`` on
    the stat are what keep a linked entry out of the result; a link is neither
    read nor timed.
    """
    out: list[tuple[Path, float]] = []
    try:
        with os.scandir(path) as it:
            for entry in it:
                if len(out) >= _STORE_MAX_ENTRIES or _store_expired(deadline):
                    break
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    out.append((Path(entry.path), entry.stat(follow_symlinks=False).st_mtime))
                except OSError:
                    continue
    except (OSError, PermissionError):
        logger.warning("Could not read CLI session store directory")
    return out


def _store_row(session_id: str, mtime: float, *, folder: str | None = None) -> dict[str, Any] | None:
    """One metadata row, or ``None`` when the mtime is not a usable instant."""
    try:
        stamp = float(mtime)
    except (TypeError, ValueError):
        return None
    try:
        updated = datetime.fromtimestamp(stamp, tz=UTC)
    except (OverflowError, OSError, ValueError):
        return None
    row: dict[str, Any] = {
        "id": session_id,
        # Keep activity-only calls free of prompt reads.
        "title": session_id,
        "snippet": "",
        "updated_at": updated.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "provider",
    }
    if folder:
        row["folder"] = folder
    return row


def _sorted_store_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Newest first, id as the tiebreak so equal mtimes order deterministically."""
    rows.sort(key=lambda row: (str(row.get("updated_at") or ""), str(row.get("id") or "")), reverse=True)
    return rows



# Complete JSON is required for native Gemini resumes. A capped partial prefix
# can carry a plausible UUID in an invalid recording, so never trust only a
# header. Allow ordinary histories to grow beyond 2 MiB, but retain strict
# per-record and aggregate memory/IO ceilings (no unbounded json.load).
# Oversized native records are deliberately unavailable, not "resumable".
_GEMINI_MAX_RECORD_BYTES = 8 * 1024 * 1024
_GEMINI_MAX_SCAN_BYTES = 32 * 1024 * 1024


class _DuplicateSessionJsonKey(ValueError):
    pass


def _unique_json_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Reject ambiguous duplicate keys, including nested `sessionId` copies."""
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateSessionJsonKey("duplicate JSON key")
        result[key] = value
    return result


def _store_payload_session_id(
    payload: str, *, expected_project_hash: str | None = None
) -> str | None:
    """Fully validate a bounded native JSON document or complete JSONL rows.

    Metadata never includes source text. A malformed, truncated, nested-only,
    ambiguous or cross-project `sessionId` is never advertised as resumable.
    """
    def extract(blob: Any) -> str | None:
        if not isinstance(blob, dict):
            return None
        if expected_project_hash is not None:
            if blob.get("kind") == "subagent":
                return None
            recorded_hash = blob.get("projectHash")
            if recorded_hash is not None and recorded_hash != expected_project_hash:
                return None
        return canonical_uuid_session_id(blob.get("sessionId"))

    try:
        whole = json.loads(payload, object_pairs_hook=_unique_json_object)
    except (ValueError, RecursionError):
        whole = None
    if whole is not None:
        return extract(whole)
    # Modern Gemini metadata-first JSONL contains message records and
    # typed updates/rewinds without repeating sessionId on every line.
    if expected_project_hash is not None:
        try:
            from swarm.core.native_gemini_omp_history import parse_gemini_payload
            metadata, _ = parse_gemini_payload(payload, expected_project_hash)
            return canonical_uuid_session_id(metadata.get("sessionId"))
        except (ValueError, TypeError, RecursionError):
            pass
    # Legacy newline-delimited files only: ALL nonblank lines must decode as
    # complete objects with an unambiguous single id. A broken pretty-JSON
    # document cannot masquerade as a multi-line JSONL file.
    ids: set[str] = set()
    lines = payload.splitlines()
    if len(lines) <= 1:
        return None
    for line in lines:
        if not line.strip():
            continue
        try:
            blob = json.loads(line, object_pairs_hook=_unique_json_object)
        except (ValueError, RecursionError):
            return None
        sid = extract(blob)
        if sid is None:
            return None
        ids.add(sid)
        if len(ids) > 1:
            return None
    return next(iter(ids), None)


def _store_file_id(
    path: Path, *, expected_project_hash: str | None = None,
    max_bytes: int = _GEMINI_MAX_RECORD_BYTES,
) -> str | None:
    """Canonical UUID from a fully validated, capped native session file.

    O_NOFOLLOW prevents following an exchanged final symlink and O_NONBLOCK
    prevents a swapped FIFO blocking before fstat rejects it. The file size and
    actual bytes read are BOTH bounded; size races fail closed.
    """
    fd = -1
    try:
        fd = os.open(
            path,
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0),
        )
        file_stat = os.fstat(fd)
        if not stat.S_ISREG(file_stat.st_mode):
            return None
        allowed = min(_GEMINI_MAX_RECORD_BYTES, max(0, max_bytes))
        if file_stat.st_size > allowed:
            return None
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            payload = handle.read(allowed + 1)
        if len(payload) > allowed:
            return None
        try:
            text = payload.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            return None
        return _store_payload_session_id(text, expected_project_hash=expected_project_hash)
    except (OSError, ValueError):
        return None
    finally:
        if fd >= 0:
            with contextlib.suppress(OSError):
                os.close(fd)


def list_claude_sessions(
    store_dir: str | Path | None,
    *,
    with_titles: bool = True,
) -> list[dict[str, Any]]:
    """List claude session ids from ``<projects>/<escaped-cwd>/<uuid>.jsonl``.

    The filename stem is the id ``claude --resume`` takes, and the stem must be
    a canonical UUID: the same folder also holds ``agent-<hex>.jsonl``
    subagent side-files, which are not resumable threads and must not appear as
    rows. Metadata only — id, mtime, project folder.

    ``with_titles`` is accepted for signature parity with the qwen lister and
    ignored, for the reason every lister here shares: a title built from the
    session body would carry provider content into a listing.
    """
    del with_titles
    root = _store_root(store_dir)
    if root is None:
        return []
    deadline = _store_deadline()
    rows: list[dict[str, Any]] = []
    for project in _store_subdirs(root, deadline):
        if _store_expired(deadline) or len(rows) >= _STORE_MAX_ROWS:
            break
        for path, mtime in _store_files(project, deadline):
            if path.suffix != ".jsonl":
                continue
            sid = canonical_uuid_session_id(path.stem)
            if not sid:
                continue
            row = _store_row(sid, mtime, folder=project.name)
            if row is not None:
                rows.append(row)
                if len(rows) >= _STORE_MAX_ROWS:
                    break
    return _sorted_store_rows(rows)


def gemini_project_bucket(project_root: str | Path) -> str | None:
    """The ``~/.gemini/tmp/<hash>`` bucket name for a project root.

    Gemini is **project-scoped**: its native CLI (0.37.1) names the bucket
    ``getProjectHash(projectRoot) = SHA256(projectRoot as UTF-8)`` and writes
    ``<hash>/chats/session-*.json`` under it, where ``projectRoot`` is the
    resolved ``targetDir`` — an absolute, already-normalized workspace path.

    Reproducing that hash is what lets a listing be scoped to the *active*
    workspace instead of enumerating every project the operator ever opened.
    Returns ``None`` for a hint that is not an absolute path, because a hash of
    a relative or ``~``-prefixed string is a different bucket that does not
    exist — a bucket name is never guessed.
    """
    try:
        raw = os.fspath(project_root)
    except TypeError:
        return None
    text = str(raw).strip()
    if not text or not (text.startswith("/") or os.path.isabs(text)):
        return None
    try:
        normalized = os.path.abspath(text)
    except (OSError, ValueError):
        return None
    if not os.path.isdir(normalized):
        return None
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def _gemini_chats_dir(store_dir: str | Path | None, project_cwd: str | None) -> Path | None:
    """The one chats directory this listing may read, or ``None``.

    Exactly one bucket — the hash of the verified active workspace — is opened.
    A listing that walked ``~/.gemini/tmp/*`` would mix an unrelated project's
    sessions into this workspace's picker and hand back a ``folder`` the rest of
    the stack cannot forward, so it never does.
    """
    if not store_dir or not project_cwd:
        return None
    bucket = gemini_project_bucket(project_cwd)
    if bucket is None:
        return None
    root = _store_root(store_dir)
    if root is None:
        return None
    from swarm.core.native_gemini_omp_history import gemini_registry_dir
    directory = gemini_registry_dir(root, os.path.abspath(project_cwd), bucket)
    if directory is None:
        return None
    chats = directory / "chats"
    if _symlinked_component(chats) is not None or not chats.is_dir():
        return None
    return chats


def gemini_session_file_for_project(
    store_dir: str | Path | None,
    project_cwd: str | None,
    session_id: str | None,
) -> Path | None:
    """The native store file for ``session_id`` **inside one project**, else ``None``.

    Select needs the file, not just the id: it is what proves the requested id
    belongs to the active project before any conversation is minted. Returns
    ``None`` for a foreign project's id, so a pasted sid from another workspace
    is rejected rather than silently claimed resumable.
    """
    chats = _gemini_chats_dir(store_dir, project_cwd)
    sid = canonical_uuid_session_id(session_id)
    if chats is None or sid is None:
        return None
    deadline = _store_deadline()
    remaining = _GEMINI_MAX_SCAN_BYTES
    bucket = gemini_project_bucket(project_cwd)
    matches = []
    for path, _mtime in _store_files(chats, deadline):
        if _store_expired(deadline) or remaining <= 0:
            break
        if path.suffix not in (".json", ".jsonl") or not path.name.startswith("session"):
            continue
        try:
            size = path.stat(follow_symlinks=False).st_size
        except OSError:
            continue
        # A file too large to validate must not consume the scan budget for
        # other, smaller native sessions we can still authenticate.
        if size > _GEMINI_MAX_RECORD_BYTES or size > remaining:
            continue
        remaining -= size
        if _store_file_id(path, expected_project_hash=bucket, max_bytes=size) == sid:
            matches.append(path)
    return matches[0] if len(matches) == 1 else None


def list_gemini_sessions(
    store_dir: str | Path | None,
    *,
    project_cwd: str | None = None,
    with_titles: bool = True,
) -> list[dict[str, Any]]:
    """List gemini session ids from ``<tmp>/<project-hash>/chats/session-*.json[l]``.

    Gemini is project-scoped, so this lists **one** bucket: the SHA-256 of the
    verified active workspace (``project_cwd``, the agent's Folder or the
    configured workdir). ``folder`` is that absolute project cwd — a path the
    WebUI forwards through select and workspace persistence — rather than the
    opaque hash, which no other layer could resolve. Without a verified cwd the
    answer is ``[]``: other projects' sessions are not this workspace's history,
    and the caller surfaces an actionable warning instead of borrowing rows.

    Gemini names its files by timestamp with a short checksum suffix, and that
    suffix is *not* a resumable id — ``gemini --resume`` takes the uuid. So the
    id comes from a capped read of the file's own ``sessionId`` (see
    :func:`_store_payload_session_id` for the pretty-JSON and JSONL shapes), and
    a file where no unambiguous canonical UUID is found produces **no row**.

    ``with_titles`` is accepted for signature parity and ignored (see
    :func:`list_claude_sessions`).
    """
    del with_titles
    chats = _gemini_chats_dir(store_dir, project_cwd)
    if chats is None or project_cwd is None:
        return []
    deadline = _store_deadline()
    rows: list[dict[str, Any]] = []
    remaining = _GEMINI_MAX_SCAN_BYTES
    bucket = gemini_project_bucket(project_cwd)
    for path, mtime in _store_files(chats, deadline):
        if len(rows) >= _STORE_MAX_ROWS or _store_expired(deadline) or remaining <= 0:
            break
        if path.suffix not in (".json", ".jsonl") or not path.name.startswith("session"):
            continue
        try:
            size = path.stat(follow_symlinks=False).st_size
        except OSError:
            continue
        # A file too large to validate must not consume the scan budget for
        # other, smaller native sessions we can still authenticate.
        if size > _GEMINI_MAX_RECORD_BYTES or size > remaining:
            continue
        remaining -= size
        sid = _store_file_id(path, expected_project_hash=bucket, max_bytes=size)
        if not sid:
            continue
        row = _store_row(sid, mtime, folder=os.path.abspath(project_cwd))
        if row is not None:
            rows.append(row)
    from collections import Counter
    counts = Counter(row['id'] for row in rows)
    return _sorted_store_rows([row for row in rows if counts[row['id']] == 1])


def pi_session_history(store_dir, sid: str, workspace: str | None) -> dict:
    """Require a unique native filename and matching v3 header before importing."""
    from swarm.core.pi_print import session_history, verified_session_file

    root = _store_root(store_dir)
    if not root or canonical_uuid_session_id(sid) != sid:
        raise ValueError("Choose a complete Pi session ID.")
    if not workspace:
        # Unscoped profiles can select by ID alone. Never guess a path by
        # reversing a lossy encoded folder name.
        deadline = _store_deadline()
        matches = [
            path for directory in _store_subdirs(root, deadline)
            for path, _ in _store_files(directory, deadline)
            if path.name.endswith(f"_{sid}.jsonl")
        ]
        if len(matches) != 1 or _store_expired(deadline):
            raise ValueError("No unique Pi session.")
        workspace = session_history(matches[0], sid, listing=True)["cwd"]
    path = verified_session_file(str(root), workspace, sid)
    return session_history(Path(path), sid, workspace)


def list_pi_sessions(
    store_dir: str | Path | None,
    *,
    with_titles: bool = True,
    project_cwd: str | None = None,
) -> list[dict[str, Any]]:
    """List Pi IDs by mtime and enrich the picker page from verified v3 files."""
    from swarm.core.pi_print import session_history

    paths: dict[str, Path | None] = {}
    root = _store_root(store_dir)
    if root is None:
        return []
    deadline = _store_deadline()
    rows: list[dict[str, Any]] = []
    if project_cwd:
        from swarm.core.pi_print import session_directory

        try:
            directory, _ = session_directory(root, project_cwd)
        except (OSError, ValueError):
            return []
        workdirs = [directory] if directory.is_dir() else []
    else:
        workdirs = _store_subdirs(root, deadline)
    for workdir in workdirs:
        if _store_expired(deadline) or len(rows) >= _STORE_MAX_ROWS:
            break
        for path, mtime in _store_files(workdir, deadline):
            if path.suffix != ".jsonl":
                continue
            stem = path.stem
            sid = canonical_uuid_session_id(stem.rsplit("_", 1)[-1] if stem else "")
            if not sid:
                continue
            paths[sid] = None if sid in paths else path
            row = _store_row(sid, mtime, folder=workdir.name)
            if row is not None:
                rows.append(row)
                if len(rows) >= _STORE_MAX_ROWS:
                    break
    rows = _sorted_store_rows([row for row in rows if paths[row["id"]] is not None])
    if not with_titles:
        return rows
    verified = []
    for row in rows:
        if len(verified) == 50 or _store_expired(deadline):
            break
        path = paths[row["id"]]
        if path is None:
            continue
        try:
            history = session_history(path, row["id"], project_cwd, listing=True)
        except (OSError, RuntimeError, ValueError):
            continue
        row["title"] = history["title"]
        row["folder"] = history["cwd"]
        verified.append(row)
    return verified


# Store kinds this module can enumerate by metadata alone. Callers use it to
# tell "the store is not readable" apart from "the store has no rows"; a kind
# missing here falls back to an empty list from :func:`list_store_sessions`.
METADATA_ONLY_STORES: frozenset[str] = frozenset(
    {
        CLAUDE_PROJECTS_STORE,
        GEMINI_SESSIONS_STORE,
        PI_SESSIONS_STORE,
    }
)
