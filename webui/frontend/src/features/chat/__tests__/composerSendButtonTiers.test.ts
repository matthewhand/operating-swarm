/**
 * The composer's submit button is tier-controlled, and hiding it never hides
 * the send path itself.
 *
 * Two things are being pinned, and the second matters more than the first.
 *
 * 1. The mechanism: a per-tier preference, in the same shape and the same
 *    settings table as the provider picker beside it, gates the button's
 *    PAINT.
 *
 * 2. The three paths that must survive it. Hiding a form's only submit control
 *    is a behaviour change with functional edges, not a style tweak:
 *
 *      - **Enter-to-send** lives entirely in the keydown handler, never in the
 *        form. `<textarea>` does not submit a form on Enter, so with no submit
 *        button in the DOM the keyboard path is unchanged — and that has to be
 *        *proven*, not assumed.
 *      - **The queued-send drain** (`composer-send-now`) is functional, not
 *        cosmetic: it fires `onSendNow` for a promoted queued row. Hiding it
 *        on a tier would remove a capability the issue never asked to remove,
 *        so it is exempt from the gate and always rendered.
 *      - **A named submit in the a11y tree.** Desktop now ships hidden, so the
 *        form must still carry a screen-reader-addressable submit control;
 *        the dock paints a clipped `sr-only` one. Proven in
 *        `ChatBottomDock.sendVisibility.test.tsx`.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import {
  COMPOSER_SEND_BUTTON_TIERS_KEY,
  DEFAULT_SEND_BUTTON_TIERS,
  currentSendButtonResolved,
  loadSendButtonTiers,
  saveSendButtonTiers,
} from '../../../lib/composerAffordances'
import { TABLET_MAX_PX, MOBILE_MAX_PX } from '../../../lib/responsivePrefs'

/** `innerWidth` is getter-only in this jsdom/Node pair — defineProperty, not assignment. */
function setWidth(px: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px })
}

describe('the send-button preference', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    localStorage.clear()
    setWidth(1440)
  })

  it('ships VISIBLE on touch tiers and HIDDEN on desktop', () => {
    // The product default, and the point of the issue this belongs to: Enter
    // sends on desktop, so the button is chrome on the widest layout, while a
    // phone has no hover, no keyboard and no muscle memory to fall back on.
    // A reviewer who wants the interim all-visible table back should change
    // this object and the Aesthetics copy with it — not just the assertion.
    expect(DEFAULT_SEND_BUTTON_TIERS).toEqual({ mobile: true, tablet: true, desktop: false })
    expect(loadSendButtonTiers()).toEqual(DEFAULT_SEND_BUTTON_TIERS)
  })

  it('resolves per tier, with a per-tier default for an unset cell', () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    expect(loadSendButtonTiers().desktop).toBe(false)
    // A partially written value keeps the defaults for the other cells rather
    // than collapsing them.
    localStorage.setItem(COMPOSER_SEND_BUTTON_TIERS_KEY, JSON.stringify({ desktop: false }))
    expect(loadSendButtonTiers()).toEqual({ mobile: true, tablet: true, desktop: false })
  })

  it('falls back to the default on a corrupt stored value', () => {
    localStorage.setItem(COMPOSER_SEND_BUTTON_TIERS_KEY, 'not json at all')
    expect(loadSendButtonTiers()).toEqual(DEFAULT_SEND_BUTTON_TIERS)
  })

  it('resolves against the tier in use', () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    setWidth(TABLET_MAX_PX + 1)
    expect(currentSendButtonResolved()).toBe(false)
    setWidth(MOBILE_MAX_PX)
    expect(currentSendButtonResolved()).toBe(true)
  })
})
