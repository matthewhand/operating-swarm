/**
 * How the floating header identity pill presents the seat name on each
 * viewport tier.
 *
 * On a 320px phone the pill's free middle is smaller than the avatar plus the
 * name plus the role badge, so the painted label collapses to two letters and
 * the Primary badge paints outside the pill. This preference is the override
 * for that mobile-only collapse: Settings → Aesthetics → Responsive & Viewport
 * can force the full label, force an avatar-only face, or keep the shipped
 * auto behaviour (hide the badge, then the name, as the measured free middle
 * shrinks — see `headerPillRoom`, not a size container on the pill).
 *
 * The rendered view is a CSS attribute on the document root
 * ({@link HEADER_IDENTITY_ATTRIBUTE}), same shape as the floating-badge field
 * stamp: CSS owns paint, the accessible name and tooltip keep the full seat
 * name in every mode.
 */
import { useEffect, useState } from 'react'
import {
  currentViewportTier,
  subscribeViewportTier,
  type ResponsivePref,
  type ViewportTier,
} from './responsivePrefs'

export const HEADER_IDENTITY_MODES = ['auto', 'full', 'avatar'] as const

export type HeaderIdentityMode = (typeof HEADER_IDENTITY_MODES)[number]

export const DEFAULT_HEADER_IDENTITY_MODE: ResponsivePref<HeaderIdentityMode> = {
  mobile: 'auto',
  tablet: 'full',
  desktop: 'full',
}

export const HEADER_IDENTITY_STORAGE_KEY = 'os.headerIdentityMode'
export const HEADER_IDENTITY_CHANGED_EVENT = 'swarm:header-identity-mode-changed'
export const HEADER_IDENTITY_ATTRIBUTE = 'data-os-header-identity'

export function coerceHeaderIdentityMode(value: unknown, tier: ViewportTier): HeaderIdentityMode {
  if (typeof value === 'string' && (HEADER_IDENTITY_MODES as readonly string[]).includes(value)) {
    return value as HeaderIdentityMode
  }
  return DEFAULT_HEADER_IDENTITY_MODE[tier]
}

export function loadHeaderIdentityMode(): ResponsivePref<HeaderIdentityMode> {
  let stored: Partial<Record<ViewportTier, unknown>> | null = null
  try {
    const raw = localStorage.getItem(HEADER_IDENTITY_STORAGE_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) {
        stored = parsed as Partial<Record<ViewportTier, unknown>>
      }
    }
  } catch {
    /* corrupt JSON or storage unavailable */
  }
  return {
    mobile: stored
      ? coerceHeaderIdentityMode(stored.mobile, 'mobile')
      : DEFAULT_HEADER_IDENTITY_MODE.mobile,
    tablet: stored
      ? coerceHeaderIdentityMode(stored.tablet, 'tablet')
      : DEFAULT_HEADER_IDENTITY_MODE.tablet,
    desktop: stored
      ? coerceHeaderIdentityMode(stored.desktop, 'desktop')
      : DEFAULT_HEADER_IDENTITY_MODE.desktop,
  }
}

export function currentHeaderIdentityMode(tier?: ViewportTier): HeaderIdentityMode {
  return loadHeaderIdentityMode()[tier ?? currentViewportTier()]
}

export function saveHeaderIdentityMode(
  pref: ResponsivePref<HeaderIdentityMode>,
): ResponsivePref<HeaderIdentityMode> {
  const next: ResponsivePref<HeaderIdentityMode> = {
    mobile: coerceHeaderIdentityMode(pref.mobile, 'mobile'),
    tablet: coerceHeaderIdentityMode(pref.tablet, 'tablet'),
    desktop: coerceHeaderIdentityMode(pref.desktop, 'desktop'),
  }
  try {
    localStorage.setItem(HEADER_IDENTITY_STORAGE_KEY, JSON.stringify(next))
    window.dispatchEvent(new CustomEvent(HEADER_IDENTITY_CHANGED_EVENT))
  } catch {
    /* persistence is best-effort */
  }
  applyHeaderIdentityAttribute()
  return { ...next }
}

/**
 * Stamp the ACTIVE tier's mode on the document root so CSS can collapse the
 * identity column without a second width guess in the component.
 */
export function applyHeaderIdentityAttribute(
  root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
  tier: ViewportTier = currentViewportTier(),
): HeaderIdentityMode {
  const mode = currentHeaderIdentityMode(tier)
  if (root) root.setAttribute(HEADER_IDENTITY_ATTRIBUTE, mode)
  return mode
}

/** Live mode for the tier the window is actually in. */
export function useHeaderIdentityMode(): HeaderIdentityMode {
  const [mode, setMode] = useState<HeaderIdentityMode>(() => currentHeaderIdentityMode())
  useEffect(() => {
    const sync = () => setMode(currentHeaderIdentityMode())
    window.addEventListener(HEADER_IDENTITY_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    const unsubscribeTier = subscribeViewportTier(() => {
      applyHeaderIdentityAttribute()
      sync()
    })
    return () => {
      window.removeEventListener(HEADER_IDENTITY_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
      unsubscribeTier()
    }
  }, [])
  return mode
}
