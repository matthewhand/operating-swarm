/**
 * Settings → Aesthetics → "Tint composer text to the agent".
 *
 * Server home: `/v1/preferences/`, one registry key
 * ({@link COMPOSER_TARGET_TINT_PREF_KEY}) inside the per-user `values` bag.
 * localStorage is a CACHE the server overwrites on hydrate, exactly as
 * `navbarPickerPrefs` and `badgeFieldPrefs` model it: the choice is about what
 * the operator sees in every browser they open the app in, so "which browser did
 * I set it in" is the wrong answer to "does my composer get tinted".
 *
 * Default ON. The absence of a stored value is the shipped state, and an
 * untouched install should show the tint — so `load` answers `true` when nothing
 * is stored, and only an explicit `false` (or `off`/`0`/`'false'`) reads as off.
 * That direction matters: a PATCH that fails must not silently leave the
 * composer untinted, and a row written by a build that predates the key must not
 * read as "off" either.
 */

import { useEffect, useState } from 'react'
import { saveUserPrefs } from './userPrefs'

/** The registry key in `PREF_REGISTRY` (`src/swarm/core/user_preferences.py`). */
export const COMPOSER_TARGET_TINT_PREF_KEY = 'composer_target_tint'
/** The browser cache. A cache, never the source of truth. */
const STORAGE_KEY = 'swarm:composer-target-tint'
export const COMPOSER_TARGET_TINT_CHANGED_EVENT = 'swarm:composer-target-tint-changed'

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/**
 * Coerce a stored or server-supplied value. Absent means ON; only an explicit
 * off-spelling reads as off.
 */
export function parseComposerTargetTint(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') return raw !== 0
  if (typeof raw === 'string') {
    const lowered = raw.trim().toLowerCase()
    // An empty string is the shape a blank PATCH value arrives in, and it is the
    // shape a preferences row written before this key existed reads back as.
    // Neither is an instruction to turn the tint off.
    if (lowered === '') return true
    if (['0', 'false', 'no', 'off'].includes(lowered)) return false
    if (['1', 'true', 'yes', 'on'].includes(lowered)) return true
  }
  return true
}

/** Read the server bag's answer, top-level key or `values` bag. */
export function composerTargetTintFromUserPrefs(prefs: unknown): boolean {
  const bag = prefs as Record<string, unknown> | null | undefined
  if (!bag || typeof bag !== 'object') return true
  const values =
    bag.values && typeof bag.values === 'object'
      ? (bag.values as Record<string, unknown>)
      : {}
  const raw = bag[COMPOSER_TARGET_TINT_PREF_KEY] ?? values[COMPOSER_TARGET_TINT_PREF_KEY]
  return parseComposerTargetTint(raw)
}

/** The cached answer, or the shipped default (on) when nothing is cached. */
export function loadComposerTargetTint(): boolean {
  const raw = safeStorage()?.getItem(STORAGE_KEY)
  if (raw === null || raw === undefined) return true
  return parseComposerTargetTint(raw)
}

export const loadComposerTargetTintEnabled = loadComposerTargetTint

/** Write the cache only. No PATCH, no event — the hydrate path. */
export function cacheComposerTargetTint(enabled: boolean): boolean {
  safeStorage()?.setItem(STORAGE_KEY, enabled ? 'on' : 'off')
  return enabled
}

/** Adopt the server's answer: the server wins, as it does everywhere else. */
export function applyComposerTargetTintFromUserPrefs(prefs: unknown): boolean {
  const enabled = composerTargetTintFromUserPrefs(prefs)
  cacheComposerTargetTint(enabled)
  dispatchComposerTargetTintChanged(enabled)
  return enabled
}

function dispatchComposerTargetTintChanged(enabled: boolean): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    window.dispatchEvent(
      new CustomEvent(COMPOSER_TARGET_TINT_CHANGED_EVENT, { detail: enabled }),
    )
  } catch {
    /* no window */
  }
}

/** Flip the toggle: cache first so the composer reacts on this tick, then PATCH. */
export function saveComposerTargetTint(enabled: boolean): boolean {
  cacheComposerTargetTint(enabled)
  dispatchComposerTargetTintChanged(enabled)
  void saveUserPrefs({ values: { [COMPOSER_TARGET_TINT_PREF_KEY]: enabled } })
  return enabled
}

/**
 * Subscribe to changes from this tab and from others. Returns the unsubscribe so
 * a mounted composer's listener cannot outlive it.
 */
export function subscribeComposerTargetTint(onChange: (enabled: boolean) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const sync = () => onChange(loadComposerTargetTint())
  window.addEventListener(COMPOSER_TARGET_TINT_CHANGED_EVENT, sync)
  window.addEventListener('storage', sync)
  return () => {
    window.removeEventListener(COMPOSER_TARGET_TINT_CHANGED_EVENT, sync)
    window.removeEventListener('storage', sync)
  }
}

/** Reactive read of the preference, for a settings control. */
export function useComposerTargetTintEnabled(): boolean {
  const [enabled, setEnabled] = useState(loadComposerTargetTint)
  useEffect(() => subscribeComposerTargetTint(setEnabled), [])
  return enabled
}