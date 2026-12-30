"""Time awareness: timestamping incoming turns and providing timezone context to agents.

Issue #2348:
- Stamp every incoming message with date/time/zone in user's timezone.
- Give agents user timezone and current UTC offset (e.g. 'User timezone: Australia/Sydney (UTC+11)').
- Dynamic UTC offset handles daylight saving time transitions automatically.
- Idempotent stamping: existing timestamps are never duplicated.
- Stored content in database remains clean; stamping applies when constructing model turns.
- Injected clock seam for deterministic testing across time boundaries.
"""

from __future__ import annotations

import contextvars
from contextlib import contextmanager
from datetime import datetime, timezone
import re
from typing import Any, Callable
import zoneinfo

DEFAULT_TIMEZONE = "UTC"
TIMEZONE_CONTEXT_PREFIX = "User timezone:"

# Clock seam for deterministic testing
_ClockSeam = Callable[[], datetime]
_injected_clock: contextvars.ContextVar[_ClockSeam | None] = contextvars.ContextVar(
    "time_awareness_injected_clock", default=None
)


def set_time_clock(clock: _ClockSeam | None) -> None:
    """Set the process-level or context clock provider."""
    _injected_clock.set(clock)


def reset_time_clock() -> None:
    """Reset clock provider back to real system time."""
    _injected_clock.set(None)


@contextmanager
def injected_clock(clock: _ClockSeam):
    """Context manager for scoping an injected clock seam."""
    token = _injected_clock.set(clock)
    try:
        yield
    finally:
        _injected_clock.reset(token)


def get_now(tz: zoneinfo.ZoneInfo | timezone | None = None) -> datetime:
    """Return the current datetime respecting any injected clock seam."""
    clock = _injected_clock.get()
    if clock is not None:
        try:
            val = clock()
            if isinstance(val, datetime):
                if val.tzinfo is None:
                    val = val.replace(tzinfo=timezone.utc)
                if tz is not None:
                    return val.astimezone(tz)
                return val
        except Exception:
            pass

    if tz is not None:
        return datetime.now(tz)
    return datetime.now(timezone.utc)


def is_valid_timezone(name: str) -> bool:
    """Check if name is a valid IANA timezone identifier."""
    if not isinstance(name, str) or not name.strip():
        return False
    try:
        zoneinfo.ZoneInfo(name.strip())
        return True
    except Exception:
        return False


def _fallback_system_timezone() -> str:
    """Inspect environment or host to detect system timezone, defaulting to UTC."""
    import os

    env_tz = os.environ.get("TZ", "").strip()
    if env_tz and is_valid_timezone(env_tz):
        return env_tz
    try:
        local_tz = datetime.now().astimezone().tzinfo
        if hasattr(local_tz, "key") and local_tz.key and is_valid_timezone(local_tz.key):
            return local_tz.key
    except Exception:
        pass
    return DEFAULT_TIMEZONE


def get_user_timezone(user: Any = None, principal: str | None = None) -> str:
    """Resolve the user's configured timezone name.

    Order of precedence:
    1. UserPreference.values['timezone'] (if non-empty string)
    2. UserPreference.values['operator_profile']['timezone'] (if non-empty string)
    3. Host/OS environment (TZ env var, or system zone)
    4. Default "UTC"
    """
    try:
        from swarm.models.preferences import UserPreference
        from swarm.core.user_preferences import (
            OPERATOR_PROFILE_KEY,
            primary_operator_principal,
        )
    except Exception:
        return _fallback_system_timezone()

    row = None
    try:
        username = ""
        if user is not None and getattr(user, "is_authenticated", False):
            getter = getattr(user, "get_username", None)
            username = str(getter() if callable(getter) else "").strip()
            if getattr(user, "pk", None) is not None:
                row = UserPreference.objects.filter(user=user).first()
            if row is None and username:
                row = UserPreference.objects.filter(principal=f"user:{username}").first()
        if row is None:
            key = (principal or "").strip() or (
                f"user:{username}" if username else primary_operator_principal()
            )
            row = UserPreference.objects.filter(principal=key).first()
    except Exception:
        return _fallback_system_timezone()

    if row is not None and isinstance(row.values, dict):
        tz_top = str(row.values.get("timezone") or "").strip()
        if tz_top and is_valid_timezone(tz_top):
            return tz_top
        prof = row.values.get(OPERATOR_PROFILE_KEY)
        if isinstance(prof, dict):
            tz_prof = str(prof.get("timezone") or "").strip()
            if tz_prof and is_valid_timezone(tz_prof):
                return tz_prof

    return _fallback_system_timezone()


def set_user_timezone(
    tz_name: str,
    user: Any = None,
    principal: str | None = None,
) -> bool:
    """Persist the user's preferred timezone in UserPreference."""
    if not is_valid_timezone(tz_name):
        return False
    cleaned = tz_name.strip()

    try:
        from swarm.models.preferences import UserPreference
        from swarm.core.user_preferences import (
            OPERATOR_PROFILE_KEY,
            primary_operator_principal,
        )
    except Exception:
        return False

    username = ""
    if user is not None and getattr(user, "is_authenticated", False):
        getter = getattr(user, "get_username", None)
        username = str(getter() if callable(getter) else "").strip()

    key = (principal or "").strip() or (
        f"user:{username}" if username else primary_operator_principal()
    )

    row = None
    if user is not None and getattr(user, "pk", None) is not None:
        row = UserPreference.objects.filter(user=user).first()
    if row is None:
        row = UserPreference.objects.filter(principal=key).first()

    if row is None:
        row = UserPreference(
            user=user if (user is not None and getattr(user, "pk", None) is not None) else None,
            principal=key,
            values={"timezone": cleaned, OPERATOR_PROFILE_KEY: {"name": "", "timezone": cleaned, "about": ""}},
        )
        row.save()
        return True

    values = dict(row.values or {})
    values["timezone"] = cleaned
    prof = dict(values.get(OPERATOR_PROFILE_KEY) or {})
    prof["timezone"] = cleaned
    values[OPERATOR_PROFILE_KEY] = prof
    row.values = values
    row.save(update_fields=["values", "updated_at"])
    return True


def _resolve_tz(tz_val: Any = None) -> tuple[zoneinfo.ZoneInfo, str]:
    if isinstance(tz_val, zoneinfo.ZoneInfo):
        key = getattr(tz_val, "key", None) or str(tz_val)
        return tz_val, key
    if isinstance(tz_val, str) and tz_val.strip():
        cleaned = tz_val.strip()
        try:
            return zoneinfo.ZoneInfo(cleaned), cleaned
        except Exception:
            pass
    fallback = get_user_timezone()
    try:
        return zoneinfo.ZoneInfo(fallback), fallback
    except Exception:
        return zoneinfo.ZoneInfo("UTC"), "UTC"


def get_current_utc_offset(
    tz_or_dt: str | zoneinfo.ZoneInfo | datetime | None = None,
    dt: datetime | None = None,
    now: datetime | None = None,
) -> str:
    """Format the current UTC offset for tz_name, e.g. 'UTC+11', 'UTC+10', 'UTC-5'."""
    ref_dt = dt or now
    if isinstance(tz_or_dt, datetime):
        ref_dt = tz_or_dt
        tz = tz_or_dt.tzinfo
        if tz is None:
            tz = timezone.utc
            ref_dt = ref_dt.replace(tzinfo=tz)
        local_dt = ref_dt
    else:
        tz, _ = _resolve_tz(tz_or_dt)
        target_dt = ref_dt if ref_dt is not None else get_now(tz)
        if target_dt.tzinfo is None:
            target_dt = target_dt.replace(tzinfo=timezone.utc)
        local_dt = target_dt.astimezone(tz)

    offset = local_dt.utcoffset()
    if offset is None:
        return "UTC+0"
    total_seconds = int(offset.total_seconds())
    sign = "+" if total_seconds >= 0 else "-"
    abs_seconds = abs(total_seconds)
    hours = abs_seconds // 3600
    minutes = (abs_seconds % 3600) // 60
    if minutes:
        return f"UTC{sign}{hours}:{minutes:02d}"
    return f"UTC{sign}{hours}"


def get_timezone_label(
    tz_or_dt: str | zoneinfo.ZoneInfo | datetime | None = None,
    dt: datetime | None = None,
    now: datetime | None = None,
) -> str:
    """Return short timezone abbreviation (e.g. 'AEDT', 'AEST') or UTC offset."""
    ref_dt = dt or now
    if isinstance(tz_or_dt, datetime):
        ref_dt = tz_or_dt
        abbr = ref_dt.strftime("%Z")
        if abbr and not abbr.startswith(("+", "-")) and len(abbr) <= 6:
            return abbr
        return get_current_utc_offset(tz_or_dt)

    tz, tz_name = _resolve_tz(tz_or_dt)
    target_dt = ref_dt if ref_dt is not None else get_now(tz)
    if target_dt.tzinfo is None:
        target_dt = target_dt.replace(tzinfo=timezone.utc)
    local_dt = target_dt.astimezone(tz)
    abbr = local_dt.strftime("%Z")
    if abbr and not abbr.startswith(("+", "-")) and len(abbr) <= 6:
        return abbr
    return get_current_utc_offset(tz, dt=local_dt)


def format_message_timestamp(
    dt: datetime | None = None,
    tz_name: str | zoneinfo.ZoneInfo | None = None,
    *,
    tz: str | zoneinfo.ZoneInfo | None = None,
) -> str:
    """Format timestamp in the user's timezone: e.g. 'Saturday, Oct 10, 2026, 7:05 AM (AEDT)'."""
    chosen_tz = tz or tz_name
    if chosen_tz is None and dt is not None and dt.tzinfo is not None:
        chosen_tz = getattr(dt.tzinfo, "key", None) or dt.tzinfo
    zone_obj, zone_str = _resolve_tz(chosen_tz)

    ref_dt = dt if dt is not None else get_now(zone_obj)
    if ref_dt.tzinfo is None:
        ref_dt = ref_dt.replace(tzinfo=timezone.utc)
    local_dt = ref_dt.astimezone(zone_obj)

    weekday = local_dt.strftime("%A")
    month = local_dt.strftime("%b")
    day = str(local_dt.day)
    year = str(local_dt.year)
    hour = str((local_dt.hour % 12) or 12)
    minute = f"{local_dt.minute:02d}"
    ampm = local_dt.strftime("%p")
    tz_abbr = get_timezone_label(zone_obj, dt=local_dt)

    return f"{weekday}, {month} {day}, {year}, {hour}:{minute} {ampm} ({tz_abbr})"


_STAMP_REGEX = re.compile(
    r"^\[(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+"
    r"[A-Z][a-z]{2}\s+\d{1,2},\s+\d{4},\s+\d{1,2}:\d{2}\s+(?:AM|PM)\s+\([^)]+\)\]\s*"
)


def is_already_stamped(text: str) -> bool:
    if not isinstance(text, str):
        return False
    return bool(_STAMP_REGEX.match(text.strip()))


def strip_message_timestamp(content: str) -> str:
    """Remove one leading timestamp tag and the single space the stamper inserts.

    Text that does not start with a tag is returned unchanged, including its
    own leading whitespace. A tag later in the text is left in place. The
    stamper writes exactly one separator space; any further spaces belong to
    the original message.
    """
    if not isinstance(content, str):
        return content
    match = _STAMP_REGEX.match(content)
    if match is None:
        return content
    closing = content.find("]", 0, match.end())
    if closing < 0:
        return content
    rest = content[closing + 1 :]
    if rest.startswith(" "):
        return rest[1:]
    return rest


def stamp_message_content(
    content: str,
    dt: datetime | None = None,
    tz_name: str | zoneinfo.ZoneInfo | None = None,
    *,
    tz: str | zoneinfo.ZoneInfo | None = None,
) -> str:
    """Prefix message content with the formatted timestamp tag."""
    if not isinstance(content, str) or not content.strip() or is_already_stamped(content):
        return content
    stamp = format_message_timestamp(dt, tz_name=tz_name, tz=tz)
    return f"[{stamp}] {content}"


def format_timezone_context(
    tz_name: str | zoneinfo.ZoneInfo | None = None,
    now: datetime | None = None,
    dt: datetime | None = None,
    *,
    tz: str | zoneinfo.ZoneInfo | None = None,
) -> str:
    """Format the timezone context header: e.g. 'User timezone: Australia/Sydney (UTC+11)'."""
    zone_obj, zone_str = _resolve_tz(tz or tz_name)
    ref_dt = dt or now
    offset = get_current_utc_offset(zone_obj, dt=ref_dt)
    return f"{TIMEZONE_CONTEXT_PREFIX} {zone_str} ({offset})"


def is_time_awareness_enabled(agent_id: str | None = None) -> bool:
    """True if time awareness is enabled for this agent (default True)."""
    if not agent_id:
        return True
    try:
        from swarm.core.agent_settings import get_settings
        settings = get_settings(agent_id)
        return bool(settings.get("time_awareness", True))
    except Exception:
        return True


def apply_time_awareness(
    messages: list[dict[str, Any]] | None,
    *,
    agent_id: str | None = None,
    user: Any = None,
    principal: str | None = None,
    now: datetime | None = None,
    dt: datetime | None = None,
    tz_name: str | zoneinfo.ZoneInfo | None = None,
    tz: str | zoneinfo.ZoneInfo | None = None,
    user_timezone: str | zoneinfo.ZoneInfo | None = None,
) -> list[dict[str, Any]]:
    """Transform messages for model context by injecting timezone and timestamps."""
    if not messages:
        return []

    if not is_time_awareness_enabled(agent_id):
        return [dict(m) for m in messages if isinstance(m, dict)]

    chosen_tz = tz or tz_name or user_timezone
    if not chosen_tz:
        chosen_tz = get_user_timezone(user=user, principal=principal)
    zone_obj, zone_str = _resolve_tz(chosen_tz)

    current_now = dt or now if (dt is not None or now is not None) else get_now(zone_obj)
    tz_context = format_timezone_context(zone_obj, dt=current_now)

    out: list[dict[str, Any]] = []
    has_tz_context = False

    for item in messages:
        if not isinstance(item, dict):
            continue
        row = dict(item)
        role = str(row.get("role") or "").strip().lower()
        content = row.get("content")

        if role in ("system", "developer"):
            text = content if isinstance(content, str) else ""
            if text.startswith(TIMEZONE_CONTEXT_PREFIX) or f"\n{TIMEZONE_CONTEXT_PREFIX}" in text:
                new_text = re.sub(
                    rf"{re.escape(TIMEZONE_CONTEXT_PREFIX)}[^\n]+",
                    tz_context,
                    text,
                )
                row["content"] = new_text
                has_tz_context = True
            out.append(row)
            continue

        if role == "user":
            raw_ts = row.get("ts") or row.get("timestamp") or row.get("created_at")
            if raw_ts:
                try:
                    if isinstance(raw_ts, str):
                        msg_dt = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
                    elif isinstance(raw_ts, datetime):
                        msg_dt = raw_ts
                    else:
                        msg_dt = current_now
                except Exception:
                    msg_dt = current_now
            else:
                msg_dt = current_now

            if isinstance(content, str):
                row["content"] = stamp_message_content(content, dt=msg_dt, tz_name=zone_str)
            elif isinstance(content, list):
                new_blocks = []
                stamped_first_text = False
                for block in content:
                    if (
                        isinstance(block, dict)
                        and block.get("type") == "text"
                        and isinstance(block.get("text"), str)
                        and not stamped_first_text
                    ):
                        b = dict(block)
                        b["text"] = stamp_message_content(b["text"], dt=msg_dt, tz_name=zone_str)
                        new_blocks.append(b)
                        stamped_first_text = True
                    else:
                        new_blocks.append(block)
                row["content"] = new_blocks

        out.append(row)

    if not has_tz_context:
        out.insert(0, {"role": "system", "content": tz_context})

    return out


def apply_time_awareness_to_agent(
    agent: Any,
    messages: list[dict[str, Any]] | None = None,
    *,
    agent_id: str | None = None,
    user: Any = None,
    principal: str | None = None,
    now: datetime | None = None,
    dt: datetime | None = None,
    tz_name: str | zoneinfo.ZoneInfo | None = None,
    tz: str | zoneinfo.ZoneInfo | None = None,
    user_timezone: str | zoneinfo.ZoneInfo | None = None,
) -> list[dict[str, Any]] | None:
    """Ensure agent instructions and messages contain the current timezone context."""
    if agent is None:
        return None

    resolved_id: str | None = agent_id
    if isinstance(agent, str):
        resolved_id = agent
        if messages is not None:
            return apply_time_awareness(
                messages,
                agent_id=resolved_id,
                user=user,
                principal=principal,
                now=now,
                dt=dt,
                tz_name=tz_name,
                tz=tz,
                user_timezone=user_timezone,
            )
        return None

    if resolved_id is None:
        resolved_id = getattr(agent, "name", None) or getattr(agent, "agent_id", None)
    if not is_time_awareness_enabled(str(resolved_id or "")):
        if messages is not None:
            return [dict(m) for m in messages if isinstance(m, dict)]
        return None

    chosen_tz = tz or tz_name or user_timezone
    if not chosen_tz:
        chosen_tz = get_user_timezone(user=user, principal=principal)
    zone_obj, zone_str = _resolve_tz(chosen_tz)
    current_now = dt or now if (dt is not None or now is not None) else get_now(zone_obj)
    tz_line = format_timezone_context(zone_obj, dt=current_now)

    current = getattr(agent, "instructions", None)
    if not callable(current):
        # Bare stubs (`object()`), slotted objects, and frozen dataclasses
        # cannot store the line. Those refusals are AttributeError, and
        # FrozenInstanceError is one of them. A setter that rejects the
        # value raises TypeError; that is a real failure and stays visible.
        # Message stamping below still runs when the write is skipped.
        try:
            if current is None:
                agent.instructions = tz_line
            elif isinstance(current, str):
                if TIMEZONE_CONTEXT_PREFIX in current:
                    agent.instructions = re.sub(
                        rf"{re.escape(TIMEZONE_CONTEXT_PREFIX)}[^\n]+",
                        tz_line,
                        current,
                    )
                else:
                    agent.instructions = f"{tz_line}\n\n{current}" if current.strip() else tz_line
        except AttributeError:
            pass

    if messages is not None:
        return apply_time_awareness(
            messages,
            agent_id=str(resolved_id or ""),
            user=user,
            principal=principal,
            now=now,
            dt=dt,
            tz_name=tz_name,
            tz=tz,
            user_timezone=user_timezone,
        )
    return None
