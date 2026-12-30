/**
 * #1244 — global avatar motion preference.
 *
 * Browsers broadcast `prefers-reduced-motion: reduce` to suppress decorative
 * motion. On several desktop Linux setups (e.g. Omarchy) that flag is on by
 * default, which silently froze every avatar animation. This module is the
 * single source of truth for the avatar case:
 *
 * The unset preference is `always`: avatars animate, including when the
 * system asks for reduced motion. Settings → Aesthetics → Animate avatars
 * is how an operator saves `system` and hands the decision back to that flag.
 *
 * The preference is mirrored onto the document root as
 * `data-avatar-motion="always"` unless the saved value is `system`. The
 * reduced-motion blocks in index.css are gated on
 * `html:not([data-avatar-motion='always']) …`, so the default and an explicit
 * always choice both stop those suppressions from matching and the base
 * animations resume. The same rule feeds the JS schedulers in
 * RobotAvatar/BeeAvatar through `useAvatarMotionEnabled()`.
 */

import { useEffect, useState } from 'react'

export type AvatarMotionPreference = 'system' | 'always'

export const AVATAR_MOTION_STORAGE_KEY = 'os.avatarMotion'
export const AVATAR_MOTION_EVENT = 'os:avatar-motion'
export const AVATAR_MOTION_ATTRIBUTE = 'data-avatar-motion'

function safeStorage(): Storage | null {
  try {
    if (typeof globalThis.localStorage !== 'undefined') return globalThis.localStorage
  } catch {
    /* storage unavailable / blocked */
  }
  return null
}

/** Stored preference. Defaults to 'always' so avatars animate by default across environments. */
export function loadAvatarMotionPreference(): AvatarMotionPreference {
  const storage = safeStorage()
  try {
    const val = storage?.getItem(AVATAR_MOTION_STORAGE_KEY)
    return val === 'system' ? 'system' : 'always'
  } catch {
    return 'always'
  }
}

/** Persist the preference, mirror it onto the root element, and notify. */
export function saveAvatarMotionPreference(
  preference: AvatarMotionPreference,
): AvatarMotionPreference {
  const next: AvatarMotionPreference = preference === 'always' ? 'always' : 'system'
  const storage = safeStorage()
  try {
    storage?.setItem(AVATAR_MOTION_STORAGE_KEY, next)
  } catch {
    /* storage unavailable / blocked */
  }
  applyAvatarMotionPreference()
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(AVATAR_MOTION_EVENT, { detail: next }))
    } catch {
      /* window unavailable */
    }
  }
  return next
}

/**
 * Reflect the stored preference onto the document root.
 * `data-avatar-motion="always"` is set for the unset default and for an
 * explicit always choice. The attribute is removed only when the operator
 * has saved `system`, which is what lets the reduced-motion CSS gate match.
 */
export function applyAvatarMotionPreference(
  root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
): AvatarMotionPreference {
  const preference = loadAvatarMotionPreference()
  if (root) {
    if (preference === 'always') root.setAttribute(AVATAR_MOTION_ATTRIBUTE, 'always')
    else root.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
  }
  return preference
}

/** True when avatars ignore system reduced motion: the unset default, or an explicit always. */
export function avatarMotionForced(): boolean {
  return loadAvatarMotionPreference() === 'always'
}

/** Raw OS/browser reduced-motion flag, independent of the opt-in. */
export function systemPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * True when motion should be suppressed for avatars: the system asks for
 * reduce and the stored preference is the explicit `system` choice.
 */
export function prefersReducedMotion(): boolean {
  return !avatarMotionForced() && systemPrefersReducedMotion()
}

/** Reactive preference; re-applies the root attribute and follows other tabs. */
export function useAvatarMotionPreference(): AvatarMotionPreference {
  const [preference, setPreference] = useState<AvatarMotionPreference>(
    loadAvatarMotionPreference,
  )
  useEffect(() => {
    const sync = () => {
      applyAvatarMotionPreference()
      setPreference(loadAvatarMotionPreference())
    }
    // The unset default is an attribute, not the absence of one. Mount has to
    // mirror it; waiting for a later save would leave the CSS gate frozen.
    sync()
    window.addEventListener(AVATAR_MOTION_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(AVATAR_MOTION_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return preference
}

/**
 * Whether avatar schedulers may run motion right now. Used by RobotAvatar and
 * BeeAvatar JS-driven blinks/wobbles. True for the unset default and for an
 * explicit always choice. False only when the operator saved `system` and the
 * OS asks for reduced motion. CSS loops use the same split via
 * `html:not([data-avatar-motion='always'])`.
 */
export function useAvatarMotionEnabled(): boolean {
  const preference = useAvatarMotionPreference()
  const [systemReduce, setSystemReduce] = useState(systemPrefersReducedMotion)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = () => setSystemReduce(media.matches)
    apply()
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', apply)
      return () => media.removeEventListener('change', apply)
    }
    media.addListener(apply)
    return () => media.removeListener(apply)
  }, [])
  return preference === 'always' || !systemReduce
}
