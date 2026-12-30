"""#2567 — cron routine schedules evaluate in an IANA timezone, DST-aware.

Schedules are stored as ``{"kind": "cron", "expression": "..."}``. A timezone
on that object is additive: a missing key keeps today's UTC behaviour. The
next-run instant is the wall-clock time the expression names in that zone,
so ``0 9 1 * *`` in Australia/Sydney lands at 09:00 AEDT in November and
09:00 AEST in May.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from swarm.core import routines as store
from swarm.core.schedule_triggers import (
    TRIGGER_CRON,
    compute_next_run,
    cron_matches,
    is_due,
    next_cron,
    public_time_trigger,
    to_iso,
)

SYDNEY = ZoneInfo("Australia/Sydney")


def _utc(year, month, day, hour=0, minute=0):
    return datetime(year, month, day, hour, minute, tzinfo=timezone.utc)


def _sydney(year, month, day, hour=9, minute=0):
    return datetime(year, month, day, hour, minute, tzinfo=SYDNEY)


def _cron(expression: str, tz: str | None = None) -> dict:
    payload = {"kind": "cron", "expression": expression}
    if tz is not None:
        payload["timezone"] = tz
    return public_time_trigger(payload, allowed=frozenset({TRIGGER_CRON}))


def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "agent_routines.json"))
    store.reset_routines_cache()
    store.set_instruction_runner(None)


def test_public_cron_stores_iana_timezone():
    trigger = _cron("0 9 1 * *", "Australia/Sydney")
    assert trigger == {
        "kind": "cron",
        "expression": "0 9 1 * *",
        "timezone": "Australia/Sydney",
    }


def test_sydney_dst_forward_next_run_is_november_aedt():
    """``0 9 1 * *`` after October 2026 is 2026-11-01 09:00+11:00 (AEDT)."""
    trigger = _cron("0 9 1 * *", "Australia/Sydney")
    nxt = compute_next_run(trigger, now=_utc(2026, 10, 15))
    assert nxt == _sydney(2026, 11, 1, 9, 0)
    assert nxt.utcoffset().total_seconds() == 11 * 3600
    assert to_iso(nxt) == "2026-11-01T09:00:00+11:00"


def test_sydney_dst_back_next_run_is_may_aest():
    """``0 9 1 * *`` in April 2027 is 2027-05-01 09:00+10:00 (AEST)."""
    trigger = _cron("0 9 1 * *", "Australia/Sydney")
    nxt = compute_next_run(trigger, now=_sydney(2027, 4, 15, 0, 0))
    assert nxt == _sydney(2027, 5, 1, 9, 0)
    assert nxt.utcoffset().total_seconds() == 10 * 3600
    assert to_iso(nxt) == "2027-05-01T09:00:00+10:00"


def test_next_cron_sydney_dst_both_transitions():
    assert next_cron("0 9 1 * *", _utc(2026, 10, 15), tz="Australia/Sydney") == _sydney(
        2026, 11, 1, 9, 0
    )
    assert next_cron("0 9 1 * *", _sydney(2027, 4, 15), tz="Australia/Sydney") == _sydney(
        2027, 5, 1, 9, 0
    )


def test_L_last_day_resolves_in_the_schedule_timezone():
    """``L`` is the last civil day of the month in the schedule zone, not UTC."""
    trigger = _cron("0 9 L * *", "Australia/Sydney")
    nxt = compute_next_run(trigger, now=_utc(2026, 4, 15))
    assert nxt == _sydney(2026, 4, 30, 9, 0)
    assert nxt.utcoffset().total_seconds() == 10 * 3600
    assert to_iso(nxt) == "2026-04-30T09:00:00+10:00"


def test_invalid_timezone_is_rejected():
    with pytest.raises(ValueError, match="timezone"):
        _cron("0 9 1 * *", "Not/AZone")


def test_legacy_cron_without_timezone_stays_on_utc():
    trigger = _cron("0 9 1 * *")
    assert "timezone" not in trigger
    nxt = compute_next_run(trigger, now=_utc(2026, 10, 15))
    assert nxt == _utc(2026, 11, 1, 9, 0)
    assert to_iso(nxt) == "2026-11-01T09:00:00+00:00"


def test_create_persists_timezone_and_next_run_offset(tmp_path, monkeypatch):
    _isolate(tmp_path, monkeypatch)
    created = store.create_routine(
        "codey",
        {
            "name": "Monthly standup",
            "instruction": "Draft the standup notes.",
            "trigger": {
                "kind": "cron",
                "expression": "0 9 1 * *",
                "timezone": "Australia/Sydney",
            },
        },
    )
    assert created["trigger"]["timezone"] == "Australia/Sydney"
    assert created["timezone"] == "Australia/Sydney"
    nxt = datetime.fromisoformat(created["next_run"])
    assert nxt.tzinfo is not None
    assert nxt.utcoffset() is not None


def test_create_defaults_timezone_from_user_or_server_setting(tmp_path, monkeypatch):
    _isolate(tmp_path, monkeypatch)
    monkeypatch.setattr(
        "swarm.core.routines.default_schedule_timezone",
        lambda: "Australia/Sydney",
    )
    created = store.create_routine(
        "codey",
        {
            "name": "Monthly standup",
            "instruction": "Draft the standup notes.",
            "trigger": {"kind": "cron", "expression": "0 9 1 * *"},
        },
    )
    assert created["trigger"]["timezone"] == "Australia/Sydney"
    assert created["timezone"] == "Australia/Sydney"


def test_spring_forward_gap_is_not_a_run():
    """02:30 does not occur on the Sydney spring-forward morning.

    Measured before the guard: ``next_cron`` returned
    ``2026-10-04T02:30:00+10:00``. That label is not a civil minute. Its
    absolute instant is 03:30 AEDT, so the routine became due an hour late
    the same morning instead of waiting for the next real 02:30.
    """
    gap = datetime(2026, 10, 4, 2, 30, tzinfo=SYDNEY)
    assert cron_matches("30 2 * * *", gap, tz="Australia/Sydney") is False

    nxt = next_cron("30 2 * * *", _utc(2026, 10, 3, 12), tz="Australia/Sydney")
    assert nxt is not None
    assert nxt.isoformat() == "2026-10-05T02:30:00+11:00"

    trigger = _cron("30 2 * * *", "Australia/Sydney")
    assert is_due(trigger, now=_sydney(2026, 10, 4, 3, 30), next_run=to_iso(nxt)) is False
    assert is_due(
        trigger,
        now=datetime(2026, 10, 5, 2, 30, tzinfo=SYDNEY),
        next_run=to_iso(nxt),
    ) is True


def test_spring_forward_keeps_the_first_valid_hour_after_the_gap():
    """03:00 is the first minute after the Sydney jump, so it still runs."""
    nxt = next_cron("0 3 * * *", _sydney(2026, 10, 4, 1, 0), tz="Australia/Sydney")
    assert nxt is not None
    assert nxt.isoformat() == "2026-10-04T03:00:00+11:00"
    real = nxt.astimezone(timezone.utc)
    assert cron_matches("0 3 * * *", real, tz="Australia/Sydney") is True


def test_missing_hour_label_is_the_following_real_minute():
    """The US spring-forward gap has no 02:00. The next hourly tick is 03:00 EDT.

    The missing label and 03:00 EDT share one UTC instant, and aware
    datetimes in the same zone compare by wall clock, so equality against
    03:00 is the check that the returned object is the real minute.
    """
    ny = ZoneInfo("America/New_York")
    nxt = next_cron("0 * * * *", datetime(2026, 3, 8, 1, 30, tzinfo=ny), tz="America/New_York")
    assert nxt is not None
    assert nxt.isoformat() == "2026-03-08T03:00:00-04:00"
    assert nxt == datetime(2026, 3, 8, 3, 0, tzinfo=ny)
    assert nxt != datetime(2026, 3, 8, 2, 0, tzinfo=ny)


def test_fall_back_runs_the_first_civil_occurrence_once():
    """The repeated 02:30 fires at the first time the clock shows it, then the next day."""
    first = next_cron("30 2 * * *", _sydney(2027, 4, 4, 1, 0), tz="Australia/Sydney")
    assert first is not None
    assert first.isoformat() == "2027-04-04T02:30:00+11:00"
    nxt = next_cron("30 2 * * *", first + timedelta(minutes=1), tz="Australia/Sydney")
    assert nxt is not None
    assert nxt.isoformat() == "2027-04-05T02:30:00+10:00"


def test_legacy_stored_row_without_timezone_keeps_utc_next_run(tmp_path, monkeypatch):
    """A row written before timezone existed must not jump to the host zone."""
    _isolate(tmp_path, monkeypatch)
    created = store.create_routine(
        "codey",
        {
            "name": "Legacy monthly",
            "instruction": "Keep UTC.",
            "trigger": {"kind": "cron", "expression": "0 9 1 * *"},
        },
    )
    # Force the on-disk shape of a pre-timezone row.
    store._persist_agent(
        "codey",
        [
            {
                **created,
                "trigger": {"kind": "cron", "expression": "0 9 1 * *"},
                "next_run": None,
                "timezone": None,
            }
        ],
    )
    loaded = store.get_routine("codey", created["id"])
    assert loaded is not None
    assert "timezone" not in loaded["trigger"]
    nxt = datetime.fromisoformat(loaded["next_run"])
    assert nxt.utcoffset().total_seconds() == 0
