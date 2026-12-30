/**
 * Eye animation styles: the selection is a pure function of the agent id.
 *
 * The failure this guards is a face that reshuffles. A style "selected at
 * random" during render is re-rolled on every render, and it re-rolls again on
 * every reload — the operator sees an agent wearing a different face each time
 * they look, which is worse than every agent having the same one. So these pin
 * the properties that rule that out: same id, same style, forever, with no
 * state carried between module instances or between sessions.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  EYE_ANIMATION_PLACEMENT,
  EYE_ANIMATION_STYLES,
  eyeAnimationStyleForAgent,
  isEyeAnimationStyle,
  resolveEyeAnimationStyle,
} from '../avatarTheme'
import { blobSpecForAgent } from '../blobAvatar'

const FLEET = Array.from({ length: 240 }, (_, i) => `agent-${i}`).concat([
  'codey',
  'stewie',
  'reachy',
  'jeeves',
  'atlas',
  'nova',
  'oriole',
  'pip',
])

describe('eye animation style selection is derived, not rolled', () => {
  it('answers a known style for every id shape, including a missing one', () => {
    for (const seed of [...FLEET, '', null, undefined]) {
      expect(isEyeAnimationStyle(eyeAnimationStyleForAgent(seed))).toBe(true)
    }
  })

  it('picks the same style twice in a row for the same agent', () => {
    for (const id of FLEET) {
      expect(eyeAnimationStyleForAgent(id)).toBe(eyeAnimationStyleForAgent(id))
    }
  })

  it('picks the same style after a full module reload — nothing is cached in place', async () => {
    const before = FLEET.map(eyeAnimationStyleForAgent)
    vi.resetModules()
    const reloaded = await import('../avatarTheme')
    expect(FLEET.map(reloaded.eyeAnimationStyleForAgent)).toEqual(before)
  })

  it('gives a fleet more than one style, including the spiral', () => {
    const present = new Set(FLEET.map(eyeAnimationStyleForAgent))
    expect(present.size).toBeGreaterThan(1)
    expect(present).toContain('spiral')
    // The bounce is not crowded out by the styles added after it.
    expect(present).toContain('bounce')
  })

  it('is not locked to the body: same blob shape can wear different styles', () => {
    const byShape = new Map<string, Set<string>>()
    for (const id of FLEET) {
      const shape = blobSpecForAgent(id).shape
      const bucket = byShape.get(shape) ?? new Set<string>()
      bucket.add(eyeAnimationStyleForAgent(id))
      byShape.set(shape, bucket)
    }
    const varied = [...byShape.values()].filter((set) => set.size > 1)
    expect(varied.length).toBeGreaterThan(0)
  })

  it('honours a pinned style and ignores anything it does not recognise', () => {
    for (const style of EYE_ANIMATION_STYLES) {
      expect(resolveEyeAnimationStyle(style, 'codey')).toBe(style)
    }
    for (const junk of [null, undefined, '', 'orbit', 42, {}]) {
      expect(resolveEyeAnimationStyle(junk, 'codey')).toBe(
        eyeAnimationStyleForAgent('codey'),
      )
    }
  })
})

describe('every style has a rest arrangement that fits inside the face', () => {
  /** Narrowest body outline across the blob shapes: `roundedRect` is 13.6. */
  const NARROWEST_HALF_EXTENT = 13.6

  it('gives every style exactly three dots', () => {
    for (const style of EYE_ANIMATION_STYLES) {
      expect(EYE_ANIMATION_PLACEMENT[style]).toHaveLength(3)
    }
  })

  it('keeps every dot clear of the body outline at the extremes of its travel', () => {
    for (const style of EYE_ANIMATION_STYLES) {
      for (const dot of EYE_ANIMATION_PLACEMENT[style]) {
        // Furthest a dot can get from the face centre: its own centre plus its
        // radius. The spiral rotates, so every dot reaches its full radius.
        const reach = Math.hypot(dot.cx - 20, dot.cy - 20) + dot.r
        expect(reach).toBeLessThan(NARROWEST_HALF_EXTENT)
      }
    }
  })

  it('lays the spiral out on a ring, not a line', () => {
    const dots = EYE_ANIMATION_PLACEMENT.spiral
    const radii = dots.map((dot) => Math.hypot(dot.cx - 20, dot.cy - 20))
    // A rotation is only legible if the three dots sit at one radius — that is
    // what makes the container rotation read as an orbit instead of a wobble.
    for (const radius of radii) {
      expect(radius).toBeCloseTo(radii[0], 2)
    }
    // And they must not be collinear, or the ring collapses to the bounce.
    const [a, b, c] = dots
    const area =
      (b!.cx - a!.cx) * (c!.cy - a!.cy) - (c!.cx - a!.cx) * (b!.cy - a!.cy)
    expect(Math.abs(area)).toBeGreaterThan(1)
  })

  it('keeps the bounce a level row across the middle, which is what it was', () => {
    const dots = EYE_ANIMATION_PLACEMENT.bounce
    for (const dot of dots) {
      expect(dot.cy).toBe(20)
      expect(dot.r).toBe(2.1)
    }
    expect(dots.map((dot) => dot.cx)).toEqual([14.5, 20, 25.5])
  })
})