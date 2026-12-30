/**
 * The viewport tier listener, and the docstring that describes it.
 *
 * The claim under test
 * --------------------
 * `subscribeViewportTier` is documented twice — once on the function ("Live tier
 * updates on resize / orientation change") and once in the module header ("…and
 * {@link useResponsivePref} re-evaluates live on resize / orientation change") —
 * and it used to register `resize` only. That is a docstring that lies, which is
 * worse than a missing feature: a reader who trusts it will believe a rotation
 * refreshes the tier when it does not, and every consumer of this listener reads
 * that tier as the tier the operator is actually looking at.
 *
 * Why this is a test and not a comment
 * ------------------------------------
 * The failure mode this exists to catch is not "the docstring drifts"; it is
 * "someone removes the second `addEventListener` to tidy up, and nothing goes
 * red". A comment cannot fail. So the assertions below drive the two events
 * SEPARATELY and require each one to reach the callback on its own, and the
 * teardown assertions require each listener to be removable — a listener that is
 * added but never removed is the same class of defect as one that is never added,
 * because it keeps firing into a component that has unmounted.
 *
 * The width, not the event, decides the tier. `orientationchange` deliberately
 * fires with the window at its NEW width, so each case changes the width first
 * and then fires only one event: a listener that quietly also handled `resize`
 * could not pass both halves by accident, and one that handled neither could not
 * pass either.
 */
import { renderHook, act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RAIL_FOOTER_MODE,
  type RailFooterMode,
  MOBILE_MAX_PX,
  RAIL_FOOTER_MODES,
  TABLET_MAX_PX,
  coerceRailFooterMode,
  currentRailFooterMode,
  loadRailFooterMode,
  saveRailFooterMode,
  subscribeViewportTier,
  useViewportTier,
  viewportTierFromWidth,
} from '../responsivePrefs'

/** jsdom's `innerWidth` is a getter-only accessor; define rather than assign. */
function setInnerWidth(px: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px })
}

afterEach(() => {
  setInnerWidth(1024)
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('the tier listener matches its docstring', () => {
  it('responds to resize on its own', () => {
    const seen: string[] = []
    const stop = subscribeViewportTier((tier) => seen.push(tier))
    setInnerWidth(390)
    window.dispatchEvent(new Event('resize'))
    expect(seen, 'a resize across the mobile boundary must report the new tier').toEqual([
      'mobile',
    ])
    stop()
  })

  it('responds to orientationchange on its own — the half the docstring claimed and the listener omitted', () => {
    const seen: string[] = []
    const stop = subscribeViewportTier((tier) => seen.push(tier))
    // A real rotation is exactly this: the width is already the new one, and the
    // engine sends `orientationchange`. If the listener only handled `resize`,
    // this array would still be empty.
    setInnerWidth(1200)
    window.dispatchEvent(new Event('orientationchange'))
    expect(seen, 'an orientation change with no accompanying resize must still report').toEqual([
      'desktop',
    ])
    stop()
  })

  it('reports the NEW tier on a rotation that crosses a boundary', () => {
    const seen: string[] = []
    const stop = subscribeViewportTier((tier) => seen.push(tier))
    setInnerWidth(500)
    window.dispatchEvent(new Event('orientationchange'))
    setInnerWidth(1200)
    window.dispatchEvent(new Event('orientationchange'))
    expect(seen).toEqual(['mobile', 'desktop'])
    stop()
  })

  it('unsubscribes BOTH listeners, and stops reporting afterwards', () => {
    const onChange = vi.fn()
    const stop = subscribeViewportTier(onChange)
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('orientationchange'))
    expect(onChange).toHaveBeenCalledTimes(2)
    onChange.mockClear()
    stop()
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('orientationchange'))
    expect(
      onChange,
      'a listener left attached keeps firing into a component that has unmounted',
    ).toHaveBeenCalledTimes(0)
  })

  it('drives the reactive hook across both events, not only resize', () => {
    const { result } = renderHook(() => useViewportTier())
    expect(result.current).toBe('desktop') // jsdom default
    act(() => {
      setInnerWidth(390)
      window.dispatchEvent(new Event('orientationchange'))
    })
    expect(result.current).toBe('mobile')
    act(() => {
      setInnerWidth(700)
      window.dispatchEvent(new Event('resize'))
    })
    expect(result.current).toBe('tablet')
  })

  it('reports the tier the two events are documented to move between', () => {
    // The boundaries are the module's own constants, so a re-tuned breakpoint does
    // not leave these numbers behind and quietly make the case above vacuous.
    expect(viewportTierFromWidth(MOBILE_MAX_PX)).toBe('mobile')
    expect(viewportTierFromWidth(MOBILE_MAX_PX + 1)).toBe('tablet')
    expect(viewportTierFromWidth(TABLET_MAX_PX)).toBe('tablet')
    expect(viewportTierFromWidth(TABLET_MAX_PX + 1)).toBe('desktop')
  })
})

describe('the rail footer mode preference is persisted per tier', () => {
  it('ships the popout on mobile and the ordinary rail on the wider tiers', () => {
    expect(DEFAULT_RAIL_FOOTER_MODE).toEqual({
      mobile: 'popout',
      tablet: 'rail',
      desktop: 'rail',
    })
    // Without this, every case below would pass on a store whose whole content is
    // the defaults and the persistence would never be exercised.
    expect(DEFAULT_RAIL_FOOTER_MODE.mobile).not.toBe(DEFAULT_RAIL_FOOTER_MODE.tablet)
  })

  it('falls back to the shipped defaults when nothing is stored', () => {
    expect(loadRailFooterMode()).toEqual(DEFAULT_RAIL_FOOTER_MODE)
  })

  it('stores one tier without disturbing the other two', () => {
    saveRailFooterMode({ mobile: 'rail', tablet: 'rail', desktop: 'popout' })
    // Per TIER, not wholesale: forcing the popout on a desktop must not also force
    // it on a tablet, or one control is really two.
    expect(loadRailFooterMode()).toEqual({ mobile: 'rail', tablet: 'rail', desktop: 'popout' })
    setInnerWidth(1024)
    expect(currentRailFooterMode()).toBe('popout')
    setInnerWidth(800)
    expect(currentRailFooterMode()).toBe('rail')
  })

  it('rejects a stored value outside the union, per tier', () => {
    // `??` is not enough here: `{}`, `"drawer"` and `{mobile: 7}` all produce a
    // non-undefined value. An unusable tier degrades to ITS OWN shipped mode, so a
    // corrupt store cannot leave the footer with no trigger at all.
    expect(coerceRailFooterMode('rail', 'mobile')).toBe('rail')
    expect(coerceRailFooterMode('popout', 'desktop')).toBe('popout')
    expect(coerceRailFooterMode({}, 'mobile')).toBe('popout')
    expect(coerceRailFooterMode('drawer', 'desktop')).toBe('rail')
    expect(coerceRailFooterMode(7, 'tablet')).toBe('rail')
    expect(coerceRailFooterMode(null, 'mobile')).toBe('popout')
  })

  it('degrades one broken tier to its own default instead of condemning all three', () => {
    // The cast is the assertion: the store is typed, so a corrupt value can only
    // reach the loader from OUTSIDE the type system, which is what a hand-edited or
    // half-migrated localStorage entry is.
    localStorage.setItem(
      'os.railFooterModes',
      JSON.stringify({ mobile: 'nope', desktop: 'rail' }),
    )
    expect(loadRailFooterMode()).toEqual({ mobile: 'popout', tablet: 'rail', desktop: 'rail' })
  })

  it('falls through corrupt JSON to the shipped defaults', () => {
    localStorage.setItem('os.railFooterModes', '{not json')
    expect(loadRailFooterMode()).toEqual(DEFAULT_RAIL_FOOTER_MODE)
  })

  it('writes back the sanitised value, so junk cannot round-trip out of storage', () => {
    const written = saveRailFooterMode({
      mobile: 'nope' as RailFooterMode,
      tablet: 'popout',
      desktop: 'rail',
    })
    expect(written).toEqual({ mobile: 'popout', tablet: 'popout', desktop: 'rail' })
    expect(JSON.parse(localStorage.getItem('os.railFooterModes') ?? '{}')).toEqual(written)
  })

  it('exposes exactly the two modes the footer renders', () => {
    // A third option would be a control cell with no behaviour behind it, which is
    // the dead-knob shape the register documents elsewhere.
    expect(RAIL_FOOTER_MODES).toEqual(['rail', 'popout'])
  })

  it('notifies listeners so a rail already on screen follows the change', () => {
    const seen = vi.fn()
    window.addEventListener('swarm:rail-footer-modes-changed', seen)
    saveRailFooterMode({ mobile: 'rail', tablet: 'rail', desktop: 'rail' })
    window.removeEventListener('swarm:rail-footer-modes-changed', seen)
    expect(seen).toHaveBeenCalledTimes(1)
  })
})