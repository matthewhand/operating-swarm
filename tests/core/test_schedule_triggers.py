"""Schedule trigger helpers — interval, cron, one_shot, mailbox, secrets."""

from datetime import datetime, timedelta, timezone

from swarm.core.schedule_triggers import (
    TRIGGER_CRON,
    TRIGGER_INTERVAL,
    TRIGGER_MAILBOX_MESSAGE,
    TRIGGER_ONE_SHOT,
    compute_next_run,
    cron_matches,
    is_due,
    mailbox_event_matches,
    parse_interval_seconds,
    public_time_trigger,
    reject_secrets,
    time_trigger_summary,
    to_iso,
)

import pytest


def _at(year, month, day, hour=0, minute=0, second=0):
    return datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc)


def test_parse_interval_seconds_int_and_human():
    assert parse_interval_seconds(30) == 30
    assert parse_interval_seconds("5m") == 300
    assert parse_interval_seconds({"every": "1h"}) == 3600
    with pytest.raises(ValueError):
        parse_interval_seconds(0)


def test_cron_matches_and_next_run():
    dt = datetime(2026, 9, 16, 3, 0, tzinfo=timezone.utc)
    assert cron_matches("0 3 * * *", dt) is True
    assert cron_matches("0 4 * * *", dt) is False
    nxt = compute_next_run({"kind": TRIGGER_CRON, "expression": "0 3 * * *"}, now=dt)
    assert nxt is not None
    assert nxt > dt
    assert cron_matches("0 3 * * *", nxt)


def test_interval_and_one_shot_due():
    now = datetime(2026, 9, 16, 12, 0, tzinfo=timezone.utc)
    interval = public_time_trigger({"kind": "interval", "seconds": 60}, allowed=frozenset({TRIGGER_INTERVAL}))
    nxt = compute_next_run(interval, now=now)
    assert is_due(interval, now=now, next_run=nxt.isoformat()) is False
    later = datetime(2026, 9, 16, 12, 2, tzinfo=timezone.utc)
    assert is_due(interval, now=later, next_run=nxt.isoformat()) is True

    one = public_time_trigger(
        {"kind": "one_shot", "run_at": "2026-09-16T12:00:00Z"},
        allowed=frozenset({TRIGGER_ONE_SHOT}),
    )
    assert is_due(one, now=now) is True
    assert is_due(one, now=now, last_run=now) is False


# --- cron due-ness: a missed minute is made up, once ------------------------------


def _daily_nine() -> dict:
    return {"kind": TRIGGER_CRON, "expression": "0 9 * * *"}


def test_cron_fires_on_time_inside_its_scheduled_minute():
    """The ordinary case: the tick lands in the minute the expression names."""
    trigger = _daily_nine()
    nxt = _at(2026, 1, 5, 9, 0)
    assert cron_matches("0 9 * * *", nxt) is True
    assert is_due(trigger, now=nxt, last_run=_at(2026, 1, 4, 9, 0), next_run=to_iso(nxt)) is True


def test_cron_catches_up_when_the_tick_arrives_after_the_scheduled_minute():
    """A worker busy through 09:00 must not swallow that day's occurrence.

    ``next_run`` is the *scheduled* instant, so the run is owed the moment the
    clock reaches it. Whether ``moment`` itself still matches the expression is
    beside the point — by 09:07 the window has gone, and requiring a match
    would drop the occurrence and strand ``next_run`` in the past.
    """
    trigger = _daily_nine()
    nxt = _at(2026, 1, 5, 9, 0)
    late = _at(2026, 1, 5, 9, 7)
    assert cron_matches("0 9 * * *", late) is False, "the delayed minute no longer matches"
    assert is_due(trigger, now=late, last_run=_at(2026, 1, 4, 9, 0), next_run=to_iso(nxt)) is True


def test_catch_up_does_not_fire_again_inside_the_minute_it_caught_up_in():
    """The same-minute guard outranks the catch-up: one occurrence, one run.

    Two shapes, because two different guards decide them. A ``next_run`` behind
    the recorded run is refused by ``last_run >= next_run``; a ``next_run`` a few
    seconds *ahead* of the recorded run and still inside that run's own minute is
    only refusable by the same-minute guard, because the earlier one has nothing
    to catch.
    """
    trigger = _daily_nine()
    caught_up_at = _at(2026, 1, 5, 9, 7)
    for second in (10, 30, 59):
        assert is_due(
            trigger,
            now=_at(2026, 1, 5, 9, 7, second),
            last_run=caught_up_at,
            next_run=to_iso(_at(2026, 1, 5, 9, 0)),
        ) is False
    for second in (50, 59):
        assert is_due(
            trigger,
            now=_at(2026, 1, 5, 9, 0, second),
            last_run=_at(2026, 1, 5, 9, 0, 10),
            next_run=to_iso(_at(2026, 1, 5, 9, 0, 45)),
        ) is False


def test_a_run_recorded_at_or_after_the_scheduled_instant_is_not_due_again():
    """``next_run`` lagging the last run is not a missed minute to make up.

    The recorded run is a whole minute back from ``moment``, so only the
    ``last_run >= next_run`` guard can refuse this — the same-minute one has
    already been ruled out.
    """
    trigger = _daily_nine()
    assert is_due(
        trigger,
        now=_at(2026, 1, 5, 14, 30),
        last_run=_at(2026, 1, 5, 14, 0),
        next_run=to_iso(_at(2026, 1, 5, 9, 0)),
    ) is False


def test_catch_up_does_not_widen_into_a_burst_of_every_missed_minute():
    """One occurrence per window, however much of the schedule was missed.

    A daily routine whose ``next_run`` went stale across two whole days owes two
    missed occurrences. Catching up is one run, not one per missed slot and not
    one per missed minute — the recomputed ``next_run`` puts the schedule back on
    the expression's own cadence rather than replaying what it slept through.
    """
    trigger = _daily_nine()
    stale = _at(2026, 3, 13, 9, 0)  # two scheduled 09:00s gone by
    cursor = _at(2026, 3, 15, 12, 0)
    end = _at(2026, 3, 15, 12, 20)
    last_run = None
    next_run = to_iso(stale)
    runs = []
    while cursor < end:
        if is_due(trigger, now=cursor, last_run=last_run, next_run=next_run):
            last_run = cursor
            runs.append(cursor)
            next_run = to_iso(compute_next_run(trigger, now=cursor, last_run=last_run))
        cursor += timedelta(seconds=30)
    assert runs == [_at(2026, 3, 15, 12, 0)], [run.isoformat() for run in runs]
    assert next_run == to_iso(_at(2026, 3, 16, 9, 0)), "cadence did not resume"


def test_mailbox_match_and_summary():
    trigger = public_time_trigger(
        {"kind": "mailbox_message", "sender": "support", "pattern": "prove"},
        allowed=frozenset({TRIGGER_MAILBOX_MESSAGE}),
    )
    assert mailbox_event_matches(trigger, {"sender": "support", "content": "please prove remote"})
    assert not mailbox_event_matches(trigger, {"sender": "other", "content": "please prove remote"})
    assert "mailbox" in time_trigger_summary(trigger).lower()


def test_rejects_secrets_in_trigger_fields():
    with pytest.raises(ValueError, match="secrets"):
        reject_secrets("token ghp_notasecret", "instruction")
    with pytest.raises(ValueError, match="secrets"):
        public_time_trigger(
            {"kind": "mailbox_message", "sender": "github_pat_abc", "pattern": ""},
            allowed=frozenset({TRIGGER_MAILBOX_MESSAGE}),
        )
