"""Server-owned cache-read observations for completed chat replies."""

import re
from typing import Any, Literal, NotRequired, TypedDict

CACHE_USAGE_KEY = "chat_cache_usage"
CACHE_HISTORY_LIMIT = 16
_MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,119}")


class CacheObservation(TypedDict):
    cached_input_tokens: int | None
    model: str | None
    gateway: Literal["primary", "fallback"]
    conversation_id: NotRequired[str]
    requested_model: NotRequired[str]
    reported_model: NotRequired[str]


def safe_model_id(value: Any) -> str | None:
    if isinstance(value, str) and "//" not in value and _MODEL_ID.fullmatch(value):
        return value
    return None


def cache_observation(value: Any) -> CacheObservation | None:
    if not isinstance(value, dict) or value.get("gateway") not in (
        "primary",
        "fallback",
    ):
        return None
    count = value.get("cached_input_tokens")
    if type(count) is not int or not 0 <= count <= 2**53 - 1:
        count = None
    observation = CacheObservation(
        cached_input_tokens=count,
        model=safe_model_id(value.get("model")),
        gateway=value["gateway"],
    )
    if requested := safe_model_id(value.get("requested_model")):
        observation["requested_model"] = requested
    if reported := safe_model_id(value.get("reported_model")):
        observation["reported_model"] = reported
    conversation_id = value.get("conversation_id")
    if isinstance(conversation_id, str) and 0 < len(conversation_id) <= 255:
        observation["conversation_id"] = conversation_id
    return observation


def cache_history(
    turns: list[dict[str, Any]] | None, conversation_id: str
) -> list[CacheObservation]:
    history: list[CacheObservation] = []
    for turn in reversed(turns or []):
        if not isinstance(turn, dict) or turn.get("role") != "assistant":
            continue
        observation = cache_observation(turn.get(CACHE_USAGE_KEY))
        if observation is None or observation.get("conversation_id") != conversation_id:
            continue
        observation.pop("conversation_id")
        observation.pop("requested_model", None)
        observation.pop("reported_model", None)
        history.append(observation)
        if len(history) == CACHE_HISTORY_LIMIT:
            break
    return history[::-1]
