"""User-answerable decision questions (Socratic cards).

Any agent can emit a fenced ``question`` block. The chat UI renders it as a
card: multiple-choice options plus a last open-string field. Distinct from
one-way System pills (config intel; not answerable).
"""

from __future__ import annotations

import json
import re
from typing import Any

QUESTION_FENCE = "question"

_OPEN_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})([^\n]*)\n", re.MULTILINE)


def _question_fence(text):
    pos = 0
    while opening := _OPEN_RE.search(text, pos):
        marker, info = opening.groups()
        close = re.compile(r"^ {0,3}" + re.escape(marker[0]) + r"{" + str(len(marker)) + r",}[ \t]*$", re.MULTILINE)
        closing = close.search(text, opening.end())
        if not closing:
            return None
        if info.strip().lower() == QUESTION_FENCE:
            return opening.start(), closing.end(), text[opening.end():closing.start()]
        pos = closing.end() + 1
    return None


def format_decision_question(
    *,
    ask: str,
    choices: list[str],
    other: str = "Other",
    question_id: str = "q",
    kind: str | None = None,
    replaces: dict[str, str] | None = None,
) -> str:
    """Laconic ```question fence any agent can emit."""
    cleaned = [str(item).strip() for item in choices if str(item).strip()]
    if not ask.strip() or not cleaned:
        raise ValueError("ask and at least one choice are required")
    payload = {
        "id": str(question_id or "q").strip() or "q",
        "ask": ask.strip(),
        "choices": cleaned,
        "other": (other or "Other").strip() or "Other",
    }
    if kind == "team_setup":
        payload["kind"] = kind
    if replaces:
        payload["replaces"] = replaces
    encoded = json.dumps(payload, ensure_ascii=False).replace("`", r"\u0060")
    return f"```{QUESTION_FENCE}\n{encoded}\n```"


def parse_decision_question(text: str) -> dict[str, Any] | None:
    """Return {id, ask, choices, other} or None when the fence is missing/invalid."""
    if not text:
        return None
    match = _question_fence(text)
    if not match:
        return None
    try:
        raw = json.loads(match[2])
    except (TypeError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    if not isinstance(raw.get("ask"), str) or not isinstance(raw.get("choices"), list):
        return None
    if any(not isinstance(item, str) or not item.strip() for item in raw["choices"]):
        return None
    ask = str(raw.get("ask") or "").strip()
    choices_raw = raw.get("choices")
    if not ask or not isinstance(choices_raw, list):
        return None
    choices = [str(item).strip() for item in choices_raw if str(item).strip()]
    if not choices:
        return None
    return {
        "id": str(raw.get("id") or "q").strip() or "q",
        "ask": ask,
        "choices": choices,
        "other": str(raw.get("other") or "Other").strip() or "Other",
        **({"replaces": raw["replaces"]} if isinstance(raw.get("replaces"), dict) else {}),
        **({"kind": "team_setup"} if raw.get("kind") == "team_setup" and raw.get("id") == "team-setup" else {}),
    }


def strip_decision_question(text: str) -> str:
    """Prose around the fence (usually empty — keep cards laconic)."""
    if not text:
        return ""
    match = _question_fence(text)
    return (text[:match[0]] + text[match[1]:]).strip() if match else text.strip()
