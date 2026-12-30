"""Quiet notes: agent-to-agent messages held quietly without waking the recipient.

Delivered at the start of the recipient's next turn (no wake, no cost).
Persists per-recipient queues under:
    <user_config_dir>/quiet_notes/<recipient_id>.json
When an agent is archived/deleted, pending held notes are moved to:
    <user_config_dir>/quiet_notes/retired/<recipient_id>.json
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from swarm.core.paths import ensure_swarm_directories_exist, get_user_config_dir_for_swarm

logger = logging.getLogger(__name__)

ENV_QUIET_NOTES_DIR = "SWARM_QUIET_NOTES_DIR"
_file_lock = threading.Lock()


@dataclass
class QuietNote:
    """One quiet note held for delivery on the recipient's next turn."""

    id: str
    sender_id: str
    recipient_id: str
    content: str
    timestamp: str
    created_at: float

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> QuietNote:
        return cls(
            id=str(data.get("id") or ""),
            sender_id=str(data.get("sender_id") or ""),
            recipient_id=str(data.get("recipient_id") or ""),
            content=str(data.get("content") or ""),
            timestamp=str(data.get("timestamp") or ""),
            created_at=float(data.get("created_at") or 0.0),
        )


def quiet_notes_dir() -> Path:
    """Base directory for active held quiet note queues."""
    env = (os.environ.get(ENV_QUIET_NOTES_DIR) or "").strip()
    if env:
        base = Path(env)
    else:
        ensure_swarm_directories_exist()
        base = get_user_config_dir_for_swarm() / "quiet_notes"
    base.mkdir(parents=True, exist_ok=True)
    return base


def quiet_notes_retired_dir() -> Path:
    """Directory for retired quiet notes preserved when agents are archived."""
    d = quiet_notes_dir() / "retired"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _safe_filename(agent_id: str) -> str:
    cleaned = re.sub(r"[^\w\-.]", "_", agent_id.strip())
    return f"{cleaned}.json"


def _read_notes_file(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    try:
        raw = path.read_text(encoding="utf-8")
        if not raw.strip():
            return []
        data = json.loads(raw)
        if isinstance(data, list):
            return [dict(row) for row in data if isinstance(row, dict)]
    except Exception:
        logger.warning("Failed to read quiet notes file %s", path, exc_info=True)
    return []


def _write_notes_file(path: Path, notes: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(f".tmp.{os.getpid()}.{uuid.uuid4().hex[:6]}")
    payload = json.dumps(notes, indent=2, ensure_ascii=False)
    tmp_path.write_text(payload, encoding="utf-8")
    tmp_path.replace(path)


def enqueue_quiet_note(
    sender_id: str,
    recipient_id: str,
    content: str,
) -> tuple[dict[str, Any], int]:
    """Append one quiet note to recipient's held queue.

    Returns (note_dict, queue_position) where queue_position is 1-indexed.
    """
    clean_sender = str(sender_id or "").strip()
    clean_recipient = str(recipient_id or "").strip()
    body = str(content or "").strip()
    note_id = f"qn-{uuid.uuid4().hex[:12]}"
    now_utc = datetime.now(timezone.utc)
    note = QuietNote(
        id=note_id,
        sender_id=clean_sender,
        recipient_id=clean_recipient,
        content=body,
        timestamp=now_utc.isoformat(),
        created_at=now_utc.timestamp(),
    )
    note_dict = note.to_dict()

    file_path = quiet_notes_dir() / _safe_filename(clean_recipient)
    with _file_lock:
        notes = _read_notes_file(file_path)
        notes.append(note_dict)
        _write_notes_file(file_path, notes)
        position = len(notes)

    logger.info(
        "Quiet note enqueued %s -> %s (id=%s, pos=%d)",
        clean_sender,
        clean_recipient,
        note_id,
        position,
    )
    return note_dict, position


def get_held_notes(recipient_id: str) -> list[dict[str, Any]]:
    """Return all currently held notes for recipient in arrival order."""
    clean_recipient = str(recipient_id or "").strip()
    file_path = quiet_notes_dir() / _safe_filename(clean_recipient)
    with _file_lock:
        return _read_notes_file(file_path)


def pop_held_notes(recipient_id: str) -> list[dict[str, Any]]:
    """Atomically pop and drain all held notes for recipient (delivered once only)."""
    clean_recipient = str(recipient_id or "").strip()
    file_path = quiet_notes_dir() / _safe_filename(clean_recipient)
    with _file_lock:
        notes = _read_notes_file(file_path)
        if file_path.is_file():
            try:
                file_path.unlink()
            except OSError:
                _write_notes_file(file_path, [])
    return notes


def retire_held_notes(recipient_id: str) -> list[dict[str, Any]]:
    """Preserve held notes when an agent is archived/deleted (REQ-7: No silent loss).

    Moves held notes from active directory to retired/<recipient_id>.json.
    """
    clean_recipient = str(recipient_id or "").strip()
    active_path = quiet_notes_dir() / _safe_filename(clean_recipient)
    retired_path = quiet_notes_retired_dir() / _safe_filename(clean_recipient)

    with _file_lock:
        notes = _read_notes_file(active_path)
        if not notes:
            if active_path.is_file():
                try:
                    active_path.unlink()
                except OSError:
                    pass
            return []

        existing_retired = _read_notes_file(retired_path)
        existing_retired.extend(notes)
        _write_notes_file(retired_path, existing_retired)

        try:
            active_path.unlink()
        except OSError:
            _write_notes_file(active_path, [])

    logger.info("Retired %d held quiet notes for agent %s", len(notes), clean_recipient)
    return notes


def get_retired_notes(recipient_id: str) -> list[dict[str, Any]]:
    """Read preserved retired notes for an archived agent."""
    clean_recipient = str(recipient_id or "").strip()
    retired_path = quiet_notes_retired_dir() / _safe_filename(clean_recipient)
    with _file_lock:
        return _read_notes_file(retired_path)


def format_quiet_note_for_turn(note: dict[str, Any]) -> str:
    """Format a held note with sender, timestamp, and explicit context-not-task notice."""
    sender = str(note.get("sender_id") or "unknown")
    ts = str(note.get("timestamp") or "")
    content = str(note.get("content") or "")
    return (
        f"[Quiet context note from {sender} at {ts} - "
        f"FYI context only, not a task. Do not send an acknowledgment or reply]:\n"
        f"{content}"
    )


def inject_quiet_notes_into_turn(
    agent_id: str,
    messages: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Pop held notes for recipient and inject at the start of that turn's messages.

    Delivered once only. Notes are ordered by arrival (FIFO).
    """
    clean_id = str(agent_id or "").strip()
    if not clean_id:
        return list(messages or [])

    held = pop_held_notes(clean_id)
    if not held:
        return list(messages or [])

    note_messages: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": format_quiet_note_for_turn(note),
            "quiet_note": True,
            "note_id": note.get("id"),
            "sender_id": note.get("sender_id"),
        }
        for note in held
    ]
    return note_messages + list(messages or [])


def apply_quiet_notes_to_agent(
    agent: Any,
    messages: list[dict[str, Any]] | None,
) -> None:
    """Ensure runner instructions reflect quiet context notes and instruct not to reply."""
    if agent is None or not messages:
        return
    notes_text: list[str] = []
    for m in messages:
        if m.get("quiet_note") or str(m.get("content") or "").startswith("[Quiet context note from "):
            notes_text.append(str(m.get("content") or ""))
    if not notes_text:
        return

    block = "\n\n".join(notes_text)
    current = getattr(agent, "instructions", None)
    if callable(current) or not isinstance(current, str):
        return
    if block in current:
        return

    instruction_rule = (
        "BACKGROUND CONTEXT NOTES:\n"
        "The following notes are background FYI context only, not tasks. "
        "Do NOT reply to or acknowledge these notes; proceed with your assigned turn/task.\n\n"
        f"{block}"
    )
    agent.instructions = f"{instruction_rule}\n\n{current}" if current.strip() else instruction_rule


def reset_quiet_notes(recipient_id: str | None = None) -> None:
    """Clear held quiet notes (used for test setup/teardown)."""
    with _file_lock:
        if recipient_id:
            active_path = quiet_notes_dir() / _safe_filename(recipient_id)
            if active_path.is_file():
                try:
                    active_path.unlink()
                except OSError:
                    pass
            retired_path = quiet_notes_retired_dir() / _safe_filename(recipient_id)
            if retired_path.is_file():
                try:
                    retired_path.unlink()
                except OSError:
                    pass
        else:
            base = quiet_notes_dir()
            for f in base.glob("*.json"):
                try:
                    f.unlink()
                except OSError:
                    pass
            ret = quiet_notes_retired_dir()
            for f in ret.glob("*.json"):
                try:
                    f.unlink()
                except OSError:
                    pass
