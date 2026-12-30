import { bangInkForBody, mixHexToward } from './overlays'
import { contrastRatio, type NamedSwatch } from './palette'

export type UiThemeName = 'dark' | 'light'

interface ThemeToken {
  id: string
  name: string
  dark: string
  light: string
}

/**
 * Tokens copied from the DaisyUI dark/light blocks in index.css, then
 * nudged so every swatch clears eye-ink contrast. jsdom cannot resolve
 * custom properties; the fallback table is the pack. Live CSS vars win
 * when the browser actually computed them.
 */
const THEME_TOKENS: readonly ThemeToken[] = [
  { id: 'primary', name: 'Primary', dark: '#4a6fa5', light: '#3d5a80' },
  { id: 'primary-bright', name: 'Primary bright', dark: '#6f8fc0', light: '#5a7aa3' },
  { id: 'accent', name: 'Accent', dark: '#3d5a73', light: '#4a6578' },
  { id: 'accent-bright', name: 'Accent bright', dark: '#5d7e99', light: '#6a8598' },
  { id: 'info', name: 'Info', dark: '#5b7c99', light: '#4a6a82' },
  { id: 'success', name: 'Success', dark: '#3d6b4f', light: '#3d6b4f' },
  { id: 'success-bright', name: 'Success bright', dark: '#5a8f6c', light: '#4f8a64' },
  { id: 'warning', name: 'Warning', dark: '#7a6840', light: '#7a6840' },
  { id: 'warning-bright', name: 'Warning bright', dark: '#a38a55', light: '#9a8048' },
  { id: 'error', name: 'Error', dark: '#7a4040', light: '#7a4040' },
  { id: 'error-bright', name: 'Error bright', dark: '#a85a5a', light: '#9a5050' },
]

const CSS_VAR_BY_ID: Record<string, string> = {
  primary: '--color-primary',
  accent: '--color-accent',
  info: '--color-info',
  success: '--color-success',
  warning: '--color-warning',
  error: '--color-error',
}

export function readDocumentTheme(): UiThemeName {
  if (typeof document === 'undefined') return 'dark'
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
}

export function subscribeDocumentTheme(onChange: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {}
  }
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  return () => observer.disconnect()
}

function parseComputedColor(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  const hex = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(value)
  if (hex) return value.toLowerCase()
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value)
  if (!rgb) return null
  const hexPart = (n: number) => n.toString(16).padStart(2, '0')
  return `#${hexPart(Number(rgb[1]))}${hexPart(Number(rgb[2]))}${hexPart(Number(rgb[3]))}`
}

function readCssToken(token: string, fallback: string): string {
  if (typeof document === 'undefined' || typeof window === 'undefined') return fallback
  try {
    const computed = parseComputedColor(
      window.getComputedStyle(document.documentElement).getPropertyValue(token),
    )
    return computed || fallback
  } catch {
    return fallback
  }
}

function ensureEyeInk(hex: string): string {
  if (contrastRatio(hex, bangInkForBody(hex)) >= 4.5) return hex
  const toward = bangInkForBody(hex) === '#111111' ? '#f8fafc' : '#111111'
  let next = hex
  for (let step = 0.12; step <= 0.72; step += 0.12) {
    next = mixHexToward(hex, toward, step)
    if (contrastRatio(next, bangInkForBody(next)) >= 4.5) return next
  }
  return next
}

export function themeColourPack(theme: UiThemeName | string = readDocumentTheme()): NamedSwatch[] {
  const name: UiThemeName = theme === 'light' ? 'light' : 'dark'
  const seen = new Set<string>()
  const pack: NamedSwatch[] = []
  for (const token of THEME_TOKENS) {
    const fallback = name === 'light' ? token.light : token.dark
    const cssVar = CSS_VAR_BY_ID[token.id]
    const raw = cssVar ? readCssToken(cssVar, fallback) : fallback
    const hex = ensureEyeInk(raw.toLowerCase())
    if (seen.has(hex)) continue
    seen.add(hex)
    pack.push({ id: token.id, name: token.name, hex })
  }
  return pack
}
