"""Generate and verify the cron field-parity fixture.

The calendar view is a *projection*: it decides which day cells light up for a
cron routine. The scheduler is the thing that actually fires. If those two
disagree, the operator is shown the wrong day — which is worse than showing
nothing, because it is confident.

They have disagreed before. The calendar used to carry its own hand-rolled copy
of the cron field grammar, and it was wrong three ways:

* a day-of-month step was tested as ``dayNumber % step === 0`` — modulo zero
  against a field whose minimum is 1 — so "every 2nd day" matched the even days
  while ``_cron_field_values`` produced the odd ones;
* the month field could only parse bare numbers, so ``1-6`` and a step both
  evaluated to NaN and the routine was invisible in every month it ran;
* the ``L`` last-day token, which ``normalize_cron_expression`` accepts, matched
  nothing at all.

A duplicated grammar is a duplicated *opinion* about it, and opinions drift. So
this fixture does not restate the grammar — it asks the scheduler, once, what it
does, and the frontend test consumes the answer:

    tests/fixtures/cron_field_parity.json          <- the recorded answer
    tests/core/test_cron_field_parity_fixture.py   <- this file, verifies it
    webui/frontend/src/components/__tests__/cronCalendarParity.test.tsx

The verifier is what keeps the record honest. If the scheduler's parser changes,
the fixture stops matching and this test fails naming the expressions that
moved — instead of the two halves quietly disagreeing again.

To re-record after an intentional scheduler change::

    SWARM_WRITE_CRON_PARITY_FIXTURE=1 uv run pytest tests/core/test_cron_field_parity_fixture.py

Expressions are chosen to cover each grammar feature the calendar has to
mirror, and to include the shapes that were previously wrong, so a regression to
the old behaviour shows up as a failure rather than as a quietly changed
fixture.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

from swarm.core.schedule_triggers import cron_matches

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "cron_field_parity.json"
WRITE_ENV = "SWARM_WRITE_CRON_PARITY_FIXTURE"

# One calendar year, so leap-day handling (`L` in February) is covered and the
# grid is not accidentally aligned with a weekday pattern.
YEAR = 2026

# Minute and hour are `* *` throughout. The calendar only parses the day-of-
# month, month and day-of-week fields — `routineRunsOnDate` reads
# `parts[2..4]` — so pinning the time fields would test something the projection
# does not implement. The grid is therefore evaluated at UTC midnight and every
# expression fires at every minute of the hour, leaving the three fields under
# test as the only thing that can vary.
EXPRESSIONS = [
    # Day-of-month step. The regression: the calendar matched even days.
    "* * */2 * *",
    "* * */3 * *",
    # Day-of-month range, and a range carrying a step.
    "* * 1-10 * *",
    "* * 1-10/3 * *",
    # Last day of the month, alone and mixed with plain days. Neither matched
    # anything in the calendar before.
    "* * L * *",
    "* * 1,15,L * *",
    # A day that does not exist in every month: the projection must light it
    # only in months that have it, exactly as `next_cron` does.
    "* * 31 * *",
    # Month range and month step: both previously invisible everywhere.
    "* * 1 1-6 *",
    "* * 1 */3 *",
    # Day-of-week, including the 7-as-Sunday alias and the OR with dom.
    "* * * * 1-5",
    "* * * * 7",
    "* * 15 * 3",
    # `?` is a full-range field but is NOT a star, so dom/dow go through the OR
    # rather than short-circuiting — the same rule as the scheduler. It sits in
    # the month field here because a `?` in day-of-month makes `day_ok` true on
    # every day, which would leave the expression unable to discriminate
    # anything. As a month field it is the shape the old comma-only reader was
    # worst at: `Number("?")` is NaN, so the routine was invisible year-round.
    "* * 15 ? 4",
]


def grid() -> list[str]:
    cursor = datetime(YEAR, 1, 1, tzinfo=timezone.utc)
    end = datetime(YEAR + 1, 1, 1, tzinfo=timezone.utc)
    out: list[str] = []
    while cursor < end:
        out.append(cursor.date().isoformat())
        cursor += timedelta(days=1)
    return out


def compute() -> dict:
    days = grid()
    matches: dict[str, list[str]] = {}
    for expression in EXPRESSIONS:
        lit = [
            day
            for day in days
            if cron_matches(expression, datetime.fromisoformat(day).replace(tzinfo=timezone.utc))
        ]
        matches[expression] = lit
    return {
        "_source": "src/swarm/core/schedule_triggers.py :: cron_matches",
        "_grid_year": YEAR,
        "_note": (
            "Recorded from the scheduler, not transcribed from its grammar. "
            f"Regenerate with {WRITE_ENV}=1."
        ),
        "grid": days,
        "expressions": EXPRESSIONS,
        "matches": matches,
    }


def render(payload: dict) -> str:
    return json.dumps(payload, indent=2, sort_keys=True) + "\n"


def test_fixture_matches_the_scheduler():
    expected = render(compute())
    actual = FIXTURE.read_text(encoding="utf-8") if FIXTURE.exists() else ""
    if os.environ.get(WRITE_ENV):
        FIXTURE.write_text(expected, encoding="utf-8")
        return
    assert actual == expected, (
        "tests/fixtures/cron_field_parity.json no longer matches "
        "swarm.core.schedule_triggers.cron_matches. The scheduler's cron "
        "grammar changed and the calendar projection was not re-recorded, so "
        "the two will disagree about which days a routine runs. Re-record "
        f"with: {WRITE_ENV}=1 uv run pytest "
        "tests/core/test_cron_field_parity_fixture.py"
    )


def test_every_expression_is_falsifiable():
    """A recorded contract nobody can break is not a contract.

    Each expression must light at least one day in the grid, and must leave at
    least one dark. Without the second half, an expression that matched every
    day of the year would pass the parity check while proving nothing about the
    grammar feature it was filed to cover — the same unfailable-assertion shape
    this fixture exists to end.
    """
    payload = json.loads(FIXTURE.read_text(encoding="utf-8"))
    total = len(payload["grid"])
    for expression in payload["expressions"]:
        lit = payload["matches"][expression]
        assert lit, f"{expression!r} never fires in {YEAR}; it cannot discriminate"
        assert len(lit) < total, (
            f"{expression!r} fires on all {total} days of the grid, so this entry "
            "cannot detect a projection that lights up everything"
        )


def test_the_step_expressions_the_old_calendar_got_wrong_are_in_the_contract():
    """The specific shapes that were broken must be in the recorded set.

    Without this, a later edit could drop the very expressions that document
    the regression and the parity test would keep passing on a weaker contract.
    """
    payload = json.loads(FIXTURE.read_text(encoding="utf-8"))
    recorded = set(payload["expressions"])
    required = {
        "* * */2 * *",  # the step anchor
        "* * 1-10/3 * *",  # a step on a range, not on the wildcard
        "* * L * *",  # the last-day token
        "* * 1,15,L * *",  # the token mixed with plain days
        "* * 1 1-6 *",  # a month range
        "* * 1 */3 *",  # a month step
        "* * * * 7",  # the 7-as-Sunday alias
    }
    missing = required - recorded
    assert not missing, f"parity contract lost coverage for: {sorted(missing)}"