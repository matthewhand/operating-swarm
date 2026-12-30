"""Short task names for one-shot subagents (#2558).

The spawning LLM supplies a 2-3 word label. When it does not, derive one
from the prompt. Persona / role labels are never a fallback.
"""

from __future__ import annotations

from typing import Any

STOP_WORDS = {
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "been",
    "but",
    "by",
    "carefully",
    "complete",
    "draft",
    "for",
    "from",
    "if",
    "implement",
    "in",
    "inspect",
    "into",
    "is",
    "its",
    "no",
    "not",
    "of",
    "on",
    "or",
    "our",
    "please",
    "review",
    "that",
    "the",
    "their",
    "then",
    "this",
    "to",
    "was",
    "were",
    "with",
    "write",
    "yes",
    "your",
}

PERSONA_NAMES = {
    "admin",
    "advisor",
    "analyst",
    "bee",
    "bot",
    "codey",
    "critic",
    "engineer",
    "fiona",
    "os",
    "primary",
    "sammy",
    "skeptic",
    "stewie",
    "support",
}


def _title_case_word(word: str) -> str:
    return "-".join(
        part[:1].upper() + part[1:].lower() for part in word.split("-") if part
    )


def _tokenize(text: str) -> list[str]:
    cleaned = text.replace("'", "").replace("’", "")
    tokens: list[str] = []
    current: list[str] = []
    for char in cleaned:
        if char.isalnum() or char in "+-":
            current.append(char)
        elif current:
            tokens.append("".join(current))
            current = []
    if current:
        tokens.append("".join(current))
    return tokens


def is_usable_subagent_name(name: str, agent_id: str | None = None) -> bool:
    trimmed = name.strip()
    if not trimmed:
        return False
    if agent_id and trimmed.lower() == agent_id.strip().lower():
        return False
    words = [part for part in trimmed.split() if part]
    if len(words) == 1 and words[0].lower() in PERSONA_NAMES:
        return False
    return True


def derive_subagent_name_from_prompt(prompt: str) -> str:
    tokens = _tokenize(prompt)
    content = [token for token in tokens if token.lower() not in STOP_WORDS]
    picked = (content if len(content) >= 2 else tokens)[:2]
    if not picked:
        return "Task Run"
    if len(picked) == 1:
        return f"{_title_case_word(picked[0])} Task"
    return " ".join(_title_case_word(word) for word in picked)


def resolve_subagent_name(
    *,
    name: Any = "",
    prompt: Any = "",
    task: Any = "",
    agent_id: Any = "",
    role: Any = "",
) -> str:
    del role  # reserved so callers can pass the spawn payload verbatim
    given = str(name or "").strip()
    identity = str(agent_id or "").strip() or None
    if is_usable_subagent_name(given, identity):
        return given
    source = str(prompt or task or "").strip()
    if source:
        return derive_subagent_name_from_prompt(source)
    if given:
        return given
    return "Task Run"
