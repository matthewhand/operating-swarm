/**
 * The calendar view is a projection of the scheduler, and this test is the
 * contract that keeps the projection honest.
 *
 * `routineRunsOnDate` decides which day cells light up for a cron routine. The
 * scheduler in `src/swarm/core/schedule_triggers.py` decides which day it
 * actually fires. When those disagree, the operator is told the wrong day —
 * confidently, which is worse than being told nothing.
 *
 * They have disagreed. The projection used to carry its own hand-rolled copy of
 * the cron field grammar, and it was wrong three ways:
 *
 *   - a day-of-month step was tested as `dayNumber % step === 0` — modulo zero
 *     against a field whose minimum is 1 — so "every 2nd day" matched the *even*
 *     days while the scheduler produced the odd ones;
 *   - the month field parsed bare numbers only, so `1-6` and a step both
 *     evaluated to NaN and the routine was invisible in every month it ran;
 *   - the `L` last-day token, which `normalize_cron_expression` accepts, matched
 *     nothing at all.
 *
 * **The expectations are recorded from the scheduler, not transcribed from its
 * grammar.** `tests/fixtures/cron_field_parity.json` is written by
 * `tests/core/test_cron_field_parity_fixture.py`, which asks
 * `cron_matches()` itself and fails if the record drifts from the code. This
 * file consumes that record, so the two halves cannot disagree quietly: the
 * Python side notices a scheduler change, this side notices a projection
 * change, and neither one has to be trusted to describe the grammar correctly.
 *
 * The grid is a whole calendar year and the expressions are read from the
 * fixture, so coverage is not a list someone remembered to keep current — it is
 * whatever the fixture holds, and the fixture's own test asserts the record
 * still contains the shapes that were broken.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CalendarDay } from '../AgentCalendarView'
import { cronFieldValues, routineRunsOnDate } from '../AgentCalendarView'
import type { Routine } from '../../lib/routines'

const FIXTURE = join(process.cwd(), '../../tests/fixtures/cron_field_parity.json')

interface ParityFixture {
  grid: string[]
  expressions: string[]
  matches: Record<string, string[]>
}

const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as ParityFixture

/** A routine whose only schedule input is the cron expression under test. */
function cronRoutine(expression: string): Routine {
  return {
    id: `cron-${expression}`,
    agent_id: 'agent',
    name: 'cron',
    cron: expression,
    schedule: '',
    active: true,
  } as unknown as Routine
}

/**
 * The `CalendarDay` the view itself builds (`getCalendarDays`): local date key,
 * local day and month numbers, local weekday. Constructed from a local `Date`
 * rather than parsed as UTC, because that is what the view hands the predicate
 * and a UTC parse would shift the day across the grid for anyone west of
 * Greenwich.
 */
function calendarDay(isoDate: string): CalendarDay {
  const [year, month, day] = isoDate.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  const pad = (n: number) => String(n).padStart(2, '0')
  return {
    date,
    dateKey: `${year}-${pad(month)}-${pad(day)}`,
    dayNumber: day,
    monthNumber: month,
    monthName: date.toLocaleString('en-US', { month: 'short' }),
    weekday: date.toLocaleString('en-US', { weekday: 'short' }),
    dayOfWeek: date.getDay(),
    isToday: false,
  }
}

describe('the calendar projects the same days the scheduler fires', () => {
  it('reads a fixture that is not empty — a parity check over nothing passes', () => {
    expect(fixture.grid.length).toBeGreaterThan(300)
    expect(fixture.expressions.length).toBeGreaterThan(0)
    for (const expression of fixture.expressions) {
      expect(fixture.matches[expression], `no record for ${expression}`).toBeDefined()
    }
  })

  for (const expression of fixture.expressions) {
    it(`${expression} lights exactly the days the scheduler fires`, () => {
      const routine = cronRoutine(expression)
      const expected = new Set(fixture.matches[expression])
      const wrong: string[] = []

      for (const isoDate of fixture.grid) {
        const projected = routineRunsOnDate(routine, calendarDay(isoDate))
        if (projected !== expected.has(isoDate)) wrong.push(isoDate)
      }

      // Reported as the disagreeing days rather than as a count, because the
      // first one is what tells you which half is wrong.
      expect(wrong, `projection disagrees on ${wrong.length} day(s)`).toEqual([])
    })
  }
})

describe('cronFieldValues mirrors the scheduler field grammar', () => {
  it('anchors a step at the field minimum, not at modulo zero', () => {
    // The regression in isolation: day-of-month is 1-based, so a step of 2 is
    // 1, 3, 5 … 31. Testing `day % 2 === 0` produced the even days instead.
    expect([...cronFieldValues('*/2', 1, 31)]).toEqual([
      1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31,
    ])
  })

  it('applies a step to a range as well as to the wildcard', () => {
    expect([...cronFieldValues('1-10/3', 1, 31)]).toEqual([1, 4, 7, 10])
  })

  it('reads a month range and a month step', () => {
    expect([...cronFieldValues('1-6', 1, 12)]).toEqual([1, 2, 3, 4, 5, 6])
    expect([...cronFieldValues('*/3', 1, 12)]).toEqual([1, 4, 7, 10])
  })

  it('treats ? as a full range but never as a star', () => {
    expect([...cronFieldValues('?', 1, 12)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  })

  it('clamps to the field bounds and normalises a reversed range', () => {
    expect([...cronFieldValues('30-40', 0, 31)]).toEqual([30, 31])
    expect([...cronFieldValues('5-1', 1, 31)]).toEqual([1, 2, 3, 4, 5])
  })

  it('skips an unparseable chunk instead of throwing mid-render', () => {
    // The server rejects anything it cannot parse before it is stored, so the
    // only way to see one here is a hand-edited record. It must not take the
    // calendar down.
    expect([...cronFieldValues('1,nonsense,3', 1, 31)]).toEqual([1, 3])
    expect([...cronFieldValues('', 1, 31)]).toEqual([])
  })

  it('rejects a zero or negative step rather than looping forever', () => {
    expect([...cronFieldValues('*/0', 1, 31)]).toEqual([])
    expect([...cronFieldValues('*/-2', 1, 31)]).toEqual([])
  })
})