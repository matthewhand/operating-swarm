import { hashAgentId } from '../blobAvatar'
import { bangInkForBody, relativeLuminance } from './overlays'

export interface NamedSwatch {
  id: string
  name: string
  hex: string
}

/**
 * Mid-chroma bodies that stay distinct on both light and dark chrome and
 * keep eye ink above a 4.5:1 contrast. Not theme tokens — those live in
 * the Edit Agent pack.
 */
export const BODY_COLOUR_PALETTE: readonly NamedSwatch[] = [
  { id: 'indigo', name: 'Indigo', hex: '#312e81' },
  { id: 'rose', name: 'Rose', hex: '#9f1239' },
  { id: 'amber', name: 'Amber', hex: '#f59e0b' },
  { id: 'emerald', name: 'Emerald', hex: '#064e3b' },
  { id: 'sky', name: 'Sky', hex: '#0c4a6e' },
  { id: 'violet', name: 'Violet', hex: '#4c1d95' },
  { id: 'teal', name: 'Teal', hex: '#134e4a' },
  { id: 'orange', name: 'Orange', hex: '#f97316' },
  { id: 'pink', name: 'Pink', hex: '#9d174d' },
  { id: 'lime', name: 'Lime', hex: '#3f6212' },
  { id: 'cyan', name: 'Cyan', hex: '#155e75' },
  { id: 'slate', name: 'Slate', hex: '#1e293b' },
] as const

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

export function contrastRatio(a: string, b: string): number {
  const left = relativeLuminance(a)
  const right = relativeLuminance(b)
  const [hi, lo] = left >= right ? [left, right] : [right, left]
  return (hi + 0.05) / (lo + 0.05)
}

export function eyeInkContrast(body: string): number {
  return contrastRatio(body, bangInkForBody(body))
}

export function normalizeBodyHex(value: string): string {
  const raw = value.trim()
  if (!HEX_RE.test(raw)) return ''
  if (raw.length === 4) {
    return `#${raw
      .slice(1)
      .split('')
      .map((ch) => `${ch}${ch}`)
      .join('')}`.toLowerCase()
  }
  return raw.toLowerCase()
}

export function defaultBodyColour(agentId: string): string {
  const hash = hashAgentId(agentId || 'agent')
  return BODY_COLOUR_PALETTE[hash % BODY_COLOUR_PALETTE.length].hex
}

export function resolveBodyColour(
  agentId: string,
  override?: string | null,
): string {
  const normalized = normalizeBodyHex(override || '')
  if (!normalized) return defaultBodyColour(agentId)
  return normalized
}
