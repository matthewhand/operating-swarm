/**
 * The head divider: the derivation, over the shapes that can reach the head.
 *
 * Why this file is separate from the #1274 and #1923 suites
 * -------------------------------------------------------
 * Those pin the boundaries themselves — a day change, a long silence, the
 * window boundary — and their content is unchanged. What this file pins is the
 * one rule that decides whether a marker exists at index 0 at all, over
 * combinations of transcript shape and caller that neither of them varies: a
 * status row above the first message, rows with unparseable timestamps, a
 * summary block anchored on the first row, and `rowsAbove` in both states.
 *
 * The condition, stated once so the tests can be read as checks of it
 * ----------------------------------------------------------------
 * `timelineMarkersFor` marks the first message row only when `rowsAbove` says
 * there is conversation above it. "No preceding message" is the condition, and
 * "not the initial paint" is the one rejected — because the walk re-runs on
 * hydration, on reload, on a window widening and on any re-render, so an
 * initial-paint rule would make the same transcript render differently
 * depending on when it was first read, and would pop a divider in under the
 * reader the moment their first message arrived.
 */
import { describe, expect, it } from 'vitest'
import { timelineMarkersFor, type TimelineRow } from '../chatTimeline'
import { interleaveTranscriptRows } from '../chatTimeSeparators'
import {
  DEFAULT_TRANSCRIPT_SEPARATOR_PREFS,
  type TranscriptSeparatorPref,
} from '../responsivePrefs'

const NOW = new Date('2026-09-26T21:00:00Z')
const PREF: TranscriptSeparatorPref = DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.desktop

/** `[role, ts]` rows, so each case reads as the transcript it describes. */
function rows(...specs: Array<[TimelineRow['role'], string | null]>): TimelineRow[] {
  return specs.map(([role, ts], i) => ({ role, ts, key: `k${i}`, text: `${role}${i}` }))
}

const messageItems = (messages: TimelineRow[]) =>
  messages.map((message, i) => ({ kind: 'message', message, rawIndex: i }))

describe('the first message row is marked only when something is above it', () => {
  it('marks nothing for a whole conversation, whatever the rows look like', () => {
    const shapes: Array<[string, TimelineRow[]]> = [
      ['two rows in one afternoon', rows(['user', '2026-09-26T13:00:00Z'], ['assistant', '2026-09-26T13:00:20Z'])],
      ['one row only', rows(['user', '2026-09-26T13:00:00Z'])],
      ['one row from yesterday', rows(['user', '2026-09-25T22:00:00Z'])],
      ['a row from three days ago', rows(['user', '2026-09-23T08:00:00Z'])],
      ['a status row above the first message', rows(
        ['status', '2026-09-26T08:00:00Z'],
        ['user', '2026-09-26T13:00:00Z'],
      )],
      ['an unreadable first timestamp', rows(
        ['user', null],
        ['assistant', '2026-09-26T13:00:00Z'],
      )],
      ['an unparseable first timestamp', rows(
        ['user', 'not-a-date'],
        ['assistant', '2026-09-26T13:00:00Z'],
      )],
      ['everything unreadable', rows(['user', null], ['assistant', 'not-a-date'])],
    ]
    for (const [name, shape] of shapes) {
      expect(
        [...timelineMarkersFor(shape, NOW).keys()],
        `${name} was marked at the head`,
      ).toEqual([])
    }
  })

  it('marks the first mounted row when rowsAbove says there are rows above it', () => {
    const shape = rows(['user', '2026-09-25T11:00:00Z'], ['assistant', '2026-09-25T11:00:05Z'])
    for (const rowsAbove of [1, 3, 4000]) {
      const markers = timelineMarkersFor(shape, NOW, rowsAbove)
      expect([...markers.keys()], `rowsAbove=${rowsAbove}`).toEqual([0])
      expect(markers.get(0), `rowsAbove=${rowsAbove}`).toMatchObject({ kind: 'day' })
    }
  })

  it('agrees with itself about whether rowsAbove is zero', () => {
    // `rowsAbove` is a count and only its presence is read, so a window that
    // computes it from a stale index cannot quietly turn "there are rows above"
    // into "there are none" without the shape changing — and the only shape that
    // does that is the empty slice.
    const empty: TimelineRow[] = []
    expect(timelineMarkersFor(empty, NOW, 5).size).toBe(0)
    expect(timelineMarkersFor(empty, NOW).size).toBe(0)
  })

  it('keeps marking every boundary below the head, whichever head it has', () => {
    // The suppression is positional and only positional: it must not consume the
    // boundaries. Same rows, both `rowsAbove`, and the set of marked indices
    // below 0 is identical.
    const across = rows(
      ['user', '2026-09-24T09:00:00Z'],
      ['assistant', '2026-09-25T09:00:10Z'],
      ['user', '2026-09-26T09:00:20Z'],
    )
    expect([...timelineMarkersFor(across, NOW).keys()]).toEqual([1, 2])
    expect([...timelineMarkersFor(across, NOW, 4).keys()]).toEqual([0, 1, 2])
  })
})

describe('a walk never begins with a divider it cannot justify', () => {
  it('emits nothing above a summary block that covers the whole opening', () => {
    // The one display item that can sit above transcript index 0. A marker above
    // it would be at the very top of the transcript with nothing above THAT, and
    // a summary covering both rows has no row after it to date.
    const shape = rows(
      ['user', '2026-09-24T09:00:00Z'],
      ['assistant', '2026-09-26T13:00:00Z'],
    )
    const items = [
      { kind: 'summary', summary: { id: 1, span: { start: 0, end: 1 } } },
    ]
    const out = interleaveTranscriptRows(items as any, shape, PREF, NOW) as any[]
    expect(out.map((entry) => entry.kind)).toEqual(['summary'])
  })

  it('leaves a leading summary block as the first entry of the walk', () => {
    const shape = rows(
      ['user', '2026-09-24T09:00:00Z'],
      ['assistant', '2026-09-26T13:00:00Z'],
    )
    // The summary covers ONLY row 0, so row 1 follows it and the 2-day gap
    // opens into row 1 — a boundary above a row that has the block above it, so
    // it divides rather than heads. The block itself stays first.
    //
    // RESTATED: this used to expect `['summary', 'marker', 'time-separator',
    // 'message']`. The day marker and the separator describe ONE silence, and the
    // operator reported the pair as redundant chrome ("Today" immediately followed
    // by a full-width divider), so they are one row now. The boundary that
    // survives is the DAY one — it is the only place the transcript says which
    // calendar day a row is on — and it absorbs the pause, so nothing the two rows
    // said between them is now missing.
    const items = [
      { kind: 'summary', summary: { id: 1, span: { start: 0, end: 0 } } },
      { kind: 'message', message: shape[1] },
    ]
    const out = interleaveTranscriptRows(items as any, shape, PREF, NOW) as any[]
    expect(out.map((entry) => entry.kind)).toEqual(['summary', 'marker', 'message'])
    // The boundary still carries the pause, so folding it did not drop it.
    expect(out[1].marker.kind).toBe('day')
    expect(out[1].pause?.accessibleLabel).toBe('Conversation paused for 2 days 4 hours')
  })

  it('produces the same list whether it is asked twice or under a new clock', () => {
    // The property an initial-paint rule could not hold: re-derivation is a pure
    // function of the rows. Compared on the walk's SHAPE — kinds and keys — and
    // not on the marker labels, because a day label is deliberately relative to
    // the clock the walk was handed (`Yesterday` today, a full date next week).
    // That is the day label's job, and it is a different claim from this one. The
    // long-break separator's accessible name IS clock-free and is compared whole,
    // which is what makes the pause assertion stronger than the date one.
    const shape = rows(
      ['user', '2026-09-24T09:00:00Z'],
      ['assistant', '2026-09-25T09:00:10Z'],
      ['user', '2026-09-26T09:00:20Z'],
    )
    const items = messageItems(shape)
    const shapeOf = (list: readonly unknown[]) =>
      list.map((entry: any) => [entry.kind, entry.key, entry.separator?.accessibleLabel])
    for (const rowsAbove of [0, 2]) {
      const first = interleaveTranscriptRows(items, shape, PREF, NOW, rowsAbove)
      const second = interleaveTranscriptRows(items, shape, PREF, NOW, rowsAbove)
      const later = interleaveTranscriptRows(
        items,
        shape,
        PREF,
        new Date('2026-10-30T04:00:00Z'),
        rowsAbove,
      )
      expect(shapeOf(second), `rowsAbove=${rowsAbove}`).toEqual(shapeOf(first))
      expect(shapeOf(later), `rowsAbove=${rowsAbove}`).toEqual(shapeOf(first))
    }
  })

  it('hands back the input itself when there is nothing to interleave', () => {
    // Same reference, not an equal copy: a conversation in one afternoon with no
    // window does no work at all now that its head carries no marker.
    const shape = rows(['user', '2026-09-26T13:00:00Z'], ['assistant', '2026-09-26T13:00:20Z'])
    const items = messageItems(shape)
    expect(interleaveTranscriptRows(items, shape, PREF, NOW)).toBe(items)
  })
})