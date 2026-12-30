/**
 * #1901 — the badge's field preference: where it lives, and what it cannot do.
 *
 * Three claims, and the second is the reason this file exists.
 *
 *  1. The SERVER is the store. A reload — a second browser, a different machine
 *     — has to answer the same question, or "what does my badge show" has the
 *     same two-browsers-two-answers defect #1834 is about, which is what a
 *     localStorage-only preference buys.
 *  2. One key, one write. The whole per-tier map goes in a single PATCH, because
 *     three independently-written booleans can represent combinations that mean
 *     nothing and then have to be defended one at a time.
 *  3. The rendered view is ONE attribute on the document root carrying the
 *     ACTIVE tier's set, which is what makes the per-tier half real and what
 *     the stylesheet's `~=` is matched against.
 *
 * The cross-language half — that the client's field ids and the server's
 * normalizer name the same three rows in the same order — is asserted in
 * `tests/unit/test_badge_hidden_fields_1901.py`, because that is the only side
 * of the pair that can import both.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const saved: Array<Record<string, unknown>> = []

vi.mock('../userPrefs', () => ({
  saveUserPrefs: (patch: { values: Record<string, unknown> }) => {
    saved.push(patch.values)
    return Promise.resolve()
  },
}))

const {
  BADGE_HIDDEN_ATTRIBUTE,
  BADGE_HIDDEN_FIELDS_CHANGED_EVENT,
  BADGE_HIDDEN_FIELDS_PREF_KEY,
  applyBadgeHiddenAttribute,
  applyBadgeHiddenTiersFromUserPrefs,
  cacheBadgeHiddenTiers,
  loadBadgeHiddenTiers,
  parseBadgeHiddenTiers,
  resetBadgeHiddenTiers,
  saveBadgeFieldHidden,
} = await import('../badgeFieldPrefs')
const { BADGE_OPTIONAL_FIELDS } = await import('../badgeFields')
const { viewportTierFromWidth } = await import('../responsivePrefs')

const STORAGE_KEY = 'swarm:badge-hidden-fields'

function cache(): Record<string, unknown> {
  const raw = localStorage.getItem(STORAGE_KEY)
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

beforeEach(() => {
  localStorage.clear()
  saved.length = 0
  document.documentElement.removeAttribute(BADGE_HIDDEN_ATTRIBUTE)
})

afterEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute(BADGE_HIDDEN_ATTRIBUTE)
})

describe('#1901 the server is the store and the cache is only a cache', () => {
  it('writes the whole map in one PATCH, so no stored state is half-applied', () => {
    saveBadgeFieldHidden('desktop', 'workspace', true)
    expect(saved).toHaveLength(1)
    expect(Object.keys(saved[0])).toEqual([BADGE_HIDDEN_FIELDS_PREF_KEY])
    // Every tier is present in that ONE value, so the server's normalizer cannot
    // read a missing tier as "nothing hidden on it" and switch a field the
    // operator had turned off back on. This is the assertion #1834's shape
    // would fail: two stores, or one store written in parts.
    expect(Object.keys(saved[0][BADGE_HIDDEN_FIELDS_PREF_KEY] as object)).toEqual([
      'mobile',
      'tablet',
      'desktop',
    ])
  })

  it('accumulates across toggles as one growing set, never as a replacement per field', () => {
    saveBadgeFieldHidden('desktop', 'workspace', true)
    saveBadgeFieldHidden('desktop', 'roleAddress', true)
    saveBadgeFieldHidden('desktop', 'profileTitle', true)
    expect(saved).toHaveLength(3)
    // The third write carries all three, in canonical order — which is what
    // makes a replayed PATCH idempotent in VALUE and not just in effect.
    expect(saved[2][BADGE_HIDDEN_FIELDS_PREF_KEY]).toEqual({
      mobile: [],
      tablet: [],
      desktop: ['profileTitle', 'roleAddress', 'workspace'],
    })
  })

  it('survives a reload: a second reader of the cache answers the same question', () => {
    saveBadgeFieldHidden('tablet', 'roleAddress', true)
    // A reload is a fresh module reading the same bytes.
    expect(loadBadgeHiddenTiers()).toEqual({ mobile: [], tablet: ['roleAddress'], desktop: [] })
    expect(cache().tablet).toEqual(['roleAddress'])
  })

  it('adopts the server bag on hydrate, server wins', () => {
    cacheBadgeHiddenTiers({ mobile: ['workspace'], tablet: [], desktop: [] })
    const adopted = applyBadgeHiddenTiersFromUserPrefs({
      object: 'user_preferences',
      principal: 'user:alice',
      guest: false,
      empty: false,
      favourites: [],
      hidden_agents: [],
      hostname_override: '',
      context_auto_compress_pct: 80,
      context_strategy: 'compress',
      context_cull_trigger_pct: 90,
      context_cull_fraction_pct: 50,
      agent_dropdowns: {},
      [BADGE_HIDDEN_FIELDS_PREF_KEY]: { mobile: [], tablet: ['profileTitle'], desktop: [] },
    })
    expect(adopted).toEqual({ mobile: [], tablet: ['profileTitle'], desktop: [] })
    expect(loadBadgeHiddenTiers()).toEqual(adopted)
  })

  it('reads a row written before the key was registered, out of the values bag', () => {
    // `extras_bag` strips registered keys from the GET payload's `values`, but a
    // row written by a build that predates the registry entry can only be there.
    // Two sources, one normalizer, one answer.
    expect(
      parseBadgeHiddenTiers({ values: { [BADGE_HIDDEN_FIELDS_PREF_KEY]: { desktop: ['workspace'] } } }),
    ).toEqual({ mobile: [], tablet: [], desktop: ['workspace'] })
  })

  it('falls back to the shipped default on a corrupt cache rather than a half-read badge', () => {
    localStorage.setItem(STORAGE_KEY, '{not json')
    expect(loadBadgeHiddenTiers()).toEqual({ mobile: [], tablet: [], desktop: [] })
  })

  it('resets every tier in one write, and to the state an untouched install has', () => {
    saveBadgeFieldHidden('mobile', 'workspace', true)
    saveBadgeFieldHidden('desktop', 'roleAddress', true)
    resetBadgeHiddenTiers()
    expect(loadBadgeHiddenTiers()).toEqual({ mobile: [], tablet: [], desktop: [] })
    expect(saved[saved.length - 1][BADGE_HIDDEN_FIELDS_PREF_KEY]).toEqual({
      mobile: [],
      tablet: [],
      desktop: [],
    })
  })
})

describe('#1901 the rendered view is one attribute carrying the active tier', () => {
  it('stamps a space-separated list, so `~=` matches one field and not another', () => {
    // The stylesheet matches with `~=`, a WORD match. Whether one id is a prefix
    // of another is the failure that matters, so the test is over the real ids
    // rather than over a made-up pair: a field is in the stamped value exactly
    // when it is in this tier's hidden set, and no other field is.
    cacheBadgeHiddenTiers({ mobile: ['profileTitle', 'workspace'], tablet: [], desktop: [] })
    applyBadgeHiddenAttribute(document.documentElement, 'mobile')
    const value = document.documentElement.getAttribute(BADGE_HIDDEN_ATTRIBUTE) ?? ''
    expect(value.split(/\s+/).filter(Boolean)).toEqual(['profileTitle', 'workspace'])
    for (const field of BADGE_OPTIONAL_FIELDS) {
      const matches = new RegExp(`(^|\\s)${field}(\\s|$)`).test(value)
      expect(matches, `${field} against "${value}"`).toBe(
        field === 'profileTitle' || field === 'workspace',
      )
    }
  })

  it('writes the attribute even when nothing is hidden, so a reset cannot leave a stale value', () => {
    // Absent and empty both fail every `~=`, so always writing is equivalent for
    // the cascade — and it means "show workspace" after "hide workspace" is
    // reached by overwriting rather than by removing, which cannot be skipped.
    saveBadgeFieldHidden('desktop', 'workspace', true)
    expect(document.documentElement.getAttribute(BADGE_HIDDEN_ATTRIBUTE)).not.toBe('')
    resetBadgeHiddenTiers()
    expect(document.documentElement.getAttribute(BADGE_HIDDEN_ATTRIBUTE)).toBe('')
  })

  it('carries the ACTIVE tier, which is what makes the per-tier half real', () => {
    // The stored value is per tier; the attribute is one string, so it has to be
    // the tier the reader is on. Asserted through the same
    // `viewportTierFromWidth` the stamper uses, so a change to the tier table
    // cannot leave the test agreeing with a stale expectation.
    cacheBadgeHiddenTiers({ mobile: ['workspace'], tablet: ['roleAddress'], desktop: [] })
    const read = (tier: 'mobile' | 'tablet' | 'desktop') => {
      applyBadgeHiddenAttribute(document.documentElement, tier)
      return document.documentElement.getAttribute(BADGE_HIDDEN_ATTRIBUTE)
    }
    expect(read('mobile')).toBe('workspace')
    expect(read('tablet')).toBe('roleAddress')
    expect(read('desktop')).toBe('')
    // And those are the three tiers the responsive machinery defines, so a
    // fourth cannot arrive without a column in the settings table.
    expect(viewportTierFromWidth(400)).toBe('mobile')
    expect(viewportTierFromWidth(800)).toBe('tablet')
    expect(viewportTierFromWidth(1400)).toBe('desktop')
  })

  it('stamps for the live tier when no tier is named, and reads the current width', () => {
    // The pre-paint boot stamp and the resize subscription both call it with no
    // argument, so this is the path that actually runs in the app. jsdom's
    // `innerWidth` is a getter, so it is redefined rather than assigned.
    cacheBadgeHiddenTiers({ mobile: ['workspace'], tablet: [], desktop: [] })
    const at = (width: number, read: () => string[]) => {
      Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
      return read()
    }
    expect(at(400, () => applyBadgeHiddenAttribute(document.documentElement))).toEqual(['workspace'])
    expect(at(1400, () => applyBadgeHiddenAttribute(document.documentElement))).toEqual([])
  })

  it('announces the change after stamping, so a listener never reads a stale badge', () => {
    const seen: string[] = []
    const onChange = () => seen.push(document.documentElement.getAttribute(BADGE_HIDDEN_ATTRIBUTE) ?? '')
    window.addEventListener(BADGE_HIDDEN_FIELDS_CHANGED_EVENT, onChange)
    try {
      saveBadgeFieldHidden('desktop', 'workspace', true)
    } finally {
      window.removeEventListener(BADGE_HIDDEN_FIELDS_CHANGED_EVENT, onChange)
    }
    // jsdom's default innerWidth is 1024, which is the desktop tier — so this
    // is the desktop stamp, and the event fired after it rather than before.
    expect(seen).toEqual(['workspace'])
  })
})
