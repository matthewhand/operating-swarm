/**
 * #1215 / #1219 / #1220 — composer affordance visibility preferences.
 *
 * Two opt-in surfaces share this module:
 *
 * 1. **Provider dropdown** (#1215 general toggle, #1219 mobile default-off):
 *    the composer's provider/model routing picker. #878 made it a plain
 *    boolean (default visible everywhere); #1219 demotes mobile to hidden
 *    unless the user explicitly opts in per viewport tier (#833), and
 *    #1215 adds the general switch behind it. Resolution: an explicit tier
 *    override wins; otherwise the tier default (mobile hidden, tablet and
 *    desktop visible per #878's shipped behavior).
 *
 * 2. **AI prompt rewrite** (#1220): the composer `+` menu's "Rewrite prompt
 *    with AI" action. Disabled (menu item absent) by default — it fires
 *    auxiliary LLM inference per use, so it must be a deliberate opt-in.
 *    A single boolean (not tiered): the cost concern is tier-independent.
 *
 * 3. **Composer submit button**: whether the `↑` send button is painted, per
 *    viewport tier. Touch tiers ship visible, desktop ships hidden (Enter sends
 *    there); see {@link DEFAULT_SEND_BUTTON_TIERS} for why the axis runs
 *    opposite to the provider picker above.
 *
 * Storage + CustomEvent pattern mirrors `composerShowProvider.ts` so
 * ChatPage reacts without a reload.
 */
import {
  currentViewportTier,
  type ResponsivePref,
  type ViewportTier,
} from './responsivePrefs'

export const COMPOSER_SHOW_PROVIDER_TIERS_KEY = 'swarm_composer_show_provider_tiers'
export const COMPOSER_SHOW_PROVIDER_TIERS_EVENT = 'swarm:set-composer-show-provider-tiers'
export const COMPOSER_SEND_BUTTON_TIERS_KEY = 'os.composerSendButtonTiers'
export const COMPOSER_SEND_BUTTON_TIERS_EVENT = 'swarm:set-composer-send-button-tiers'
export const COMPOSER_REWRITE_ENABLED_KEY = 'swarm_composer_rewrite_enabled'
export const COMPOSER_REWRITE_ENABLED_EVENT = 'swarm:set-composer-rewrite-enabled'

/**
 * #1219: mobile ships hidden. Tablet/desktop keep #878's visible default —
 * the dropdown earned its place there; on a phone it eats the composer.
 */
export const DEFAULT_SHOW_PROVIDER_TIERS: ResponsivePref<boolean> = {
  mobile: false,
  tablet: true,
  desktop: true,
}

function readBooleanList(raw: string | null): Partial<ResponsivePref<boolean>> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null) return parsed
  } catch {
    /* corrupt value — fall through to defaults */
  }
  return null
}

export function loadShowProviderTiers(): ResponsivePref<boolean> {
  let stored: Partial<ResponsivePref<boolean>> | null = null
  try {
    stored = readBooleanList(localStorage.getItem(COMPOSER_SHOW_PROVIDER_TIERS_KEY))
  } catch {
    /* storage unavailable */
  }
  // #878 compatibility: a legacy boolean value seeds every tier the user had
  // visible; a legacy 'false' stays hidden everywhere.
  try {
    if (!stored) {
      const legacy = localStorage.getItem('swarm_composer_show_provider')
      if (legacy === 'false') stored = { mobile: false, tablet: false, desktop: false }
      else if (legacy === 'true') stored = { mobile: true, tablet: true, desktop: true }
    }
  } catch {
    /* storage unavailable */
  }
  return {
    mobile: stored?.mobile ?? DEFAULT_SHOW_PROVIDER_TIERS.mobile,
    tablet: stored?.tablet ?? DEFAULT_SHOW_PROVIDER_TIERS.tablet,
    desktop: stored?.desktop ?? DEFAULT_SHOW_PROVIDER_TIERS.desktop,
  }
}

/** The resolved visibility for the tier the user is actually in right now. */
export function currentShowProviderResolved(tier?: ViewportTier): boolean {
  const resolved = loadShowProviderTiers()
  return resolved[tier ?? currentViewportTier()]
}

export function saveShowProviderTiers(pref: ResponsivePref<boolean>): ResponsivePref<boolean> {
  try {
    localStorage.setItem(COMPOSER_SHOW_PROVIDER_TIERS_KEY, JSON.stringify(pref))
    window.dispatchEvent(new CustomEvent(COMPOSER_SHOW_PROVIDER_TIERS_EVENT))
  } catch {
    /* persistence is best-effort */
  }
  return { ...pref }
}

export function loadRewriteEnabled(): boolean {
  try {
    return localStorage.getItem(COMPOSER_REWRITE_ENABLED_KEY) === 'true'
  } catch {
    return false
  }
}

export function saveRewriteEnabled(enabled: boolean): boolean {
  try {
    localStorage.setItem(COMPOSER_REWRITE_ENABLED_KEY, String(enabled))
    window.dispatchEvent(new CustomEvent(COMPOSER_REWRITE_ENABLED_EVENT, { detail: enabled }))
  } catch {
    /* persistence is best-effort */
  }
  return enabled
}

/**
 * Whether the composer's submit button is PAINTED, per viewport tier.
 *
 * Ships VISIBLE on the two touch tiers and HIDDEN on desktop, which is the
 * product default rather than a mechanism detail:
 *
 *  - Touch tiers keep it. There is no hover, no keyboard and no muscle memory
 *    to fall back on; on a phone the button is often the only way to send that
 *    anybody will discover.
 *  - Desktop hides it. A keyboard user presses Enter, which the composer's
 *    keydown handler sends regardless of this pref, so the 2.25rem slot beside
 *    the input is pure chrome on the widest layout. `Escape` is untouched by
 *    hiding anything, so cancelling is unaffected too.
 *
 * Hiding is a paint decision only. The form keeps a named (screen-reader
 * addressed) submit control on every tier, so no tier trades the affordance for
 * the capability, and Settings → Aesthetics flips any tier either way without a
 * reload.
 *
 * Note the axis runs the OPPOSITE way to the provider picker a few lines up:
 * that one defaults hidden on mobile and visible on tablet/desktop, because on
 * a phone it eats the composer. This one is about reclaiming desktop width. Two
 * tables in the same pane with opposite intuitions is worth knowing about
 * before editing either.
 */
export const DEFAULT_SEND_BUTTON_TIERS: ResponsivePref<boolean> = {
  mobile: true,
  tablet: true,
  desktop: false,
}

/** Per-tier `??` default, corrupt value → the whole default. */
export function loadSendButtonTiers(): ResponsivePref<boolean> {
  let stored: Partial<ResponsivePref<boolean>> | null = null
  try {
    stored = readBooleanList(localStorage.getItem(COMPOSER_SEND_BUTTON_TIERS_KEY))
  } catch {
    /* storage unavailable */
  }
  return {
    mobile: stored?.mobile ?? DEFAULT_SEND_BUTTON_TIERS.mobile,
    tablet: stored?.tablet ?? DEFAULT_SEND_BUTTON_TIERS.tablet,
    desktop: stored?.desktop ?? DEFAULT_SEND_BUTTON_TIERS.desktop,
  }
}

/** The resolved visibility for the tier the user is actually in right now. */
export function currentSendButtonResolved(tier?: ViewportTier): boolean {
  return loadSendButtonTiers()[tier ?? currentViewportTier()]
}

export function saveSendButtonTiers(pref: ResponsivePref<boolean>): ResponsivePref<boolean> {
  try {
    localStorage.setItem(COMPOSER_SEND_BUTTON_TIERS_KEY, JSON.stringify(pref))
    window.dispatchEvent(new CustomEvent(COMPOSER_SEND_BUTTON_TIERS_EVENT))
  } catch {
    /* persistence is best-effort */
  }
  return { ...pref }
}
