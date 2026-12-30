import { useEffect, useState } from 'react'
import { AVATAR_MOTION_EVENT, prefersReducedMotion } from '../motionPreference'
import type { AnimatedAvatarMode, AnimatedAvatarsPreference } from './types'

export const ANIMATED_AVATARS_STORAGE_KEY = 'os.animatedAvatars'
export const ANIMATED_AVATARS_EVENT = 'os:animated-avatars'

function safeStorage(): Storage | null {
  try {
    if (typeof globalThis.localStorage !== 'undefined') return globalThis.localStorage
  } catch {
    /* storage unavailable */
  }
  return null
}

export function loadAnimatedAvatarsPreference(): AnimatedAvatarsPreference {
  const value = safeStorage()?.getItem(ANIMATED_AVATARS_STORAGE_KEY)
  return value === 'calm' || value === 'off' ? value : 'on'
}

export function saveAnimatedAvatarsPreference(
  preference: AnimatedAvatarsPreference,
): AnimatedAvatarsPreference {
  const next: AnimatedAvatarsPreference =
    preference === 'calm' || preference === 'off' ? preference : 'on'
  try {
    safeStorage()?.setItem(ANIMATED_AVATARS_STORAGE_KEY, next)
  } catch {
    /* storage unavailable */
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(ANIMATED_AVATARS_EVENT, { detail: next }))
    } catch {
      /* window unavailable */
    }
  }
  return next
}

export function resolveAnimatedAvatarMode(
  preference: AnimatedAvatarsPreference = loadAnimatedAvatarsPreference(),
): AnimatedAvatarMode {
  if (preference === 'off') return 'off'
  if (prefersReducedMotion()) return 'static'
  return preference
}

export function useAnimatedAvatarsPreference(): AnimatedAvatarsPreference {
  const [preference, setPreference] = useState<AnimatedAvatarsPreference>(
    loadAnimatedAvatarsPreference,
  )
  useEffect(() => {
    const sync = () => setPreference(loadAnimatedAvatarsPreference())
    window.addEventListener(ANIMATED_AVATARS_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(ANIMATED_AVATARS_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return preference
}

export function useAnimatedAvatarMode(): AnimatedAvatarMode {
  const preference = useAnimatedAvatarsPreference()
  const [mode, setMode] = useState<AnimatedAvatarMode>(() =>
    resolveAnimatedAvatarMode(preference),
  )
  useEffect(() => {
    const sync = () => setMode(resolveAnimatedAvatarMode(loadAnimatedAvatarsPreference()))
    sync()
    window.addEventListener(ANIMATED_AVATARS_EVENT, sync)
    window.addEventListener(AVATAR_MOTION_EVENT, sync)
    window.addEventListener('storage', sync)
    const media =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    media?.addEventListener?.('change', sync)
    return () => {
      window.removeEventListener(ANIMATED_AVATARS_EVENT, sync)
      window.removeEventListener(AVATAR_MOTION_EVENT, sync)
      window.removeEventListener('storage', sync)
      media?.removeEventListener?.('change', sync)
    }
  }, [preference])
  return mode
}
