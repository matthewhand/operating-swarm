import { cubicBezierY } from './math'
import type { EffectPresentation } from './effects'

export const SWISH_MIN_MS = 300
export const SWISH_MAX_MS = 500
export const FACE_HOLD_MS = 1500
export const EFFECT_HOLD_MIN_MS = 2000
export const EFFECT_HOLD_MAX_MS = 2500

/** Ease-in-out whose Y stays in [0, 1], so yaw never overshoots 180°. */
const SWISH_EASE: [number, number, number, number] = [0.45, 0, 0.55, 1]

export type SwishPhase = 'face' | 'swish-to-effect' | 'effect' | 'swish-to-face'

export interface SwishTimeline {
  phase: SwishPhase
  t: number
  yaw: number
  faceOpacity: number
  effectOpacity: number
  direction: 1 | -1
  swishActive: boolean
}

function unitFromSeed(seed: number, shift: number): number {
  return ((Math.imul(seed ^ (seed >>> 16), 0x45d9f3b) >>> shift) & 0xffff) / 0xffff
}

export function swishDurationMs(seed: number): number {
  return SWISH_MIN_MS + unitFromSeed(seed, 3) * (SWISH_MAX_MS - SWISH_MIN_MS)
}

export function effectHoldMs(seed: number): number {
  return EFFECT_HOLD_MIN_MS + unitFromSeed(seed, 11) * (EFFECT_HOLD_MAX_MS - EFFECT_HOLD_MIN_MS)
}

export function swishDirection(seed: number, cycleIndex = 0): 1 | -1 {
  const bit = ((seed >>> (cycleIndex % 16)) ^ (cycleIndex * 17) ^ (seed >>> 3)) & 1
  return bit === 0 ? 1 : -1
}

function positiveMod(value: number, modulus: number): number {
  if (!(modulus > 0) || !Number.isFinite(value)) return 0
  const wrapped = value % modulus
  return wrapped < 0 ? wrapped + modulus : wrapped
}

function ease(amount: number): number {
  return cubicBezierY(amount, SWISH_EASE[0], SWISH_EASE[1], SWISH_EASE[2], SWISH_EASE[3])
}

/** Face stays readable through the half-turn; it drops only after ~90°. */
function faceFade(amount: number): number {
  if (amount <= 0.55) return 1
  return 1 - (amount - 0.55) / 0.45
}

/** Effect rotates in from the far side once the turn is underway. */
function effectFade(amount: number): number {
  if (amount <= 0.18) return 0
  if (amount >= 0.72) return 1
  return (amount - 0.18) / 0.54
}

/** Elapsed ms in the first swish whose |yaw| is nearest `targetAbsYaw`. */
export function swishClockAtYaw(seed: number, targetAbsYaw: number): number {
  const duration = swishDurationMs(seed)
  const want = Math.min(180, Math.max(0, Math.abs(targetAbsYaw)))
  let lo = 0
  let hi = duration
  for (let i = 0; i < 28; i += 1) {
    const mid = (lo + hi) / 2
    const frame = sampleSwishTimeline(mid, { seed, presentation: 'full' })
    if (Math.abs(frame.yaw) < want) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

export function sampleSwishTimeline(
  elapsedMs: number,
  options: { seed: number; presentation: EffectPresentation },
): SwishTimeline {
  if (options.presentation !== 'full') {
    return {
      phase: 'effect',
      t: 1,
      yaw: 0,
      faceOpacity: 0,
      effectOpacity: 1,
      direction: 1,
      swishActive: false,
    }
  }

  const seed = options.seed
  const swish = swishDurationMs(seed)
  const hold = effectHoldMs(seed)
  const cycle = swish + hold + swish + FACE_HOLD_MS
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  const cycleIndex = Math.floor(elapsed / cycle)
  const local = positiveMod(elapsed, cycle)
  const direction = swishDirection(seed, cycleIndex)

  if (local < swish) {
    const t = swish <= 0 ? 1 : local / swish
    const amount = ease(t)
    return {
      phase: 'swish-to-effect',
      t,
      yaw: 180 * direction * amount,
      faceOpacity: faceFade(amount),
      effectOpacity: effectFade(amount),
      direction,
      swishActive: true,
    }
  }

  if (local < swish + hold) {
    return {
      phase: 'effect',
      t: hold <= 0 ? 1 : (local - swish) / hold,
      yaw: 180 * direction,
      faceOpacity: 0,
      effectOpacity: 1,
      direction,
      swishActive: false,
    }
  }

  if (local < swish + hold + swish) {
    const t = swish <= 0 ? 1 : (local - swish - hold) / swish
    const amount = ease(t)
    return {
      phase: 'swish-to-face',
      t,
      yaw: 180 * direction + 180 * direction * amount,
      faceOpacity: faceFade(1 - amount),
      effectOpacity: effectFade(1 - amount),
      direction,
      swishActive: true,
    }
  }

  return {
    phase: 'face',
    t: FACE_HOLD_MS <= 0 ? 1 : (local - swish - hold - swish) / FACE_HOLD_MS,
    yaw: 360 * direction,
    faceOpacity: 1,
    effectOpacity: 0,
    direction,
    swishActive: false,
  }
}
