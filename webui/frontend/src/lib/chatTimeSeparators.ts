/**
 * Time separators for the transcript: one chrome row per LONG BREAK in a
 * conversation, derived from row timestamps.
 *
 * Why a separate derivation instead of folding this into the day/resume
 * markers: those answer "which calendar day is this row on", which is a
 * property of the row. This answers "how long was the silence before this
 * row", which is a property of the PAIR. A same-day four-hour gap is on one
 * day and has a four-hour gap, so it needs both facts and one derivation
 * cannot supply one label for both.
 *
 * The label is a pure function of the two server timestamps that bound the
 * gap. It is deliberately NOT a function of `Date.now()`: a separator that
 * re-reads the clock on every render drifts as the page stays open, so the
 * same transcript would show "4 hours" on load and "5 hours" an hour later.
 * Basing it on the gap itself means the label is identical on reload, on
 * re-render, and in the transcript the server hands back.
 *
 * #2053 — there is no visible label any more. The row renders as a rule, and
 * the duration survives as the separator's accessible name, which is the whole
 * reason the rule can be the only visible thing: a reader who cannot see it can
 * still be told the thread paused. `formatGapSeparatorLabel` is therefore not a
 * display string; read it as the phrasing of the spoken pause.
 *
 * Timezone: the label never renders a wall-clock time. It is a duration
 * between two absolute instants, which is timezone-free by construction and so
 * cannot disagree across a DST boundary or between two readers in different
 * zones. The one absolute value the row carries is the ISO instant in the
 * `<time datetime>` attribute, taken verbatim from the server's timestamp.
 *
 * Where the pause ends up is a SEPARATE question from where it comes from, and
 * it is answered in `interleaveTranscriptRows`. A pause that shares an anchor
 * with a day boundary does not draw a rule beside the day heading; it rides on
 * that boundary as `TranscriptBoundaryPause`, because the operator reported the
 * two-row result as redundant chrome.
 */

import { timelineMarkersFor, type TimelineMarker } from './chatTimeline'
import type { TranscriptSeparatorPref } from './responsivePrefs'

/** A long-break separator, anchored on the row that BEGINS the new stretch. */
export interface TranscriptTimeSeparator {
  /** Whole-hour duration of the gap. */
  gapMs: number
  /**
   * The pause, as a name a screen reader speaks. There is no visible text on
   * this row any more (#2053), so this string is the ONLY carrier of the fact
   * that the thread paused — remove it and the pause becomes invisible to
   * exactly the readers who cannot see the rule.
   */
  accessibleLabel: string
  /** The ISO instant of the row this separator precedes. */
  ts: string
}

/** A display item: a virtual marker, a virtual separator, or a real row. */
export interface TranscriptSeparatorRow {
  kind: 'time-separator'
  separator: TranscriptTimeSeparator
  /**
   * Keyed by the RAW transcript index, so a separator keeps its identity when
   * the render window widens and the same row stays the same row.
   */
  key: string
}

/**
 * A long break folded into a boundary that already exists.
 *
 * The operator's own report was that a day heading is "immediately followed by
 * a full-width divider" — two rules of chrome for one silence. This is the
 * smaller of the two: the day boundary cannot go (see `interleaveTranscriptRows`
 * for why it is the survivor), so the pause moves onto it instead of drawing a
 * rule of its own.
 *
 * `accessibleLabel` is the SEPARATOR'S OWN string, not a re-phrasing, so the
 * sentence a screen reader hears is unchanged by the fold. Only the carrier
 * moved: an element with no visible text to an element with a visible label, and
 * the pause went from the accessible name to the accessible description.
 */
export interface TranscriptBoundaryPause {
  /** Whole-hour duration of the folded break. */
  gapMs: number
  /** The pause, as a screen reader speaks it. */
  accessibleLabel: string
  /** The ISO instant of the boundary row the break opens into. */
  ts: string
}

/**
 * A virtual day/resume marker.
 *
 * `pause` is present ONLY when a long break was folded onto this boundary. It is
 * absent otherwise rather than `null`, so a marker with no pause keeps exactly
 * the item shape the walk always emitted and its keyed row does not churn.
 */
export interface TranscriptMarkerRow {
  kind: 'marker'
  marker: TimelineMarker
  key: string
  pause?: TranscriptBoundaryPause
}

export const MINUTE_MS = 60 * 1000
export const HOUR_MS = 60 * MINUTE_MS

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/**
 * Duration text for one gap, as it is SPOKEN.
 *
 * #2053 removed the visible `{n} hours since last message` line: it restated
 * what the day heading above it already said, carried no date, and — by its own
 * former `elapsed-hours` rationale — said least exactly where it was most visible,
 * on a narrow column. The words are gone; the duration is not, because a screen
 * reader user is the one reader the rule cannot reach. So the duration survives as
 * the separator's accessible name, and this function is where it is phrased.
 *
 * There is no longer a format choice here, and that is the point rather than an
 * oversight. The choice used to be a per-tier `elapsed-hours` / `elapsed-days`
 * pair, and both branches produced only the text this change deleted, so the
 * preference had nothing left to choose between — a setting whose options are
 * indistinguishable is a setting that lies about what it does. It is gone; see
 * `lib/responsivePrefs`, which is where it lived and which had no UI for it
 * either.
 *
 * Escalating to days is therefore now unconditional, and the old reason not to
 * escalate does not apply: `elapsed-hours` avoided `1 day 6 hours` because a
 * narrow column would WRAP it, and there is no column left to wrap. A screen
 * reader reads a phrase, not a line box, so the more precise phrasing is free
 * where the wrapped one was not.
 *
 * Still no wall-clock time, for the reason the module header gives: a duration
 * between two absolute instants cannot disagree across a DST boundary or between
 * two readers in different zones. A bare local time can do both.
 */
export function formatGapSeparatorLabel(gapMs: number): string {
  const hours = Math.floor(gapMs / HOUR_MS)
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  const parts: string[] = []
  if (days > 0) parts.push(plural(days, 'day'))
  if (restHours > 0) parts.push(plural(restHours, 'hour'))
  if (parts.length === 0) parts.push(plural(Math.max(hours, 1), 'hour'))
  return parts.join(' ')
}

function parseTs(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Separators for the render walk, keyed by the raw index of the row each one
 * precedes.
 *
 * Rules, each of which exists because the obvious alternative is wrong:
 *
 * - Only `user` / `assistant` rows carry and trigger a separator. A status or
 *   system row is chrome, so a five-minute wait around one is not a break in
 *   the conversation, and a separator above it would date a non-event.
 * - A status row does not BREAK a run either: it is skipped entirely, so the
 *   gap is measured between the two rows that actually spoke.
 * - The threshold is STRICT. A gap of exactly the threshold is not a break.
 * - A gap that runs backwards (clock skew, or two rows written out of order)
 *   is not a break and gets nothing.
 *
 * One entry per gap, by construction: `previous` is only ever advanced past a
 * row that participated, so a run of rows three seconds apart produces nothing.
 */
export function timeSeparatorsFor(
  rows: Array<{ role: string; ts?: string | null }>,
  pref: TranscriptSeparatorPref,
): Map<number, TranscriptTimeSeparator> {
  const separators = new Map<number, TranscriptTimeSeparator>()
  const thresholdMs = Math.max(1, Math.floor(pref.thresholdMinutes)) * MINUTE_MS
  let previousMs: number | null = null
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!row || (row.role !== 'user' && row.role !== 'assistant')) continue
    const ms = parseTs(row.ts)
    if (ms === null) continue
    if (previousMs !== null) {
      const gapMs = ms - previousMs
      if (gapMs > thresholdMs) {
        separators.set(i, {
          gapMs,
          // #2053: the row shows a rule and says nothing, so this name is the
          // only place the pause is stated. It names the pause in words rather
          // than as a bare duration, because "4 hours" alone does not say what
          // the 4 hours are.
          accessibleLabel: `Conversation paused for ${formatGapSeparatorLabel(gapMs)}`,
          ts: row.ts as string,
        })
      }
    }
    previousMs = ms
  }
  return separators
}

type DisplayItemAny = Record<string, any>

/**
 * One walk that emits day markers AND long-break separators, and never both at
 * one anchor.
 *
 * The collision, and which of the two survives it
 * -----------------------------------------------
 * At a raw index there may be a day marker (the calendar day changed), a resumed
 * marker (a same-day silence of two hours or more), a separator (the silence
 * passed the tier's threshold), or none. When two of those land on the same
 * anchor there is ONE silence, so the walk emits ONE boundary. Which one is not
 * symmetric, and the difference is what each row can say:
 *
 * - A separator SUPERSEDES a resumed marker. The resumed marker says "Resumed
 *   14:00" and the separator's accessible name says "Conversation paused for 5
 *   hours" — the separator carries strictly more, and the visible rule is what a
 *   glance reads. So the marker goes and nothing is lost.
 * - A separator FOLDS INTO a day marker instead of superseding it, because the
 *   day label is the only place the transcript says which calendar day a row is
 *   on, and the separator says nothing about dates in pixels. Drawing a second
 *   full-width rule under the day heading kept neither fact better; the
 *   operator's own report of the result was "Today" immediately followed by a
 *   divider, "redundant visual chrome". So the day boundary survives and absorbs
 *   the pause as accessible metadata (`TranscriptBoundaryPause`), which is
 *   exactly the information the removed rule carried.
 *
 * The earlier rationale in this module was that the two are "different facts",
 * and both were emitted on that basis. That rationale is SUPERSEDED by direct
 * operator feedback about how the pair looks; the facts are still both true and
 * both still carried, and the change is that one boundary now carries them
 * instead of two stacked rules.
 *
 * A divider never leads the walk, and that is what protects the accessible name
 * --------------------------------------------------------------------
 * Neither virtual kind can be the first entry of the returned list, for two
 * independent reasons that are checked rather than assumed:
 *
 *   - `timeSeparatorsFor` needs a measured gap, so its earliest index is 1.
 *   - `timelineMarkersFor` marks nothing on the first message row when there is
 *     no conversation above it, because a divider with nothing above it divides
 *     nothing.
 *
 * So a summary block anchored at the very start — the one display item that can
 * sit above transcript index 0 — gets `emit(0)`, which can only ever emit a
 * marker, and `timelineMarkersFor` has none for index 0 unless the caller passed
 * `rowsAbove`.
 *
 * `rowsAbove` is the window's count of unmounted rows above this slice, and it
 * is the one path by which a leading marker is legitimate: the rows above the
 * window are real conversation the reader is one click away from, and the window
 * notice above them already says so, so the marker at the head of the mounted
 * block dates something that genuinely has history under it. It still cannot put
 * a SEPARATOR there — that needs a measured gap, and the row that opened it is
 * not in the slice — and therefore cannot fold one there either, so a leading
 * marker never carries a pause it cannot substantiate.
 *
 * This matters because `accessibleLabel` is the ONLY carrier of the pause: it
 * was the visible `{n} hours since last message` line's replacement, and the
 * separator row says nothing in pixels. A separator that could lead would put
 * that label on a rule at the top of a freshly opened transcript, which is chrome
 * announcing a silence the reader cannot see the start of. Because a suppressed
 * divider is never derived in the first place there is nothing left behind to
 * orphan: no empty `role="separator"` holding a name for a rule that is not
 * drawn, and no `aria-activedescendant` in this transcript to dangle (there is
 * none — the transcript is not a composite widget). The pause is therefore never
 * lost, because a pause is never suppressed. What IS suppressed at the head of a
 * transcript is the day heading, which carries visible text rather than an
 * accessible name, so suppressing it takes its information with it rather than
 * leaving a label describing a rule that is not there.
 */
export function interleaveTranscriptRows(
  displayItems: DisplayItemAny[],
  rows: Array<{ role: string; ts?: string | null }>,
  pref: TranscriptSeparatorPref,
  now: Date = new Date(),
  rowsAbove = 0,
): Array<DisplayItemAny | TranscriptSeparatorRow | TranscriptMarkerRow> {
  const markers: Map<number, TimelineMarker> = timelineMarkersFor(rows, now, rowsAbove)
  const separators = timeSeparatorsFor(rows, pref)
  if (markers.size === 0 && separators.size === 0) return displayItems
  const out: Array<DisplayItemAny | TranscriptSeparatorRow | TranscriptMarkerRow> = []
  const emit = (raw: number) => {
    const separator = separators.get(raw)
    const marker = markers.get(raw)
    // The resumed marker is the one a separator replaces outright: same silence,
    // and the separator's name is the more useful of the two.
    const resumedSuperseded = Boolean(marker && separator && marker.kind === 'resumed')
    if (marker && !resumedSuperseded) {
      // A day boundary that shares its anchor with a long break emits ONE row.
      // The pause rides along on that row instead of on a rule of its own, and
      // is left off entirely when there is no break to fold.
      out.push(
        separator
          ? {
              kind: 'marker',
              marker,
              key: `tl-${raw}`,
              pause: {
                gapMs: separator.gapMs,
                accessibleLabel: separator.accessibleLabel,
                ts: separator.ts,
              },
            }
          : { kind: 'marker', marker, key: `tl-${raw}` },
      )
    }
    if (separator && (!marker || resumedSuperseded)) {
      out.push({ kind: 'time-separator', separator, key: `ts-gap-${raw}` })
    }
  }
  let raw = -1
  for (const item of displayItems) {
    if (item.kind === 'summary') {
      const start = Number(item.summary?.span?.start ?? 0)
      emit(start)
      out.push(item)
      raw = Math.max(raw, Number(item.summary?.span?.end ?? start))
      continue
    }
    raw += 1
    emit(raw)
    out.push(item)
  }
  return out
}
