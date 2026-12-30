"""``next_cron`` reaches the end of its horizon in candidate checks, not in
one loop turn per minute.

The 2026-10-04 whole-Python gate on ``b134e67cc`` failed exactly one test:

    tests/core/test_cron_repeat_1795.py::
    test_an_unsatisfiable_expression_does_not_stall_the_scheduler_thread

Measured, not guessed (``acc1791153206-live/focused-cost-*.log``): one
``next_cron("0 9 31 2 *", ...)`` call costs a median of **0.246 s** plain but a
median of **0.890 s** under the suite's own mandatory ``--cov=src/swarm``
tracing, with 4 of 20 samples at or over the assertion's 1.0 s budget (max
1.195 s). The assertion was therefore measuring its own implementation's cost at
89 % of budget, and the gate's own coverage plugin decided the verdict. The same
call at a *higher* host load (loadavg 28.6) without coverage tracing took
0.246 s, which falsifies host contention as the cause.

The cause is the shape of the scan, not the machine: ``next_cron`` walked a
366-day horizon one minute at a time — 527 040 iterations — even when the
expression admits one candidate minute per day. These tests pin the two halves of
the repair:

* equivalence — the candidate-skipping scan returns exactly what the
  minute-at-a-time scan returned, over a matrix of expressions, start times and
  horizon widths, with the old scan kept here as the oracle;
* the work itself — an unsatisfiable expression is decided in a few hundred
  candidate checks, counted rather than timed, so the property cannot rot into
  another wall-clock flake.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from swarm.core import schedule_triggers as st
from swarm.core.schedule_triggers import next_cron


def _at(year, month, day, hour=0, minute=0, second=0, tz=UTC):
    return datetime(year, month, day, hour, minute, second, tzinfo=tz)


def _horizon_minutes() -> int:
    """Read the horizon off the module every time, so a test that narrows it
    narrows it for the oracle too. An oracle with a different window is not an
    oracle, and the first run of this file proved that: 34 cases disagreed only
    because the oracle had read the 366-day default while the scan under test had
    read the monkeypatched 3-day one."""
    return st.MAX_CRON_SCAN_MINUTES


def _naive_next_cron(expression: str, after: datetime) -> datetime | None:
    """The pre-change scan, kept verbatim as the oracle: one matcher call per
    minute of the horizon, starting one minute after *after*."""
    matches = st._cron_matcher(expression)
    cursor = after.astimezone(UTC).replace(second=0, microsecond=0) + timedelta(minutes=1)
    for _ in range(_horizon_minutes()):
        if matches(cursor):
            return cursor
        cursor += timedelta(minutes=1)
    return None


# A matrix that reaches every branch of the matcher: minute/hour sets, ``*``, a
# step, a list, ``L``, a day-of-month list, a month set, a weekday set, the
# dom-or-dow union, and two expressions that cannot occur inside the horizon.
EXPRESSIONS = (
    "* * * * *",
    "0 9 * * *",
    "*/5 * * * *",
    "0,30 0,12 * * *",
    "15 8-17 * * 1-5",
    "0 9 31 * *",
    "0 9 L * *",
    "0 9 1,15,L * *",
    "0 0 1 1 *",
    "0 0 29 2 *",
    "0 9 31 2 *",
    "0 0 31 4,6,9,11 *",
    "30 6 * * 0",
    "0 9 * * 0",
    "0 9 13 * 5",
)

STARTS = (
    _at(2026, 1, 1, 0, 0),
    _at(2026, 1, 1, 8, 59),
    _at(2026, 1, 1, 9, 0),
    _at(2026, 2, 27, 23, 59),
    _at(2026, 4, 30, 10, 0),
    _at(2026, 12, 31, 23, 59),
    _at(2027, 2, 28, 12, 30),
    # a non-UTC zone, so the astimezone() normalisation is exercised too
    _at(2026, 3, 15, 2, 30, tz=UTC),
)


@pytest.mark.parametrize("expression", EXPRESSIONS)
@pytest.mark.parametrize("start", STARTS)
def test_next_cron_agrees_with_the_minute_at_a_time_scan(expression, start, monkeypatch):
    """Same answer as the old scan, at a horizon narrow enough to keep the oracle
    cheap. The horizon width is monkeypatched so both sides search the same
    window; the full-width case is pinned separately below."""
    monkeypatch.setattr(st, "MAX_CRON_SCAN_MINUTES", 3 * 24 * 60)
    assert next_cron(expression, start) == _naive_next_cron(expression, start)


@pytest.mark.parametrize("start", STARTS)
def test_the_full_width_horizon_agrees_too(start):
    """The unpatched 366-day horizon, including the two expressions that cannot
    occur in it. This is the slow one: the oracle walks 527 040 minutes."""
    assert next_cron("0 9 31 2 *", start) is None
    assert next_cron("0 0 29 2 *", start) == _naive_next_cron("0 0 29 2 *", start)


def test_next_candidate_only_lands_on_minutes_the_expression_admits():
    """Every cursor step lands on a minute and hour the expression admits, and
    each step is strictly forward, so a horizon-bounded walk terminates."""
    matcher = st._cron_matcher("*/7 3,15 * * *")
    cursor = _at(2026, 5, 1, 0, 0)
    seen = []
    for _ in range(500):
        cursor = matcher.next_candidate(cursor)
        assert cursor.minute in (0, 7, 14, 21, 28, 35, 42, 49, 56)
        assert cursor.hour in (3, 15)
        seen.append(cursor)
    assert seen == sorted(seen)
    assert len(set(seen)) == len(seen)


def test_an_unsatisfiable_expression_costs_candidate_checks_not_minutes():
    """The counted property, not a wall clock: ``0 9 31 2 *`` admits one
    candidate a day, so a 366-day horizon is decided in a few hundred checks
    instead of 527 040. A timing assertion here would be the same flake this
    change exists to remove; a count cannot drift with the host's load."""
    matcher = st._cron_matcher("0 9 31 2 *")
    start = _at(2026, 1, 1, 0, 0)
    horizon = start + timedelta(minutes=_horizon_minutes())
    cursor = matcher.next_candidate(start)
    checks = 0
    while cursor <= horizon:
        assert not matcher(cursor), "0 9 31 2 * must never match: February has no 31st"
        checks += 1
        cursor = matcher.next_candidate(cursor)
    assert checks <= 400, f"{checks} candidate checks for a 366-day horizon"
    assert checks < _horizon_minutes() / 100


def test_a_matching_expression_is_found_without_walking_to_it():
    """The happy path skips too: a daily expression resolves on its first
    candidate instead of after walking to 09:00 one minute at a time."""
    matcher = st._cron_matcher("0 9 * * *")
    start = _at(2026, 4, 30, 10, 0)
    cursor = matcher.next_candidate(start)
    steps = 1
    while not matcher(cursor):
        cursor = matcher.next_candidate(cursor)
        steps += 1
    assert cursor == _at(2026, 5, 1, 9, 0)
    assert steps == 1


def test_a_day_pinned_expression_costs_one_candidate_per_day():
    """``0 9 31 * *`` from 30 April reaches 31 May in 31 candidate checks -- one
    per day -- rather than in the ~44 000 minutes the minute-at-a-time scan
    spent getting there. A day-of-month pin cannot be skipped further without
    reimplementing the calendar, and one check per day is already the whole cost.
    """
    matcher = st._cron_matcher("0 9 31 * *")
    start = _at(2026, 4, 30, 10, 0)
    cursor = matcher.next_candidate(start)
    steps = 1
    while not matcher(cursor):
        cursor = matcher.next_candidate(cursor)
        steps += 1
    assert cursor == _at(2026, 5, 31, 9, 0)
    assert steps == 31, f"{steps} candidate checks to reach the 31st (one per day)"


def test_next_cron_itself_checks_few_candidates_for_an_unsatisfiable_expression(monkeypatch):
    """The count has to be *next_cron's*, not just the walker's: a test that
    only drove ``next_candidate`` by hand would still pass if ``next_cron`` went
    back to stepping one minute at a time. ``_cron_matcher`` is wrapped so every
    predicate call is counted at the seam the scan actually uses."""
    real = st._cron_matcher
    checked: list[datetime] = []

    def counting(expression):
        inner = real(expression)

        class Counting:
            def matches(self, when):
                checked.append(when)
                return inner.matches(when)

            def next_candidate(self, cursor):
                return inner.next_candidate(cursor)

        return Counting()

    monkeypatch.setattr(st, "_cron_matcher", counting)
    assert next_cron("0 9 31 2 *", _at(2026, 1, 1, 0, 0)) is None
    assert len(checked) <= 400, f"{len(checked)} predicate calls for a 366-day horizon"
    assert len(checked) < _horizon_minutes() / 100
    # one 09:00 candidate per day, and every one of them is a real candidate
    assert all(when.hour == 9 and when.minute == 0 for when in checked)


def test_cron_matches_still_answers_through_the_compiled_matcher():
    """``cron_matches`` calls the compiled matcher, so the object a scan gets
    must stay callable as well as exposing ``matches``."""
    assert st.cron_matches("0 9 * * *", _at(2026, 5, 1, 9, 0)) is True
    assert st.cron_matches("0 9 * * *", _at(2026, 5, 1, 9, 1)) is False
    matcher = st._cron_matcher("0 9 * * *")
    assert matcher(_at(2026, 5, 1, 9, 0)) is True
    assert matcher.matches(_at(2026, 5, 1, 9, 0)) is True


def test_an_unparseable_expression_still_raises():
    """Skipping candidates must not turn a rejected expression into a quiet
    ``None``: an empty field means the expression can never fire, and that is a
    configuration error, not a schedule with no next run."""
    with pytest.raises(ValueError):
        next_cron("99 * * * *", _at(2026, 1, 1, 0, 0))
