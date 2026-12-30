/**
 * Mobile Settings section strip: keeping the selected tab on screen.
 *
 * In the shell's MOBILE TIER the section rail is a single horizontally scrolling
 * row (see `components/settings/settingsTabs.css`). That buys back the viewport
 * the rail used to spend on stacked tabs, but it introduces a cost: a tab
 * scrolled out of view leaves no evidence of itself, so a pane opened by search,
 * deep link, or `initialSection` can read as an unlabelled screen. Revealing the
 * active tab is therefore part of showing the tab at all.
 *
 * The reveal is gated on the row actually overflowing. Above the mobile tier the
 * same rail is a vertical sidebar with nothing hidden along the inline axis,
 * where `scrollIntoView` is a no-op that still schedules work on every selection.
 *
 * The band used to be Tailwind's `md`, which is a SECOND breakpoint scheme:
 * `max-width: 767px` here against `MOBILE_MAX_PX` = 639 everywhere else, so
 * widths from 640 to 767 were simultaneously "mobile" to the shell and "not
 * mobile" to the sheet. The band is now `MOBILE_MAX_PX` — the one tier constant,
 * re-exported below rather than restated, so the two cannot drift apart again.
 */

import { MOBILE_MAX_PX } from './responsivePrefs'

/**
 * The one tab the shell marks current. Deliberately keyed off `aria-current`
 * rather than the active class: the class is DaisyUI's and could be renamed,
 * while the accessibility state is the shell's own contract and a test can
 * read it off the DOM.
 */
export const ACTIVE_SETTINGS_TAB_SELECTOR = '[aria-current="page"]'

/**
 * The width at which the Settings rail stops being a stacked strip and becomes a
 * vertical sidebar — the app's one mobile tier.
 *
 * This is `MOBILE_MAX_PX` ALIASED, not a number typed here. It used to be `767`
 * (Tailwind's `md`, less a pixel), which is the second breakpoint scheme this
 * sheet is no longer allowed to have: the shell stamped `data-viewport="mobile"`
 * up to 639px and the settings sheet stacked its rail up to 767px, so on a
 * 700px window the rest of the app was reading the mobile tier while this pane
 * was still laying itself out as a desktop one. Aliasing the constant rather than
 * deleting the export keeps the name the stylesheet test asserts on, so the test
 * still fails if the band stops being the tier — which is the property worth
 * guarding — without the test itself pinning a second literal.
 */
export const SETTINGS_STRIP_MAX_PX = MOBILE_MAX_PX

/** True when the operator has asked the system to stop animating. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Scroll `scroller` so its current tab is visible, if the strip overflows.
 *
 * Returns whether a scroll was issued. The return value is what makes the
 * desktop no-op observable from a test rather than merely asserted in a
 * comment: a caller (or a test) can tell "revealed" from "nothing to reveal".
 */
export function revealActiveSettingsTab(
  scroller: HTMLElement | null | undefined,
): boolean {
  if (!scroller) return false
  const active = scroller.querySelector<HTMLElement>(ACTIVE_SETTINGS_TAB_SELECTOR)
  if (!active) return false
  // Vertical rail: nothing is hidden on the inline axis, so there is nothing to
  // reveal and the call would only cost a scroll scheduling per selection.
  if (scroller.scrollWidth <= scroller.clientWidth) return false
  // jsdom implements neither scrolling geometry nor `scrollIntoView`, and a
  // browser always has both — but the guard keeps this callable in tests and
  // in any environment that stubs layout.
  if (typeof active.scrollIntoView !== 'function') return false
  active.scrollIntoView({
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    // `nearest` inline brings the tab in; `nearest` block means revealing a tab
    // never scrolls the pane out from under the operator.
    block: 'nearest',
    inline: 'nearest',
  })
  return true
}