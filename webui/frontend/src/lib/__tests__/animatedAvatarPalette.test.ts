/**
 * Per-agent body colour: a curated palette, a stable hash, and ink that
 * stays readable on every swatch. Empty override means "auto".
 */
import { describe, expect, it } from 'vitest'
import {
  BODY_COLOUR_PALETTE,
  contrastRatio,
  defaultBodyColour,
  eyeInkContrast,
  normalizeBodyHex,
  resolveBodyColour,
} from '../animatedAvatar/palette'

const SAMPLE_IDS = [
  'codey',
  'stewie',
  'support',
  'analyst',
  'critic',
  'writer',
  'planner',
  'reviewer',
  'ops',
  'research',
  'alpha',
  'beta',
]

describe('BODY_COLOUR_PALETTE', () => {
  it('is a curated set with room for distinct defaults', () => {
    expect(BODY_COLOUR_PALETTE.length).toBeGreaterThanOrEqual(10)
    const hexes = BODY_COLOUR_PALETTE.map((swatch) => swatch.hex)
    expect(new Set(hexes).size).toBe(hexes.length)
    for (const swatch of BODY_COLOUR_PALETTE) {
      expect(swatch.hex).toMatch(/^#[0-9a-f]{6}$/)
      expect(swatch.name.trim().length).toBeGreaterThan(1)
      expect(eyeInkContrast(swatch.hex)).toBeGreaterThanOrEqual(4.5)
    }
  })
})

describe('defaultBodyColour', () => {
  it('is deterministic for the same agent id', () => {
    expect(defaultBodyColour('codey')).toBe(defaultBodyColour('codey'))
    expect(defaultBodyColour('stewie')).toBe(defaultBodyColour('stewie'))
  })

  it('assigns more than one palette entry across common agent ids', () => {
    const colours = SAMPLE_IDS.map((id) => defaultBodyColour(id))
    expect(new Set(colours).size).toBeGreaterThan(1)
    for (const colour of colours) {
      expect(BODY_COLOUR_PALETTE.some((swatch) => swatch.hex === colour)).toBe(true)
    }
  })

  it('picks different colours for a pair of known agents', () => {
    expect(defaultBodyColour('codey')).not.toBe(defaultBodyColour('stewie'))
  })
})

describe('resolveBodyColour', () => {
  it('uses the hash default when the override is empty', () => {
    expect(resolveBodyColour('codey', '')).toBe(defaultBodyColour('codey'))
    expect(resolveBodyColour('codey', null)).toBe(defaultBodyColour('codey'))
    expect(resolveBodyColour('codey')).toBe(defaultBodyColour('codey'))
  })

  it('keeps a custom override', () => {
    expect(resolveBodyColour('codey', '#f59e0b')).toBe('#f59e0b')
    expect(resolveBodyColour('codey', '#ABC')).toBe('#aabbcc')
  })

  it('falls back to the auto colour when the override is not hex', () => {
    expect(resolveBodyColour('codey', 'red')).toBe(defaultBodyColour('codey'))
    expect(resolveBodyColour('codey', 'not-a-colour')).toBe(defaultBodyColour('codey'))
  })
})

describe('normalizeBodyHex', () => {
  it('expands a short hex and rejects non-hex input', () => {
    expect(normalizeBodyHex('#ABC')).toBe('#aabbcc')
    expect(normalizeBodyHex('#f59e0b')).toBe('#f59e0b')
    expect(normalizeBodyHex('red')).toBe('')
    expect(normalizeBodyHex(' #12 ')).toBe('')
    expect(normalizeBodyHex('not-hex')).toBe('')
  })
})

describe('contrastRatio', () => {
  it('is high for black on white and low for identical colours', () => {
    expect(contrastRatio('#ffffff', '#111111')).toBeGreaterThan(10)
    expect(contrastRatio('#336699', '#336699')).toBeCloseTo(1, 5)
  })
})
