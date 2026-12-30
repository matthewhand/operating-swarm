import type { AvatarMotionState } from './types'
import type { AvatarPulse } from './effects'

export const AVATAR_EFFECT_DEBUG_EVENT = 'os:avatar-effect-debug'

export interface AvatarEffectDebug {
  clockMs?: number
  state?: AvatarMotionState
  pulse?: AvatarPulse | null
  /** Pin the first swish to a named frame; `mid` is the ~90° half-turn. */
  swishAt?: 'start' | 'mid' | 'end'
}

declare global {
  interface Window {
    __osAvatarEffectDebug?: AvatarEffectDebug
    __osSetAvatarEffectDebug?: (next: AvatarEffectDebug | null) => void
  }
}

export function readAvatarEffectDebug(): AvatarEffectDebug {
  if (typeof window === 'undefined') return {}
  return window.__osAvatarEffectDebug ?? {}
}

export function setAvatarEffectDebug(next: AvatarEffectDebug | null): void {
  if (typeof window === 'undefined') return
  if (next) window.__osAvatarEffectDebug = next
  else delete window.__osAvatarEffectDebug
  window.dispatchEvent(new CustomEvent(AVATAR_EFFECT_DEBUG_EVENT))
}

export function bindAvatarEffectDebug(): void {
  if (typeof window === 'undefined') return
  window.__osSetAvatarEffectDebug = setAvatarEffectDebug
}
