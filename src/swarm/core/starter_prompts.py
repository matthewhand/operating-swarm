"""Configurable per-agent starter prompts for empty API-agent chats.

Policy lives on the agent-settings JSON bag under ``starter_prompts`` and
``starter_prompts_set`` (same unset-vs-empty contract as ``mcp_tool_grants``)::

    {"starter_prompts": ["Explain your purpose."], "starter_prompts_set": true}

Semantics:

* **Unset (``starter_prompts_set`` is false):** legacy/new API agents receive
  the three built-in default starter prompts.
* **Configured (``starter_prompts_set`` is true):** the saved list is
  authoritative, **including an explicit empty list ``[]``**. A deliberately
  empty custom list must never silently reset back to defaults.
* **Count:** unlimited editable add / remove / reorder. Only empty/blank prompt
  entries are rejected on write.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

KEY = "starter_prompts"
# True once the operator has saved a custom list, including an explicit [].
KEY_SET = "starter_prompts_set"

MAX_STARTER_PROMPT_LEN = 2000

DEFAULT_API_STARTER_PROMPTS: tuple[str, ...] = (
    "Explain your purpose and how you can help.",
    "Explain your available tools and what each one can do.",
    "Suggest three concrete things you can help me with right now.",
)


class StarterPromptsError(ValueError):
    """Raised for a malformed starter_prompts payload."""


def empty_starter_prompts() -> list[str]:
    return []


def normalize_starter_prompts(raw: Any, *, allow_drop_blank: bool = False) -> list[str]:
    """Validate and normalize a ``starter_prompts`` list.

    Accepts ``None`` (-> ``[]``) or a list/tuple of strings. Preserves order
    and allows an unlimited number of entries including ``[]``.
    """
    if raw is None:
        return empty_starter_prompts()
    if not isinstance(raw, (list, tuple)):
        raise StarterPromptsError("starter_prompts must be a list of strings.")
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            raise StarterPromptsError("starter_prompts entries must be strings.")
        cleaned = item.strip()
        if not cleaned:
            if allow_drop_blank:
                continue
            raise StarterPromptsError("starter_prompts entries cannot be blank.")
        if len(cleaned) > MAX_STARTER_PROMPT_LEN:
            raise StarterPromptsError(
                f"starter_prompts entries must be at most {MAX_STARTER_PROMPT_LEN} characters."
            )
        out.append(cleaned)
    return out


def effective_starter_prompts(settings: Mapping[str, Any] | None) -> list[str]:
    """Return the starter prompts to display for an API agent.

    Never resets a deliberately empty saved list (``starter_prompts_set=True``)
    back to defaults.
    """
    if isinstance(settings, Mapping) and settings.get(KEY_SET) is True:
        raw = settings.get(KEY)
        try:
            return normalize_starter_prompts(raw, allow_drop_blank=True)
        except StarterPromptsError:
            return empty_starter_prompts()
    return list(DEFAULT_API_STARTER_PROMPTS)
