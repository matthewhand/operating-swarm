"""Shared schedule trigger kinds for Routines and Test schedules.

Stdlib-only. Time-based kinds (`interval`, `cron`, `one_shot`) plus the
mailbox-message event kind. GitHub kinds live in ``swarm.core.routines``.

Schedules run in the Django process (see ``schedule_engine``). No distributed
claims. No secrets in stored trigger fields.
"""

from __future__ import annotations

import re
from bisect import bisect_right
from calendar import monthrange
from datetime import datetime, time, timedelta, timezone, tzinfo
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

TRIGGER_INTERVAL = "interval"
TRIGGER_CRON = "cron"
TRIGGER_ONE_SHOT = "one_shot"
TRIGGER_MAILBOX_MESSAGE = "mailbox_message"

TIME_TRIGGER_KINDS = frozenset({TRIGGER_INTERVAL, TRIGGER_CRON, TRIGGER_ONE_SHOT})
ROUTINE_TRIGGER_KINDS = TIME_TRIGGER_KINDS | {TRIGGER_MAILBOX_MESSAGE}
TEST_SCHEDULE_TRIGGER_KINDS = TIME_TRIGGER_KINDS

MIN_INTERVAL_SECONDS = 1
MAX_INTERVAL_SECONDS = 30 * 24 * 60 * 60  # 30 days
# The width of the window :func:`next_cron` searches, in minutes (366 days).
# It was once also the iteration count of a minute-at-a-time scan; it is now the
# horizon only, and :func:`next_cron` reaches the end of it in a number of
# candidate checks rather than in this many loop turns.
MAX_CRON_SCAN_MINUTES = 366 * 24 * 60

# Cron field grammars. ``L`` is a day-of-month-only token, so it appears in the
# day-of-month grammar and nowhere else.
_CRON_FIELD_RE = r"[\d*/,?-]+"
_CRON_FIELD_RE_FULL = re.compile(_CRON_FIELD_RE)
_CRON_DOM_FIELD_RE = r"[\d*/,?L-]+"
LAST_DOM_TOKEN = "L"

_SECRET_RE = re.compile(
    r"(ghp_|github_pat_|sk-|xai-|Bearer\s+[A-Za-z0-9._\-]{12,})",
    re.IGNORECASE,
)
_INTERVAL_RE = re.compile(r"^(?P<n>\d+)\s*(?P<u>s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)?$", re.I)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _days_in_month(year: int, month: int) -> int:
    """How many days *month* of *year* has — what ``L`` resolves to."""
    return monthrange(year, month)[1]


def _civil_minute_exists(dt: datetime) -> bool:
    """Whether *dt*'s wall-clock minute occurs in its zone.

    A spring-forward gap round-trips through UTC to a different hour: Sydney
    ``2026-10-04 02:30`` is not a civil minute, and treating the label as real
    stores an instant that falls at 03:30. Fixed offsets, including UTC, have
    no gaps. Skipping that check keeps the UTC scan oracle on the same path.
    """
    tz = dt.tzinfo
    if tz is None or isinstance(tz, timezone):
        return True
    back = dt.astimezone(timezone.utc).astimezone(tz)
    return (back.year, back.month, back.day, back.hour, back.minute) == (
        dt.year,
        dt.month,
        dt.day,
        dt.hour,
        dt.minute,
    )


def parse_dt(value: Any) -> datetime | None:
    text = str(value or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def to_iso(value: datetime | None) -> str:
    if value is None:
        return ""
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def normalize_schedule_timezone(value: Any) -> str:
    """Validate an IANA timezone name. Empty is allowed (legacy UTC). Invalid raises."""
    text = reject_secrets(str(value or "").strip(), "timezone")
    if not text:
        return ""
    try:
        ZoneInfo(text)
    except (ZoneInfoNotFoundError, KeyError, ValueError) as exc:
        raise ValueError(f"Invalid timezone {text!r}.") from exc
    return text


def schedule_zoneinfo(value: Any = None) -> tzinfo:
    """ZoneInfo for a stored schedule timezone; missing or blank is UTC."""
    if isinstance(value, tzinfo):
        return value
    name = ""
    if value not in (None, ""):
        name = normalize_schedule_timezone(value)
    if not name:
        return timezone.utc
    return ZoneInfo(name)


def default_schedule_timezone() -> str:
    """User preference, then server TIME_ZONE, then UTC.

    Host/OS detection is deliberately not a source: a missing setting must
    stay UTC so existing routines do not jump when the process TZ changes.
    """
    try:
        from swarm.core.time_awareness import is_valid_timezone
        from swarm.core.user_preferences import OPERATOR_PROFILE_KEY, primary_operator_principal
        from swarm.models.preferences import UserPreference

        row = UserPreference.objects.filter(principal=primary_operator_principal()).first()
        if row is not None and isinstance(row.values, dict):
            top = str(row.values.get("timezone") or "").strip()
            if top and is_valid_timezone(top):
                return top
            profile = row.values.get(OPERATOR_PROFILE_KEY)
            if isinstance(profile, dict):
                prof = str(profile.get("timezone") or "").strip()
                if prof and is_valid_timezone(prof):
                    return prof
    except Exception:
        pass
    try:
        from django.conf import settings

        server = str(getattr(settings, "TIME_ZONE", "") or "").strip()
        ZoneInfo(server)
        return server
    except Exception:
        pass
    return "UTC"


def reject_secrets(text: str, field: str) -> str:
    """Raise if *text* looks like a token. Empty string is fine."""
    value = str(text or "")
    if _SECRET_RE.search(value):
        raise ValueError(f"{field} must not contain secrets.")
    return value


def parse_interval_seconds(raw: Any) -> int:
    """Accept ``seconds`` int or ``every`` like ``30s`` / ``5m`` / ``1h``."""
    if isinstance(raw, dict):
        if raw.get("seconds") is not None:
            raw = raw.get("seconds")
        else:
            raw = raw.get("every") or raw.get("interval") or raw.get("every_seconds")
    if isinstance(raw, bool):
        raise ValueError("interval seconds must be a positive integer.")
    if isinstance(raw, (int, float)):
        seconds = int(raw)
    else:
        text = str(raw or "").strip().lower()
        match = _INTERVAL_RE.match(text)
        if not match:
            raise ValueError("interval must be seconds or a duration like 30s, 5m, 1h.")
        seconds = int(match.group("n"))
        unit = (match.group("u") or "s").lower()
        if unit.startswith("m"):
            seconds *= 60
        elif unit.startswith("h"):
            seconds *= 3600
        elif unit.startswith("d"):
            seconds *= 86400
    if seconds < MIN_INTERVAL_SECONDS or seconds > MAX_INTERVAL_SECONDS:
        raise ValueError(
            f"interval seconds must be between {MIN_INTERVAL_SECONDS} and {MAX_INTERVAL_SECONDS}."
        )
    return seconds


def normalize_cron_expression(value: Any) -> str:
    text = reject_secrets(str(value or "").strip(), "cron expression")
    parts = text.split()
    if len(parts) != 5:
        raise ValueError("cron expression must have 5 fields (min hour day month weekday).")
    for index, part in enumerate(parts):
        # ``L`` (last day of the month) is a day-of-month token and nothing
        # else, so only that field's grammar admits it.
        pattern = _CRON_DOM_FIELD_RE if index == 2 else _CRON_FIELD_RE
        if not re.fullmatch(pattern, part):
            raise ValueError("cron expression contains an invalid field.")
    if "L" in parts[2]:
        # Reject here rather than at match time, so a bad day-of-month is a 400
        # on the way in and not a ValueError from a scheduler thread later.
        _dom_chunks(parts[2])
    return " ".join(parts)


def _cron_field_values(expr: str, minimum: int, maximum: int) -> set[int]:
    """Every value in one cron field, honouring ``*``, ranges and ``/N`` steps."""
    out: set[int] = set()
    for chunk in expr.split(","):
        chunk = chunk.strip()
        if not chunk:
            continue
        step = 1
        if "/" in chunk:
            chunk, step_text = chunk.split("/", 1)
            step = int(step_text)
            if step < 1:
                raise ValueError("cron step must be >= 1.")
        if chunk in {"*", "?"}:
            start, end = minimum, maximum
        elif "-" in chunk:
            start_text, end_text = chunk.split("-", 1)
            start, end = int(start_text), int(end_text)
        else:
            start = end = int(chunk)
        if start > end:
            start, end = end, start
        for value in range(start, end + 1, step):
            if minimum <= value <= maximum:
                out.add(value)
    if not out:
        raise ValueError("cron field matched no values.")
    return out


def _dom_chunks(expr: str) -> list[str]:
    """The comma-separated day-of-month tokens of *expr*, validated.

    Each token is either the single ``L`` or a plain value/range/step chunk. The
    Quartz-ish ``L-3`` ("three days before the last") and ``LW`` ("last
    weekday") spellings are rejected rather than approximated: this scheduler
    does not implement them, and quietly reading one as something else would
    fire on the wrong day.
    """
    chunks = [chunk.strip() for chunk in expr.split(",")]
    for chunk in chunks:
        if not chunk:
            raise ValueError("cron expression contains an invalid field.")
        if chunk == LAST_DOM_TOKEN:
            continue
        if "L" in chunk or not _CRON_FIELD_RE_FULL.fullmatch(chunk):
            raise ValueError(
                "cron day-of-month supports plain values, ranges, steps, and L."
            )
    return chunks


def _cron_dom_values(expr: str) -> tuple[set[int], bool]:
    """Day-of-month numbers in *expr*, and whether it also wants the month's last day.

    Split out of :func:`_cron_matcher` so the two halves of a ``1,15,L`` list
    are decided once instead of per scanned minute.
    """
    chunks = _dom_chunks(expr)
    wants_last = LAST_DOM_TOKEN in chunks
    numeric = ",".join(chunk for chunk in chunks if chunk != LAST_DOM_TOKEN)
    if not numeric:
        if wants_last:
            return set(), True
        raise ValueError("cron field matched no values.")
    return _cron_field_values(numeric, 1, 31), wants_last


class _CronMatcher:
    """A compiled cron expression: a ``when -> bool`` predicate, plus a cursor
    that only ever lands on minutes that could match.

    :func:`cron_matches` re-parses on every call, which is free for a one-shot
    check and ruinous for :func:`next_cron`: an expression that can never match
    (say ``0 9 31 2 *`` — February has no 31st) otherwise walks the whole
    ``MAX_CRON_SCAN_MINUTES`` horizon one minute at a time. Parsing once here
    removes the re-parse, and :meth:`next_candidate` removes the walk: it steps
    to the next minute whose *minute* and *hour* are both in the compiled sets,
    which is the coarsest skip that cannot change the answer, because
    ``matches`` rejects any other minute on its first two comparisons.

    ``_tz`` is writable after compile so :func:`next_cron` can stay a one-arg
    ``_cron_matcher(expression)`` call — the existing scan-cost tests wrap that
    seam with a one-argument function.
    """

    __slots__ = (
        "_minutes",
        "_hours",
        "_months",
        "_dom_values",
        "_wants_last_day",
        "_dow_values",
        "_dom_star",
        "_dow_star",
        "_tz",
    )

    def __init__(
        self,
        minutes: tuple[int, ...],
        hours: tuple[int, ...],
        months: set[int],
        dom_values: set[int],
        wants_last_day: bool,
        dow_values: set[int],
        dom_star: bool,
        dow_star: bool,
        tz: tzinfo = timezone.utc,
    ) -> None:
        self._minutes = minutes
        self._hours = hours
        self._months = months
        self._dom_values = dom_values
        self._wants_last_day = wants_last_day
        self._dow_values = dow_values
        self._dom_star = dom_star
        self._dow_star = dow_star
        self._tz = tz

    def matches(self, when: datetime) -> bool:
        dt = when.astimezone(self._tz)
        if not _civil_minute_exists(dt):
            return False
        if dt.minute not in self._minutes:
            return False
        if dt.hour not in self._hours:
            return False
        if dt.month not in self._months:
            return False
        if self._wants_last_day and dt.day == _days_in_month(dt.year, dt.month):
            day_ok = True
        else:
            day_ok = dt.day in self._dom_values
        dow_ok = ((dt.weekday() + 1) % 7) in self._dow_values
        if self._dom_star and self._dow_star:
            return True
        if self._dom_star:
            return dow_ok
        if self._dow_star:
            return day_ok
        return day_ok or dow_ok

    def __call__(self, when: datetime) -> bool:
        return self.matches(when)

    def next_candidate(self, cursor: datetime) -> datetime:
        """The first minute strictly after *cursor* whose minute and hour are
        both in the compiled sets.

        Always strictly greater than *cursor*, so a caller that also stops at a
        horizon terminates. Both sets are non-empty: :func:`_cron_field_values`
        raises rather than compiling an expression that can never match.

        The wrap to the next civil day uses the calendar date in ``_tz`` rather
        than ``timedelta(days=1)``, so a DST spring-forward does not skip the
        first matching hour of that day.
        """
        cursor = cursor.astimezone(self._tz)
        minutes = self._minutes
        hours = self._hours
        # A later minute only helps while this hour is itself admissible; the
        # first cut of this method skipped the hour check and returned, say,
        # 00:07 for ``*/7 3,15 * * *``, which ``matches`` then rejected one
        # comparison later.
        if cursor.hour in hours:
            later_minutes = bisect_right(minutes, cursor.minute)
            if later_minutes < len(minutes):
                return cursor.replace(minute=minutes[later_minutes], second=0, microsecond=0)
        later_hours = bisect_right(hours, cursor.hour)
        if later_hours < len(hours):
            return cursor.replace(
                hour=hours[later_hours], minute=minutes[0], second=0, microsecond=0
            )
        next_day = cursor.date() + timedelta(days=1)
        return datetime.combine(next_day, time(hours[0], minutes[0]), tzinfo=self._tz)


def _cron_matcher(expression: str) -> _CronMatcher:
    """Compile *expression* once into a reusable matcher."""
    minute, hour, dom, month, dow = normalize_cron_expression(expression).split()
    minutes = _cron_field_values(minute, 0, 59)
    hours = _cron_field_values(hour, 0, 23)
    months = _cron_field_values(month, 1, 12)
    dom_values, wants_last_day = _cron_dom_values(dom)
    dow_values = _cron_field_values(dow, 0, 7)
    if 7 in dow_values:
        dow_values.add(0)
    return _CronMatcher(
        tuple(sorted(minutes)),
        tuple(sorted(hours)),
        months,
        dom_values,
        wants_last_day,
        dow_values,
        dom == "*",
        dow == "*",
        timezone.utc,
    )


def cron_matches(expression: str, when: datetime, tz: Any = None) -> bool:
    matcher = _cron_matcher(expression)
    if tz:
        matcher._tz = schedule_zoneinfo(tz)
    return matcher(when)


def next_cron(expression: str, after: datetime, tz: Any = None) -> datetime | None:
    """The first minute at or after *after* that *expression* matches.

    Bounded by ``MAX_CRON_SCAN_MINUTES``: an expression that cannot occur within
    that window returns ``None`` instead of scanning forever.

    *tz* is an IANA name or tzinfo. Missing or blank keeps UTC, the behaviour
    of every routine written before schedules carried a timezone.
    """
    zone = schedule_zoneinfo(tz)
    matcher = _cron_matcher(expression)
    matcher._tz = zone
    start = after.astimezone(zone).replace(second=0, microsecond=0)
    horizon = start + timedelta(minutes=MAX_CRON_SCAN_MINUTES)
    # ``next_candidate`` enumerates exactly the minutes in ``(start, horizon]``
    # whose minute and hour the expression admits, in increasing order, so the
    # first one that satisfies the remaining fields is the first minute that
    # matches -- the same answer the minute-at-a-time scan gave, for a number of
    # checks proportional to the expression's candidates rather than to the
    # horizon.
    cursor = matcher.next_candidate(start)
    while cursor <= horizon:
        if matcher.matches(cursor):
            return cursor
        cursor = matcher.next_candidate(cursor)
    return None


def public_time_trigger(raw: dict[str, Any] | None, *, allowed: frozenset[str]) -> dict[str, Any]:
    incoming = raw if isinstance(raw, dict) else {}
    kind = str(incoming.get("kind") or "").strip()
    if kind not in allowed:
        raise ValueError(f"Unsupported trigger kind {kind!r}.")
    if kind == TRIGGER_INTERVAL:
        seconds = parse_interval_seconds(
            incoming.get("seconds", incoming.get("every", incoming.get("interval")))
        )
        return {"kind": TRIGGER_INTERVAL, "seconds": seconds}
    if kind == TRIGGER_CRON:
        expression = incoming.get("expression") or incoming.get("cron") or incoming.get("schedule")
        trigger: dict[str, Any] = {
            "kind": TRIGGER_CRON,
            "expression": normalize_cron_expression(expression),
        }
        timezone_name = normalize_schedule_timezone(incoming.get("timezone"))
        if timezone_name:
            trigger["timezone"] = timezone_name
        return trigger
    if kind == TRIGGER_ONE_SHOT:
        run_at = parse_dt(incoming.get("run_at") or incoming.get("at") or incoming.get("when"))
        if run_at is None:
            raise ValueError("one_shot trigger requires run_at (ISO-8601).")
        return {"kind": TRIGGER_ONE_SHOT, "run_at": to_iso(run_at)}
    sender = reject_secrets(str(incoming.get("sender") or "").strip(), "sender")
    pattern = reject_secrets(str(incoming.get("pattern") or incoming.get("subject") or "").strip(), "pattern")
    return {
        "kind": TRIGGER_MAILBOX_MESSAGE,
        "sender": sender,
        "pattern": pattern,
    }


def compute_next_run(
    trigger: dict[str, Any] | None,
    *,
    now: datetime | None = None,
    last_run: datetime | None = None,
) -> datetime | None:
    data = trigger if isinstance(trigger, dict) else {}
    kind = str(data.get("kind") or "")
    moment = now or utcnow()
    if kind == TRIGGER_INTERVAL:
        seconds = int(data.get("seconds") or 0)
        if seconds < 1:
            return None
        base = last_run or moment
        nxt = base + timedelta(seconds=seconds)
        if nxt <= moment:
            nxt = moment + timedelta(seconds=seconds)
        return nxt
    if kind == TRIGGER_CRON:
        return next_cron(str(data.get("expression") or ""), moment, tz=data.get("timezone"))
    if kind == TRIGGER_ONE_SHOT:
        run_at = parse_dt(data.get("run_at"))
        if run_at is None:
            return None
        if last_run is not None:
            return None
        return run_at
    return None


def is_due(
    trigger: dict[str, Any] | None,
    *,
    now: datetime | None = None,
    last_run: datetime | None = None,
    next_run: Any = None,
) -> bool:
    data = trigger if isinstance(trigger, dict) else {}
    kind = str(data.get("kind") or "")
    if kind not in TIME_TRIGGER_KINDS:
        return False
    moment = now or utcnow()
    nxt = parse_dt(next_run) if next_run else compute_next_run(data, now=moment, last_run=last_run)
    if nxt is None:
        return False
    if last_run is not None and last_run >= nxt:
        return False
    if kind == TRIGGER_CRON:
        # The expression is still parsed here even though the current minute no
        # longer has to match it: an unparseable stored expression is a
        # configuration error and must not read as a quiet "not due" forever.
        normalize_cron_expression(str(data.get("expression") or ""))
        if last_run is not None:
            last_minute = last_run.replace(second=0, microsecond=0)
            this_minute = moment.replace(second=0, microsecond=0)
            if last_minute == this_minute:
                return False
        # Catch-up. ``next_run`` is the *scheduled* instant, so a tick that
        # arrives late — a busy host, a restart, a long check that ran past the
        # minute — fires that occurrence instead of dropping it and leaving
        # ``next_run`` stranded in the past.
        #
        # It is one catch-up run, not a burst of every missed minute, and the
        # two guards are what make that true rather than a hope: a run already
        # recorded at or after ``next_run`` returns above, a second tick inside
        # the same minute returns above, and the caller recomputes ``next_run``
        # from the run it just recorded (``_reschedule_after_run`` /
        # ``append_history``), which moves it past the catch-up.
        return moment >= nxt
    if kind == TRIGGER_ONE_SHOT:
        if last_run is not None:
            return False
        return moment >= nxt
    return moment >= nxt


def time_trigger_summary(trigger: dict[str, Any] | None) -> str:
    data = trigger if isinstance(trigger, dict) else {}
    kind = str(data.get("kind") or "")
    if kind == TRIGGER_INTERVAL:
        seconds = int(data.get("seconds") or 0)
        if seconds % 86400 == 0:
            days = seconds // 86400
            return f"Every {days} day{'s' if days != 1 else ''}…"
        if seconds % 3600 == 0:
            hours = seconds // 3600
            return f"Every {hours} hour{'s' if hours != 1 else ''}…"
        if seconds % 60 == 0:
            mins = seconds // 60
            return f"Every {mins} min…"
        return f"Every {seconds}s…"
    if kind == TRIGGER_CRON:
        return f"Cron {data.get('expression') or ''}…"
    if kind == TRIGGER_ONE_SHOT:
        run_at = parse_dt(data.get("run_at"))
        stamp = run_at.strftime("%Y-%m-%d %H:%M UTC") if run_at else "a set time"
        return f"Once at {stamp}…"
    if kind == TRIGGER_MAILBOX_MESSAGE:
        sender = str(data.get("sender") or "").strip() or "anyone"
        pattern = str(data.get("pattern") or "").strip()
        if pattern:
            return f"When mailbox from {sender} matches {pattern}…"
        return f"When a mailbox message arrives from {sender}…"
    return "When scheduled…"


def public_history_extras(raw: dict[str, Any] | None = None) -> dict[str, Any]:
    """Optional duration / cost / artifact / error fields on a history row."""
    incoming = raw if isinstance(raw, dict) else {}
    extras: dict[str, Any] = {}
    duration = incoming.get("duration_ms")
    if duration is not None and str(duration).strip() != "":
        try:
            extras["duration_ms"] = max(0, int(duration))
        except (TypeError, ValueError):
            pass
    cost = incoming.get("token_cost")
    if cost is not None and str(cost).strip() != "":
        try:
            extras["token_cost"] = max(0, int(cost))
        except (TypeError, ValueError):
            pass
    artifact = incoming.get("artifact")
    if isinstance(artifact, dict):
        kind = reject_secrets(str(artifact.get("kind") or "").strip(), "artifact.kind")
        url = reject_secrets(str(artifact.get("url") or "").strip(), "artifact.url")
        label = reject_secrets(str(artifact.get("label") or "").strip(), "artifact.label")
        cleaned = {key: value for key, value in (("kind", kind), ("url", url), ("label", label)) if value}
        if cleaned:
            extras["artifact"] = cleaned
    error = reject_secrets(str(incoming.get("error") or "").strip(), "error")
    if error:
        extras["error"] = error
    return extras


_FILL_IN_SENDER_RE = re.compile(r"^\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\}$")


def mailbox_event_matches(trigger: dict[str, Any], event: dict[str, Any]) -> bool:
    if str(trigger.get("kind") or "") != TRIGGER_MAILBOX_MESSAGE:
        return False
    wanted_sender = str(trigger.get("sender") or "").strip().lower()
    if _FILL_IN_SENDER_RE.fullmatch(wanted_sender):
        return False
    actual_sender = str(event.get("sender") or event.get("sender_id") or "").strip().lower()
    if wanted_sender and wanted_sender not in {"anyone", "*"} and wanted_sender != actual_sender:
        return False
    pattern = str(trigger.get("pattern") or "").strip().lower()
    if not pattern:
        return True
    haystack = " ".join(
        str(event.get(key) or "")
        for key in ("content", "body", "subject", "text", "message")
    ).lower()
    return pattern in haystack
