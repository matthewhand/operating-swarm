/**
 * Tint composer draft and caret to the avatar color of the addressed agent.
 *
 * Reads effective avatar color from the existing agentProfile / agent-store owners,
 * derives contrast-safe (>=4.5:1 WCAG AA) hue-preserving shade against the actual
 * painted background of the composer, and reacts live to target switches, theme
 * changes (.os-app-viewport[data-theme]), and the user aesthetics preference.
 */

import { useEffect, useMemo, useState } from 'react'
import { useAgentProfile } from './agentProfile'
import { useAgentStore } from './agent-store'
import {
  loadComposerTargetTintEnabled,
  subscribeComposerTargetTint,
} from './composerTargetTintPrefs'

/** WCAG AA minimum contrast ratio for body text. */
export const COMPOSER_TINT_MIN_RATIO = 4.5

export interface ComposerTint {
  /** A CSS colour string, ready for `style.color` and `style.caretColor`. */
  color: string
  /** The measured WCAG contrast ratio against the backing fill. */
  ratio: number
  /** True if the original colour was adjusted to meet the minimum contrast. */
  adjusted: boolean
  /** True if the target ratio was reached (always true on opaque sRGB backgrounds). */
  reached: boolean
  /** The resolved fill colour string used for contrast derivation. */
  fill: string
}

export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value))
}

function parseChannel(token: string, isZeroToOne: boolean): number | null {
  const trimmed = token.trim()
  if (!trimmed) return null
  if (trimmed.endsWith('%')) {
    const pct = Number.parseFloat(trimmed)
    return Number.isFinite(pct) ? clamp(Math.round((pct / 100) * 255), 0, 255) : null
  }
  const val = Number.parseFloat(trimmed)
  if (!Number.isFinite(val)) return null
  if (isZeroToOne) {
    return clamp(Math.round(val * 255), 0, 255)
  }
  return clamp(Math.round(val), 0, 255)
}

function parseAlphaToken(token: string): number | null {
  const trimmed = token.trim()
  if (!trimmed) return null
  if (trimmed.endsWith('%')) {
    const pct = Number.parseFloat(trimmed)
    return Number.isFinite(pct) ? clamp(pct / 100, 0, 1) : null
  }
  const val = Number.parseFloat(trimmed)
  return Number.isFinite(val) ? clamp(val, 0, 1) : null
}

/**
 * Strict parser for hex, rgb, rgba, hsl, hsla, and color(srgb) formats.
 * Handles both legacy comma-separated and modern CSS space-separated syntax with `/` alpha.
 */
export function parseComposerColour(value: unknown): Rgba | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw) return null
  const lowered = raw.toLowerCase()
  if (lowered === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }

  // Hex format #rgb, #rgba, #rrggbb, #rrggbbaa
  if (lowered.startsWith('#')) {
    const hex = lowered.slice(1)
    if (!/^[0-9a-f]+$/.test(hex)) return null
    const expand = (c: string) => Number.parseInt(c.repeat(2), 16)
    if (hex.length === 3 || hex.length === 4) {
      return {
        r: expand(hex[0]),
        g: expand(hex[1]),
        b: expand(hex[2]),
        a: hex.length === 4 ? expand(hex[3]) / 255 : 1,
      }
    }
    if (hex.length === 6 || hex.length === 8) {
      const byte = (idx: number) => Number.parseInt(hex.slice(idx, idx + 2), 16)
      return {
        r: byte(0),
        g: byte(2),
        b: byte(4),
        a: hex.length === 8 ? byte(6) / 255 : 1,
      }
    }
    return null
  }

  // Functional notation: rgb(...), rgba(...), hsl(...), hsla(...), color(...)
  const match = /^(rgba?|hsla?|color)\((.+)\)$/i.exec(lowered)
  if (!match) return null

  const fnName = match[1]
  const inner = match[2].trim()

  const slashParts = inner.split('/')
  if (slashParts.length > 2) return null

  const mainTokens = slashParts[0].trim().split(/[\s,]+/).filter(Boolean)
  const slashAlpha = slashParts.length === 2 ? slashParts[1].trim() : null

  if (fnName === 'hsl' || fnName === 'hsla') {
    let alpha = 1
    if (slashAlpha !== null) {
      const a = parseAlphaToken(slashAlpha)
      if (a === null) return null
      alpha = a
    } else if (mainTokens.length === 4) {
      const a = parseAlphaToken(mainTokens[3])
      if (a === null) return null
      alpha = a
    } else if (mainTokens.length !== 3) {
      return null
    }

    const h = Number.parseFloat(mainTokens[0])
    const s = mainTokens[1].endsWith('%')
      ? Number.parseFloat(mainTokens[1]) / 100
      : Number.parseFloat(mainTokens[1])
    const l = mainTokens[2].endsWith('%')
      ? Number.parseFloat(mainTokens[2]) / 100
      : Number.parseFloat(mainTokens[2])

    if (![h, s, l].every(Number.isFinite)) return null
    const rgb = hslToRgb(h, clamp(s, 0, 1), clamp(l, 0, 1))
    return { ...rgb, a: clamp(alpha, 0, 1) }
  }

  if (fnName === 'color') {
    if (mainTokens[0] !== 'srgb') return null
    const colorTokens = mainTokens.slice(1)
    let alpha = 1
    if (slashAlpha !== null) {
      const a = parseAlphaToken(slashAlpha)
      if (a === null) return null
      alpha = a
    } else if (colorTokens.length === 4) {
      const a = parseAlphaToken(colorTokens[3])
      if (a === null) return null
      alpha = a
    } else if (colorTokens.length !== 3) {
      return null
    }

    const r = parseChannel(colorTokens[0], true)
    const g = parseChannel(colorTokens[1], true)
    const b = parseChannel(colorTokens[2], true)
    if (r === null || g === null || b === null) return null
    return { r, g, b, a: clamp(alpha, 0, 1) }
  }

  // rgb / rgba
  let alpha = 1
  if (slashAlpha !== null) {
    const a = parseAlphaToken(slashAlpha)
    if (a === null) return null
    alpha = a
  } else if (mainTokens.length === 4) {
    const a = parseAlphaToken(mainTokens[3])
    if (a === null) return null
    alpha = a
  } else if (mainTokens.length !== 3) {
    return null
  }

  const r = parseChannel(mainTokens[0], false)
  const g = parseChannel(mainTokens[1], false)
  const b = parseChannel(mainTokens[2], false)
  if (r === null || g === null || b === null) return null
  return { r, g, b, a: clamp(alpha, 0, 1) }
}

export function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const hue = ((h % 360) + 360) % 360
  const sat = clamp(s, 0, 1)
  const light = clamp(l, 0, 1)
  const c = (1 - Math.abs(2 * light - 1)) * sat
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1))
  const m = light - c / 2
  let rPrime = 0
  let gPrime = 0
  let bPrime = 0

  if (hue < 60) {
    rPrime = c
    gPrime = x
    bPrime = 0
  } else if (hue < 120) {
    rPrime = x
    gPrime = c
    bPrime = 0
  } else if (hue < 180) {
    rPrime = 0
    gPrime = c
    bPrime = x
  } else if (hue < 240) {
    rPrime = 0
    gPrime = x
    bPrime = c
  } else if (hue < 300) {
    rPrime = x
    gPrime = 0
    bPrime = c
  } else {
    rPrime = c
    gPrime = 0
    bPrime = x
  }

  return {
    r: clamp(Math.round((rPrime + m) * 255), 0, 255),
    g: clamp(Math.round((gPrime + m) * 255), 0, 255),
    b: clamp(Math.round((bPrime + m) * 255), 0, 255),
  }
}

export function rgbToHsl(rgb: { r: number; g: number; b: number }): [number, number, number] {
  const r = clamp(rgb.r, 0, 255) / 255
  const g = clamp(rgb.g, 0, 255) / 255
  const b = clamp(rgb.b, 0, 255) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2

  if (max === min) {
    return [0, 0, l]
  }

  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === r) {
    h = ((g - b) / d + (g < b ? 6 : 0)) * 60
  } else if (max === g) {
    h = ((b - r) / d + 2) * 60
  } else {
    h = ((r - g) / d + 4) * 60
  }
  return [h, s, l]
}

export function relativeLuminance(colour: string | Rgba): number | null {
  const parsed = typeof colour === 'string' ? parseComposerColour(colour) : colour
  if (!parsed) return null
  const [r, g, b] = [parsed.r, parsed.g, parsed.b].map((c8) => {
    const c = clamp(c8, 0, 255) / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(a: string | Rgba, b: string | Rgba): number | null {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  if (la === null || lb === null) return null
  const lighter = Math.max(la, lb)
  const darker = Math.min(la, lb)
  return (lighter + 0.05) / (darker + 0.05)
}

/** Softer than pure black, and it clears 4.5:1 on the bright avatar fills. */
const BUBBLE_INK = '#111827'
const BUBBLE_PAPER = '#ffffff'
/**
 * Gray-900 and white can both sit under 4.5:1 on a mid fill (violet is about
 * 4.2:1 either way). Pure black is the darker candidate that clears that
 * floor, and it is used only then so a bright fill keeps the softer ink.
 */
const BUBBLE_BLACK = '#000000'

export function foregroundOnAvatarFill(fill: string | Rgba): string {
  const onInk = contrastRatio(fill, BUBBLE_INK)
  const onPaper = contrastRatio(fill, BUBBLE_PAPER)
  let fg: string = BUBBLE_PAPER
  let best = onPaper ?? -1
  if (onInk !== null && onInk >= best) {
    fg = BUBBLE_INK
    best = onInk
  }
  if (best < COMPOSER_TINT_MIN_RATIO) {
    const onBlack = contrastRatio(fill, BUBBLE_BLACK)
    if (onBlack !== null && onBlack > best) fg = BUBBLE_BLACK
  }
  return fg
}

/** Composite fg layer over bg layer (with standard alpha compositing). */
export function composite(fg: Rgba, bg: Rgba): Rgba {
  const fgA = clamp(fg.a, 0, 1)
  const bgA = clamp(bg.a, 0, 1)
  const outA = fgA + bgA * (1 - fgA)
  if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 }
  const r = (fg.r * fgA + bg.r * bgA * (1 - fgA)) / outA
  const g = (fg.g * fgA + bg.g * bgA * (1 - fgA)) / outA
  const b = (fg.b * fgA + bg.b * bgA * (1 - fgA)) / outA
  return {
    r: clamp(Math.round(r), 0, 255),
    g: clamp(Math.round(g), 0, 255),
    b: clamp(Math.round(b), 0, 255),
    a: outA,
  }
}

/**
 * Resolves the actual background colour painted behind `element` by traversing
 * up the DOM hierarchy and compositing translucent background layers over an
 * opaque backdrop.
 */
export function resolveComposerFill(element: Element | null): string | null {
  if (!element || typeof window === 'undefined') return null
  let node: Element | null = element
  const layers: Rgba[] = []

  while (node) {
    try {
      const style = window.getComputedStyle(node)
      const parsed = parseComposerColour(style.backgroundColor)
      if (parsed && parsed.a > 0) {
        layers.push(parsed)
        if (parsed.a >= 1) break
      }
    } catch {
      /* detached node */
    }
    node = node.parentElement
  }

  const themeNode =
    element.closest?.('[data-theme]') ??
    (typeof document !== 'undefined'
      ? document.querySelector('.os-app-viewport[data-theme]') ?? document.documentElement
      : null)
  const theme = themeNode?.getAttribute('data-theme')
  const defaultOpaque: Rgba =
    theme === 'light'
      ? { r: 255, g: 255, b: 255, a: 1 }
      : { r: 29, g: 35, b: 42, a: 1 } // dark base-100 token

  if (layers.length === 0) {
    return theme === 'light' ? 'rgb(243, 244, 246)' : 'rgb(38, 38, 38)'
  }

  let result: Rgba =
    layers[layers.length - 1].a >= 1 ? layers[layers.length - 1] : defaultOpaque
  const startIndex =
    layers[layers.length - 1].a >= 1 ? layers.length - 2 : layers.length - 1

  for (let i = startIndex; i >= 0; i -= 1) {
    result = composite(layers[i], result)
  }

  return `rgb(${result.r}, ${result.g}, ${result.b})`
}

/**
 * Returns the effective avatar colour for `agentId`, querying `useAgentProfile`
 * and `useAgentStore` across solo agents, catalog agents, and teams.
 */
export function useSeatAvatarColour(agentId?: string | null): string {
  const id = (agentId ?? '').trim()
  const profileColour = useAgentProfile(id).avatar_color
  const storeColour = useAgentStore((state) => {
    if (!id) return ''
    const direct = state.agents.find((agent) => agent.agent_id === id)?.color
    if (direct) return direct
    const catalog = state.catalogAgents.find((agent) => agent.agent_id === id)?.color
    if (catalog) return catalog
    for (const team of state.teams) {
      const member = team.agents.find((agent) => agent.agent_id === id)?.color
      if (member) return member
    }
    return ''
  })
  return profileColour.trim() || storeColour.trim()
}

/**
 * Derives a readable shade of `seatColour` against `fill` meeting `minRatio` (4.5:1),
 * strictly preserving the avatar's hue while finding the nearest lightness candidate.
 * Pure black or pure white always clears 4.5:1 on an opaque sRGB background.
 */
export function readableTint(
  seatColour: string | null | undefined,
  fill: string | null | undefined,
  minRatio: number = COMPOSER_TINT_MIN_RATIO,
): ComposerTint | null {
  const seat = parseComposerColour(seatColour)
  const bg = parseComposerColour(fill)
  if (!seat || seat.a === 0 || !bg) return null

  const backdrop = bg.a >= 1 ? bg : composite(bg, { r: 255, g: 255, b: 255, a: 1 })
  const solidSeat = seat.a >= 1 ? seat : composite(seat, backdrop)
  const fillCss = `rgb(${backdrop.r}, ${backdrop.g}, ${backdrop.b})`
  const solidCss = `rgb(${solidSeat.r}, ${solidSeat.g}, ${solidSeat.b})`

  const asIsRatio = contrastRatio(solidSeat, backdrop) ?? 1
  if (asIsRatio >= minRatio) {
    return {
      color: solidCss,
      ratio: asIsRatio,
      adjusted: false,
      reached: true,
      fill: fillCss,
    }
  }

  const [h, s, lOriginal] = rgbToHsl(solidSeat)
  const bgLum = relativeLuminance(backdrop) ?? 0

  const whiteRatio = contrastRatio({ r: 255, g: 255, b: 255, a: 1 }, backdrop) ?? 1
  const blackRatio = contrastRatio({ r: 0, g: 0, b: 0, a: 1 }, backdrop) ?? 1

  let lighterL: number | null = null
  let lighterRatio = 1
  if (whiteRatio >= minRatio) {
    let lo = lOriginal
    let hi = 1
    for (let i = 0; i < 20; i += 1) {
      const mid = (lo + hi) / 2
      const cand = hslToRgb(h, s, mid)
      const r = contrastRatio({ ...cand, a: 1 }, backdrop) ?? 1
      if (r >= minRatio) hi = mid
      else lo = mid
    }
    const finalCand = hslToRgb(h, s, hi)
    const r = contrastRatio({ ...finalCand, a: 1 }, backdrop) ?? 1
    if (r >= minRatio) {
      lighterL = hi
      lighterRatio = r
    }
  }

  let darkerL: number | null = null
  let darkerRatio = 1
  if (blackRatio >= minRatio) {
    let lo = 0
    let hi = lOriginal
    for (let i = 0; i < 20; i += 1) {
      const mid = (lo + hi) / 2
      const cand = hslToRgb(h, s, mid)
      const r = contrastRatio({ ...cand, a: 1 }, backdrop) ?? 1
      if (r >= minRatio) lo = mid
      else hi = mid
    }
    const finalCand = hslToRgb(h, s, lo)
    const r = contrastRatio({ ...finalCand, a: 1 }, backdrop) ?? 1
    if (r >= minRatio) {
      darkerL = lo
      darkerRatio = r
    }
  }

  let chosenL: number
  let chosenRatio: number
  if (lighterL !== null && darkerL !== null) {
    const deltaLight = Math.abs(lighterL - lOriginal)
    const deltaDark = Math.abs(darkerL - lOriginal)
    if (bgLum < 0.18) {
      chosenL = lighterL
      chosenRatio = lighterRatio
    } else if (bgLum > 0.5) {
      chosenL = darkerL
      chosenRatio = darkerRatio
    } else if (deltaLight <= deltaDark) {
      chosenL = lighterL
      chosenRatio = lighterRatio
    } else {
      chosenL = darkerL
      chosenRatio = darkerRatio
    }
  } else if (lighterL !== null) {
    chosenL = lighterL
    chosenRatio = lighterRatio
  } else if (darkerL !== null) {
    chosenL = darkerL
    chosenRatio = darkerRatio
  } else {
    if (whiteRatio >= blackRatio) {
      chosenL = 1
      chosenRatio = whiteRatio
    } else {
      chosenL = 0
      chosenRatio = blackRatio
    }
  }

  const finalRgb = hslToRgb(h, s, chosenL)
  const finalCss = `rgb(${finalRgb.r}, ${finalRgb.g}, ${finalRgb.b})`

  return {
    color: finalCss,
    ratio: chosenRatio,
    adjusted: true,
    reached: chosenRatio >= minRatio,
    fill: fillCss,
  }
}

/**
 * Returns the live tint for `agentId`, reacting to target switches, preference toggles,
 * and theme changes on `.os-app-viewport[data-theme]`.
 */
export function useComposerTargetTint(
  agentId: string | null | undefined,
  composerRef: { current: HTMLTextAreaElement | null },
): ComposerTint | null {
  const id = (agentId ?? '').trim()
  const seatColour = useSeatAvatarColour(id)
  const [enabled, setEnabled] = useState(loadComposerTargetTintEnabled)
  const [fill, setFill] = useState<string | null>(null)

  useEffect(() => subscribeComposerTargetTint(setEnabled), [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const updateFill = () => {
      setFill(resolveComposerFill(composerRef.current))
    }
    updateFill()

    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(() => updateFill())
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class', 'style'],
      subtree: true,
    })
    window.addEventListener('resize', updateFill)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updateFill)
    }
  }, [composerRef])

  useEffect(() => {
    if (!enabled) {
      setFill(null)
      return
    }
    setFill(resolveComposerFill(composerRef.current))
  }, [enabled, id, seatColour, composerRef])

  return useMemo(
    () => (enabled && seatColour ? readableTint(seatColour, fill) : null),
    [enabled, seatColour, fill],
  )
}

/**
 * Returns the inline style for the composer textarea, setting `color` and `caretColor`
 * to the derived tint, or undefined if no tint is active.
 */
export function useComposerTintStyle(
  agentId: string | null | undefined,
  composerRef: { current: HTMLTextAreaElement | null },
): { color?: string; caretColor?: string } | undefined {
  const tint = useComposerTargetTint(agentId, composerRef)
  return useMemo(
    () => (tint ? { color: tint.color, caretColor: tint.color } : undefined),
    [tint],
  )
}