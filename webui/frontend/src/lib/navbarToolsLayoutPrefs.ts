/**
 * How the top-right navbar buttons present on each viewport tier.
 *
 * By default the agents, history, computer, controls, theme and settings
 * controls collapse behind one hamburger on the phone tier so the floating
 * identity pill keeps the seat name and role badge. Tablet and desktop keep
 * today's full button row. Expanding the hamburger restores that row.
 *
 * The default is per tier and overrideable in Settings → Aesthetics →
 * Responsive & Viewport. The hamburger's open state lives on the panel;
 * {@link NAVBAR_TOOLS_LAYOUT_ATTRIBUTE} is a pre-paint / session mirror
 * written by ChatHeader after mount, never by a tier restamp.
 */
import { useEffect, useState } from 'react'
import {
  currentViewportTier,
  subscribeViewportTier,
  type ResponsivePref,
  type ViewportTier,
} from './responsivePrefs'

export const NAVBAR_TOOLS_LAYOUTS = ['collapsed', 'expanded'] as const

export type NavbarToolsLayout = (typeof NAVBAR_TOOLS_LAYOUTS)[number]

export const DEFAULT_NAVBAR_TOOLS_LAYOUT: ResponsivePref<NavbarToolsLayout> = {
  mobile: 'collapsed',
  tablet: 'expanded',
  desktop: 'expanded',
}

export const NAVBAR_TOOLS_LAYOUT_STORAGE_KEY = 'os.navbarToolsLayout'
export const NAVBAR_TOOLS_LAYOUT_CHANGED_EVENT = 'swarm:navbar-tools-layout-changed'
export const NAVBAR_TOOLS_LAYOUT_ATTRIBUTE = 'data-os-navbar-tools'

export function coerceNavbarToolsLayout(
  value: unknown,
  tier: ViewportTier,
): NavbarToolsLayout {
  if (typeof value === 'string' && (NAVBAR_TOOLS_LAYOUTS as readonly string[]).includes(value)) {
    return value as NavbarToolsLayout
  }
  return DEFAULT_NAVBAR_TOOLS_LAYOUT[tier]
}

export function loadNavbarToolsLayout(): ResponsivePref<NavbarToolsLayout> {
  let stored: Partial<Record<ViewportTier, unknown>> | null = null
  try {
    const raw = localStorage.getItem(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY)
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
      ? coerceNavbarToolsLayout(stored.mobile, 'mobile')
      : DEFAULT_NAVBAR_TOOLS_LAYOUT.mobile,
    tablet: stored
      ? coerceNavbarToolsLayout(stored.tablet, 'tablet')
      : DEFAULT_NAVBAR_TOOLS_LAYOUT.tablet,
    desktop: stored
      ? coerceNavbarToolsLayout(stored.desktop, 'desktop')
      : DEFAULT_NAVBAR_TOOLS_LAYOUT.desktop,
  }
}

export function currentNavbarToolsLayout(tier?: ViewportTier): NavbarToolsLayout {
  return loadNavbarToolsLayout()[tier ?? currentViewportTier()]
}

export function saveNavbarToolsLayout(
  pref: ResponsivePref<NavbarToolsLayout>,
): ResponsivePref<NavbarToolsLayout> {
  const next: ResponsivePref<NavbarToolsLayout> = {
    mobile: coerceNavbarToolsLayout(pref.mobile, 'mobile'),
    tablet: coerceNavbarToolsLayout(pref.tablet, 'tablet'),
    desktop: coerceNavbarToolsLayout(pref.desktop, 'desktop'),
  }
  try {
    localStorage.setItem(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // A failed write must not report the unsaved value. The header's
    // disclosure is independent of storage and must stay as it was.
    return loadNavbarToolsLayout()
  }
  try {
    window.dispatchEvent(new CustomEvent(NAVBAR_TOOLS_LAYOUT_CHANGED_EVENT))
  } catch {
    /* a listener threw; the stored value is already the source of truth */
  }
  return { ...next }
}

/**
 * Stamp the ACTIVE layout on the document root. Boot may call this once
 * before paint. After ChatHeader mounts it is the only writer, and it
 * passes the session toggle rather than the stored default.
 */
export function applyNavbarToolsLayoutAttribute(
  root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
  layout: NavbarToolsLayout = currentNavbarToolsLayout(),
): NavbarToolsLayout {
  if (root) root.setAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE, layout)
  return layout
}

/** Live stored pref for every tier (Settings sheet). */
export function useNavbarToolsLayoutPref(): ResponsivePref<NavbarToolsLayout> {
  const [pref, setPref] = useState<ResponsivePref<NavbarToolsLayout>>(() => loadNavbarToolsLayout())
  useEffect(() => {
    const sync = () => setPref(loadNavbarToolsLayout())
    window.addEventListener(NAVBAR_TOOLS_LAYOUT_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(NAVBAR_TOOLS_LAYOUT_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return pref
}

/** Live layout for the tier the window is actually in. */
export function useNavbarToolsLayout(): NavbarToolsLayout {
  const [layout, setLayout] = useState<NavbarToolsLayout>(() => currentNavbarToolsLayout())
  useEffect(() => {
    const sync = () => setLayout(currentNavbarToolsLayout())
    window.addEventListener(NAVBAR_TOOLS_LAYOUT_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    const unsubscribeTier = subscribeViewportTier(sync)
    return () => {
      window.removeEventListener(NAVBAR_TOOLS_LAYOUT_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
      unsubscribeTier()
    }
  }, [])
  return layout
}
