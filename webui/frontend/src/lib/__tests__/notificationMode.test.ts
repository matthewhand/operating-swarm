/**
 * #1874 — the per-tier notification-mode preference.
 *
 * The load-bearing decision here is the DEFAULT. The design table in the issue
 * asked for desktop `popups`, which would have made desktop the one tier that
 * raises notifications nobody asked for. The operator's brief was "not unless
 * configured", so every tier ships `none` and choosing a mode in
 * Aesthetics → Viewport is the configuration that turns it on.
 *
 * The second decision is the FALLBACK. A stored value that is missing, corrupt
 * JSON, or outside the union falls back to `none` for that tier alone — quiet,
 * never loud, and never wholesale for the other two tiers.
 *
 * FAIL-BEFORE: `NotificationMode`, `DEFAULT_NOTIFICATION_MODES`,
 * `loadNotificationModes` and `saveNotificationModes` did not exist; nothing
 * about a notice's presentation was configurable, so a stored preference could
 * not be read back, could not survive a reload, and a corrupt row could not be
 * resolved to anything at all.
 */
import { describe, expect, it, beforeEach } from 'vitest'
import {
  DEFAULT_NOTIFICATION_MODES,
  NOTIFICATION_MODES,
  NOTIFICATION_MODES_STORAGE_KEY,
  QUIET_NOTIFICATION_MODE,
  coerceNotificationMode,
  currentNotificationMode,
  loadNotificationModes,
  saveNotificationModes,
} from '../responsivePrefs'

describe('#1874 notification mode per viewport tier', () => {
  beforeEach(() => localStorage.clear())

  it('offers exactly three modes', () => {
    expect([...NOTIFICATION_MODES]).toEqual(['none', 'inline', 'popups'])
  })

  it('ships every tier quiet — "not unless configured"', () => {
    expect(DEFAULT_NOTIFICATION_MODES).toEqual({
      mobile: 'none',
      tablet: 'none',
      desktop: 'none',
    })
    // Desktop is the tier the design table wanted on `popups`. It is `none`
    // here on purpose: a default that raises notifications nobody asked for is
    // the part that is hard to notice and hard to walk back.
    expect(loadNotificationModes()).toEqual(DEFAULT_NOTIFICATION_MODES)
    expect(currentNotificationMode('desktop')).toBe('none')
    expect(currentNotificationMode('mobile')).toBe('none')
    expect(currentNotificationMode('tablet')).toBe('none')
  })

  it('round-trips a stored choice per tier', () => {
    saveNotificationModes({ mobile: 'inline', tablet: 'popups', desktop: 'none' })
    // A reload re-reads storage from scratch; nothing is kept in module scope.
    expect(loadNotificationModes()).toEqual({
      mobile: 'inline',
      tablet: 'popups',
      desktop: 'none',
    })
    expect(currentNotificationMode('mobile')).toBe('inline')
    expect(currentNotificationMode('tablet')).toBe('popups')
    expect(currentNotificationMode('desktop')).toBe('none')
    // …and the value is really on disk, not just in the returned object.
    expect(JSON.parse(localStorage.getItem(NOTIFICATION_MODES_STORAGE_KEY) as string)).toEqual({
      mobile: 'inline',
      tablet: 'popups',
      desktop: 'none',
    })
  })

  it('a partial stored value falls back per tier, not wholesale', () => {
    localStorage.setItem(NOTIFICATION_MODES_STORAGE_KEY, JSON.stringify({ mobile: 'popups' }))
    const pref = loadNotificationModes()
    expect(pref.mobile).toBe('popups')
    expect(pref.tablet).toBe('none')
    expect(pref.desktop).toBe('none')
  })

  it('rejects a stored value outside the union instead of passing it through', () => {
    localStorage.setItem(
      NOTIFICATION_MODES_STORAGE_KEY,
      JSON.stringify({ mobile: 'inline', tablet: 'loud', desktop: 7 }),
    )
    const pref = loadNotificationModes()
    expect(pref.mobile).toBe('inline')
    expect(pref.tablet).toBe('none')
    expect(pref.desktop).toBe('none')
    for (const tier of ['mobile', 'tablet', 'desktop'] as const) {
      expect(NOTIFICATION_MODES).toContain(pref[tier])
    }
  })

  it('a corrupt payload degrades to quiet on every tier', () => {
    localStorage.setItem(NOTIFICATION_MODES_STORAGE_KEY, '{not json')
    expect(loadNotificationModes()).toEqual({ mobile: 'none', tablet: 'none', desktop: 'none' })
    localStorage.setItem(NOTIFICATION_MODES_STORAGE_KEY, JSON.stringify('popups'))
    expect(loadNotificationModes()).toEqual({ mobile: 'none', tablet: 'none', desktop: 'none' })
    localStorage.setItem(NOTIFICATION_MODES_STORAGE_KEY, JSON.stringify(null))
    expect(loadNotificationModes()).toEqual({ mobile: 'none', tablet: 'none', desktop: 'none' })
  })

  it('coerce rejects anything that is not one of the three', () => {
    expect(coerceNotificationMode('popups')).toBe('popups')
    expect(coerceNotificationMode('inline')).toBe('inline')
    expect(coerceNotificationMode('none')).toBe('none')
    expect(QUIET_NOTIFICATION_MODE).toBe('none')
    for (const junk of ['loud', '', null, undefined, 1, {}, [], true, 'POPUPS']) {
      expect(coerceNotificationMode(junk)).toBe('none')
    }
  })

  it('save sanitises rather than round-tripping junk back out of storage', () => {
    const saved = saveNotificationModes({
      mobile: 'nope' as never,
      tablet: 'inline',
      desktop: 'popups',
    })
    expect(saved).toEqual({ mobile: 'none', tablet: 'inline', desktop: 'popups' })
    expect(loadNotificationModes()).toEqual(saved)
    expect(JSON.parse(localStorage.getItem(NOTIFICATION_MODES_STORAGE_KEY) as string)).toEqual({
      mobile: 'none',
      tablet: 'inline',
      desktop: 'popups',
    })
  })

  it('resolves against the tier actually in use', () => {
    saveNotificationModes({ mobile: 'none', tablet: 'inline', desktop: 'popups' })
    expect(currentNotificationMode('mobile')).toBe('none')
    expect(currentNotificationMode('tablet')).toBe('inline')
    expect(currentNotificationMode('desktop')).toBe('popups')
    // No argument means "whatever tier this window is", and the shared jsdom
    // default is a 1024px window — desktop.
    expect(currentNotificationMode()).toBe('popups')
  })

  it('notifies listeners so a mounted control and transcript react live', () => {
    const seen: Event[] = []
    const listener = (e: Event) => seen.push(e)
    window.addEventListener('swarm:notification-modes-changed', listener)
    try {
      saveNotificationModes({ mobile: 'none', tablet: 'none', desktop: 'popups' })
    } finally {
      window.removeEventListener('swarm:notification-modes-changed', listener)
    }
    expect(seen).toHaveLength(1)
  })
})