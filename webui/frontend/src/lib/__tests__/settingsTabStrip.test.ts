import { describe, expect, it, vi, afterEach } from 'vitest'
import {
  ACTIVE_SETTINGS_TAB_SELECTOR,
  revealActiveSettingsTab,
  prefersReducedMotion,
} from '../settingsTabStrip'

/**
 * A strip that reports the geometry jsdom will not compute.
 *
 * `scrollWidth`/`clientWidth` are 0 in jsdom, which is precisely the
 * no-overflow case; a fake is the honest way to state the two layouts the
 * function branches on rather than papering over jsdom's zero with a stub
 * that could satisfy either branch.
 */
function fakeScroller({
  scrollWidth,
  clientWidth,
  active,
}: {
  scrollWidth: number
  clientWidth: number
  active?: HTMLElement | null
}) {
  return {
    scrollWidth,
    clientWidth,
    querySelector: (selector: string) =>
      selector === ACTIVE_SETTINGS_TAB_SELECTOR ? (active ?? null) : null,
  } as unknown as HTMLElement
}

function fakeTab() {
  return { scrollIntoView: vi.fn() } as unknown as HTMLElement
}

describe('revealActiveSettingsTab', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('pulls the current tab into view when the strip overflows', () => {
    const tab = fakeTab()
    const scroller = fakeScroller({ scrollWidth: 1400, clientWidth: 360, active: tab })

    expect(revealActiveSettingsTab(scroller)).toBe(true)
    expect(tab.scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'nearest',
      inline: 'nearest',
    })
  })

  it('leaves the vertical rail alone: nothing overflows, so nothing scrolls', () => {
    const tab = fakeTab()
    // The sidebar is as tall as it needs to be and exactly as wide as the rail.
    const scroller = fakeScroller({ scrollWidth: 224, clientWidth: 224, active: tab })

    expect(revealActiveSettingsTab(scroller)).toBe(false)
    expect(tab.scrollIntoView).not.toHaveBeenCalled()
  })

  it('treats a scroller that reports no content as not overflowing', () => {
    // jsdom's own numbers. Comparing against `clientWidth` rather than a
    // hardcoded threshold is what keeps a zero-sized mount from scrolling.
    const scroller = fakeScroller({ scrollWidth: 0, clientWidth: 0, active: fakeTab() })
    expect(revealActiveSettingsTab(scroller)).toBe(false)
  })

  it('is inert when the rail has no current tab', () => {
    const scroller = fakeScroller({ scrollWidth: 1400, clientWidth: 360, active: null })
    expect(revealActiveSettingsTab(scroller)).toBe(false)
  })

  it('is inert without a scroller, including before first paint', () => {
    expect(revealActiveSettingsTab(null)).toBe(false)
    expect(revealActiveSettingsTab(undefined)).toBe(false)
  })

  it('is inert where the platform has no scrollIntoView', () => {
    const tab = {} as HTMLElement
    const scroller = fakeScroller({ scrollWidth: 1400, clientWidth: 360, active: tab })
    expect(revealActiveSettingsTab(scroller)).toBe(false)
  })

  it('reveals without animating when the operator asked for reduced motion', () => {
    const tab = fakeTab()
    const scroller = fakeScroller({ scrollWidth: 1400, clientWidth: 360, active: tab })
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true }))

    expect(revealActiveSettingsTab(scroller)).toBe(true)
    expect(tab.scrollIntoView).toHaveBeenCalledWith(
      expect.objectContaining({ behavior: 'auto' }),
    )
  })
})

describe('prefersReducedMotion', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reads the media query rather than assuming animation is fine', () => {
    const matchMedia = vi.fn().mockReturnValue({ matches: true })
    vi.stubGlobal('matchMedia', matchMedia)

    expect(prefersReducedMotion()).toBe(true)
    expect(matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)')
  })

  it('survives an environment with no matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined)
    expect(prefersReducedMotion()).toBe(false)
  })
})