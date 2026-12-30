/**
 * How long ago something happened, in one place.
 *
 * Two surfaces need the same answer — the seat-doctor table's verdict stamps and
 * the providers pane's connection-health pill — and a second copy of this
 * function is how the two drift into disagreeing about whether a verdict is
 * fresh. It is here so there is one.
 *
 * `now` is a parameter rather than `Date.now()` so a caller can render one
 * consistent instant across a whole table, and so a test can pin the wording
 * instead of racing the clock.
 *
 * `""` for a missing or zero timestamp is deliberate: "checked 0s ago" is a
 * claim about a measurement that was never taken, and it would render as the
 * freshest thing on the page.
 */
export function relativeAge(at: number | null | undefined, now: number): string {
  if (!at || !Number.isFinite(at)) return ''
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  return `${minutes}m ago`
}

export default relativeAge