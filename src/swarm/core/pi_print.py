"""Read Pi print-mode events without rendering raw transport or reasoning data."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from uuid import UUID

FORMAT = "json:pi.final"


def _object(pairs):
    item = {}
    for key, value in pairs:
        if key in item:
            raise ValueError("Repeated Pi event field.")
        item[key] = value
    return item


def _header(row):
    if not isinstance(row, dict) or row.get("type") != "session" or row.get("version") != 3:
        raise ValueError("Missing Pi session header.")
    sid = row.get("id")
    if not isinstance(sid, str) or str(UUID(sid)) != sid:
        raise ValueError("Expected a complete Pi session ID.")
    return sid


def _bucket(workspace: str) -> str:
    return "--" + re.sub(r"[/\\:]", "-", workspace.lstrip("/\\")) + "--"


def session_directory(store: str | Path, cwd: str) -> tuple[Path, Path]:
    """Use the native workspace bucket for both the picker and exact resume."""
    workspace = Path(cwd).resolve(strict=True)
    folder = _bucket(str(workspace))
    root = Path(store).expanduser().resolve(strict=True)
    directory = root / folder
    if directory.is_symlink():
        raise ValueError("Unexpected Pi session directory.")
    return directory, workspace


def verified_session_file(store: str, cwd: str, sid: str) -> str:
    """Pi permits prefix matches. Resolve one existing v3 file in the bound workspace."""
    if not sid or str(UUID(sid)) != sid:
        raise ValueError("Incomplete Pi identifier.")
    directory, workspace = session_directory(store, cwd)
    paths = list(directory.glob(f"*_{sid}.jsonl"))
    if len(paths) != 1 or paths[0].is_symlink() or not paths[0].is_file():
        raise ValueError("No unique Pi session in this workspace.")
    with paths[0].open(encoding="utf-8") as stream:
        header = json.loads(stream.readline(65536), object_pairs_hook=_object)
    header_sid = _header(header)
    header_cwd = header.get("cwd")
    if (
        header_sid != sid
        or not isinstance(header_cwd, str)
        or os.path.normcase(os.path.normpath(header_cwd))
        != os.path.normcase(os.path.normpath(str(workspace)))
    ):
        raise ValueError("Pi session belongs to another workspace.")
    return str(paths[0])


def parse_print(stdout: str) -> tuple[str, str | None, str | None]:
    """Use the authoritative final message and require a matching terminal event."""
    try:
        events = [json.loads(line, object_pairs_hook=_object) for line in stdout.splitlines() if line.strip()]
        sid = _header(events[0])
        if not all(isinstance(row, dict) for row in events):
            raise ValueError
        if any(row.get("type") in {"session", "error"} for row in events[1:]):
            raise ValueError
        # Current Pi emits a settlement notification after the terminal event.
        if events[-1].get("type") == "agent_settled":
            events.pop()
        if any(row.get("willRetry") or row.get("type") == "agent_settled" for row in events):
            raise ValueError
        if events[-1].get("type") != "agent_end" or any(
            row.get("type") == "agent_end" for row in events[:-1]
        ):
            raise ValueError
        message = [row["message"] for row in events if row.get("type") == "message_end"][-1]
        if not isinstance(message, dict) or message.get("role") != "assistant":
            raise ValueError
        if events[-1]["messages"][-1] != message:
            raise ValueError
        stop = message.get("stopReason")
        if stop in ("error", "aborted"):
            # A genuine terminal error may contain partial text/thoughts.
            # Never return those as an answer or adopt its session receipt.
            if stop == "aborted":
                return "", "Pi native turn was aborted; no completed reply was accepted.", None
            # Only emit a known, bounded protocol diagnosis. Arbitrary provider
            # error payloads may include private text, credentials, or terminal
            # controls; the UI gets a typed failure, not that raw payload.
            detail = message.get("errorMessage")
            if isinstance(detail, str) and "Local orchestration supports function tools only" in detail:
                return "", (
                    "Pi's selected model route accepts only standard function tools. "
                    "Check the Pi provider's tool compatibility or explicitly select a compatible model."
                ), None
            if detail == "The model produced output that does not match the expected peg-native format":
                return "", "Pi native model error: The model produced output that does not match the expected peg-native format.", None
            return "", "Pi native model error; no completed reply was accepted.", None
        if stop != "stop":
            raise ValueError
        text = "".join(
            part["text"] for part in message["content"]
            if isinstance(part, dict) and part.get("type") == "text"
        ).strip()
        if not text:
            raise ValueError
        return text, None, sid
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        return "", "Pi did not confirm a complete native session answer.", None



def bound_conversation(user, key: str, agent: str, sid: str, workspace: str) -> dict | None:
    from swarm.core.cli_session_select import _owned_native_binding

    return _owned_native_binding(user, key, agent, sid, workspace, provider="pi")


def _visible_text(message: dict) -> str:
    from swarm.core.model_text import strip_terminal_sequences

    content = message.get("content")
    if isinstance(content, list):
        content = "\n".join(
            block["text"] for block in content
            if isinstance(block, dict) and block.get("type") == "text"
            and isinstance(block.get("text"), str)
        )
    return strip_terminal_sequences(content).strip() if isinstance(content, str) else ""


def session_history(path: Path, sid: str, cwd: str | None = None, *, listing=False) -> dict:
    """Read only visible turns on the current Pi v3 branch. Never read sibling branches into chat."""
    import stat

    from swarm.core.codex_native import redact_text
    from swarm.core.cli_session_stores import (
        _TRANSCRIPT_MAX_CHARS,
        _TRANSCRIPT_MAX_TURNS,
    )

    limit = 256 * 1024 if listing else 4 * 1024 * 1024
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("Invalid Pi session file.")
        header = json.loads(stream.readline(65536), object_pairs_hook=_object)
        if _header(header) != sid:
            raise ValueError("Unexpected Pi session ID.")
        workdir = header.get("cwd")
        if not isinstance(workdir, str) or not os.path.isabs(workdir):
            raise ValueError("Invalid Pi workspace.")
        # A historical path may no longer exist. It is display metadata
        # until verified_session_file validates it again at selection.
        if (
            os.path.normpath(workdir) != workdir or not workdir.isprintable()
            or _bucket(workdir) != path.parent.name or (cwd and workdir != cwd)
        ):
            raise ValueError("Pi session belongs to another workspace.")
        result = {"cwd": workdir, "title": "", "turns": [], "failed": False}
        if info.st_size > 4 * 1024 * 1024:
            raise ValueError("Pi history exceeds the import limit.")
        if listing and info.st_size > limit:
            return result
        data = stream.read(limit + 1)
        if len(data) > limit or data.count(b"\n") > 8192:
            raise ValueError("Pi history exceeds the import limit.")
    entries = {}
    leaf = None
    for line in data.splitlines():
        if not line.strip():
            continue
        entry = json.loads(line, object_pairs_hook=_object)
        if not isinstance(entry, dict) or entry.get("type") == "session":
            raise ValueError("Invalid Pi entry.")
        leaf = entry.get("id")
        parent = entry.get("parentId")
        if (
            not isinstance(leaf, str) or not leaf or leaf in entries
            or "parentId" not in entry
            or (parent is not None and (not isinstance(parent, str) or parent not in entries))
        ):
            raise ValueError("Ambiguous Pi branch.")
        entries[leaf] = entry
    branch = []
    while leaf is not None:
        entry = entries[leaf]
        branch.append(entry)
        leaf = entry["parentId"]

    name = header.get("name") or header.get("title")
    prompt = ""
    turns = []
    for entry in reversed(branch):
        if entry.get("type") == "session_info":
            name = entry.get("name")
        message = entry.get("message")
        if entry.get("type") != "message" or not isinstance(message, dict):
            continue
        role = message.get("role")
        if role not in ("user", "assistant"):
            continue
        result["failed"] = role == "assistant" and message.get("stopReason") in ("error", "aborted")
        if result["failed"]:
            continue
        text = _visible_text(message)
        if not text:
            continue
        if role == "user" and not prompt:
            prompt = text
        if not listing:
            turns.append({"role": role, "content": text, "ts": entry.get("timestamp")})
    label = name.strip() if isinstance(name, str) else ""
    if label in ("", sid):
        label = prompt
    result["title"] = redact_text(" ".join(label.split()), limit=120)
    remaining = _TRANSCRIPT_MAX_CHARS
    for turn in reversed(turns[-_TRANSCRIPT_MAX_TURNS:]):
        turn["content"] = turn["content"][:remaining]
        result["turns"].append(turn)
        remaining -= len(turn["content"])
        if not remaining:
            break
    result["turns"].reverse()
    return result
