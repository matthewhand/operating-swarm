/**
 * #1923 — long-break separators in the transcript.
 *
 * Contracts under test, each of which is a place the obvious implementation is
 * wrong:
 *
 * - One separator per GAP, never per message. A run of rows three seconds
 *   apart must produce nothing at all.
 * - The threshold is strict. A gap of exactly the threshold is not a break.
 * - The label is a pure function of the two timestamps that bound the gap, so
 *   the same transcript derives the same separators on a second call — which is
 *   what makes a reload indistinguishable from the first render.
 * - No wall-clock time in the label. A duration is timezone-free; a local time
 *   is not, and would disagree across a DST boundary.
 * - A separator is chrome: it enters the display walk, never `messages`, so
 *   turn-index math cannot see it.
 * - #2053: the row carries no visible text at all, so the duration survives
 *   only as the accessible name — and that name has to survive with it.
 */
import { describe, expect, it } from 'vitest'
import {
  formatGapSeparatorLabel,
  interleaveTranscriptRows,
  timeSeparatorsFor,
  HOUR_MS,
} from '../chatTimeSeparators'
import { dayLabelFor } from '../chatTimeline'
import {
  DEFAULT_TRANSCRIPT_SEPARATOR_PREFS,
  type TranscriptSeparatorPref,
} from '../responsivePrefs'

const HOURS = DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.desktop

/**
 * A fixture instant written as LOCAL calendar components — the reader's own
 * wall clock — and returned as the ISO string a server would have sent.
 *
 * Why not a literal `'2026-09-26T13:00:00Z'`: a `Z` timestamp is a UTC instant,
 * so the same literal names 23:00 on the 26th in a `+10:00` process and 06:00 on
 * the 26th in `-07:00`. Every "adjacent day" and "same day" claim in the walk
 * below is about the reader's CALENDAR, which is local by definition
 * (`timelineMarkersFor` compares `getFullYear/getMonth/getDate`), so the fixtures
 * have to say which local day they mean. Written this way a five-hour gap stays a
 * five-hour same-day gap, and 25 Sep 22:00 → 26 Sep 09:00 stays an eleven-hour
 * step across one local midnight, in whatever zone the run happens to start in.
 *
 * Under `TZ=UTC` this returns byte-identical strings to the literals it replaces
 * (the `.000` is dropped for the same reason the old fixtures had no
 * milliseconds), so nothing about the UTC expectations moved. The two describes
 * ABOVE the interleave walk still use absolute literals on purpose: they are
 * about durations and gaps only, and `timeSeparatorsFor` never reads a calendar
 * day, so pinning an offset there would assert something the code does not do.
 */
function localTs(y: number, m: number, d: number, H = 0, M = 0, S = 0): string {
  return new Date(y, m, d, H, M, S, 0).toISOString().replace(/\.000Z$/, 'Z')
}

function row(role: 'user' | 'assistant' | 'status', ts: string | null, text = 'x') {
  return { key: `${role}-${ts}-${text}`, role, ts, text, streaming: false }
}

describe('a gap over the threshold gets exactly one separator', () => {
  it('marks a four-hour silence between two rows', () => {
    const separators = timeSeparatorsFor(
      [
        row('user', '2026-09-26T09:00:00Z', 'a'),
        row('assistant', '2026-09-26T13:30:00Z', 'b'),
      ],
      HOURS,
    )
    expect(separators.size).toBe(1)
    const separator = separators.get(1)
    expect(separator?.gapMs).toBe(4 * HOUR_MS + 30 * 60 * 1000)
    expect(separator?.ts).toBe('2026-09-26T13:30:00Z')
  })

  it('marks nothing at all for a run of rows three seconds apart', () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      row(i % 2 === 0 ? 'user' : 'assistant', `2026-09-26T09:00:${String(i * 3).padStart(2, '0')}Z`),
    )
    expect(timeSeparatorsFor(rows, HOURS).size).toBe(0)
  })

  it('marks one separator for the one gap in a run, not one per row after it', () => {
    const separators = timeSeparatorsFor(
      [
        row('user', '2026-09-26T09:00:00Z', 'a'),
        row('assistant', '2026-09-26T13:00:00Z', 'b'),
        row('user', '2026-09-26T13:00:04Z', 'c'),
        row('assistant', '2026-09-26T13:00:09Z', 'd'),
      ],
      HOURS,
    )
    expect([...separators.keys()]).toEqual([1])
  })

  it('does not treat a gap of exactly the threshold as a break', () => {
    expect(
      timeSeparatorsFor(
        [
          row('user', '2026-09-26T09:00:00Z', 'a'),
          row('assistant', '2026-09-26T10:00:00Z', 'b'),
        ],
        HOURS,
      ).size,
    ).toBe(0)
    // One millisecond past it is a break.
    expect(
      timeSeparatorsFor(
        [
          row('user', '2026-09-26T09:00:00.000Z', 'a'),
          row('assistant', '2026-09-26T10:00:00.001Z', 'b'),
        ],
        HOURS,
      ).size,
    ).toBe(1)
  })

  it('marks nothing for a gap that runs backwards', () => {
    // Clock skew between writers, or two rows persisted out of order. This is
    // not a break in the conversation and must not be dressed as one.
    expect(
      timeSeparatorsFor(
        [
          row('user', '2026-09-26T13:00:00Z', 'a'),
          row('assistant', '2026-09-26T09:00:00Z', 'b'),
        ],
        HOURS,
      ).size,
    ).toBe(0)
  })

  it('measures the gap between the rows that spoke, not around a status row', () => {
    // A status row is chrome. Two assistant rows five seconds apart with a
    // status row between them were still one exchange.
    expect(
      timeSeparatorsFor(
        [
          row('user', '2026-09-26T09:00:00Z', 'a'),
          row('status', '2026-09-26T09:30:00Z', 'working'),
          row('assistant', '2026-09-26T09:00:05Z', 'b'),
        ],
        HOURS,
      ).size,
    ).toBe(0)
  })

  it('does not hang a separator on a status row that follows a long gap', () => {
    const separators = timeSeparatorsFor(
      [
        row('user', '2026-09-26T09:00:00Z', 'a'),
        row('assistant', '2026-09-26T14:00:00Z', 'b'),
        row('status', '2026-09-26T20:00:00Z', 'notice'),
      ],
      HOURS,
    )
    expect([...separators.keys()]).toEqual([1])
  })

  it('honours a threshold the operator raised', () => {
    const sixHours: TranscriptSeparatorPref = { thresholdMinutes: 360 }
    const rows = [
      row('user', '2026-09-26T09:00:00Z', 'a'),
      row('assistant', '2026-09-26T13:00:00Z', 'b'),
    ]
    expect(timeSeparatorsFor(rows, sixHours).size).toBe(0)
    expect(timeSeparatorsFor(rows, { thresholdMinutes: 239 }).size).toBe(1)
  })

  it('ignores rows with no usable timestamp rather than marking them', () => {
    expect(
      timeSeparatorsFor(
        [
          row('user', '2026-09-26T09:00:00Z', 'a'),
          row('assistant', null, 'b'),
          row('user', 'not-a-date', 'c'),
          row('assistant', '2026-09-26T09:00:05Z', 'd'),
        ],
        HOURS,
      ).size,
    ).toBe(0)
  })
})

describe('the duration is a spoken fact, not visible text', () => {
  /*
   * #2053. This block used to read
   *
   *   expect(formatGapSeparatorLabel(4 * HOUR_MS, NARROW.format))
   *     .toBe('4 hours since last message')
   *
   * and to run the same six gaps twice, once per tier format, because the two
   * formats disagreed about escalation. That is what changed, and the change is
   * not "the string got shorter":
   *
   *   - the tier format is GONE. Both branches produced only the visible line
   *     this issue deleted, so the preference had nothing left to choose
   *     between; it is a setting whose options are indistinguishable, which is
   *     a setting that lies about what it does. Regrouping these six gaps by
   *     the property each one actually pins (the one-hour floor, day
   *     escalation, exact parts) is the same coverage expressed against the
   *     surface that survived, and it is why the numbers below are unchanged:
   *     every gap the old assertions checked is still checked, at the same
   *     value, and one of them is now the ONLY answer rather than one of two.
   *   - the string lost ` since last message` because that clause is what
   *     named the day-relative anchor the day heading already provides, and
   *     kept the duration because this string is now the separator's
   *     ACCESSIBLE NAME, and it is the only thing that tells a screen-reader
   *     user the thread paused. The assertion that carries that is below, in
   *     `carries a name a screen reader can announce` and in the rendered-DOM
   *     test that reads the same string off a real `aria-label`.
   */
  it('never renders a clock time, at any duration', () => {
    // A local-time label reads differently either side of a DST change and
    // differently again in another zone. A duration cannot, which is why the
    // separator does not have one.
    for (const gap of [HOUR_MS, 5 * HOUR_MS, 30 * HOUR_MS, 400 * HOUR_MS]) {
      expect(formatGapSeparatorLabel(gap)).not.toMatch(/\d{1,2}:\d{2}/)
    }
  })

  it('reads in whole hours below a day', () => {
    expect(formatGapSeparatorLabel(HOUR_MS + 1)).toBe('1 hour')
    expect(formatGapSeparatorLabel(4 * HOUR_MS)).toBe('4 hours')
    expect(formatGapSeparatorLabel(23 * HOUR_MS)).toBe('23 hours')
  })

  it('escalates to days and hours once the break passes a day', () => {
    // Unconditional now. The old `elapsed-hours` tier avoided this phrasing
    // because a narrow column would WRAP it, and there is no column left: the
    // duration is spoken, and a spoken phrase has no line box to wrap.
    expect(formatGapSeparatorLabel(24 * HOUR_MS)).toBe('1 day')
    expect(formatGapSeparatorLabel(30 * HOUR_MS)).toBe('1 day 6 hours')
    expect(formatGapSeparatorLabel(49 * HOUR_MS)).toBe('2 days 1 hour')
  })

  it('rounds a sub-hour gap up to one hour rather than saying zero', () => {
    // A separator exists only past the threshold, so this only fires for a
    // threshold below an hour — and "0 hours since last message" is a fact that
    // reads as a bug. The floor has to hold at any threshold.
    expect(formatGapSeparatorLabel(1)).toBe('1 hour')
    expect(formatGapSeparatorLabel(59 * 60 * 1000)).toBe('1 hour')
  })

  it('drops the "since last message" clause, which the day heading already says', () => {
    // The duplication the issue is about, asserted on the function rather than
    // on a rendered row: with the clause gone the two rows on a paused day no
    // longer state the same moment twice.
    expect(formatGapSeparatorLabel(22 * HOUR_MS)).not.toContain('since')
    expect(formatGapSeparatorLabel(22 * HOUR_MS)).toBe('22 hours')
  })

  it('derives the same separator twice, so a re-read cannot drift', () => {
    const rows = [
      row('user', '2026-09-26T09:00:00Z', 'a'),
      row('assistant', '2026-09-26T13:07:00Z', 'b'),
    ]
    const first = timeSeparatorsFor(rows, HOURS)
    const second = timeSeparatorsFor(rows, HOURS)
    expect([...second.entries()]).toEqual([...first.entries()])
    // Not a `label` field any more — the same exact-duration assertion, read
    // off the string that is actually carried.
    expect(second.get(1)?.accessibleLabel).toBe('Conversation paused for 4 hours')
  })

  it('carries a name a screen reader can announce, and it says the pause', () => {
    const separator = timeSeparatorsFor(
      [
        row('user', '2026-09-26T09:00:00Z', 'a'),
        row('assistant', '2026-09-26T13:07:00Z', 'b'),
      ],
      HOURS,
    ).get(1)
    // The pause in words, then the duration. A bare "4 hours" would be true and
    // useless; this is the claim that #2053's removal of the visible line would
    // otherwise have deleted outright.
    expect(separator?.accessibleLabel).toBe('Conversation paused for 4 hours')
  })

  it('has no field left to render as visible text', () => {
    // The structural half: a re-added `label` would render a second line of
    // chrome with no test above failing, because the string assertions only
    // look at the accessible name. Asserting the shape closes that door.
    const separator = timeSeparatorsFor(
      [
        row('user', '2026-09-26T09:00:00Z', 'a'),
        row('assistant', '2026-09-26T13:07:00Z', 'b'),
      ],
      HOURS,
    ).get(1) as unknown as Record<string, unknown>
    expect(Object.keys(separator ?? {}).sort()).toEqual(['accessibleLabel', 'gapMs', 'ts'])
  })
})

describe('the walk interleaves separators without claiming a turn', () => {
  const items = (messages: any[]) => messages.map((message) => ({ kind: 'message', message }))
  // 21:00 on the 26th in the reader's own zone, so "Today" means the same local
  // day the fixtures above are on. (A bare `'2026-09-26T21:00:00'` is already a
  // local instant; it is spelled out here so the two cannot drift apart.)
  const NOW = new Date(2026, 8, 26, 21, 0, 0, 0)

  it('puts the separator immediately above the row the gap leads into', () => {
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 13), 'b'),
    ]
    const out = interleaveTranscriptRows(items(messages), messages, HOURS, NOW)
    // No leading day marker: the transcript opens with the first message, and
    // the one divider in it sits where the silence does.
    expect(out.map((entry: any) => entry.kind)).toEqual([
      'message',
      'time-separator',
      'message',
    ])
  })

  it('leaves every real row on its original transcript index', () => {
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 13), 'b'),
      row('user', localTs(2026, 8, 26, 13, 0, 3), 'c'),
    ]
    const out = interleaveTranscriptRows(items(messages), messages, HOURS, NOW)
    // Walking the display list and counting only message items must reproduce
    // the index each row holds in the transcript. This is the invariant that
    // keeps "compress to here" and edit numbering pointing at the right turn
    // once separators exist.
    let raw = -1
    const seen: number[] = []
    for (const entry of out as any[]) {
      if (entry.kind !== 'message') continue
      raw += 1
      seen.push(raw)
    }
    expect(seen).toEqual([0, 1, 2])
  })

  it('does not double up with a resumed divider for the same gap', () => {
    // A four-hour same-day silence satisfies both rules. Emitting both would
    // put two dividers in one gap, which is the same problem as a divider per
    // message. The opener's day marker is gone from the top of the walk now, so
    // the assertion is both halves at once: exactly one divider for this
    // transcript, and it is the separator rather than a resumed marker.
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 14), 'b'),
    ]
    const out = interleaveTranscriptRows(items(messages), messages, HOURS, NOW)
    const chrome = out.filter((entry: any) => entry.kind !== 'message') as Array<any>
    expect(chrome).toHaveLength(1)
    expect(chrome[0].kind).toBe('time-separator')
    // And the name that IS the whole of what the pause says is still on it.
    expect(chrome[0].separator.accessibleLabel).toBe('Conversation paused for 5 hours')
  })

  /*
   * SUPERSEDED — this block replaced an assertion that read
   *
   *   expect(chrome.map((entry: any) => entry.kind)).toEqual(['marker', 'time-separator'])
   *
   * under the title "keeps the day marker AND the separator, because they are
   * different facts". The premise — that two boundaries in one silence are two
   * facts worth two rules of chrome — is OBSOLETE, and the operator's own UX
   * feedback is the reason, not a preference of this change:
   *
   *   "Today day divider immediately followed by a full-width divider:
   *    redundant visual chrome."
   *
   * What is NOT obsolete, and what the assertions below still hold the change
   * to, is the property that assertion was protecting: the day label must not
   * be lost. That is the reason the SURVIVING row is the marker and not the
   * separator. The day label is the only place in the whole transcript that
   * says which calendar day a row is on — the separator deliberately says
   * nothing about dates in pixels — so dropping it to save one rule would trade
   * visible information for tidiness. The pause moves the other way: it was
   * never visible, only an accessible name, so folding it into the surviving
   * boundary loses nothing a reader could see and keeps everything a screen
   * reader could hear.
   */
  it('draws ONE boundary at an adjacent-day + long-break anchor, keeping the day', () => {
    const messages = [
      row('user', localTs(2026, 8, 25, 22), 'a'),
      row('assistant', localTs(2026, 8, 26, 9), 'b'),
    ]
    const out = interleaveTranscriptRows(items(messages), messages, HOURS, NOW)
    const chrome = out.filter((entry: any) => entry.kind !== 'message') as Array<any>
    // ONE boundary, not two. This is the regression: before the fold this array
    // was ['marker', 'time-separator'].
    expect(chrome).toHaveLength(1)
    expect(chrome[0].kind).toBe('marker')
    expect(chrome[0].marker.kind).toBe('day')
    // And the day attribution is intact — the whole reason the marker survives
    // instead of the separator.
    expect(chrome[0].marker.label).toBe(dayLabelFor(new Date(localTs(2026, 8, 26, 9)), NOW))
    expect(chrome[0].marker.label).toBe('Today')
    // No orphan rule anywhere in the walk: not a second divider, and not a
    // separator left behind at some other index either.
    expect(out.filter((entry: any) => entry.kind === 'time-separator')).toHaveLength(0)
    // The boundary still sits above the SAME row, and that row is not the first
    // in the walk — which is what makes it a boundary rather than a heading.
    const walk = out as any[]
    const target = walk.findIndex((entry) => entry.kind === 'message' && entry.message.text === 'b')
    expect(target).toBe(2)
    expect(walk.slice(0, target).map((entry) => entry.kind)).toEqual(['message', 'marker'])
  })

  it('folds the pause onto that one boundary as accessible metadata, not as chrome', () => {
    const messages = [
      row('user', localTs(2026, 8, 25, 22), 'a'),
      row('assistant', localTs(2026, 8, 26, 9), 'b'),
    ]
    const out = interleaveTranscriptRows(items(messages), messages, HOURS, NOW) as any[]
    const boundary = out.find((entry) => entry.kind === 'marker' && entry.marker.kind === 'day')
    // The duration is not deleted with the rule; it moves onto the surviving row
    // as the same string the separator's accessible name used to be, so a screen
    // reader still hears that the thread paused and for how long.
    expect(boundary.pause).toEqual({
      gapMs: 11 * HOUR_MS,
      accessibleLabel: 'Conversation paused for 11 hours',
      ts: localTs(2026, 8, 26, 9),
    })
    // The stable key is the raw index, unchanged: a separator is gone but the
    // boundary it collided with keeps the identity it always had.
    expect(boundary.key).toBe('tl-1')
  })

  it('adds no pause metadata to a day boundary that has no long break', () => {
    // A short step across midnight is still a day boundary and still one row —
    // there is just nothing to fold, so the item must be byte-identical to what
    // the walk emitted before the fold existed. A `pause: null` on every marker
    // would churn every keyed row in the transcript for no reader.
    const messages = [
      row('user', localTs(2026, 8, 25, 23, 59, 30), 'a'),
      row('assistant', localTs(2026, 8, 26, 0, 0, 10), 'b'),
    ]
    const out = interleaveTranscriptRows(items(messages), messages, HOURS, NOW) as any[]
    const boundaries = out.filter((entry) => entry.kind === 'marker')
    expect(boundaries).toHaveLength(1)
    expect(Object.keys(boundaries[0]).sort()).toEqual(['key', 'kind', 'marker'])
    expect(boundaries[0].marker.kind).toBe('day')
  })

  it('still lets the separator own a same-day long gap, where no day is at stake', () => {
    // The asymmetry with the block above is deliberate and is the reason the two
    // cases are not one rule. A same-day silence has no day label to protect, so
    // the separator is the boundary that carries strictly more (it names the
    // pause, "Resumed 14:00" does not) and it keeps doing so.
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 14), 'b'),
    ]
    const out = interleaveTranscriptRows(items(messages), messages, HOURS, NOW) as any[]
    const chrome = out.filter((entry) => entry.kind !== 'message')
    expect(chrome.map((entry) => entry.kind)).toEqual(['time-separator'])
    expect(chrome[0].separator.accessibleLabel).toBe('Conversation paused for 5 hours')
  })

  it('never folds a pause onto a window-head boundary, which has no measured gap', () => {
    // The render window hands the walk a SLICE, and `rowsAbove` is how it says
    // there is real conversation above that slice. It is not a measurement: the
    // row that opened any pause is not in the slice, so a boundary at the head of
    // a mounted block must date the block and nothing more. Folding a pause there
    // would be a claim the reader cannot check from the screen, which is exactly
    // what the `rowsAbove` contract in `chatTimeline` rules out.
    const messages = [
      row('user', localTs(2026, 8, 25, 22), 'a'),
      row('assistant', localTs(2026, 8, 26, 9), 'b'),
      row('user', localTs(2026, 8, 26, 9, 0, 20), 'c'),
    ]
    const windowed = interleaveTranscriptRows(
      items(messages),
      messages,
      HOURS,
      NOW,
      4,
    ) as any[]
    // The head marker is present because rowsAbove says the block has history
    // under it — and it carries no pause, because nothing above it was measured.
    expect(windowed[0].kind).toBe('marker')
    expect(windowed[0].key).toBe('tl-0')
    expect(Object.keys(windowed[0]).sort()).toEqual(['key', 'kind', 'marker'])
    // And the day boundary further down still folds its own measured pause, so
    // "no pause at the window head" did not become "no pause anywhere".
    const folded = windowed.filter((entry) => entry.kind === 'marker' && entry.pause)
    expect(folded).toHaveLength(1)
    expect(folded[0].key).toBe('tl-1')
  })

  it('anchors on the summary block when the gap opens into one', () => {
    // A summary is anchored on the span it covers, so the separator for the
    // break belongs above the block — otherwise the block would appear to be
    // part of the silence it summarises. The message above the gap is what makes
    // the separator a divider rather than a heading.
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 13), 'b'),
    ]
    const summary = { kind: 'summary', summary: { id: 1, span: { start: 1, end: 1 } } }
    const out = interleaveTranscriptRows(
      [{ kind: 'message', message: messages[0] }, summary],
      messages,
      HOURS,
      NOW,
    )
    expect(out.map((entry: any) => entry.kind)).toEqual([
      'message',
      'time-separator',
      'summary',
    ])
  })

  it('returns the input untouched when there is nothing to interleave', () => {
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', '2026-09-26T09:00:04Z', 'b'),
    ]
    const input = items(messages)
    // Same reference, not an equal copy: no work, no new array, no new keys.
    expect(interleaveTranscriptRows(input, [], HOURS, NOW)).toBe(input)
  })

  it('keys a separator by transcript index so it survives a window widening', () => {
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 13), 'b'),
    ]
    const out = interleaveTranscriptRows(items(messages), messages, HOURS, NOW) as any[]
    expect(out.find((entry) => entry.kind === 'time-separator').key).toBe('ts-gap-1')
  })
})
