/**
 * #1274 — timeline markers: day boundaries + session resumes, derived at
 * render time from row `ts` values. Virtual rows only — nothing persisted,
 * no server/schema change, and turn-index math skips them because they are
 * never inserted into the message list (they are interleaved at render).
 */

export const SESSION_RESUME_GAP_MS = 2 * 60 * 60 * 1000

/** A virtual marker row to render between real messages. */
export interface TimelineMarker {
  kind: 'day' | 'resumed'
  /** 'day': friendly date label ('Today', 'Yesterday', 'Mon 23 Sep 2026'). */
  /** 'resumed': `Resumed HH:MM` — same-day re-open after a gap. */
  label: string
  /** ISO timestamp of the boundary row the marker points at. */
  ts: string
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

/** 'Today' / 'Yesterday' / locale-aware short form for older days. */
export function dayLabelFor(ts: Date, now: Date = new Date()): string {
  const day = startOfDay(ts)
  const today = startOfDay(now)
  const yesterday = today - 24 * 60 * 60 * 1000
  if (day === today) return 'Today'
  if (day === yesterday) return 'Yesterday'
  return ts.toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

/** `Resumed HH:MM` (24h, deterministic across locales) for a same-day re-open. */
export function resumedLabelFor(ts: Date): string {
  const hhmm = ts.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  return `Resumed ${hhmm}`
}

/** The narrowest shape the derivation reads: a role and the instant it happened. */
export type TimelineRow = { role: string; ts?: string | null }

/**
 * Markers for the render walk. Rules:
 * - Between consecutive message rows: a different calendar day → day marker;
 *   otherwise a gap ≥ SESSION_RESUME_GAP_MS → resumed-time divider.
 * - Status/notice rows (role 'status' etc.) never trigger or carry markers.
 * - The FIRST message row is marked ONLY when `rowsAbove` says there are message
 *   rows above it. See "no preceding message" below.
 *
 * Why "no preceding message" and not "not the initial paint"
 * ----------------------------------------------------------
 * The derivation has to be a pure function of the row timestamps, because a
 * transcript is derived and re-read: hydration, a reload, a window widening, a
 * re-render minutes later. Render history cannot answer that question honestly.
 * An initial paint is not a property of the conversation, it is a property of
 * the moment the component happened to mount, so the same conversation would read
 * differently depending on whether it was opened empty and filled in afterwards
 * or opened already loaded — and the chrome would POP: a divider arriving under
 * the reader the moment their first message lands is worse than the divider the
 * requirement was about. "No preceding message" is a fact about the transcript,
 * and it survives every re-derivation.
 *
 * The case the rejected condition answers differently is covered rather than
 * wished away: a chat opened at 3am whose first message is from yesterday has a
 * preceding PERIOD but no preceding MESSAGE. It opens with no divider, because
 * "Yesterday" at the top of a transcript is a period label with nothing behind
 * it — which is the whole of what the operator asked to stop.
 *
 * `rowsAbove`, and why it is a parameter at all
 * ----------------------------------------------
 * The walk is fed the render WINDOW's slice of rows, so the first row it sees is
 * not necessarily the first row of the conversation — when a window is engaged
 * the rows above it exist and are simply not mounted. Deciding "is there a
 * message above this?" from the slice alone would answer "no" for those, and
 * would drop the marker that dates the top of a mounted block. The count is
 * passed in rather than inferred, so the answer comes from the transcript rather
 * than from the shape of the slice the caller happened to hand over.
 *
 * This is deliberately NOT symmetric with the long-break separator, which is
 * suppressed at a window edge. The two answer different questions and the
 * evidence for each differs: a separator needs a MEASURED pause between two
 * visible rows, and the row that opened the gap is not on screen, so there is
 * nothing to measure against — inventing one would be a claim the reader cannot
 * check. A day marker needs only the one row's own `ts`, which is right there,
 * and the window notice above it already tells the reader that rows are hidden;
 * so at a window edge the marker stays and dates the block, and at the top of a
 * whole conversation it goes, because there is nothing above it to divide.
 */
export function timelineMarkersFor(
  rows: TimelineRow[],
  now: Date = new Date(),
  rowsAbove = 0,
): Map<number, TimelineMarker> {
  const markers = new Map<number, TimelineMarker>()
  let prevMessage: Date | null = null
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const isMessage = row.role === 'user' || row.role === 'assistant'
    if (!isMessage || !row.ts) continue
    const ts = new Date(row.ts)
    if (Number.isNaN(ts.getTime())) continue
    if (!prevMessage) {
      // Only a row that genuinely has conversation above it opens with a day
      // marker. `rowsAbove > 0` is the window telling us there is.
      if (rowsAbove > 0) {
        markers.set(i, { kind: 'day', label: dayLabelFor(ts, now), ts: row.ts })
      }
    } else if (!sameDay(prevMessage, ts)) {
      markers.set(i, { kind: 'day', label: dayLabelFor(ts, now), ts: row.ts })
    } else if (ts.getTime() - prevMessage.getTime() >= SESSION_RESUME_GAP_MS) {
      markers.set(i, { kind: 'resumed', label: resumedLabelFor(ts), ts: row.ts })
    }
    prevMessage = ts
  }
  return markers
}

/** One display item: the compact/cull walk output or a #1274 virtual marker. */
export interface TimelineDisplayItem {
  kind: 'marker'
  marker: TimelineMarker
  key: string
}

type DisplayItemAny = Record<string, any>

/**
 * Interleave markers into a display list (#1274) without mutating indices:
 * message items consume raw indices in order; a summary item is anchored at
 * its span start (markers land before the covered block). The returned list
 * mixes 'marker' items with the original items — downstream turn-index math
 * reads only the original items, so it is unaffected.
 *
 * `rowsAbove` is forwarded verbatim to `timelineMarkersFor`, for the reason that
 * function's contract gives: the caller knows whether rows exist above the slice
 * it is passing, and the marker at the head of a mounted block depends on it.
 */
export function interleaveTimelineMarkers(
  displayItems: DisplayItemAny[],
  messages: TimelineRow[],
  now: Date = new Date(),
  rowsAbove = 0,
): Array<DisplayItemAny | TimelineDisplayItem> {
  const markers = timelineMarkersFor(messages, now, rowsAbove)
  if (markers.size === 0) return displayItems
  const out: Array<DisplayItemAny | TimelineDisplayItem> = []
  let raw = -1
  for (const item of displayItems) {
    if (item.kind === 'summary') {
      const start = Number(item.summary?.span?.start ?? 0)
      const marker = markers.get(start)
      if (marker) out.push({ kind: 'marker', marker, key: `tl-${start}` })
      out.push(item)
      raw = Math.max(raw, Number(item.summary?.span?.end ?? start))
      continue
    }
    raw += 1
    const marker = markers.get(raw)
    if (marker) out.push({ kind: 'marker', marker, key: `tl-${raw}` })
    out.push(item)
  }
  return out
}
