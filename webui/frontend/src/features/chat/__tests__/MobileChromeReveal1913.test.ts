/**
 * The reveal band, as a NUMBER the scroll handler must honour.
 *
 * The bug, in the shape an operator sees it. Scrolling down the transcript
 * retracted the app's top chrome, and scrolling back up brought it straight
 * back — at ANY scroll offset. Scrolling up to re-read a message from the
 * middle of a long thread therefore restored the chrome, and with it the
 * platform's own reveal (Chrome's URL bar collapses the layout the moment the
 * app grows a band back at the top of the visual viewport), so the transcript
 * lost a band of height in the middle of a read.
 *
 * The chrome is what a scroll-up is supposed to be *near the top for*. Deep in
 * a thread, an upward scroll means "I missed something", and the answer to
 * that is more transcript, not less of it.
 *
 * WHY A SEPARATE MODULE. The decision is a function of (scrollTop, clientHeight)
 * and nothing else — no React, no refs, no DOM. Pinning it here rather than
 * through `useTranscriptLayout` means the band is a NUMBER a test can state, so
 * a re-tune fails with "the band is now 40% of the pane" instead of a boolean
 * that flipped for reasons the assertion never mentions.
 *
 * The scale half matters as much as the threshold. The pane is `clientHeight`,
 * so the band is a FRACTION of it: on a 537px pane that is ~134px, and on a
 * 900px desktop pane ~225px. A fixed pixel band would be a different amount of
 * the reading surface on every device, which is the same class of bug as sizing
 * against `vh`. The probe measures the real pane (432px at 1.0x text on the
 * 320x537 phone viewport) and hands it to this same function.
 */
import { describe, expect, it } from 'vitest'
import {
  CHROME_REVEAL_BAND_FRACTION,
  CHROME_REVEAL_BAND_MAX_PX,
  CHROME_REVEAL_BAND_MIN_PX,
  chromeRevealBandPx,
  isChromeRevealBand,
} from '../mobileChromeReveal'

/**
 * A phone-sized transcript pane. The 320x537 probe measures 432px of pane at
 * 1.0x text; this fixture is a round standalone number that lands in the same
 * range, and the probe is what pins the real one.
 */
const PHONE_PANE_PX = 537

describe('the transcript chrome reveal band', () => {
  it('holds the chrome collapsed while an upward scroll happens mid-thread', () => {
    // 900px down a 2000px thread is unambiguously the middle of a read.
    expect(isChromeRevealBand({ scrollTop: 900, clientHeight: PHONE_PANE_PX })).toBe(false)
    // Scrolling UP out of it — the exact gesture that used to restore the
    // chrome — must not cross back into the band.
    expect(isChromeRevealBand({ scrollTop: 820, clientHeight: PHONE_PANE_PX })).toBe(false)
    expect(isChromeRevealBand({ scrollTop: 700, clientHeight: PHONE_PANE_PX })).toBe(false)
  })

  it('re-crosses the band only as the top is approached', () => {
    const band = chromeRevealBandPx(PHONE_PANE_PX)
    // Just outside the band is still outside — the boundary is not a cliff the
    // operator falls off on the first pixel.
    expect(isChromeRevealBand({ scrollTop: band + 1, clientHeight: PHONE_PANE_PX })).toBe(false)
    // Inside it, the chrome comes back.
    expect(isChromeRevealBand({ scrollTop: band, clientHeight: PHONE_PANE_PX })).toBe(true)
    expect(isChromeRevealBand({ scrollTop: 0, clientHeight: PHONE_PANE_PX })).toBe(true)
  })

  it('is a fraction of the pane, so the immersive band scales with the device', () => {
    // A phone and a laptop must both lose a MEANINGFUL share of the reading
    // surface, not the same 24px.
    const phone = chromeRevealBandPx(PHONE_PANE_PX)
    const laptop = chromeRevealBandPx(900)
    expect(phone).toBeGreaterThanOrEqual(CHROME_REVEAL_BAND_MIN_PX)
    expect(phone).toBeLessThanOrEqual(CHROME_REVEAL_BAND_MAX_PX)
    expect(laptop).toBeGreaterThan(phone)
    // Both are a real share of the pane, which is the property the fixed 24px
    // could not have: on a 537px pane 24px is 4.5% — nothing at all.
    expect(phone / PHONE_PANE_PX).toBeGreaterThan(0.15)
    expect(laptop / 900).toBeGreaterThan(0.15)
    // And the fraction is the declared one, not a number that drifted.
    expect(phone).toBe(Math.round(PHONE_PANE_PX * CHROME_REVEAL_BAND_FRACTION))
  })

  it('never returns a band larger than the declared ceiling, or a nonsense one', () => {
    // A very tall pane (a large desktop, a tablet in landscape) must not hand
    // back a band big enough to hide the thread behind it.
    expect(chromeRevealBandPx(4000)).toBe(CHROME_REVEAL_BAND_MAX_PX)
    // A pane too small to divide must still yield the floor rather than 0 —
    // a zero band would mean the chrome can never be recovered.
    expect(chromeRevealBandPx(10)).toBe(CHROME_REVEAL_BAND_MIN_PX)
    // Non-finite and negative input is not a pane; it must not produce NaN,
    // because `NaN <= x` is false and the chrome would be stuck retracted.
    expect(chromeRevealBandPx(Number.NaN)).toBe(CHROME_REVEAL_BAND_MIN_PX)
    expect(chromeRevealBandPx(Number.POSITIVE_INFINITY)).toBe(CHROME_REVEAL_BAND_MAX_PX)
    expect(chromeRevealBandPx(-5)).toBe(CHROME_REVEAL_BAND_MIN_PX)
    expect(Number.isNaN(chromeRevealBandPx(Number.NaN))).toBe(false)
  })

  it('a scroll offset past the top reveals, and one past the end does not', () => {
    // `scrollTop` is clamped by the browser, but a synthetic event (a test, a
    // restored scroll position, a fragment jump) can carry a negative or absurd
    // value. A negative offset means the top — an overscroll bounce — and must
    // reveal. One past the END of the thread is not the top, so it must not.
    expect(isChromeRevealBand({ scrollTop: -40, clientHeight: PHONE_PANE_PX })).toBe(true)
    expect(isChromeRevealBand({ scrollTop: 99999, clientHeight: PHONE_PANE_PX })).toBe(false)
  })
})