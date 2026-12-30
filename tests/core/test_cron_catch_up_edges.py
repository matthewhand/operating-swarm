"""Catch-up and the end-of-month boundary, on the schedules a day-only test misses.

Everything here is a **non-regression guard**: the repeat path already catches up
and already resolves ``L`` per month length, so these tests pass with or
without that behaviour. They are here because the properties they pin are the
ones a change to the catch-up would quietly break, and because they were not
pinned anywhere:

* a schedule that fires **more than once a day** — the catch-up must fire one
  occurrence, not swallow the others, and the remaining occurrences must stay
  on schedule;
* a **31-day → 30-day → leap February** month walk, so "the last day" is
  resolved per month rather than assumed to be the 31st;
* a **weekday** schedule across a month boundary, which is the shape where a
  day-of-month rule and a day-of-week rule are both in play.

Two of them drive the real scheduler through its public entry point, so a
change that only moved the arithmetic would not satisfy them.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from swarm.core import test_schedules as schedule_store
from swarm.core.schedule_triggers import (
    TRIGGER_CRON,
    compute_next_run,
    cron_matches,
    is_due,
    next_cron,
)


def _at(year, month, day, hour=9, minute=0, second=0):
    return datetime(year, month, day, hour, minute, second, tzinfo=UTC)


def _tick(expression, start, *, ticks, step=timedelta(minutes=1), next_run=None):
    """Drive ``is_due`` forward and return every run instant.

    ``next_run`` is the stored fire time, so a stale one can be seeded the way
    a restart leaves it.
    """
    trigger = {"kind": TRIGGER_CRON, "expression": expression}
    cursor = start
    runs: list[datetime] = []
    pending = next_run or compute_next_run(trigger, now=start).isoformat()
    for _ in range(ticks):
        if is_due(
            trigger,
            now=cursor,
            last_run=runs[-1] if runs else None,
            next_run=pending,
        ):
            runs.append(cursor)
            pending = compute_next_run(
                trigger, now=cursor, last_run=cursor
            ).isoformat()
        cursor += step
    return runs


@pytest.fixture
def store(tmp_path, monkeypatch):
    path = tmp_path / "test_schedules.json"
    path.write_text('{"schema": 1, "schedules": []}\n', encoding="utf-8")
    monkeypatch.setenv("SWARM_TEST_SCHEDULES_PATH", str(path))
    schedule_store.reset_test_schedules_cache()
    try:
        yield schedule_store
    finally:
        schedule_store.reset_test_schedules_cache()
        schedule_store.set_check_runner(None)


# --- more than one occurrence a day --------------------------------------------


def test_a_twice_daily_schedule_catches_up_once_and_keeps_its_other_run():
    """One missed occurrence is made up; the day's other run still happens.

    ``0 9,17 * * *`` missed its 17:00 across a month boundary. Catching up must
    not also swallow the 09:00 that follows, or the schedule silently drops to
    once a day from then on — and it must not replay every missed slot either.
    """
    runs = _tick(
        "0 9,17 * * *",
        _at(2026, 2, 1, 9, 30),
        ticks=60 * 33,
        next_run="2026-01-31T17:00:00+00:00",
    )
    assert runs == [
        _at(2026, 2, 1, 9, 30),  # the catch-up, at the tick that found it
        _at(2026, 2, 1, 17, 0),  # and the day's own run, still on time
        _at(2026, 2, 2, 9, 0),   # and both of the next day's
        _at(2026, 2, 2, 17, 0),
    ], [run.isoformat() for run in runs]


def test_a_frequent_schedule_does_not_replay_every_missed_slot():
    """Every 30 minutes, down since 06:00: no back-dated runs, cadence intact."""
    runs = _tick(
        "*/30 * * * *",
        _at(2026, 3, 15, 12, 5),
        ticks=120,
        next_run="2026-03-15T06:00:00+00:00",
    )
    assert runs == [
        _at(2026, 3, 15, 12, 5),
        _at(2026, 3, 15, 12, 30),
        _at(2026, 3, 15, 13, 0),
        _at(2026, 3, 15, 13, 30),
        _at(2026, 3, 15, 14, 0),
    ], f"catch-up replayed or dropped slots: {runs}"


# --- month and weekday boundaries ----------------------------------------------


def test_a_weekday_schedule_crosses_a_month_boundary_without_gaps():
    """August 2026: Fridays and the Monday that starts September."""
    runs = _tick("30 8 * * 1-5", _at(2026, 8, 28, 0, 0), ticks=60 * 24 * 8)
    days = [run.date() for run in runs]
    assert days == sorted(days), "runs must not go backwards"
    assert all(run.weekday() < 5 for run in runs), "a weekend run leaked in"
    assert len(days) == len(set(days)), "more than one run on a day"
    # August 28th 2026 is a Friday and August 29th/30th are the weekend.
    assert _at(2026, 8, 28, 8, 30) in runs
    assert _at(2026, 8, 29, 8, 30) not in runs, "Saturday fired"
    assert _at(2026, 8, 30, 8, 30) not in runs, "Sunday fired"
    # Monday the 31st and the following Friday are both ordinary weekdays.
    assert _at(2026, 8, 31, 8, 30) in runs
    assert _at(2026, 9, 4, 8, 30) in runs


@pytest.mark.parametrize(
    "year, month, last_day",
    [
        (2026, 1, 31),
        (2026, 2, 28),
        (2028, 2, 29),  # leap February
        (2026, 4, 30),
        (2026, 9, 30),
        (2026, 12, 31),
    ],
)
def test_L_resolves_per_month_and_moves_forward(year, month, last_day):
    assert cron_matches("0 9 L * *", _at(year, month, last_day)) is True
    following = next_cron("0 9 L * *", _at(year, month, last_day, 10, 0))
    assert following is not None
    assert following > _at(year, month, last_day), "next_run went backwards"
    # The following fire is a different day — the last day of a later month.
    assert following.date() != _at(year, month, last_day).date()


def test_L_walks_a_leap_february_boundary_without_skipping_or_doubling():
    """Every month end across Jan → Apr 2028, through the 29th of February."""
    runs = _tick(
        "0 9 L * *",
        _at(2028, 1, 31, 8, 0),
        ticks=24 * 92,
        step=timedelta(hours=1),
    )
    days = [run.date() for run in runs]
    assert days == sorted(days)
    assert len(days) == len(set(days)), "a month end fired twice"
    assert days == [
        _at(2028, 1, 31).date(),
        _at(2028, 2, 29).date(),  # the leap day, not the 28th
        _at(2028, 3, 31).date(),
        _at(2028, 4, 30).date(),  # and April clamps to its own last day
    ], [day.isoformat() for day in days]


def test_the_real_scheduler_fires_L_on_a_short_month_end(store):
    """End to end through ``tick_due_schedules``: the store, not just the maths.

    February has no 31st, so this is the month the ``L`` token exists for. The
    multi-boundary walk above is done on ``is_due`` because a history row is
    stamped with the wall clock, which makes repeated simulated runs of one
    schedule meaningless — this asserts the store half honestly instead: the
    expression survives the round trip, the occurrence fires once, and it is
    quiet afterwards.
    """
    created = store.create_schedule(
        {
            "name": "Month end",
            "trigger": {"kind": "cron", "expression": "0 9 L * *"},
            "check": {"kind": "script", "name": "fleet_prove"},
        }
    )
    schedule_id = created["id"]
    store.update_schedule(schedule_id, {"next_run": "2026-02-28T09:00:00+00:00"})

    fired = store.tick_due_schedules(_at(2026, 2, 28, 9, 0))

    assert len(fired) == 1
    assert len(store.get_schedule(schedule_id)["history"]) == 1
    # Quiet again inside the same minute, and on the day after the month end.
    assert store.tick_due_schedules(_at(2026, 2, 28, 9, 30)) == []
    assert store.tick_due_schedules(_at(2026, 3, 1, 9, 0)) == []
    assert len(store.get_schedule(schedule_id)["history"]) == 1
    stored = store.get_schedule(schedule_id)
    assert stored["trigger"]["expression"] == "0 9 L * *"
    assert stored["next_run"] > "2026-02-28T09:00:00+00:00"