/**
 * Orbit halo: five eye-colour dots on a tilted ellipse, one revolution
 * per ~3.7 s. Front dots are larger and brighter; the list is painted
 * back-to-front so depth order is correct against the sphere.
 */
import { describe, expect, it } from 'vitest'
import { ORBIT_DOT_COUNT, ORBIT_PERIOD_MS, orbitDotsAt } from '../animatedAvatar/orbit'

describe('orbitDotsAt', () => {
  it('places five dots and returns in one revolution', () => {
    const now = orbitDotsAt(0)
    expect(now).toHaveLength(ORBIT_DOT_COUNT)
    expect(ORBIT_DOT_COUNT).toBe(5)
    expect(ORBIT_PERIOD_MS).toBeCloseTo(3700, 5)

    const later = orbitDotsAt(ORBIT_PERIOD_MS)
    for (let index = 0; index < ORBIT_DOT_COUNT; index += 1) {
      expect(later[index].x).toBeCloseTo(now[index].x, 5)
      expect(later[index].y).toBeCloseTo(now[index].y, 5)
      expect(later[index].z).toBeCloseTo(now[index].z, 5)
    }
  })

  it('sizes and orders dots by depth, front in front of the sphere', () => {
    const dots = orbitDotsAt(180)
    const front = dots.filter((dot) => dot.layer === 'front')
    const back = dots.filter((dot) => dot.layer === 'back')
    expect(front.length + back.length).toBe(ORBIT_DOT_COUNT)
    expect(front.length).toBeGreaterThan(0)
    expect(back.length).toBeGreaterThan(0)

    const brightestFront = front.reduce((best, dot) => (dot.opacity > best.opacity ? dot : best))
    const dimmestBack = back.reduce((best, dot) => (dot.opacity < best.opacity ? dot : best))
    expect(brightestFront.radius).toBeGreaterThan(dimmestBack.radius)
    expect(brightestFront.opacity).toBeGreaterThan(dimmestBack.opacity)

    for (let index = 1; index < dots.length; index += 1) {
      expect(dots[index].z).toBeGreaterThanOrEqual(dots[index - 1].z)
    }
    expect(dots[0].layer).toBe('back')
    expect(dots[dots.length - 1].layer).toBe('front')
    expect(front.every((dot) => dot.z >= 0)).toBe(true)
    expect(back.every((dot) => dot.z < 0)).toBe(true)
  })
})
