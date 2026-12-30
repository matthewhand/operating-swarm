/**
 * The Edit Agent colour pack is derived from the active UI theme: named
 * swatches, contrast-safe for eye ink, and a different set when the theme
 * flips.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { eyeInkContrast } from '../animatedAvatar/palette'
import { themeColourPack } from '../animatedAvatar/themePack'

afterEach(() => {
  document.documentElement.removeAttribute('data-theme')
})

describe('themeColourPack', () => {
  it('returns about eleven named, contrast-safe swatches for dark', () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    const pack = themeColourPack()
    expect(pack.length).toBeGreaterThanOrEqual(10)
    expect(pack.length).toBeLessThanOrEqual(13)
    expect(new Set(pack.map((swatch) => swatch.id)).size).toBe(pack.length)
    expect(new Set(pack.map((swatch) => swatch.hex)).size).toBe(pack.length)
    for (const swatch of pack) {
      expect(swatch.name.trim().length).toBeGreaterThan(1)
      expect(swatch.hex).toMatch(/^#[0-9a-f]{6}$/)
      expect(eyeInkContrast(swatch.hex)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('changes when the document theme changes', () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    const dark = themeColourPack()
    document.documentElement.setAttribute('data-theme', 'light')
    const light = themeColourPack()
    expect(light.map((swatch) => swatch.hex).join(',')).not.toBe(
      dark.map((swatch) => swatch.hex).join(','),
    )
    expect(light.some((swatch) => !dark.some((item) => item.hex === swatch.hex))).toBe(true)
  })

  it('accepts an explicit theme and does not require the document', () => {
    const dark = themeColourPack('dark')
    const light = themeColourPack('light')
    expect(dark[0]?.hex).not.toBe(light[0]?.hex)
  })
})
