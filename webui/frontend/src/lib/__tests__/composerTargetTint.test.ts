import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import {
  parseComposerColour,
  relativeLuminance,
  contrastRatio,
  composite,
  foregroundOnAvatarFill,
  readableTint,
  COMPOSER_TINT_MIN_RATIO,
} from '../composerTargetTint'
import {
  loadComposerTargetTint,
  saveComposerTargetTint,
  parseComposerTargetTint,
  cacheComposerTargetTint,
  subscribeComposerTargetTint,
  COMPOSER_TARGET_TINT_CHANGED_EVENT,
} from '../composerTargetTintPrefs'

describe('composerTargetTint — Color Parser', () => {
  it('parses 3, 4, 6, and 8 digit hex colours', () => {
    expect(parseComposerColour('#f00')).toEqual({ r: 255, g: 0, b: 0, a: 1 })
    expect(parseComposerColour('#0f08')).toEqual({ r: 0, g: 255, b: 0, a: 136 / 255 })
    expect(parseComposerColour('#f59e0b')).toEqual({ r: 245, g: 158, b: 11, a: 1 })
    expect(parseComposerColour('#10b98180')).toEqual({ r: 16, g: 185, b: 129, a: 128 / 255 })
  })

  it('parses legacy comma-separated rgb and rgba', () => {
    expect(parseComposerColour('rgb(245, 158, 11)')).toEqual({ r: 245, g: 158, b: 11, a: 1 })
    expect(parseComposerColour('rgba(245, 158, 11, 0.5)')).toEqual({ r: 245, g: 158, b: 11, a: 0.5 })
    expect(parseComposerColour('rgba(100%, 0%, 0%, 1)')).toEqual({ r: 255, g: 0, b: 0, a: 1 })
  })

  it('parses modern space-separated rgb and slash-alpha', () => {
    expect(parseComposerColour('rgb(245 158 11)')).toEqual({ r: 245, g: 158, b: 11, a: 1 })
    expect(parseComposerColour('rgb(245 158 11 / 0.5)')).toEqual({ r: 245, g: 158, b: 11, a: 0.5 })
    expect(parseComposerColour('rgb(245 158 11 / 50%)')).toEqual({ r: 245, g: 158, b: 11, a: 0.5 })
    expect(parseComposerColour('rgba(245 158 11 / 0.8)')).toEqual({ r: 245, g: 158, b: 11, a: 0.8 })
  })

  it('parses color(srgb ...) functional notation', () => {
    const parsed = parseComposerColour('color(srgb 0.2 0.4 0.6)')
    expect(parsed).not.toBeNull()
    expect(parsed?.r).toBe(Math.round(0.2 * 255))
    expect(parsed?.g).toBe(Math.round(0.4 * 255))
    expect(parsed?.b).toBe(Math.round(0.6 * 255))
    expect(parsed?.a).toBe(1)

    const withAlpha = parseComposerColour('color(srgb 0.5 0.5 0.5 / 0.75)')
    expect(withAlpha).toEqual({ r: 128, g: 128, b: 128, a: 0.75 })
  })

  it('parses hsl and hsla notation in comma and space forms', () => {
    expect(parseComposerColour('hsl(120, 100%, 50%)')).toEqual({ r: 0, g: 255, b: 0, a: 1 })
    expect(parseComposerColour('hsl(120 100% 50% / 0.5)')).toEqual({ r: 0, g: 255, b: 0, a: 0.5 })
    expect(parseComposerColour('hsla(120, 100%, 50%, 0.25)')).toEqual({ r: 0, g: 255, b: 0, a: 0.25 })
  })

  it('handles transparent and invalid inputs', () => {
    expect(parseComposerColour('transparent')).toEqual({ r: 0, g: 0, b: 0, a: 0 })
    expect(parseComposerColour('')).toBeNull()
    expect(parseComposerColour(null)).toBeNull()
    expect(parseComposerColour('invalid-color')).toBeNull()
    expect(parseComposerColour('color(display-p3 1 0 0)')).toBeNull()
  })
})

describe('composerTargetTint — Luminance and Contrast Derivation', () => {
  const darkComposerFill = 'rgb(38, 38, 38)' // #262626 dark theme composer
  const lightComposerFill = 'rgb(243, 244, 246)' // #f3f4f6 light theme composer

  it('calculates WCAG relative luminance accurately', () => {
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 4)
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 4)
  })

  it('calculates contrast ratio between black and white as 21:1', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 1)
  })

  it('keeps gray-900 on a bright fill that already clears 4.5:1', () => {
    const fg = foregroundOnAvatarFill('#10b981')
    expect(fg).toBe('#111827')
    expect(contrastRatio('#10b981', fg)).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
  })

  it('keeps white on a dark fill that already clears 4.5:1', () => {
    const fg = foregroundOnAvatarFill('#2563eb')
    expect(fg).toBe('#ffffff')
    expect(contrastRatio('#2563eb', fg)).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
  })

  it('uses black when gray-900 and white both miss 4.5:1', () => {
    const fg = foregroundOnAvatarFill('#8b5cf6')
    expect(fg).toBe('#000000')
    expect(contrastRatio('#8b5cf6', fg)).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
    expect(contrastRatio('#8b5cf6', '#111827')).toBeLessThan(COMPOSER_TINT_MIN_RATIO)
    expect(contrastRatio('#8b5cf6', '#ffffff')).toBeLessThan(COMPOSER_TINT_MIN_RATIO)
  })

  it('composites translucent foreground layers over opaque background', () => {
    const fg = { r: 255, g: 0, b: 0, a: 0.5 }
    const bg = { r: 0, g: 0, b: 255, a: 1 }
    const mixed = composite(fg, bg)
    expect(mixed.r).toBe(128)
    expect(mixed.g).toBe(0)
    expect(mixed.b).toBe(128)
    expect(mixed.a).toBe(1)
  })

  it('returns unadjusted when raw avatar colour already exceeds 4.5:1', () => {
    // Pure white on dark composer fill
    const tint = readableTint('#ffffff', darkComposerFill)
    expect(tint).not.toBeNull()
    expect(tint?.adjusted).toBe(false)
    expect(tint?.reached).toBe(true)
    expect(tint?.ratio).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
  })

  it('derives readable hue-preserving shade in dark theme for low-contrast colour', () => {
    // #3b82f6 (blue) on #262626 has contrast ~4.0:1 (< 4.5:1)
    const tint = readableTint('#3b82f6', darkComposerFill)
    expect(tint).not.toBeNull()
    expect(tint?.adjusted).toBe(true)
    expect(tint?.reached).toBe(true)
    expect(tint?.ratio).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
  })

  it('derives readable hue-preserving shade in light theme for low-contrast colour', () => {
    // #f59e0b (amber) on #f3f4f6 has low contrast (< 2.5:1)
    const tint = readableTint('#f59e0b', lightComposerFill)
    expect(tint).not.toBeNull()
    expect(tint?.adjusted).toBe(true)
    expect(tint?.reached).toBe(true)
    expect(tint?.ratio).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
  })

  it('demonstrates that pure black/white guarantees >= 4.5:1 on both themes', () => {
    const tintDark = readableTint('#000000', darkComposerFill)
    expect(tintDark?.ratio).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
    expect(tintDark?.reached).toBe(true)

    const tintLight = readableTint('#ffffff', lightComposerFill)
    expect(tintLight?.ratio).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
    expect(tintLight?.reached).toBe(true)
  })

  it('falls back to null when seat colour has no definition or is transparent', () => {
    expect(readableTint(null, darkComposerFill)).toBeNull()
    expect(readableTint('', darkComposerFill)).toBeNull()
    expect(readableTint('transparent', darkComposerFill)).toBeNull()
    expect(readableTint('#ff0000', null)).toBeNull()
  })
})

describe('composerTargetTintPrefs — Preferences Management', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('defaults to true when unset', () => {
    expect(loadComposerTargetTint()).toBe(true)
    expect(parseComposerTargetTint(undefined)).toBe(true)
    expect(parseComposerTargetTint(null)).toBe(true)
    expect(parseComposerTargetTint('')).toBe(true)
  })

  it('coerces explicit false spellings', () => {
    expect(parseComposerTargetTint(false)).toBe(false)
    expect(parseComposerTargetTint('false')).toBe(false)
    expect(parseComposerTargetTint('off')).toBe(false)
    expect(parseComposerTargetTint('0')).toBe(false)
    expect(parseComposerTargetTint(0)).toBe(false)
  })

  it('persists and dispatches change events on save', () => {
    const listener = vi.fn()
    window.addEventListener(COMPOSER_TARGET_TINT_CHANGED_EVENT, listener)

    saveComposerTargetTint(false)
    expect(loadComposerTargetTint()).toBe(false)
    expect(listener).toHaveBeenCalled()

    saveComposerTargetTint(true)
    expect(loadComposerTargetTint()).toBe(true)

    window.removeEventListener(COMPOSER_TARGET_TINT_CHANGED_EVENT, listener)
  })

  it('cleans up subscription listener on unmount', () => {
    const handler = vi.fn()
    const unsubscribe = subscribeComposerTargetTint(handler)

    cacheComposerTargetTint(false)
    window.dispatchEvent(new CustomEvent(COMPOSER_TARGET_TINT_CHANGED_EVENT, { detail: false }))
    expect(handler).toHaveBeenCalled()

    handler.mockClear()
    unsubscribe()
    window.dispatchEvent(new CustomEvent(COMPOSER_TARGET_TINT_CHANGED_EVENT, { detail: true }))
    expect(handler).not.toHaveBeenCalled()
  })
})
