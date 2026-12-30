"""Bounded local native history readers for Gemini and OMP; never invoke a model."""
from __future__ import annotations

import json
import os
import stat
from pathlib import Path

LIMIT = 4 * 1024 * 1024


def _load_bytes(path: Path, limit=LIMIT) -> bytes:
    from swarm.core.cli_session_stores import _symlinked_component
    if _symlinked_component(path):
        raise ValueError("Linked native recording.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError("Native recording unavailable or too large.")
        data = handle.read(limit + 1)
        if len(data) > limit:
            raise ValueError("Native recording too large.")
        return data


def gemini_registry_dir(root: Path, cwd: str, legacy_hash: str) -> Path | None:
    """Resolve the 0.42+ registry slug with its native ownership marker."""
    from swarm.core.cli_session_stores import _unique_json_object
    registry = root.parent / "projects.json"
    if not registry.exists() and not registry.is_symlink():
        return root / legacy_hash
    try:
        value = json.loads(_load_bytes(registry, 1024 * 1024), object_pairs_hook=_unique_json_object)
        projects = value["projects"]
        if not isinstance(projects, dict):
            return None
        slug = projects.get(cwd)
        if slug is None:
            return root / legacy_hash
        if (not isinstance(slug, str) or not slug or slug in (".", "..")
                or len(slug) > 255 or not slug.isprintable()
                or Path(slug).name != slug or "/" in slug or "\\\\" in slug
                or list(projects.values()).count(slug) != 1):
            return None
        project = root / slug
        marker = _load_bytes(project / ".project_root", 8192).decode("utf-8").strip()
        return project if marker == cwd else None
    except (OSError, TypeError, ValueError, KeyError):
        return None


def parse_gemini_payload(payload: str, project_hash: str) -> tuple[dict, list[dict]]:
    """Mirror current native metadata/message/rewind replay, fail closed on identity drift."""
    from swarm.core.cli_session_stores import _unique_json_object, canonical_uuid_session_id
    try:
        record = json.loads(payload, object_pairs_hook=_unique_json_object)
    except (ValueError, RecursionError):
        record = None
    if record is not None:
        if (not isinstance(record, dict) or not canonical_uuid_session_id(record.get("sessionId"))
                or record.get("projectHash") != project_hash or record.get("kind") == "subagent"):
            raise ValueError("Invalid Gemini project or session.")
        messages = record.get("messages", [])
        if not isinstance(messages, list) or not all(isinstance(m, dict) for m in messages):
            raise ValueError("Invalid Gemini messages.")
        return record, messages
    lines = [json.loads(line, object_pairs_hook=_unique_json_object)
             for line in payload.splitlines() if line.strip()]
    if not lines or not all(isinstance(row, dict) for row in lines) or len(lines) > 8192:
        raise ValueError("Invalid Gemini recording.")
    metadata = lines[0].copy()
    sid = metadata.get("sessionId")
    if (not canonical_uuid_session_id(sid) or metadata.get("projectHash") != project_hash
            or metadata.get("kind") == "subagent"):
        raise ValueError("Invalid Gemini project or session.")
    messages = {}
    for row in lines[1:]:
        if "$rewindTo" in row:
            target = row["$rewindTo"]
            if not isinstance(target, str):
                raise ValueError("Invalid Gemini rewind.")
            retained = list(messages)
            if target not in messages:
                messages.clear()
            else:
                for key in retained[retained.index(target):]:
                    del messages[key]
        elif isinstance(row.get("id"), str) and row["id"]:
            if "sessionId" in row or "projectHash" in row:
                raise ValueError("Unexpected Gemini message identity.")
            messages[row["id"]] = row
        elif "$set" in row:
            patch = row["$set"]
            if not isinstance(patch, dict) or "messages" in patch:
                raise ValueError("Invalid Gemini metadata update.")
            if patch.get("sessionId", sid) != sid or patch.get("projectHash", project_hash) != project_hash:
                raise ValueError("Gemini identity changed.")
            metadata.update(patch)
        elif row.get("sessionId") == sid and row.get("projectHash", project_hash) == project_hash:
            metadata.update(row)
        else:
            raise ValueError("Unknown Gemini record.")
    if metadata.get("kind") == "subagent":
        raise ValueError("Gemini subagent recording is not a chat session.")
    old = metadata.get("messages", [])
    if old and (messages or not isinstance(old, list) or not all(isinstance(m, dict) for m in old)):
        raise ValueError("Ambiguous Gemini legacy recording.")
    return metadata, old or list(messages.values())


def _visible(content, *, omp=False):
    from swarm.core.model_text import strip_terminal_sequences
    if isinstance(content, list):
        content = "\n".join(
            block["text"] for block in content
            if isinstance(block, dict) and isinstance(block.get("text"), str)
            and not block.get("thought")
            and (block.get("type") == "text" if omp else block.get("type") in (None, "text"))
        )
    return strip_terminal_sequences(content).strip() if isinstance(content, str) else ""


def _bounded(turns):
    from swarm.core.cli_session_stores import _TRANSCRIPT_MAX_CHARS, _TRANSCRIPT_MAX_TURNS
    remaining = _TRANSCRIPT_MAX_CHARS
    result = []
    for turn in reversed(turns[-_TRANSCRIPT_MAX_TURNS:]):
        content = turn["content"][:remaining]
        result.append({**turn, "content": content})
        remaining -= len(content)
        if not remaining:
            break
    return list(reversed(result))


def _title(label, turns, sid):
    from swarm.core.codex_native import redact_text
    if not isinstance(label, str) or not label.strip():
        label = next((r["content"] for r in turns if r["role"] == "user"), sid)
    return redact_text(" ".join(label.split()), limit=120)


def gemini_history(root, cwd, sid):
    from swarm.core.cli_session_stores import gemini_session_file_for_project, gemini_project_bucket
    path = gemini_session_file_for_project(root, cwd, sid)
    if not path:
        raise ValueError("Gemini session unavailable.")
    metadata, messages = parse_gemini_payload(_load_bytes(path).decode("utf-8"), gemini_project_bucket(cwd))
    if metadata.get("sessionId") != sid:
        raise ValueError("Gemini session changed.")
    turns = []
    for row in messages:
        role = {"user": "user", "gemini": "assistant"}.get(row.get("type"))
        text = _visible(row.get("displayContent") if role == "user" and row.get("displayContent") else row.get("content"))
        if role and text:
            turns.append({"role": role, "content": text, "ts": row.get("timestamp")})
    if not turns:
        raise ValueError("Gemini session has no visible context.")
    return {"cwd": cwd, "title": _title(metadata.get("summary"), turns, sid), "turns": _bounded(turns)}


def _omp_header(path, *, folder=None):
    from swarm.core.cli_session_stores import canonical_uuid_session_id, _symlinked_component, _unique_json_object
    from swarm.core.pi_print import _bucket
    if _symlinked_component(path):
        raise ValueError("Linked OMP recording.")
    sid = canonical_uuid_session_id(path.stem.rsplit("_", 1)[-1])
    if not sid:
        raise ValueError("Invalid OMP session ID.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError("Invalid OMP recording.")
        first = json.loads(handle.readline(65536), object_pairs_hook=_unique_json_object)
        title = first.get("title") if isinstance(first, dict) and first.get("type") == "title" and first.get("v") == 1 else ""
        header = json.loads(handle.readline(65536), object_pairs_hook=_unique_json_object) if first.get("type") == "title" else first
    cwd = header.get("cwd")
    if (header.get("type") != "session" or header.get("version") != 3 or header.get("id") != sid
            or not isinstance(cwd, str) or not os.path.isabs(cwd) or not cwd.isprintable()
            or os.path.normpath(cwd) != cwd or _bucket(cwd) != path.parent.name
            or (folder and cwd != folder)):
        raise ValueError("OMP session or workspace changed.")
    return sid, cwd, title


def _omp_records(root, folder=None):
    from swarm.core.cli_session_stores import _store_root, _store_deadline, _store_subdirs, _store_files, _store_expired
    from swarm.core.pi_print import _bucket
    root = _store_root(root)
    if not root:
        return []
    deadline = _store_deadline()
    rows = []
    for directory in _store_subdirs(root, deadline):
        if _store_expired(deadline) or (folder and directory.name != _bucket(folder)):
            continue
        for path, mtime in _store_files(directory, deadline):
            if len(rows) >= 500 or _store_expired(deadline):
                return rows
            if path.suffix != ".jsonl":
                continue
            try:
                sid, cwd, title = _omp_header(path, folder=folder)
                rows.append((sid, cwd, title, path, mtime))
            except (OSError, ValueError, TypeError, AttributeError):
                continue
    return rows


def omp_catalogue(root, *, folder=None, titles=True):
    from collections import Counter
    from swarm.core.cli_session_select import _normalize_updated_at
    rows = _omp_records(root, folder)
    counts = Counter(r[0] for r in rows)
    return sorted([{"id": sid, "title": _title(title, [], sid) if titles else sid, "source": "provider",
                    "snippet": "", "folder": cwd, "cwd": cwd, "updated_at": _normalize_updated_at(mtime)}
                   for sid, cwd, title, _, mtime in rows if counts[sid] == 1],
                  key=lambda row: row["updated_at"], reverse=True)


def omp_history(root, sid, *, folder=None):
    from swarm.core.cli_session_stores import _unique_json_object
    matches = [r for r in _omp_records(root, folder) if r[0] == sid]
    if len(matches) != 1:
        raise ValueError("OMP session unavailable.")
    _, cwd, title, path, _ = matches[0]
    if not Path(cwd).is_dir():
        raise ValueError("OMP original workspace unavailable.")
    lines = [json.loads(line, object_pairs_hook=_unique_json_object) for line in
             _load_bytes(path).decode("utf-8").splitlines() if line.strip()]
    if lines[0].get("type") == "title":
        lines = lines[1:]
    header = lines.pop(0)
    if header.get("id") != sid or header.get("cwd") != cwd or header.get("version") != 3 or len(lines) > 8192:
        raise ValueError("OMP session identity changed.")
    entries = {}
    leaf = None
    for row in lines:
        key, parent = row.get("id"), row.get("parentId")
        if (not isinstance(key, str) or not key or key in entries or "parentId" not in row
                or (parent is not None and (not isinstance(parent, str) or parent not in entries))):
            raise ValueError("Ambiguous OMP branch.")
        entries[key] = row
        leaf = key
    branch = []
    while leaf is not None:
        row = entries[leaf]
        branch.append(row)
        leaf = row["parentId"]
    turns = []
    for row in reversed(branch):
        value = row.get("message")
        if row.get("type") != "message" or not isinstance(value, dict) or value.get("role") not in ("user", "assistant"):
            continue
        if value.get("stopReason") in ("error", "aborted"):
            continue
        text = _visible(value.get("content"), omp=True)
        if text:
            turns.append({"role": value["role"], "content": text, "ts": row.get("timestamp")})
    if not turns:
        raise ValueError("OMP session has no visible context.")
    return {"cwd": cwd, "title": _title(title, turns, sid), "turns": _bounded(turns)}



def is_readonly_binding(user_key, agent, cid, provider, sid):
    """Protect explicitly imported read-only history, not ordinary live turns."""
    from swarm.core import chat_store
    from swarm.core.cli_sessions import thread_session_id
    if not cid:
        return False
    record = chat_store.load(user_key, agent, conversation_id=cid,
                             session_id=thread_session_id(user_key, agent, cid),
                             allow_shared_webhook=False)
    if not record or record.get("cli_sessions", {}).get(provider) != sid:
        return False
    from swarm.core.native_task import has_readonly_history

    return has_readonly_history(record)
