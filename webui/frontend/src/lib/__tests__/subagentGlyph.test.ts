/**
 * #2558 — subagent icons are a flat geometric family, not the pet avatar
 * renderer. Glyph + colour come from the id so siblings stay distinct.
 */
import { describe, expect, it } from 'vitest'
import {
  SUBAGENT_GLYPH_COLORS,
  SUBAGENT_GLYPHS,
  resolveSubagentLook,
  subagentColorForId,
  subagentGlyphForId,
} from '../subagentGlyph'

const SAMPLE_IDS = [
  'sub-web-input',
  'sub-web-controls',
  'sub-tv-native',
  'sub-source-controls',
  'sub-ha-client',
  'sub-avatar-renderer',
  'sub-ha-bridge',
  'sub-concept-docs',
  'sub-remote-input',
  'sub-pipeline-review',
]

describe('subagent glyph family', () => {
  it('has at least eight glyphs and ten colours', () => {
    expect(SUBAGENT_GLYPHS.length).toBeGreaterThanOrEqual(8)
    expect(SUBAGENT_GLYPH_COLORS.length).toBeGreaterThanOrEqual(10)
    expect(new Set(SUBAGENT_GLYPHS).size).toBe(SUBAGENT_GLYPHS.length)
    expect(new Set(SUBAGENT_GLYPH_COLORS.map((swatch) => swatch.hex)).size).toBe(
      SUBAGENT_GLYPH_COLORS.length,
    )
    for (const swatch of SUBAGENT_GLYPH_COLORS) {
      expect(swatch.hex).toMatch(/^#[0-9a-f]{6}$/)
    }
  })

  it('is deterministic for the same id', () => {
    expect(subagentGlyphForId('sub-web-input')).toBe(subagentGlyphForId('sub-web-input'))
    expect(subagentColorForId('sub-web-input')).toBe(subagentColorForId('sub-web-input'))
    expect(resolveSubagentLook('sub-web-input')).toEqual(resolveSubagentLook('sub-web-input'))
  })

  it('gives sibling ids a different glyph and a different colour', () => {
    const left = resolveSubagentLook('sub-web-input')
    const right = resolveSubagentLook('sub-web-controls')
    expect(left.glyph).not.toBe(right.glyph)
    expect(left.color).not.toBe(right.color)
  })

  it('varies both glyph and colour across a sibling set', () => {
    const looks = SAMPLE_IDS.map((id) => resolveSubagentLook(id))
    expect(new Set(looks.map((look) => look.glyph)).size).toBeGreaterThan(1)
    expect(new Set(looks.map((look) => look.color)).size).toBeGreaterThan(1)
    for (const look of looks) {
      expect(SUBAGENT_GLYPHS).toContain(look.glyph)
      expect(SUBAGENT_GLYPH_COLORS.some((swatch) => swatch.hex === look.color)).toBe(true)
    }
  })

  it('does not import the pet avatar renderer', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('src/lib/subagentGlyph.ts', 'utf8')
    expect(src).not.toMatch(/animatedAvatar|AgentAvatar|BlobAvatar|BeeAvatar|defaultBodyColour|defaultBodyShape/)
  })
})
