/**
 * #2558 — flat geometric glyphs for one-shot subagents.
 *
 * Distinct from the pet/creature avatar renderer: no faces, eyes or gags.
 * Glyph and colour are hashed from the subagent id so siblings differ.
 */
import { hashAgentId } from './blobAvatar'

export const SUBAGENT_GLYPHS = [
  'flower',
  'rosette',
  'clover',
  'starburst',
  'gem',
  'petal-ring',
  'cross-grid',
  'blob-cluster',
  'hex-bloom',
  'plus-burst',
] as const

export type SubagentGlyphId = (typeof SUBAGENT_GLYPHS)[number]

export interface SubagentGlyphSwatch {
  id: string
  hex: string
}

/**
 * Mid-chroma colours that stay visible on both dark and light chrome.
 * Not the pet-avatar palette — a wider, flatter set.
 */
export const SUBAGENT_GLYPH_COLORS: readonly SubagentGlyphSwatch[] = [
  { id: 'teal', hex: '#2dd4bf' },
  { id: 'violet', hex: '#a78bfa' },
  { id: 'green', hex: '#16a34a' },
  { id: 'pink', hex: '#f472b6' },
  { id: 'amber', hex: '#f59e0b' },
  { id: 'orange', hex: '#fb923c' },
  { id: 'rose', hex: '#fb7185' },
  { id: 'sky', hex: '#38bdf8' },
  { id: 'lime', hex: '#a3e635' },
  { id: 'cyan', hex: '#22d3ee' },
  { id: 'fuchsia', hex: '#e879f9' },
  { id: 'indigo', hex: '#818cf8' },
] as const

export interface SubagentLook {
  glyph: SubagentGlyphId
  color: string
}

function mix(id: string, salt: string): number {
  return hashAgentId(`${salt}:${id || 'subagent'}`)
}

export function subagentGlyphForId(id: string): SubagentGlyphId {
  return SUBAGENT_GLYPHS[mix(id, 'glyph-v1') % SUBAGENT_GLYPHS.length]
}

export function subagentColorForId(id: string): string {
  return SUBAGENT_GLYPH_COLORS[mix(id, 'color-v1') % SUBAGENT_GLYPH_COLORS.length].hex
}

export function resolveSubagentLook(id: string): SubagentLook {
  return {
    glyph: subagentGlyphForId(id),
    color: subagentColorForId(id),
  }
}
