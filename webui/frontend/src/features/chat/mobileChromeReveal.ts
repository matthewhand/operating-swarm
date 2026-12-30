/**
 * Where the app's top chrome is allowed to come back, as a function of where
 * the transcript actually is.
 *
 * The chrome is a band across the top of the pane, and on a phone that band is
 * not only ours. Chrome's own URL bar collapses the layout the moment the app
 * grows a band back into the top of the visual viewport, so revealing the app
 * chrome is not a local repaint — it moves the platform's chrome too, and the
 * transcript loses height under the operator's thumb while they are reading.
 *
 * That is worth it at the TOP of a thread, where the band is what shows you
 * which agent you are talking to and where the controls are. It is not worth it
 * in the MIDDLE, where scrolling up means "I missed something" and the correct
 * answer is more transcript, not less of it. The old rule was a direction: any
 * upward delta restored the band, so a re-read two thousand pixels down
 * surrendered the reading surface every time.
 *
 * So the rule is a POSITION. The band is a fraction of the pane's own height
 * rather than a pixel count, because a pixel count is a different share of the
 * reading surface on every device — the same mistake as sizing against `vh`.
 * Measured on the 320x537 phone probe: a 432px pane at 1.0x text gets a 108px
 * band, and a 380px pane at 1.5x gets the 96px floor. Both are a quarter of what
 * the operator is reading. A 900px desktop pane gets 225px.
 */

/** Share of the pane, from its top, inside which the chrome may be revealed. */
export const CHROME_REVEAL_BAND_FRACTION = 0.25

/**
 * Floor, for a pane too short for the fraction to mean anything. Without it a
 * 40px pane would get a 10px band, and a zero band would mean the chrome could
 * never be recovered at all.
 */
export const CHROME_REVEAL_BAND_MIN_PX = 96

/**
 * Ceiling, so a tall pane (a large display, a tablet in landscape) cannot hand
 * back a band big enough to stand in for the thread itself.
 */
export const CHROME_REVEAL_BAND_MAX_PX = 320

export interface ChromeRevealBandInput {
  /** `scrollTop` of the transcript scroller. */
  scrollTop: number
  /** `clientHeight` of the transcript scroller — the pane, not the page. */
  clientHeight: number
}

/**
 * The band, in pixels, for a pane of `clientHeight`.
 *
 * Non-finite input is a pane that has not been laid out yet, not a band of
 * zero: `NaN` propagates through every comparison below as `false`, so a
 * `NaN` band would leave the chrome permanently retracted with no way back.
 */
export function chromeRevealBandPx(clientHeight: number): number {
  if (!Number.isFinite(clientHeight)) {
    return clientHeight === Number.POSITIVE_INFINITY
      ? CHROME_REVEAL_BAND_MAX_PX
      : CHROME_REVEAL_BAND_MIN_PX
  }
  if (clientHeight <= 0) return CHROME_REVEAL_BAND_MIN_PX
  const scaled = Math.round(clientHeight * CHROME_REVEAL_BAND_FRACTION)
  return Math.min(CHROME_REVEAL_BAND_MAX_PX, Math.max(CHROME_REVEAL_BAND_MIN_PX, scaled))
}

/**
 * Is the transcript inside the band the chrome may be revealed in?
 *
 * A negative `scrollTop` is the top (an overscroll bounce past zero, or a
 * restored scroll position) and reveals. An offset past the end of the thread is
 * NOT the top, so it is left to compare honestly against the band and comes out
 * false — which is the point, since the complaint is about chrome appearing far
 * from the top rather than about a position that is out of range.
 */
export function isChromeRevealBand({ scrollTop, clientHeight }: ChromeRevealBandInput): boolean {
  if (!Number.isFinite(scrollTop) || scrollTop <= 0) return true
  return scrollTop <= chromeRevealBandPx(clientHeight)
}