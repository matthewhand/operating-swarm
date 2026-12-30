"""Cron/calendar repeat desynchronization and the end-of-month gap.

Two halves, and only one of them turned out to be a backend defect:

- **The ``*/N`` day-of-month "end-of-month spammage" is not a backend bug.**
  ``_cron_field_values("*/2", 1, 31)`` yields 1, 3, 5 … 31, which is exactly
  standard cron for a day-of-month field, and the issue's own remediation tells
  the *frontend* to adopt that same 1-based set. Simulating a whole month of
  scheduler ticks confirms the backend emits 16 runs in a 31-day month and 15 in
  a 30-day one, never a burst and never two runs in the same minute. The
  divergence is in ``AgentCalendarView.matchesDom``, which does
  ``dayNumber % step === 0`` and therefore shows the even days — the exact
  complement. That file is outside this change's ownership, so it is reported
  rather than patched. ``test_the_day_of_month_step_set_is_unchanged_standard_cron``
  pins the backend half of that contract so the two cannot drift again.

- **The end-of-month gap is real.** ``0 9 31 * *`` matches only the 7 months
  that have a 31st, and there was no way to ask for "the last day": ``L`` was
  rejected by the field grammar, and clamping 31 to a short month would change
  what an existing ``31`` schedule means. ``L`` is now supported and resolves
  per month length, leap February included.

- **A missed minute is dropped, not caught up.** ``is_due`` required
  ``cron_matches(expression, moment)`` *as well as* ``moment >= next_run``, so a
  tick that arrived after the scheduled minute — a busy host, a restart, a check
  that ran past it — skipped the occurrence and left ``next_run`` in the past.
  The fix is catch-up, and the load-bearing property is that catch-up is
  **one** run, not a burst of every missed minute.
"""

from __future__ import annotations

import json
import time
from datetime import UTC, datetime, timedelta

import pytest

from swarm.core import routines as routine_store
from swarm.core import test_schedules as schedule_store
from swarm.core.schedule_triggers import (
    TRIGGER_CRON,
    compute_next_run,
    cron_matches,
    is_due,
    next_cron,
    normalize_cron_expression,
    public_time_trigger,
)


def _at(year, month, day, hour=9, minute=0, second=0):
    return datetime(year, month, day, hour, minute, second, tzinfo=UTC)


# --- finding: the day-of-month step set is standard cron, and stays that way -----


def test_the_day_of_month_step_set_is_unchanged_standard_cron():
    """Backend is the reference; the frontend calendar is the divergent copy.

    ``*/2`` on a day-of-month field is 1, 3, 5 … — a 1-based range stepped from
    the field minimum. Asserting the whole set pins the contract the calendar
    has to match, and would catch a "fix" that changed it to 0-based modulo
    (which is the bug the issue reports *in the frontend*).
    """
    from swarm.core.schedule_triggers import _cron_field_values

    assert sorted(_cron_field_values("*/2", 1, 31)) == [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31]
    assert sorted(_cron_field_values("*/3", 1, 31)) == [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31]
    assert sorted(_cron_field_values("1-5", 1, 31)) == [1, 2, 3, 4, 5]
    # Other fields keep their own minimum, so the 1-based rule is dom-specific.
    assert sorted(_cron_field_values("*/2", 0, 59)) == [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56, 58]
    assert sorted(_cron_field_values("*/2", 0, 23)) == list(range(0, 24, 2))


def test_a_dom_step_schedule_never_bursts_across_a_month_boundary():
    """Simulated engine ticks over real months: at most one run per day, ever.

    This is the "end-of-month step spamage" claim, tested rather than argued.
    A catch-up change (below) would be the thing that could introduce a burst,
    so the invariant is asserted on the *combined* scheduler: minute-by-minute
    ticks over four months, including a 31→30 boundary and a leap February.
    """
    from calendar import monthrange

    from swarm.core.schedule_triggers import _cron_field_values

    expression = "0 9 */2 * *"
    trigger = {"kind": TRIGGER_CRON, "expression": expression}
    for year, month in ((2026, 8), (2026, 9), (2026, 2), (2028, 2)):
        last_day = monthrange(year, month)[1]
        cursor = _at(year, month, 1, 0, 0)
        end = _at(year, month, last_day, 23, 59)
        next_run = compute_next_run(trigger, now=cursor).isoformat()
        runs = []
        while cursor <= end:
            if is_due(
                trigger,
                now=cursor,
                last_run=runs[-1] if runs else None,
                next_run=next_run,
            ):
                runs.append(cursor)
                next_run = compute_next_run(
                    trigger, now=cursor, last_run=cursor
                ).isoformat()
            cursor += timedelta(minutes=1)
        expected = {d for d in _cron_field_values("*/2", 1, 31) if d <= last_day}
        assert {r.day for r in runs} == expected, f"{year}-{month:02d}"
        # Never two runs on the same day — that is what "spammage" would mean.
        assert len(runs) == len({r.date() for r in runs})
        assert all(r.hour == 9 and r.minute == 0 for r in runs)


# --- finding: the end-of-month gap, and L closing it ----------------------------


def test_L_fires_on_the_last_day_of_every_month():
    for year, month, last_day in (
        (2026, 1, 31), (2026, 2, 28), (2028, 2, 29),  # leap February
        (2026, 4, 30), (2026, 6, 30), (2026, 9, 30), (2026, 11, 30), (2026, 12, 31),
    ):
        assert cron_matches("0 9 L * *", _at(year, month, last_day)) is True, (year, month)
        if last_day > 1:
            assert cron_matches("0 9 L * *", _at(year, month, last_day - 1)) is False, (year, month)


def test_L_is_accepted_as_a_list_element():
    assert normalize_cron_expression("0 9 1,15,L * *") == "0 9 1,15,L * *"
    assert cron_matches("0 9 1,15,L * *", _at(2026, 1, 1)) is True
    assert cron_matches("0 9 1,15,L * *", _at(2026, 1, 15)) is True
    assert cron_matches("0 9 1,15,L * *", _at(2026, 1, 31)) is True
    assert cron_matches("0 9 1,15,L * *", _at(2026, 1, 16)) is False
    assert cron_matches("0 9 1,15,L * *", _at(2026, 2, 28)) is True


def test_L_combines_with_a_month_range():
    assert normalize_cron_expression("0 9 L 1-6 *") == "0 9 L 1-6 *"
    assert cron_matches("0 9 L 1-6 *", _at(2026, 3, 31)) is True
    assert cron_matches("0 9 L 1-6 *", _at(2026, 7, 31)) is False


def test_next_cron_finds_the_last_day_of_a_short_month():
    """The trap this closes: from April 30 there is no May 31 to find."""
    assert next_cron("0 9 31 * *", _at(2026, 4, 30, 10, 0)) == _at(2026, 5, 31)
    assert next_cron("0 9 L * *", _at(2026, 4, 30, 10, 0)) == _at(2026, 5, 31)
    # A 31st schedule from inside a 30-day month jumps a whole month; L does not.
    assert next_cron("0 9 L * *", _at(2026, 2, 1, 10, 0)) == _at(2026, 2, 28)


def test_L_is_rejected_outside_the_day_of_month_field():
    for bogus in ("L * * * *", "* L * * *", "* * * L *", "* * * * L", "0 9 L-3 * *", "0 9 LW * *"):
        with pytest.raises(ValueError):
            normalize_cron_expression(bogus), bogus


def test_a_stored_trigger_keeps_L_through_the_public_gate():
    trigger = public_time_trigger(
        {"kind": "cron", "expression": "0 9 L * *"}, allowed=frozenset({TRIGGER_CRON})
    )
    assert trigger == {"kind": "cron", "expression": "0 9 L * *"}


# --- finding: a missed minute is caught up, once, not as a burst -----------------


def test_a_late_tick_fires_the_missed_occurrence():
    trigger = {"kind": TRIGGER_CRON, "expression": "0 9 * * *"}
    assert is_due(
        trigger,
        now=_at(2026, 1, 5, 10, 0),
        last_run=_at(2026, 1, 4, 9, 0),
        next_run="2026-01-05T09:00:00+00:00",
    ) is True


def test_a_stale_next_run_fires_once_not_once_per_missed_minute():
    """The burst guard, at the level it actually matters.

    A 40-day-stale ``next_run`` is 57,600 missed minutes. Catch-up must be one
    run, because the caller recomputes ``next_run`` from the run it recorded.
    """
    trigger = {"kind": TRIGGER_CRON, "expression": "0 9 * * *"}
    stale = "2025-12-01T09:00:00+00:00"
    cursor = _at(2026, 1, 5, 9, 0)
    last_run = None
    next_run = stale
    runs = []
    for _ in range(200):  # 200 ticks of 30s — well past any repeat window
        if is_due(trigger, now=cursor, last_run=last_run, next_run=next_run):
            last_run = cursor
            runs.append(cursor)
            next_run = compute_next_run(trigger, now=cursor, last_run=last_run).isoformat()
        cursor += timedelta(seconds=30)
    assert len(runs) == 1, f"catch-up burst: {len(runs)} runs"


def test_catch_up_still_never_repeats_inside_one_minute():
    trigger = {"kind": TRIGGER_CRON, "expression": "0 9 * * *"}
    fired = _at(2026, 1, 5, 9, 0, 5)
    for second in (5, 20, 40, 59):
        assert is_due(
            trigger,
            now=_at(2026, 1, 5, 9, 0, second),
            last_run=fired,
            next_run="2026-01-04T09:00:00+00:00",
        ) is False


def test_catch_up_does_not_fire_before_the_scheduled_instant():
    trigger = {"kind": TRIGGER_CRON, "expression": "0 9 * * *"}
    assert is_due(
        trigger,
        now=_at(2026, 1, 5, 8, 59),
        last_run=_at(2026, 1, 4, 9, 0),
        next_run="2026-01-05T09:00:00+00:00",
    ) is False


def test_an_unparseable_stored_expression_is_still_a_loud_error():
    """Catch-up must not turn a broken expression into a silent "not due"."""
    with pytest.raises(ValueError):
        is_due(
            {"kind": TRIGGER_CRON, "expression": "99 * * *"},
            now=_at(2026, 1, 5, 9, 0),
            next_run="2026-01-05T09:00:00+00:00",
        )
    with pytest.raises(ValueError):
        is_due(
            {"kind": TRIGGER_CRON, "expression": "not a cron at all"},
            now=_at(2026, 1, 5, 9, 0),
            next_run="2026-01-05T09:00:00+00:00",
        )


def test_the_catch_up_is_observable_through_the_real_scheduler(tmp_path, monkeypatch):
    """End to end: a stale ``next_run`` produces one run, and lands in the future."""
    path = tmp_path / "agent_routines.json"
    monkeypatch.setenv("SWARM_AGENT_ROUTINES_PATH", str(path))
    routine_store.reset_routines_cache()
    routine_store.set_instruction_runner(None)
    try:
        created = routine_store.create_routine(
            "codey",
            {
                "name": "Daily",
                "instruction": "Recap.",
                "trigger": {"kind": "cron", "expression": "0 9 * * *"},
            },
        )
        routine_store.update_routine(
            "codey", created["id"], {"next_run": "2025-12-01T09:00:00+00:00"}
        )
        assert routine_store.get_routine("codey", created["id"])["next_run"] == "2025-12-01T09:00:00+00:00"

        fired = routine_store.tick_due_routines(_at(2026, 1, 5, 9, 0))
        assert len(fired) == 1
        assert len(routine_store.get_routine("codey", created["id"])["history"]) == 1

        # next_run moved past the catch-up, so the next tick is quiet.
        stored = routine_store.get_routine("codey", created["id"])
        assert stored["next_run"] > "2026-01-05T09:00:00+00:00"
        assert routine_store.tick_due_routines(_at(2026, 1, 5, 9, 0, 30)) == []
        assert routine_store.tick_due_routines(_at(2026, 1, 5, 9, 1)) == []
        assert len(routine_store.get_routine("codey", created["id"])["history"]) == 1
    finally:
        routine_store.reset_routines_cache()
        routine_store.set_instruction_runner(None)


def test_a_test_schedule_catches_up_once_too(tmp_path, monkeypatch):
    path = tmp_path / "test_schedules.json"
    path.write_text('{"schema": 1, "schedules": []}\n', encoding="utf-8")
    monkeypatch.setenv("SWARM_TEST_SCHEDULES_PATH", str(path))
    schedule_store.reset_test_schedules_cache()
    schedule_store.set_check_runner(None)
    try:
        created = schedule_store.create_schedule(
            {
                "name": "Daily",
                "trigger": {"kind": "cron", "expression": "0 9 * * *"},
                "check": {"kind": "script", "name": "fleet_prove"},
            }
        )
        schedule_store.update_schedule(
            created["id"], {"next_run": "2025-12-01T09:00:00+00:00"}
        )

        fired = schedule_store.tick_due_schedules(_at(2026, 1, 5, 14, 0))
        assert len(fired) == 1
        assert len(schedule_store.get_schedule(created["id"])["history"]) == 1
        assert schedule_store.tick_due_schedules(_at(2026, 1, 5, 14, 0, 30)) == []
        assert len(schedule_store.get_schedule(created["id"])["history"]) == 1
    finally:
        schedule_store.reset_test_schedules_cache()
        schedule_store.set_check_runner(None)


# --- the scan cost that made finding #4 painful ---------------------------------


def test_an_unsatisfiable_expression_does_not_stall_the_scheduler_thread():
    """``0 9 31 2 *`` can never match; the scan must still be cheap.

    ``next_cron`` scans minute by minute up to a year. When every iteration
    re-parsed the expression, that was ~527k parses and seconds of scheduler
    time to reach the ``None`` it always reached. Budget is generous so this
    fails on the old behaviour and cannot flake on a loaded host.
    """
    started = time.monotonic()
    assert next_cron("0 9 31 2 *", _at(2026, 1, 1, 0, 0)) is None
    elapsed = time.monotonic() - started
    assert elapsed < 1.0, f"next_cron took {elapsed:.2f}s to conclude 'never'"


def test_the_L_schedule_reaches_its_store_unchanged(tmp_path, monkeypatch):
    path = tmp_path / "test_schedules.json"
    path.write_text('{"schema": 1, "schedules": []}\n', encoding="utf-8")
    monkeypatch.setenv("SWARM_TEST_SCHEDULES_PATH", str(path))
    schedule_store.reset_test_schedules_cache()
    try:
        created = schedule_store.create_schedule(
            {"name": "Month end", "trigger": {"kind": "cron", "expression": "0 9 L * *"}}
        )
        assert created["trigger"]["expression"] == "0 9 L * *"
        assert created["when_to_run"] == "Cron 0 9 L * *…"
        on_disk = json.loads(path.read_text(encoding="utf-8"))
        assert on_disk["schedules"][0]["trigger"]["expression"] == "0 9 L * *"
    finally:
        schedule_store.reset_test_schedules_cache()
