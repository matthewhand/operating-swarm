/**
 * Hover gaze: clamp the pointer, turn the whole head, and critically damp
 * the follow. A comment that mentioned 28° would still pass a source-text
 * check; these assert the numbers the projector consumes.
 */
import { describe, expect, it } from 'vitest'
import { dampToward, pointerToGaze } from '../animatedAvatar/gaze'

describe('pointerToGaze', () => {
  it('clamps each axis to ±1 once the pointer is one radius out', () => {
    expect(pointerToGaze(0, 0)).toEqual({ nx: 0, ny: 0, yaw: 0, pitch: 0, offsetX: 0, offsetY: 0 })
    const edge = pointerToGaze(20, 0, 40)
    expect(edge.nx).toBe(1)
    const beyond = pointerToGaze(80, -80, 40)
    expect(beyond.nx).toBe(1)
    expect(beyond.ny).toBe(-1)
  })

  it('turns the head right and slightly slides when the pointer is to the right', () => {
    const gaze = pointerToGaze(20, 0, 40)
    expect(gaze.yaw).toBeGreaterThan(27)
    expect(gaze.yaw).toBeLessThan(29)
    expect(gaze.offsetX).toBeGreaterThan(0)
  })

  it('pitches the head up when the pointer is above the avatar', () => {
    const gaze = pointerToGaze(0, -20, 40)
    expect(gaze.pitch).toBeGreaterThan(20)
    expect(gaze.pitch).toBeLessThan(22)
    expect(gaze.offsetY).toBeGreaterThan(0)
  })
})

describe('dampToward', () => {
  it('closes about 14% of the remaining gap in one 60fps frame', () => {
    const next = dampToward(0, 10, 1 / 60)
    expect(next).toBeCloseTo(1.4, 1)
  })

  it('settles to the target instead of oscillating', () => {
    let value = 0
    for (let i = 0; i < 40; i += 1) value = dampToward(value, 10, 1 / 60)
    expect(value).toBeGreaterThan(9.9)
    expect(value).toBeLessThanOrEqual(10)
  })
})
