"""Persisted operator instructions for recipes with an explicit SDK hook."""

from __future__ import annotations

from typing import Any

from swarm.core.agent_kind import resolve_chat_blueprint_id

MAX_RUNTIME_INSTRUCTION = 8000

_SEAT_RECIPES = {
    "api_agent": "chatbot",
    "chatbot": "chatbot",
    "starter-support": "support",
    "support": "support",
}


def instruction_seat(seat: str, recipe: str) -> str | None:
    """Keep a recipe's other entry points and agent graph members untouched."""
    if _SEAT_RECIPES.get(seat) == recipe and recipe:
        return seat
    return None


def supports_runtime_instruction(seat: str, blueprints: dict[str, Any]) -> bool:
    if seat not in _SEAT_RECIPES:
        return False
    recipe = resolve_chat_blueprint_id(seat)
    row = blueprints.get(recipe) or {}
    return bool(instruction_seat(seat, recipe) and getattr(row.get("class_type"), "runtime_instruction_hook", False))


def bind_runtime_instruction(blueprint: Any, seat: str, recipe: str, params: dict | None = None) -> None:
    """Bind only an addressed seat, never a recipe used to build a graph member."""
    if not getattr(type(blueprint), "runtime_instruction_hook", False):
        return
    target = instruction_seat(seat, recipe)
    if target and not (params or {}).get("cli") and not (params or {}).get("remote"):
        blueprint._runtime_instruction_seat = target


def normalize_runtime_instruction(value: Any) -> str:
    if not isinstance(value, str) or "\x00" in value:
        raise ValueError("System instruction must be text.")
    if len(value) > MAX_RUNTIME_INSTRUCTION:
        raise ValueError(f"System instruction must be {MAX_RUNTIME_INSTRUCTION} characters or fewer.")
    return value.strip()


def read_runtime_instruction(seat: str) -> str:
    """Read the dedicated operator field outside the public settings shape."""
    from swarm.core.agent_settings import KEY_RUNTIME_INSTRUCTION, raw_settings

    value = raw_settings(seat).get(KEY_RUNTIME_INSTRUCTION, "")
    try:
        return normalize_runtime_instruction(value)
    except ValueError:
        return ""


def apply_runtime_instruction(blueprint: Any, agent: Any) -> None:
    """Append operator preferences to the fresh root agent supplied to the SDK."""

    seat = getattr(blueprint, "_runtime_instruction_seat", None)
    if not seat:
        return
    custom = read_runtime_instruction(seat)
    if custom:
        agent.instructions = (
            f"{agent.instructions or ''}\n\n"
            "Additional operator instructions for this agent. Follow them where "
            "compatible with the preceding instructions.\n\n"
            f"{custom}"
        )
