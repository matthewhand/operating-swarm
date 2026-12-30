/**
 * How the side pane's bottom item group presents on each viewport tier.
 *
 * By default Plugins, Routines, Groups, Feedback, Fleet and the hostname row
 * collapse behind one hamburger on the phone drawer so the agent list keeps
 * the height. Expanding restores today's full list. Settings stays outside
 * that group on every tier.
 *
 * The default is per tier and overrideable in Settings → Aesthetics →
 * Responsive & Viewport, mirroring {@link navbarToolsLayoutPrefs}. The
 * hamburger's open state lives on the pane; {@link SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE}
 * is a pre-paint / session mirror written after mount, never by a tier restamp.
 */
import { useEffect, useState } from 'react'
import {
  RAIL_FOOTER_MODE_CHANGED_EVENT,
  RAIL_FOOTER_MODE_STORAGE_KEY,
  currentViewportTier,
  subscribeRailFooterModeSaved,
  subscribeViewportTier,
  type RailFooterMode,
  type ResponsivePref,
  type ViewportTier,
} from './responsivePrefs'

export const SIDE_PANE_BOTTOM_LAYOUTS = ['collapsed', 'expanded'] as const

export type SidePaneBottomLayout = (typeof SIDE_PANE_BOTTOM_LAYOUTS)[number]

export const DEFAULT_SIDE_PANE_BOTTOM_LAYOUT: ResponsivePref<SidePaneBottomLayout> = {
  mobile: 'collapsed',
  tablet: 'collapsed',
  desktop: 'collapsed',
}

export const SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY = 'os.sidePaneBottomLayout'
export const SIDE_PANE_BOTTOM_LAYOUT_CHANGED_EVENT = 'swarm:side-pane-bottom-layout-changed'
export const SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE = 'data-os-side-pane-bottom'

export function coerceSidePaneBottomLayout(
  value: unknown,
  tier: ViewportTier,
): SidePaneBottomLayout {
  if (
    typeof value === 'string' &&
    (SIDE_PANE_BOTTOM_LAYOUTS as readonly string[]).includes(value)
  ) {
    return value as SidePaneBottomLayout
  }
  return DEFAULT_SIDE_PANE_BOTTOM_LAYOUT[tier]
}

function readStoredObject(key: string): Partial<Record<ViewportTier, unknown>> | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed as Partial<Record<ViewportTier, unknown>>
    }
  } catch {
    /* corrupt JSON or storage unavailable */
  }
  return null
}

function layoutFromRailFooterMode(value: unknown): SidePaneBottomLayout | null {
  if (value === 'popout') return 'collapsed'
  if (value === 'rail') return 'expanded'
  return null
}

export function loadSidePaneBottomLayout(): ResponsivePref<SidePaneBottomLayout> {
  const stored = readStoredObject(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY)
  const legacy = stored ? null : readStoredObject(RAIL_FOOTER_MODE_STORAGE_KEY)
  const source = stored ?? (legacy
    ? {
        mobile: layoutFromRailFooterMode(legacy.mobile),
        tablet: layoutFromRailFooterMode(legacy.tablet),
        desktop: layoutFromRailFooterMode(legacy.desktop),
      }
    : null)
  return {
    mobile: source
      ? coerceSidePaneBottomLayout(source.mobile, 'mobile')
      : DEFAULT_SIDE_PANE_BOTTOM_LAYOUT.mobile,
    tablet: source
      ? coerceSidePaneBottomLayout(source.tablet, 'tablet')
      : DEFAULT_SIDE_PANE_BOTTOM_LAYOUT.tablet,
    desktop: source
      ? coerceSidePaneBottomLayout(source.desktop, 'desktop')
      : DEFAULT_SIDE_PANE_BOTTOM_LAYOUT.desktop,
  }
}

export function currentSidePaneBottomLayout(tier?: ViewportTier): SidePaneBottomLayout {
  return loadSidePaneBottomLayout()[tier ?? currentViewportTier()]
}

function railFooterFromBottomLayout(
  pref: ResponsivePref<SidePaneBottomLayout>,
): ResponsivePref<RailFooterMode> {
  return {
    mobile: pref.mobile === 'collapsed' ? 'popout' : 'rail',
    tablet: pref.tablet === 'collapsed' ? 'popout' : 'rail',
    desktop: pref.desktop === 'collapsed' ? 'popout' : 'rail',
  }
}

export function saveSidePaneBottomLayout(
  pref: ResponsivePref<SidePaneBottomLayout>,
): ResponsivePref<SidePaneBottomLayout> {
  const next: ResponsivePref<SidePaneBottomLayout> = {
    mobile: coerceSidePaneBottomLayout(pref.mobile, 'mobile'),
    tablet: coerceSidePaneBottomLayout(pref.tablet, 'tablet'),
    desktop: coerceSidePaneBottomLayout(pref.desktop, 'desktop'),
  }
  try {
    localStorage.setItem(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY, JSON.stringify(next))
    localStorage.setItem(
      RAIL_FOOTER_MODE_STORAGE_KEY,
      JSON.stringify(railFooterFromBottomLayout(next)),
    )
  } catch {
    // A failed write must not report the unsaved value. The pane's
    // disclosure is independent of storage and must stay as it was.
    return loadSidePaneBottomLayout()
  }
  try {
    window.dispatchEvent(new CustomEvent(SIDE_PANE_BOTTOM_LAYOUT_CHANGED_EVENT))
    window.dispatchEvent(new CustomEvent(RAIL_FOOTER_MODE_CHANGED_EVENT))
  } catch {
    /* a listener threw; the stored value is already the source of truth */
  }
  return { ...next }
}

/**
 * Stamp the ACTIVE layout on the document root. Boot may call this once
 * before paint. After the side pane mounts it is the only writer, and it
 * passes the session toggle rather than the stored default.
 */
export function applySidePaneBottomLayoutAttribute(
  root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
  layout: SidePaneBottomLayout = currentSidePaneBottomLayout(),
): SidePaneBottomLayout {
  if (root) root.setAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE, layout)
  return layout
}

/** Live stored pref for every tier (Settings sheet). */
export function useSidePaneBottomLayoutPref(): ResponsivePref<SidePaneBottomLayout> {
  const [pref, setPref] = useState<ResponsivePref<SidePaneBottomLayout>>(() =>
    loadSidePaneBottomLayout(),
  )
  useEffect(() => {
    const sync = () => setPref(loadSidePaneBottomLayout())
    window.addEventListener(SIDE_PANE_BOTTOM_LAYOUT_CHANGED_EVENT, sync)
    window.addEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(SIDE_PANE_BOTTOM_LAYOUT_CHANGED_EVENT, sync)
      window.removeEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return pref
}

/** Live layout for the tier the window is actually in. */
export function useSidePaneBottomLayout(): SidePaneBottomLayout {
  const [layout, setLayout] = useState<SidePaneBottomLayout>(() => currentSidePaneBottomLayout())
  useEffect(() => {
    const sync = () => setLayout(currentSidePaneBottomLayout())
    window.addEventListener(SIDE_PANE_BOTTOM_LAYOUT_CHANGED_EVENT, sync)
    window.addEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    const unsubscribeTier = subscribeViewportTier(sync)
    return () => {
      window.removeEventListener(SIDE_PANE_BOTTOM_LAYOUT_CHANGED_EVENT, sync)
      window.removeEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
      unsubscribeTier()
    }
  }, [])
  return layout
}

function sidePaneBottomLayoutFromRailFooter(
  pref: ResponsivePref<RailFooterMode>,
): ResponsivePref<SidePaneBottomLayout> {
  return {
    mobile: pref.mobile === 'popout' ? 'collapsed' : 'expanded',
    tablet: pref.tablet === 'popout' ? 'collapsed' : 'expanded',
    desktop: pref.desktop === 'popout' ? 'collapsed' : 'expanded',
  }
}

/**
 * Once `os.sidePaneBottomLayout` exists it wins over the rail-footer store on
 * read. A later edit of the older control has to write this key too, or that
 * control keeps saying the rows collapsed while the pane still mounts them.
 * Absent key: do not create one. The loader already maps the rail-footer store.
 */
function mirrorRailFooterModeOntoSidePane(pref: ResponsivePref<RailFooterMode>): void {
  if (!readStoredObject(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY)) return
  const next = sidePaneBottomLayoutFromRailFooter(pref)
  const current = loadSidePaneBottomLayout()
  if (
    current.mobile === next.mobile &&
    current.tablet === next.tablet &&
    current.desktop === next.desktop
  ) {
    return
  }
  try {
    localStorage.setItem(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY, JSON.stringify(next))
  } catch {
    return
  }
  try {
    window.dispatchEvent(new CustomEvent(SIDE_PANE_BOTTOM_LAYOUT_CHANGED_EVENT))
  } catch {
    /* the stored value is already the source of truth */
  }
}

if (typeof window !== 'undefined') {
  subscribeRailFooterModeSaved(mirrorRailFooterModeOntoSidePane)
}
