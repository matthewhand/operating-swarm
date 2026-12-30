"""Local-disk chat attachments (REQ-38).

Files live under ``SWARM_ATTACHMENTS_DIR`` or
``<SWARM_USER_DATA_DIR>/attachments/<user_key>/<id>``. Metadata is Django
sqlite (``ChatAttachment``). No Neon. Filenames are never used as paths.
"""

from __future__ import annotations

import os
import re
import uuid
from pathlib import Path
from typing import Any

from swarm.core.chat_store import user_key_for
from swarm.core.paths import get_user_data_dir_for_swarm

ENV_ATTACH_DIR = "SWARM_ATTACHMENTS_DIR"
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
MAX_TEXT_EXCERPT_BYTES = 32 * 1024
MAX_ATTACHMENTS_PER_MESSAGE = 8

_TEXT_TYPES = frozenset(
    {
        "application/json",
        "application/xml",
        "application/javascript",
        "application/x-javascript",
        "application/yaml",
        "application/x-yaml",
        "application/toml",
        "application/sql",
    }
)
def store_dir(*, base_dir: Path | None = None) -> Path:
    """Root of the attachment byte store."""
    if base_dir is not None:
        return Path(base_dir)
    env = (os.environ.get(ENV_ATTACH_DIR) or "").strip()
    if env:
        return Path(env)
    return get_user_data_dir_for_swarm() / "attachments"


def safe_display_name(name: str | None) -> str:
    """Basename only; never a path. Empty becomes ``file``."""
    text = Path(name or "").name.strip()
    if not text or text in {".", ".."}:
        return "file"
    return text[:512]


def attachment_path(user, attachment_id, *, base_dir: Path | None = None) -> Path:
    """Absolute path for one attachment. ``attachment_id`` is a UUID string."""
    aid = str(attachment_id).strip()
    uuid.UUID(aid)
    root = store_dir(base_dir=base_dir).resolve()
    target = (root / user_key_for(user) / aid).resolve()
    if not target.is_relative_to(root):
        raise ValueError("Invalid attachment path traversal")
    return target


def is_text_content_type(content_type: str) -> bool:
    ctype = (content_type or "").split(";", 1)[0].strip().lower()
    if not ctype:
        return False
    if ctype.startswith("text/"):
        return True
    return ctype in _TEXT_TYPES


def write_bytes(user, attachment_id, data: bytes, *, base_dir: Path | None = None) -> Path:
    """Write attachment bytes. Caller enforces size limits."""
    path = attachment_path(user, attachment_id, base_dir=base_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


# REQ-38: small extension → content-type guess so a tool-attached file
# behaves like a composer upload (text excerpts, image parts) without the
# browser-supplied MIME type. Unknown extensions stay opaque bytes.
_EXT_CONTENT_TYPES: dict[str, str] = {
    ".txt": "text/plain",
    ".log": "text/plain",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values",
    ".json": "application/json",
    ".jsonl": "application/json",
    ".xml": "application/xml",
    ".yaml": "application/x-yaml",
    ".yml": "application/x-yaml",
    ".toml": "application/toml",
    ".ini": "text/plain",
    ".cfg": "text/plain",
    ".sql": "application/sql",
    ".py": "text/x-python",
    ".js": "application/javascript",
    ".ts": "text/typescript",
    ".tsx": "text/typescript",
    ".jsx": "application/javascript",
    ".html": "text/html",
    ".htm": "text/html",
    ".css": "text/css",
    ".sh": "text/x-shellscript",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
    ".webm": "audio/webm",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".opus": "audio/opus",
}


def guess_content_type(name: str | None) -> str:
    """Content type from a display name's extension (opaque by default)."""
    suffix = Path(safe_display_name(name)).suffix.lower()
    return _EXT_CONTENT_TYPES.get(suffix, "application/octet-stream")


def store_for_user(
    user,
    conversation_id: str,
    name: str,
    content_type: str,
    data: bytes,
    *,
    base_dir: Path | None = None,
):
    """Create the metadata row and write bytes — the one attachment write path.

    Shared by the composer upload view (``chat_attachment_upload``) and the
    ``sandbox_attach_file`` agent tool. Callers may pre-check the size
    for a friendlier response; this is the enforcement point of record.
    """
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise ValueError(f"file too large (max {MAX_ATTACHMENT_BYTES} bytes)")

    from swarm.models import ChatAttachment

    row = ChatAttachment.objects.create(
        owner=user,
        conversation_id=(conversation_id or "").strip()[:255],
        original_name=safe_display_name(name),
        content_type=(content_type or "").strip()[:255],
        size=len(data),
    )
    try:
        write_bytes(user, row.id, data, base_dir=base_dir)
    except OSError:
        row.delete()
        raise
    return row


def read_bytes(user, attachment_id, *, base_dir: Path | None = None) -> bytes:
    path = attachment_path(user, attachment_id, base_dir=base_dir)
    return path.read_bytes()


def format_size(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size / (1024 * 1024):.1f} MB"


def caption(names: list[str]) -> str:
    if not names:
        return "Attached file"
    if len(names) == 1:
        return f"Attached {names[0]}"
    return f"Attached {', '.join(names)}"


def excerpt_text(data: bytes, content_type: str) -> str | None:
    if not is_text_content_type(content_type):
        return None
    snippet = data[:MAX_TEXT_EXCERPT_BYTES]
    return snippet.decode("utf-8", errors="replace")


def is_image_content_type(content_type: str) -> bool:
    ctype = (content_type or "").split(";", 1)[0].strip().lower()
    return ctype.startswith("image/")


# Token only: drop parameters and reject CR/LF so a stored type cannot
# smuggle a second response header.
_SAFE_MIME_RE = re.compile(
    r"^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$"
)


def normalized_content_type(content_type: str | None, name: str | None = None) -> str:
    """MIME type safe to put on a Content-Type header.

    A browser-supplied type may include ``codecs=`` parameters or, worse,
    CR/LF. Playback only needs the type token. Anything that is not a single
    type token falls back to the filename extension.
    """
    raw = (content_type or "").split(";", 1)[0].strip().lower()
    if _SAFE_MIME_RE.fullmatch(raw):
        return raw
    return guess_content_type(name)


def is_audio_content_type(content_type: str) -> bool:
    ctype = (content_type or "").split(";", 1)[0].strip().lower()
    return ctype.startswith("audio/")


def content_path(attachment_id) -> str:
    """Same-origin URL the SPA audio bubble plays."""
    aid = str(attachment_id).strip()
    uuid.UUID(aid)
    return f"/v1/chat/attachments/{aid}/content"


def image_data_url(data: bytes, content_type: str) -> str:
    """OpenAI-style data URL for an image attachment."""
    import base64

    ctype = (content_type or "").split(";", 1)[0].strip().lower()
    if not ctype.startswith("image/"):
        ctype = "image/png"
    return f"data:{ctype};base64,{base64.b64encode(data).decode('ascii')}"


def image_url_from_part(part: dict[str, Any]) -> str:
    """Extract a data/https URL from a Chat Completions or Agents image part."""
    raw = part.get("image_url")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    if isinstance(raw, dict):
        url = raw.get("url")
        if isinstance(url, str) and url.strip():
            return url.strip()
    url = part.get("url")
    if isinstance(url, str) and url.strip():
        return url.strip()
    return ""


def is_multimodal_content(content: Any) -> bool:
    """True for a non-empty list of text / image_url (or Agents) parts."""
    if not isinstance(content, list) or not content:
        return False
    for part in content:
        if not isinstance(part, dict):
            return False
        kind = str(part.get("type") or "").strip().lower()
        if kind in {"text", "input_text"}:
            if not isinstance(part.get("text"), str):
                return False
        elif kind in {"image_url", "input_image"}:
            if not image_url_from_part(part):
                return False
        else:
            return False
    return True


def display_text_from_content(content: Any) -> str:
    """Plain text for UI / test-mode echo; ignores image parts.

    A leading timestamp tag is removed. The rest of the text, including
    its own whitespace, is kept.
    """
    from swarm.core.time_awareness import strip_message_timestamp

    if isinstance(content, str):
        return strip_message_timestamp(content)
    if not isinstance(content, list):
        return strip_message_timestamp(str(content or ""))
    texts: list[str] = []
    for part in content:
        if not isinstance(part, dict):
            continue
        kind = str(part.get("type") or "").strip().lower()
        if kind in {"text", "input_text"}:
            text = part.get("text")
            if isinstance(text, str) and text.strip():
                texts.append(strip_message_timestamp(text))
    return "\n".join(texts)


def to_runner_input(content: Any) -> Any:
    """Convert user content to openai-agents ``Runner.run`` input."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return str(content or "")
    parts: list[dict[str, Any]] = []
    for item in content:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("type") or "").strip().lower()
        if kind in {"text", "input_text"}:
            text = item.get("text")
            if isinstance(text, str) and text:
                parts.append({"type": "input_text", "text": text})
        elif kind in {"image_url", "input_image"}:
            url = image_url_from_part(item)
            if url:
                parts.append({"type": "input_image", "image_url": url, "detail": "auto"})
    if not parts:
        return ""
    if len(parts) == 1 and parts[0]["type"] == "input_text":
        return parts[0]["text"]
    return [{"role": "user", "content": parts}]


def _text_excerpt_blocks(attachments: list[dict[str, Any]]) -> list[str]:
    blocks: list[str] = []
    for item in attachments:
        ctype = str(item.get("content_type") or "application/octet-stream")
        if is_image_content_type(ctype):
            continue
        name = safe_display_name(str(item.get("name") or "file"))
        size = int(item.get("size") or 0)
        header = f"- {name} ({ctype}, {format_size(size)})"
        body = item.get("text")
        if isinstance(body, str) and body:
            blocks.append(f"{header}\n{body}")
        else:
            blocks.append(header)
    return blocks


def _image_parts(attachments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    parts: list[dict[str, Any]] = []
    for item in attachments:
        ctype = str(item.get("content_type") or "")
        if not is_image_content_type(ctype):
            continue
        data_url = item.get("data_url")
        if not isinstance(data_url, str) or not data_url.strip():
            raw = item.get("data")
            if isinstance(raw, (bytes, bytearray)) and raw:
                data_url = image_data_url(bytes(raw), ctype)
            else:
                b64 = item.get("image_b64")
                if isinstance(b64, str) and b64.strip():
                    safe_type = (ctype.split(";", 1)[0].strip() or "image/png")
                    data_url = f"data:{safe_type};base64,{b64.strip()}"
        if isinstance(data_url, str) and data_url.strip():
            parts.append({"type": "image_url", "image_url": {"url": data_url.strip()}})
    return parts


def compose_user_content(
    display_text: str, attachments: list[dict[str, Any]]
) -> str | list[dict[str, Any]]:
    """User bubble text plus attachment bodies for model context.

    Text files stay inlined excerpts. ``image/*`` becomes OpenAI-style
    ``image_url`` data-URL parts so a vision-capable seat sees pixels.
    """
    text = (display_text or "").rstrip()
    if not attachments:
        return text
    image_parts = _image_parts(attachments)
    text_blocks = _text_excerpt_blocks(attachments)
    if not image_parts:
        parts: list[str] = []
        if text:
            parts.append(text)
        if text_blocks:
            parts.append("[Attached files]\n" + "\n".join(text_blocks))
        return "\n\n".join(parts) if parts else text
    body_chunks: list[str] = []
    if text:
        body_chunks.append(text)
    if text_blocks:
        body_chunks.append("[Attached files]\n" + "\n".join(text_blocks))
    multimodal: list[dict[str, Any]] = []
    body = "\n\n".join(body_chunks)
    if body:
        multimodal.append({"type": "text", "text": body})
    multimodal.extend(image_parts)
    if not multimodal:
        multimodal.append({"type": "text", "text": text or "Attached image"})
    return multimodal


def load_owned_attachments(user, ids, *, base_dir: Path | None = None) -> list[dict[str, Any]]:
    """Load metadata + bytes for attachments the user owns (REQ-38 / REQ-811)."""
    from swarm.models import ChatAttachment

    loaded: list[dict[str, Any]] = []
    for aid in parse_attachment_ids(ids):
        try:
            row = ChatAttachment.objects.get(id=aid, owner=user)
        except ChatAttachment.DoesNotExist:
            continue
        try:
            data = read_bytes(user, row.id, base_dir=base_dir)
        except OSError:
            data = b""
        item: dict[str, Any] = {
            "id": str(row.id),
            "name": row.original_name,
            "content_type": row.content_type,
            "size": row.size,
            "data": data,
        }
        excerpt = excerpt_text(data, row.content_type)
        if excerpt:
            item["text"] = excerpt
        loaded.append(item)
    return loaded


def expand_messages_for_model(
    user, messages: list[dict[str, Any]] | None, *, base_dir: Path | None = None
) -> list[dict[str, Any]]:
    """Replace stored attachment ids with multimodal content for the LLM."""
    out: list[dict[str, Any]] = []
    for msg in messages or []:
        if not isinstance(msg, dict):
            out.append(msg)
            continue
        content = msg.get("content")
        ids = parse_attachment_ids(msg.get("attachments"))
        if ids and isinstance(content, str):
            loaded = load_owned_attachments(user, ids, base_dir=base_dir)
            row = {key: value for key, value in msg.items() if key != "attachments"}
            row["content"] = compose_user_content(content, loaded)
            out.append(row)
        else:
            out.append(msg)
    return out


def parse_attachment_ids(raw) -> list[str]:
    """Normalize a frame's ``attachments`` list to UUID strings."""
    if not isinstance(raw, list):
        return []
    ids: list[str] = []
    for item in raw:
        text = str(item or "").strip()
        if not text:
            continue
        try:
            ids.append(str(uuid.UUID(text)))
        except (ValueError, TypeError, AttributeError):
            continue
        if len(ids) >= MAX_ATTACHMENTS_PER_MESSAGE:
            break
    return ids


def resume_tool_context(messages: Any, instruction: Any) -> Any:
    """Carry an unanswered tool chain into the queued API turn.

    Ordinary calls retain the existing latest-user input. An interrupted tool
    chain carries its real user turns and paired SDK results until a completed
    assistant reply closes it; it is not converted to a guessed text summary.
    """
    from swarm.core.transcript_roles import messages_for_model, tool_metadata_from_turn

    rows = messages_for_model(messages)
    start = 0
    for index, row in enumerate(rows):
        if row["role"] == "assistant" and not row.get("tool_calls") and row.get("content"):
            start = index + 1
    rows = rows[start:]
    outputs = {row.get("tool_call_id"): row for row in rows if row["role"] == "tool"}
    paired = {
        call["id"] for row in rows
        for call in tool_metadata_from_turn(row).get("tool_calls", [])
        if call["id"] in outputs
    }
    if not paired and sum(row["role"] == "user" for row in rows) <= 1:
        return instruction
    result = []
    for row in rows:
        role = row["role"]
        for call in tool_metadata_from_turn(row).get("tool_calls", []):
            if call["id"] in paired:
                result.append({"type": "function_call", "call_id": call["id"],
                               "name": call["function"]["name"], "arguments": call["function"]["arguments"]})
        if role == "tool":
            call_id = row.get("tool_call_id")
            if call_id in paired:
                result.append({"type": "function_call_output", "call_id": call_id,
                               "output": row["content"]})
        elif role in {"user", "assistant", "system", "developer"} and row.get("content"):
            content = row["content"]
            if isinstance(content, list):
                converted = to_runner_input(content)
                if isinstance(converted, list):
                    result.extend([{**item, "role": role} for item in converted])
                    continue
                content = converted
            result.append({"role": role, "content": content})
    return result
