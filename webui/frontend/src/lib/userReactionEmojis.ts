import { useCallback, useEffect, useState } from 'react'
import { DEFAULT_USER_REACTION_EMOJIS } from './messageReactions'
import { saveUserPrefs } from './userPrefs'

export const USER_REACTION_EMOJIS_STORAGE_KEY = 'swarm_user_reaction_emojis'
export const USER_REACTION_EMOJIS_CHANGED_EVENT = 'os:user-reaction-emojis-changed'

/**
 * Return the active allowed emojis for chat reactions.
 * Falls back to DEFAULT_USER_REACTION_EMOJIS (👍, 👎) when the allow-list is empty.
 */
export function resolveActiveUserReactionEmojis(emojis: readonly string[] | undefined): readonly string[] {
  if (!emojis || emojis.length === 0) {
    return DEFAULT_USER_REACTION_EMOJIS
  }
  return emojis
}

/**
 * Load the user reaction emoji allow-list from local storage or default fallbacks.
 */
export function loadUserReactionEmojis(): string[] {
  if (typeof window === 'undefined') {
    return [...DEFAULT_USER_REACTION_EMOJIS]
  }
  try {
    const raw = localStorage.getItem(USER_REACTION_EMOJIS_STORAGE_KEY)
    if (raw !== null) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed.map((e) => String(e).trim()).filter(Boolean)
      }
    }
  } catch {
    // fallback to defaults on error
  }
  return [...DEFAULT_USER_REACTION_EMOJIS]
}

/**
 * Save user reaction emoji allow-list to local storage and sync to user preferences.
 */
export function saveUserReactionEmojis(emojis: string[]): string[] {
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const item of emojis) {
    const s = String(item || '').trim()
    if (s && !seen.has(s)) {
      seen.add(s)
      cleaned.push(s)
    }
  }
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(USER_REACTION_EMOJIS_STORAGE_KEY, JSON.stringify(cleaned))
      window.dispatchEvent(
        new CustomEvent(USER_REACTION_EMOJIS_CHANGED_EVENT, { detail: cleaned }),
      )
    } catch {
      // ignore
    }
  }
  void saveUserPrefs({
    user_reaction_emojis: cleaned,
    values: { user_reaction_emojis: cleaned },
  })
  return cleaned
}

/**
 * Restore default 👍 / 👎 pair.
 */
export function resetUserReactionEmojis(): string[] {
  return saveUserReactionEmojis([...DEFAULT_USER_REACTION_EMOJIS])
}

/**
 * Hook to read and update user reaction emojis reactively.
 */
export function useUserReactionEmojis(): {
  emojis: string[]
  activeEmojis: readonly string[]
  setEmojis: (next: string[]) => void
  addEmoji: (emoji: string) => void
  removeEmoji: (emoji: string) => void
  resetDefaults: () => void
} {
  const [emojis, setEmojisState] = useState<string[]>(loadUserReactionEmojis)

  useEffect(() => {
    const onEvent = () => setEmojisState(loadUserReactionEmojis())
    window.addEventListener(USER_REACTION_EMOJIS_CHANGED_EVENT, onEvent)
    window.addEventListener('storage', onEvent)
    return () => {
      window.removeEventListener(USER_REACTION_EMOJIS_CHANGED_EVENT, onEvent)
      window.removeEventListener('storage', onEvent)
    }
  }, [])

  const setEmojis = useCallback((next: string[]) => {
    const saved = saveUserReactionEmojis(next)
    setEmojisState(saved)
  }, [])

  const addEmoji = useCallback((emoji: string) => {
    const trimmed = String(emoji || '').trim()
    if (!trimmed) return
    setEmojisState((prev) => {
      if (prev.includes(trimmed)) return prev
      const next = [...prev, trimmed]
      saveUserReactionEmojis(next)
      return next
    })
  }, [])

  const removeEmoji = useCallback((emoji: string) => {
    setEmojisState((prev) => {
      const next = prev.filter((e) => e !== emoji)
      saveUserReactionEmojis(next)
      return next
    })
  }, [])

  const resetDefaults = useCallback(() => {
    const saved = resetUserReactionEmojis()
    setEmojisState(saved)
  }, [])

  const activeEmojis = resolveActiveUserReactionEmojis(emojis)

  return { emojis, activeEmojis, setEmojis, addEmoji, removeEmoji, resetDefaults }
}
