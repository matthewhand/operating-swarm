/**
 * Swish timeline: a 180° yaw half-turn with a face↔effect crossfade.
 * Duration stays in 0.3–0.5 s, the ease never overshoots 180°, and the
 * long-effect / face cycle is about 2–2.5 s then 1.5 s. Calm skips the
 * turn and holds the effect in place.
 */
import { describe, expect, it } from 'vitest'
import {
  FACE_HOLD_MS,
  SWISH_MAX_MS,
  SWISH_MIN_MS,
  effectHoldMs,
  sampleSwishTimeline,
  swishClockAtYaw,
  swishDurationMs,
  swishDirection,
} from '../animatedAvatar/swish'
import { eyeWidth } from '../animatedAvatar/math'
import { renderSphereFrame } from '../animatedAvatar/render'
import { REST_POSE } from '../animatedAvatar/types'

describe('swishDurationMs', () => {
  it('stays inside 300–500 ms for any seed', () => {
    for (const seed of [0, 1, 7, 99, 0xabcdef, 0xfffff000]) {
      const duration = swishDurationMs(seed)
      expect(duration).toBeGreaterThanOrEqual(SWISH_MIN_MS)
      expect(duration).toBeLessThanOrEqual(SWISH_MAX_MS)
    }
  })
})

describe('effectHoldMs', () => {
  it('holds a long effect for about 2–2.5 s', () => {
    for (const seed of [0, 3, 41, 0x123456, 0xfffff000]) {
      const hold = effectHoldMs(seed)
      expect(hold).toBeGreaterThanOrEqual(2000)
      expect(hold).toBeLessThanOrEqual(2500)
    }
  })
})

describe('sampleSwishTimeline', () => {
  it('turns 180° with no overshoot and crossfades face to effect', () => {
    const seed = 11
    const duration = swishDurationMs(seed)
    const direction = swishDirection(seed, 0)
    expect(direction === 1 || direction === -1).toBe(true)

    const start = sampleSwishTimeline(0, { seed, presentation: 'full' })
    expect(start.phase).toBe('swish-to-effect')
    expect(start.yaw).toBeCloseTo(0, 5)
    expect(start.faceOpacity).toBeCloseTo(1, 5)
    expect(start.effectOpacity).toBeCloseTo(0, 5)

    let previous = Math.abs(start.yaw)
    for (const step of [0.15, 0.35, 0.55, 0.75, 0.95]) {
      const frame = sampleSwishTimeline(duration * step, { seed, presentation: 'full' })
      expect(frame.phase).toBe('swish-to-effect')
      expect(Math.abs(frame.yaw)).toBeGreaterThanOrEqual(previous - 1e-6)
      expect(Math.abs(frame.yaw)).toBeLessThanOrEqual(180)
      expect(Math.sign(frame.yaw) || direction).toBe(direction)
      expect(frame.faceOpacity).toBeGreaterThanOrEqual(0)
      expect(frame.effectOpacity).toBeGreaterThanOrEqual(0)
      previous = Math.abs(frame.yaw)
    }

    const end = sampleSwishTimeline(duration, { seed, presentation: 'full' })
    expect(end.phase).toBe('effect')
    expect(end.yaw).toBeCloseTo(180 * direction, 5)
    expect(end.faceOpacity).toBeCloseTo(0, 5)
    expect(end.effectOpacity).toBeCloseTo(1, 5)
  })

  it('holds the effect, then the face, then swishes back', () => {
    const seed = 4
    const swish = swishDurationMs(seed)
    const hold = effectHoldMs(seed)
    const midEffect = sampleSwishTimeline(swish + hold / 2, { seed, presentation: 'full' })
    expect(midEffect.phase).toBe('effect')
    expect(midEffect.effectOpacity).toBeCloseTo(1, 5)
    expect(Math.abs(midEffect.yaw)).toBeCloseTo(180, 5)

    const backStart = sampleSwishTimeline(swish + hold, { seed, presentation: 'full' })
    expect(backStart.phase).toBe('swish-to-face')

    const face = sampleSwishTimeline(swish + hold + swish + FACE_HOLD_MS / 2, {
      seed,
      presentation: 'full',
    })
    expect(face.phase).toBe('face')
    expect(face.faceOpacity).toBeCloseTo(1, 5)
    expect(face.effectOpacity).toBeCloseTo(0, 5)
    expect(Math.abs(face.yaw) % 360).toBeCloseTo(0, 5)

    const next = sampleSwishTimeline(swish + hold + swish + FACE_HOLD_MS, {
      seed,
      presentation: 'full',
    })
    expect(next.phase).toBe('swish-to-effect')
  })

  it('picks a random yaw sign from the seed and stays on that sign for one swish', () => {
    const left = swishDirection(1, 0)
    const right = swishDirection(2, 0)
    expect(left === 1 || left === -1).toBe(true)
    expect(right === 1 || right === -1).toBe(true)
    const seen = new Set(
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((seed) => swishDirection(seed, 0)),
    )
    expect(seen.has(1)).toBe(true)
    expect(seen.has(-1)).toBe(true)
  })

  it('skips the turn in calm and badge presentation', () => {
    const calm = sampleSwishTimeline(120, { seed: 9, presentation: 'calm' })
    expect(calm.phase).toBe('effect')
    expect(calm.yaw).toBe(0)
    expect(calm.faceOpacity).toBe(0)
    expect(calm.effectOpacity).toBe(1)

    const badge = sampleSwishTimeline(120, { seed: 9, presentation: 'badge' })
    expect(badge.phase).toBe('effect')
    expect(badge.yaw).toBe(0)
    expect(badge.swishActive).toBe(false)
  })

  it('keeps the face readable at the 90° half-turn so the slide reads', () => {
    const seed = 11
    const clock = swishClockAtYaw(seed, 90)
    const mid = sampleSwishTimeline(clock, { seed, presentation: 'full' })
    expect(mid.phase).toBe('swish-to-effect')
    expect(Math.abs(mid.yaw)).toBeGreaterThan(80)
    expect(Math.abs(mid.yaw)).toBeLessThan(100)
    expect(mid.faceOpacity).toBeGreaterThanOrEqual(0.75)
    expect(mid.effectOpacity).toBeGreaterThan(0.15)
    expect(mid.swishActive).toBe(true)
  })

  it('slides and foreshortens the facing eye at the 90° swish pose', () => {
    const seed = 11
    const mid = sampleSwishTimeline(swishClockAtYaw(seed, 90), { seed, presentation: 'full' })
    const rest = renderSphereFrame(REST_POSE)
    const turned = renderSphereFrame({ ...REST_POSE, yaw: mid.yaw })
    const restEyes = [rest.leftEye, rest.rightEye].filter(Boolean)
    const turnedEyes = [turned.leftEye, turned.rightEye].filter(Boolean)
    expect(restEyes).toHaveLength(2)
    expect(turnedEyes).toHaveLength(1)
    const visible = turned.leftEye ?? turned.rightEye
    const same = turned.leftEye ? rest.leftEye : rest.rightEye
    expect(visible).not.toBeNull()
    expect(same).not.toBeNull()
    expect(eyeWidth(visible!)).toBeLessThan(eyeWidth(same!) * 0.85)
    expect(Math.abs(visible!.centroidX - 20)).toBeGreaterThan(Math.abs(same!.centroidX - 20) + 6)
  })
})
