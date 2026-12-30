"""Idle-time API context compaction policy (issue 2419).

Prompt caching is an optimisation hint, not a promise of billable savings.
All unknown routing/cache facts fail closed; manual/before-send compact is unchanged.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

IDLE_PREF_KEY = "context_idle_compaction"
IDLE_META_KEY = "idle_compaction"
PERCENT_DEFAULT = 50
MINUTES_MIN = 1
MINUTES_MAX = 1440

# Cache profiles are intentionally conservative: provider names alone never
# attest cache compatibility. An operator may opt into uncached summarisation.
PROVIDER_PRESETS = {
    "openai": {"enabled": True, "idle_minutes": 25, "cache_ttl_minutes": 30},
    "anthropic": {"enabled": False, "idle_minutes": 3, "cache_ttl_minutes": 5},
    "anthropic_1h": {"enabled": False, "idle_minutes": 50, "cache_ttl_minutes": 60},
    "google": {"enabled": False, "idle_minutes": 25, "cache_ttl_minutes": None},
    "other": {"enabled": False, "idle_minutes": 25, "cache_ttl_minutes": None},
}
CROSS_PROVIDER_NOTICE = (
    "Cross-provider compaction: input caches aren't shared between providers. "
    "This compaction call won't reuse the conversation provider's cached tokens. "
    "It can still reduce future token costs, but savings aren't guaranteed."
)
UNVERIFIED_NOTICE = "Prompt-cache reuse is not verified for this compaction model and prompt."
MAYBE_CACHED_NOTICE = "Prompt-cache reuse may be available; actual hits are confirmed from provider token usage."


def defaults() -> dict[str, Any]:
    return {
        "enabled": True,
        "threshold_pct": PERCENT_DEFAULT,
        "allow_without_cache": False,
        "providers": {
            key: {"enabled": preset["enabled"], "idle_minutes": preset["idle_minutes"]}
            for key, preset in PROVIDER_PRESETS.items()
        },
        "models": {},
    }


def _minute(value: Any, default: int) -> int:
    if isinstance(value, bool):
        return default
    try:
        n = int(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return min(MINUTES_MAX, max(MINUTES_MIN, n))


def normalize(raw: Any) -> dict[str, Any]:
    out = defaults()
    if not isinstance(raw, dict):
        return out
    if type(raw.get("enabled")) is bool:
        out["enabled"] = raw["enabled"]
    if type(raw.get("allow_without_cache")) is bool:
        out["allow_without_cache"] = raw["allow_without_cache"]
    if not isinstance(raw.get("threshold_pct"), bool):
        try:
            out["threshold_pct"] = min(99, max(1, int(raw.get("threshold_pct", PERCENT_DEFAULT))))
        except (TypeError, ValueError, OverflowError):
            pass
    for provider, value in (raw.get("providers") if isinstance(raw.get("providers"), dict) else {}).items():
        if provider not in PROVIDER_PRESETS or not isinstance(value, dict):
            continue
        old = out["providers"][provider]
        out["providers"][provider] = {
            "enabled": value["enabled"] if type(value.get("enabled")) is bool else old["enabled"],
            "idle_minutes": _minute(value.get("idle_minutes"), old["idle_minutes"]),
        }
    # Per-model keys must be bounded, not arbitrary URLs/credentials.
    models = raw.get("models")
    if isinstance(models, dict):
        for key, value in list(models.items())[:32]:
            if not isinstance(key, str) or not (1 <= len(key) <= 128) or not isinstance(value, dict):
                continue
            if not all(ch.isalnum() or ch in "-_./:" for ch in key):
                continue
            out["models"][key] = {
                "enabled": value.get("enabled") is True,
                "idle_minutes": _minute(value.get("idle_minutes"), 25),
            }
    return out


def cache_notice(chat: dict[str, str], compact: dict[str, str]) -> tuple[str, str]:
    """Effective *upstream* provider/model, not a gateway label."""
    a, b = chat.get("upstream_provider"), compact.get("upstream_provider")
    if not a or not b:
        return "unknown", UNVERIFIED_NOTICE
    if a != b:
        return "cross_provider", CROSS_PROVIDER_NOTICE
    if not chat.get("model") or chat.get("model") != compact.get("model"):
        return "different_model", UNVERIFIED_NOTICE
    # Prefix signatures must be independently supplied by actual routing/cache
    # telemetry; same provider/model is NOT proof of a cache hit.
    prefix = chat.get("prefix_signature")
    if not prefix or prefix != compact.get("prefix_signature"):
        return "unverified_prefix", UNVERIFIED_NOTICE
    if not chat.get("cache_scope") or chat.get("cache_scope") != compact.get("cache_scope"):
        return "unverified_scope", UNVERIFIED_NOTICE
    return "possible", MAYBE_CACHED_NOTICE


@dataclass(frozen=True)
class Decision:
    eligible: bool
    reason: str
    notice: str


def evaluate(
    *,
    settings: dict[str, Any],
    chat_route: dict[str, str],
    compact_route: dict[str, str],
    used_tokens: int,
    context_window: int | None,
    last_activity_at: datetime,
    last_cache_at: datetime | None,
    now: datetime,
    busy: bool = False,
    previously_attempted: bool = False,
) -> Decision:
    pref = normalize(settings)
    cache_type, notice = cache_notice(chat_route, compact_route)
    if not pref["enabled"]:
        return Decision(False, "disabled", notice)
    if busy:
        return Decision(False, "active_turn_or_approval", notice)
    if previously_attempted:
        return Decision(False, "already_attempted", notice)
    if not context_window or context_window <= 0 or used_tokens <= 0:
        return Decision(False, "unknown_usage", notice)
    if used_tokens * 100 <= context_window * pref["threshold_pct"]:
        return Decision(False, "below_threshold", notice)

    provider = chat_route.get("upstream_provider") or "other"
    if provider == "anthropic" and chat_route.get("cache_retention") == "1h":
        provider = "anthropic_1h"
    # The 25-minute minimum is documented for current OpenAI model families,
    # not a promise for arbitrary older GPT models via compatible gateways.
    if provider == "openai" and not str(chat_route.get("model") or "").startswith(("gpt-5.6", "gpt-6")):
        if not pref["allow_without_cache"]:
            return Decision(False, "openai_cache_lifetime_unknown", notice)
    if provider not in PROVIDER_PRESETS:
        provider = "other"
    model = chat_route.get("model")
    selected = pref["models"].get(model) if model else None
    selected = selected or pref["providers"][provider]
    if not selected["enabled"]:
        return Decision(False, "provider_disabled", notice)
    idle = (now - last_activity_at).total_seconds() / 60
    if idle < selected["idle_minutes"]:
        return Decision(False, "not_idle", notice)

    if not pref["allow_without_cache"]:
        if cache_type != "possible":
            return Decision(False, "cache_unverified", notice)
        if last_cache_at is None:
            return Decision(False, "cache_timestamp_unknown", notice)
        # Never invent TTL for an unknown provider/model. Only a recorded
        # explicit ttl may shorten the preset; no late timer submissions.
        preset_ttl = PROVIDER_PRESETS[provider]["cache_ttl_minutes"]
        if preset_ttl is None:
            return Decision(False, "cache_ttl_unknown", notice)
        age = (now - last_cache_at).total_seconds() / 60
        if age < 0 or age >= preset_ttl - 1:
            return Decision(False, "cache_expired_or_unsafe", notice)
    return Decision(True, "eligible" if cache_type == "possible" else "uncached_opt_in", notice)
