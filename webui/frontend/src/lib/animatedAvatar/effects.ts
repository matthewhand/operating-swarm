import type { AnimatedAvatarsPreference, AvatarMotionState } from './types'

export type AvatarEffectKind = 'none' | 'orbit' | 'progress' | 'radar' | 'bang'
export type AvatarPulse = 'send' | 'receive'
export type EffectPresentation = 'full' | 'calm' | 'badge'

const BUSY: ReadonlySet<AvatarMotionState> = new Set(['thinking', 'streaming', 'working'])
const REST: ReadonlySet<AvatarMotionState> = new Set(['idle', 'done'])

export function effectForMotionState(state: AvatarMotionState): AvatarEffectKind {
  switch (state) {
    case 'thinking':
      return 'orbit'
    case 'streaming':
      return 'progress'
    case 'working':
      return 'radar'
    case 'failed':
      return 'bang'
    default:
      return 'none'
  }
}

export function pulseForStateChange(
  previous: AvatarMotionState,
  next: AvatarMotionState,
): AvatarPulse | null {
  if (previous === next) return null
  if (REST.has(previous) && BUSY.has(next)) return 'send'
  if (previous === 'thinking' && next === 'streaming') return 'receive'
  if (BUSY.has(previous) && next === 'done') return 'receive'
  return null
}

export function resolveEffectPresentation(
  preference: AnimatedAvatarsPreference,
  reducedMotion: boolean,
): EffectPresentation {
  if (preference === 'off' || reducedMotion) return 'badge'
  if (preference === 'calm') return 'calm'
  return 'full'
}

export function presentationFromMode(
  mode: 'on' | 'calm' | 'off' | 'static',
): EffectPresentation {
  if (mode === 'off' || mode === 'static') return 'badge'
  if (mode === 'calm') return 'calm'
  return 'full'
}

/**
 * The overlay clock changes every frame. A held face (done, a parked bang,
 * no packet) must not put that clock in its snapshot, or the settled pause
 * never sees two identical frames.
 */
export function effectClockDrivesFrame(input: {
  presentation: EffectPresentation
  effect: AvatarEffectKind
  pulse: AvatarPulse | null
}): boolean {
  if (input.pulse) return true
  if (input.presentation === 'badge') return false
  if (input.presentation === 'calm') {
    return input.effect === 'orbit' || input.effect === 'progress' || input.effect === 'radar'
  }
  return input.presentation === 'full' && input.effect !== 'none'
}

export function avatarFrameSnapshot(input: {
  yaw: number
  pitch: number
  offsetX: number
  offsetY: number
  zoom: number
  squashX: number
  clock: number
  pulse: AvatarPulse | null
  pulseMs: number
  phase: string
  clockDrivesFrame: boolean
}): string {
  const clock = input.clockDrivesFrame ? input.clock.toFixed(0) : '0'
  const pulseMs = input.clockDrivesFrame ? input.pulseMs.toFixed(0) : '0'
  return [
    input.yaw.toFixed(2),
    input.pitch.toFixed(2),
    input.offsetX.toFixed(3),
    input.offsetY.toFixed(3),
    input.zoom.toFixed(3),
    input.squashX.toFixed(3),
    clock,
    input.pulse || '',
    pulseMs,
    input.phase,
  ].join('|')
}
