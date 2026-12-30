/**
 * #833 — viewport-tiered responsive preferences (Mobile / Tablet / Desktop).
 *
 * Three standard tiers keyed off window width (matching Tailwind's `sm` and
 * `lg` breaks): mobile < 640px, tablet 640–1023px, desktop ≥ 1024px. A
 * {@link ResponsivePref} carries a value per tier so touch devices (no
 * hover) can default to always-visible controls while desktop keeps
 * hover-reveal — without ad-hoc Tailwind classes scattered per component.
 *
 * Defaults ship touch-aware values; the shell stamps `data-viewport` on
 * `<html>` so CSS can adapt instantly without re-render latency, and
 * {@link useResponsivePref} re-evaluates live on resize / orientation
 * change.
 */
import { useEffect, useState } from 'react'

export type ViewportTier = 'mobile' | 'tablet' | 'desktop'

export type ResponsivePref<T> = Record<ViewportTier, T>

export const VIEWPORT_TIERS: readonly ViewportTier[] = ['mobile', 'tablet', 'desktop']

export const MOBILE_MAX_PX = 639
export const TABLET_MAX_PX = 1023

export function viewportTierFromWidth(width: number): ViewportTier {
  if (width <= MOBILE_MAX_PX) return 'mobile'
  if (width <= TABLET_MAX_PX) return 'tablet'
  return 'desktop'
}

export function currentViewportTier(): ViewportTier {
  if (typeof window === 'undefined') return 'desktop'
  return viewportTierFromWidth(window.innerWidth)
}

/** Live tier updates on resize / orientation change. */
export function subscribeViewportTier(onChange: (tier: ViewportTier) => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handler = () => onChange(currentViewportTier())
  // BOTH events, because the docstring above claims both. It used to add
  // `resize` only, which made the claim false: an orientation change that did not
  // also fire a resize left the tier stale, and every consumer of this listener —
  // the hook below, the transcript-separator prefs, the rail footer mode — reads
  // the tier as the tier the operator is actually looking at. `orientationchange`
  // is not deprecated; it is the only signal some engines give for a rotation
  // that does not change the viewport width (a landscape phone at the same
  // width as its portrait width is the case that matters).
  window.addEventListener('resize', handler)
  window.addEventListener('orientationchange', handler)
  return () => {
    window.removeEventListener('resize', handler)
    window.removeEventListener('orientationchange', handler)
  }
}

/** Reactive hook: the active tier for the current window. */
export function useViewportTier(): ViewportTier {
  const [tier, setTier] = useState<ViewportTier>(() => currentViewportTier())
  useEffect(() => subscribeViewportTier(setTier), [])
  return tier
}

/** Evaluate a pref for the active tier. */
export function useResponsivePref<T>(pref: ResponsivePref<T>): T {
  return pref[useViewportTier()]
}

// ----------------------------------------------------------- shipped prefs

/**
 * Message row actions (copy/reply/react/edit): always visible on touch
 * tiers, hover-reveal on desktop. This is the declared #833 default.
 */
export const DEFAULT_ACTIONS_ALWAYS_VISIBLE: ResponsivePref<boolean> = {
  mobile: true,
  tablet: true,
  desktop: false,
}

/**
 * #833 sidepane doctrine: left across ALL tiers; right placement is purely
 * an opt-in customization.
 */
export const DEFAULT_SIDEPANE_PLACEMENT: ResponsivePref<'left' | 'right'> = {
  mobile: 'left',
  tablet: 'left',
  desktop: 'left',
}

/**
 * Where the rail's PINNED grid is mounted — inside the agent list's own scroll
 * container (`'scroller'`) or as its own block above it (`'pane'`).
 *
 * Mobile ships `'scroller'`, and the reason is arithmetic rather than taste:
 * the pinned grid is in-flow and grows with the pin count, while the list below
 * it is `min-h-0 flex-1`. Once the pins are taller than the drawer, that flex
 * child resolves to ZERO and the unpinned seats are not merely below the fold —
 * there is no scroller left to scroll, because the pinned grid sits OUTSIDE it.
 * So the defect is unreachable content, not inconvenient content, and the fix
 * has to be containment rather than a cap: capping pins would drop seats the
 * operator can see on every other tier, and auto-collapsing the grid would put
 * pin status behind a gesture. Inside one scroller, pins and rows move together
 * and the last unpinned row is as reachable as the first.
 *
 * Tablet and desktop keep `'pane'`, which is what those tiers actually have
 * room for: the rail is 118px+ there, the pins are laid out in several columns,
 * and a grid that scrolled away with the rows would lose the always-visible
 * cluster those tiers are built around. This pref exists so the two shapes are
 * ONE declared fact in the module that already owns tiered rail preferences,
 * rather than a width literal a component invented for itself.
 *
 * Not persisted: like {@link DEFAULT_ACTIONS_ALWAYS_VISIBLE}, this is the
 * shipped layout per tier, not an operator setting. There is no UI to change it
 * and adding storage for a value nothing can set is the dead-knob defect
 * {@link DEFAULT_TRANSCRIPT_SEPARATOR_PREFS} documents.
 */
export type RailPinnedPlacement = 'scroller' | 'pane'
export const DEFAULT_RAIL_PINNED_PLACEMENT: ResponsivePref<RailPinnedPlacement> = {
  mobile: 'scroller',
  tablet: 'pane',
  desktop: 'pane',
}

/**
 * How the rail's bottom actions are presented on this tier.
 *
 * - `'rail'` — every footer row is mounted, in the footer's own flow, at the
 *   footer's own size. This is what every tier shipped before the popout.
 * - `'popout'` — the rows collapse behind ONE always-visible button, and opening
 *   it shows them in a curved popout of LARGE icons.
 *
 * Mobile ships `'popout'`. Two measurements, both against the built stylesheet,
 * are why. First the height: the footer rows are 2rem tall and there are six of
 * them once the hostname row is counted, so on a phone the rail's fixed end
 * spends ~10rem on chrome competing with the seat list for the same drawer
 * height. Second, and the reason a collapse alone was not enough: 2rem is 32px,
 * which is under the 44px a thumb needs and only over the 24px WCAG 2.2
 * minimum — so the collapsed menu still handed the operator six targets that are
 * hard to hit. `'popout'` makes the trigger and the revealed icons large instead
 * of making the menu merely shorter.
 *
 * Tablet and desktop ship `'rail'`: there the footer is not competing for height
 * (the rail is tall and the list scrolls internally), the rows are the operator's
 * fastest route to Settings, and a 32px row under a mouse is not a defect.
 * Collapsing a menu that had room only moves a click, so this is a phone fix and
 * stays a phone fix.
 *
 * It is PERSISTED, and that is the difference from the shipped constant it
 * replaces. A view-mode difference with no way to turn it off is a hardcoded
 * difference, which this repo's UI doctrine now forbids: this is the case the
 * doctrine names as its first example, and the control lives in Aesthetics →
 * Responsive & Viewport alongside the message-action rows and the composer
 * affordances. Each tier is stored separately, so forcing the popout on a
 * desktop does not also force it on a tablet.
 */
export type RailFooterMode = 'rail' | 'popout'
export const RAIL_FOOTER_MODES: readonly RailFooterMode[] = ['rail', 'popout']
export const DEFAULT_RAIL_FOOTER_MODE: ResponsivePref<RailFooterMode> = {
  mobile: 'popout',
  tablet: 'rail',
  desktop: 'rail',
}
export const RAIL_FOOTER_MODE_STORAGE_KEY = 'os.railFooterModes'
export const RAIL_FOOTER_MODE_CHANGED_EVENT = 'swarm:rail-footer-modes-changed'

/** The shipped mode for a tier, used as the fallback for one unusable tier. */
const SHIPPED_RAIL_FOOTER_MODE: ResponsivePref<RailFooterMode> = {
  mobile: DEFAULT_RAIL_FOOTER_MODE.mobile,
  tablet: DEFAULT_RAIL_FOOTER_MODE.tablet,
  desktop: DEFAULT_RAIL_FOOTER_MODE.desktop,
}

/**
 * A stored value outside the union is REJECTED, per tier.
 *
 * `??` is not enough for the same reason {@link coerceNotificationMode} explains:
 * `{}`, `'drawer'` and `{mobile: 7}` all produce a non-undefined value, and
 * passing one through would put an unrenderable mode into the footer's ternary.
 * An unusable tier degrades to the SHIPPED mode for that tier, so a corrupt
 * store cannot leave the footer with no trigger at all.
 */
export function coerceRailFooterMode(value: unknown, tier: ViewportTier): RailFooterMode {
  if (typeof value === 'string' && (RAIL_FOOTER_MODES as readonly string[]).includes(value)) {
    return value as RailFooterMode
  }
  return SHIPPED_RAIL_FOOTER_MODE[tier]
}

/**
 * Per-tier load. Fallback is per TIER, never wholesale: a stored object that
 * only names `mobile` leaves tablet and desktop at their own defaults.
 */
export function loadRailFooterMode(): ResponsivePref<RailFooterMode> {
  let stored: Partial<Record<ViewportTier, unknown>> | null = null
  try {
    const raw = localStorage.getItem(RAIL_FOOTER_MODE_STORAGE_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) {
        stored = parsed as Partial<Record<ViewportTier, unknown>>
      }
    }
  } catch {
    /* corrupt JSON, or storage unavailable — fall through to defaults */
  }
  return {
    mobile: stored ? coerceRailFooterMode(stored.mobile, 'mobile') : DEFAULT_RAIL_FOOTER_MODE.mobile,
    tablet: stored ? coerceRailFooterMode(stored.tablet, 'tablet') : DEFAULT_RAIL_FOOTER_MODE.tablet,
    desktop: stored
      ? coerceRailFooterMode(stored.desktop, 'desktop')
      : DEFAULT_RAIL_FOOTER_MODE.desktop,
  }
}

/** The resolved mode for the tier the user is actually in right now. */
export function currentRailFooterMode(tier?: ViewportTier): RailFooterMode {
  return loadRailFooterMode()[tier ?? currentViewportTier()]
}

type RailFooterModeListener = (pref: ResponsivePref<RailFooterMode>) => void

const railFooterModeSavedListeners = new Set<RailFooterModeListener>()

/**
 * Notified after a rail-footer write has landed in storage.
 *
 * The side-pane bottom layout owns whether those rows are mounted once its
 * own key exists. This save has to be able to update that key, or the older
 * Aesthetics control stops collapsing the footer the moment the newer key is
 * written. The listener lives in that module so this file does not import it.
 */
export function subscribeRailFooterModeSaved(listener: RailFooterModeListener): () => void {
  railFooterModeSavedListeners.add(listener)
  return () => {
    railFooterModeSavedListeners.delete(listener)
  }
}

/** Persist and notify. The written value is the sanitised one. */
export function saveRailFooterMode(pref: ResponsivePref<RailFooterMode>): ResponsivePref<RailFooterMode> {
  const next: ResponsivePref<RailFooterMode> = {
    mobile: coerceRailFooterMode(pref.mobile, 'mobile'),
    tablet: coerceRailFooterMode(pref.tablet, 'tablet'),
    desktop: coerceRailFooterMode(pref.desktop, 'desktop'),
  }
  try {
    localStorage.setItem(RAIL_FOOTER_MODE_STORAGE_KEY, JSON.stringify(next))
    for (const listener of railFooterModeSavedListeners) {
      try {
        listener(next)
      } catch {
        /* one mirror must not swallow the stored mode or the event */
      }
    }
    window.dispatchEvent(new CustomEvent(RAIL_FOOTER_MODE_CHANGED_EVENT))
  } catch {
    /* persistence is best-effort */
  }
  return { ...next }
}

/**
 * Live rail-footer modes.
 *
 * Re-reads on the pref event, on a cross-tab `storage` write, and on resize —
 * which is what changes the active tier, and so which of the three values is the
 * one that applies.
 */
export function useRailFooterMode(): ResponsivePref<RailFooterMode> {
  const [pref, setPref] = useState<ResponsivePref<RailFooterMode>>(() => loadRailFooterMode())
  const [, setTier] = useState<ViewportTier>(() => currentViewportTier())
  useEffect(() => {
    const sync = () => setPref(loadRailFooterMode())
    const retier = () => setTier(currentViewportTier())
    window.addEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    const unsubscribeTier = subscribeViewportTier(retier)
    return () => {
      window.removeEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
      unsubscribeTier()
    }
  }, [])
  return pref
}

/**
 * How a transcript progress notice is presented, per viewport tier.
 *
 * - `none` — the notice is not shown at all. It is still recorded in the
 *   transcript; this governs presentation only.
 * - `inline` — the pre-#1874 behaviour: a permanent status row in the
 *   transcript, mixed in with the conversation.
 * - `popups` — the notice is raised as a transient toast instead of a row.
 */
export type NotificationMode = 'none' | 'inline' | 'popups'

export const NOTIFICATION_MODES: readonly NotificationMode[] = ['none', 'inline', 'popups']

/**
 * #1874 — every tier ships QUIET.
 *
 * The original design table asked for desktop `popups`, on the reasoning that a
 * wide transcript can absorb a toast. The operator's brief was "not unless
 * configured", and that is what this ships: no notification appears on any tier
 * the operator did not ask for. Choosing `inline` or `popups` in
 * Aesthetics → Viewport IS the configuration that turns it on.
 *
 * Note what this is not: it is presentation, not delivery. The backend still
 * emits and persists every notice whatever the mode says, so nothing is lost by
 * setting a tier back to `none`, and `none` does not mean the seat cannot
 * notify — only that this transcript is not showing it.
 */
export const DEFAULT_NOTIFICATION_MODES: ResponsivePref<NotificationMode> = {
  mobile: 'none',
  tablet: 'none',
  desktop: 'none',
}

/** Shell attribute for CSS keyed on the active tier. */
export function viewportDataAttribute(tier: ViewportTier): string {
  return `data-viewport="${tier}"`
}

// --------------------------------------------------- persisted overrides

export const ACTIONS_VISIBLE_STORAGE_KEY = 'os.actionsAlwaysVisible'
export const ACTIONS_PREFS_CHANGED_EVENT = 'swarm:responsive-prefs-changed'

/** Load the per-tier action-row visibility override, or the shipped default. */
export function loadActionsAlwaysVisible(): ResponsivePref<boolean> {
  try {
    const raw = localStorage.getItem(ACTIONS_VISIBLE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ResponsivePref<boolean>>
      if (typeof parsed === 'object' && parsed !== null) {
        return {
          mobile: parsed.mobile ?? DEFAULT_ACTIONS_ALWAYS_VISIBLE.mobile,
          tablet: parsed.tablet ?? DEFAULT_ACTIONS_ALWAYS_VISIBLE.tablet,
          desktop: parsed.desktop ?? DEFAULT_ACTIONS_ALWAYS_VISIBLE.desktop,
        }
      }
    }
  } catch {}
  return { ...DEFAULT_ACTIONS_ALWAYS_VISIBLE }
}

/** Persist the per-tier action-row visibility override and notify listeners. */
export function saveActionsAlwaysVisible(pref: ResponsivePref<boolean>): ResponsivePref<boolean> {
  try {
    localStorage.setItem(ACTIONS_VISIBLE_STORAGE_KEY, JSON.stringify(pref))
    window.dispatchEvent(new CustomEvent(ACTIONS_PREFS_CHANGED_EVENT))
  } catch {}
  return { ...pref }
}

// ------------------------------------------------- notification mode (#1874)

export const NOTIFICATION_MODES_STORAGE_KEY = 'os.notificationModes'
export const NOTIFICATION_MODES_CHANGED_EVENT = 'swarm:notification-modes-changed'

/** The only fallback a broken or absent value is allowed to reach. */
export const QUIET_NOTIFICATION_MODE: NotificationMode = DEFAULT_NOTIFICATION_MODES.desktop

/**
 * A stored value outside the union is REJECTED, not passed through.
 *
 * `??` is not enough here: `{}` and `"popups"` and `{desktop: 7}` all produce a
 * non-undefined value, and passing one through would put an unrenderable mode
 * into a `switch`. Anything unusable collapses to the quiet mode for that tier,
 * so a corrupt row degrades to quiet rather than to loud or to a crash.
 */
export function coerceNotificationMode(value: unknown): NotificationMode {
  return typeof value === 'string' && (NOTIFICATION_MODES as readonly string[]).includes(value)
    ? (value as NotificationMode)
    : QUIET_NOTIFICATION_MODE
}

/**
 * Per-tier load. Fallback is per TIER, never wholesale: a stored object that
 * only names `mobile` leaves tablet and desktop at their own defaults, and one
 * unusable tier does not condemn the other two.
 */
export function loadNotificationModes(): ResponsivePref<NotificationMode> {
  let stored: Partial<Record<ViewportTier, unknown>> | null = null
  try {
    const raw = localStorage.getItem(NOTIFICATION_MODES_STORAGE_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) {
        stored = parsed as Partial<Record<ViewportTier, unknown>>
      }
    }
  } catch {
    /* corrupt JSON — fall through to defaults */
  }
  return {
    mobile: stored ? coerceNotificationMode(stored.mobile) : DEFAULT_NOTIFICATION_MODES.mobile,
    tablet: stored ? coerceNotificationMode(stored.tablet) : DEFAULT_NOTIFICATION_MODES.tablet,
    desktop: stored ? coerceNotificationMode(stored.desktop) : DEFAULT_NOTIFICATION_MODES.desktop,
  }
}

/** The resolved mode for the tier the user is actually in right now. */
export function currentNotificationMode(tier?: ViewportTier): NotificationMode {
  return loadNotificationModes()[tier ?? currentViewportTier()]
}

/**
 * Persist and notify. The written value is the sanitised one — an unusable tier
 * is stored as `none` rather than round-tripping the junk back out of storage.
 */
export function saveNotificationModes(
  pref: ResponsivePref<NotificationMode>,
): ResponsivePref<NotificationMode> {
  const next: ResponsivePref<NotificationMode> = {
    mobile: coerceNotificationMode(pref.mobile),
    tablet: coerceNotificationMode(pref.tablet),
    desktop: coerceNotificationMode(pref.desktop),
  }
  try {
    localStorage.setItem(NOTIFICATION_MODES_STORAGE_KEY, JSON.stringify(next))
    window.dispatchEvent(new CustomEvent(NOTIFICATION_MODES_CHANGED_EVENT))
  } catch {
    /* persistence is best-effort */
  }
  return next
}

/**
 * Per-tier separator threshold.
 *
 * #2053 removed the `format` half of this preference. It selected between
 * `elapsed-hours` and `elapsed-days`, and both branches produced only the
 * `{n} hours since last message` line that change deleted — so once the visible
 * text went, the preference had nothing left to choose between and became a
 * setting that lied about what it did. It is not replaced: the surviving half,
 * `thresholdMinutes`, is a real choice with two distinct outcomes (a divider at
 * an hour and none at four), and a preference whose options are indistinguishable
 * is worse than no preference.
 *
 * There was also never a UI for it. `SEPARATOR_FORMATS` was exported and read by
 * nothing outside this module; the only way to change a tier's format was to
 * write `os.transcriptSeparators` into localStorage by hand. A stored `format`
 * from before the change is now ignored on load, which is what removes the last
 * way the dead knob could be set.
 */
export interface TranscriptSeparatorPref {
  /** A gap must be STRICTLY longer than this many minutes to be marked. */
  thresholdMinutes: number
}

/**
 * A break of more than an hour is a break. Shipped on every tier.
 *
 * Per tier rather than global so a future tier that wants fewer dividers has a
 * place to say so. The per-tier key used to earn that by carrying a `format`
 * that differed between tiers; #2053 removed it, and the structure stays because
 * it is the only place a per-tier threshold can live — not because it is
 * currently carrying a per-tier difference.
 */
export const DEFAULT_TRANSCRIPT_SEPARATOR_PREFS: ResponsivePref<TranscriptSeparatorPref> = {
  mobile: { thresholdMinutes: 60 },
  tablet: { thresholdMinutes: 60 },
  desktop: { thresholdMinutes: 60 },
}

export const TRANSCRIPT_SEPARATOR_STORAGE_KEY = 'os.transcriptSeparators'
export const TRANSCRIPT_SEPARATOR_CHANGED_EVENT = 'swarm:transcript-separators-changed'

/** The widest break worth marking, so a corrupt value cannot silently mute it. */
export const MAX_SEPARATOR_THRESHOLD_MINUTES = 24 * 60

const DEFAULT_SEPARATOR_THRESHOLD_MINUTES = 60

export function coerceSeparatorThreshold(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SEPARATOR_THRESHOLD_MINUTES
  }
  const whole = Math.floor(value)
  if (whole < 1) return 1
  if (whole > MAX_SEPARATOR_THRESHOLD_MINUTES) return MAX_SEPARATOR_THRESHOLD_MINUTES
  return whole
}

/** Per tier, so one broken tier never condemns the other two. */
export function loadTranscriptSeparatorPrefs(): ResponsivePref<TranscriptSeparatorPref> {
  let stored: Partial<Record<ViewportTier, unknown>> | null = null
  try {
    const raw = localStorage.getItem(TRANSCRIPT_SEPARATOR_STORAGE_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) {
        stored = parsed as Partial<Record<ViewportTier, unknown>>
      }
    }
  } catch {
    /* corrupt JSON — fall through to defaults */
  }
  const tierPref = (tier: ViewportTier): TranscriptSeparatorPref => {
    const value = stored?.[tier]
    const asObject = (typeof value === 'object' && value !== null ? value : {}) as Record<
      string,
      unknown
    >
    return {
      thresholdMinutes:
        stored && 'thresholdMinutes' in asObject
          ? coerceSeparatorThreshold(asObject.thresholdMinutes)
          : DEFAULT_TRANSCRIPT_SEPARATOR_PREFS[tier].thresholdMinutes,
    }
  }
  return {
    mobile: tierPref('mobile'),
    tablet: tierPref('tablet'),
    desktop: tierPref('desktop'),
  }
}

/** The resolved pref for the tier the user is actually in right now. */
export function currentTranscriptSeparatorPref(tier?: ViewportTier): TranscriptSeparatorPref {
  return loadTranscriptSeparatorPrefs()[tier ?? currentViewportTier()]
}

export function saveTranscriptSeparatorPrefs(
  pref: ResponsivePref<TranscriptSeparatorPref>,
): ResponsivePref<TranscriptSeparatorPref> {
  const next: ResponsivePref<TranscriptSeparatorPref> = {
    mobile: {
      thresholdMinutes: coerceSeparatorThreshold(pref.mobile?.thresholdMinutes),
    },
    tablet: {
      thresholdMinutes: coerceSeparatorThreshold(pref.tablet?.thresholdMinutes),
    },
    desktop: {
      thresholdMinutes: coerceSeparatorThreshold(pref.desktop?.thresholdMinutes),
    },
  }
  try {
    localStorage.setItem(TRANSCRIPT_SEPARATOR_STORAGE_KEY, JSON.stringify(next))
    window.dispatchEvent(new CustomEvent(TRANSCRIPT_SEPARATOR_CHANGED_EVENT))
  } catch {
    /* persistence is best-effort */
  }
  return next
}

/**
 * Live separator prefs. Re-reads on the pref event, on a cross-tab `storage`
 * write, and on resize — which is what changes the active tier, and so which
 * of the three values is the one that applies.
 */
export function useTranscriptSeparatorPrefs(): ResponsivePref<TranscriptSeparatorPref> {
  const [pref, setPref] = useState<ResponsivePref<TranscriptSeparatorPref>>(() =>
    loadTranscriptSeparatorPrefs(),
  )
  const [, setTier] = useState<ViewportTier>(() => currentViewportTier())

  useEffect(() => {
    const sync = () => setPref(loadTranscriptSeparatorPrefs())
    const retier = () => setTier(currentViewportTier())
    window.addEventListener(TRANSCRIPT_SEPARATOR_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    const unsubscribeTier = subscribeViewportTier(retier)
    return () => {
      window.removeEventListener(TRANSCRIPT_SEPARATOR_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
      unsubscribeTier()
    }
  }, [])

  return pref
}

/** The separator pref for the tier the window is actually in. */
export function useTranscriptSeparatorPref(): TranscriptSeparatorPref {
  return useTranscriptSeparatorPrefs()[currentViewportTier()]
}
