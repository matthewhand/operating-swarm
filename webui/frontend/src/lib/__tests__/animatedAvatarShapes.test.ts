/**
 * Each body shape is a silhouette plus a surface projector: a front point
 * stays visible, a back point is culled, and bee latitude bands ride the
 * same mapping.
 */
import { describe, expect, it } from 'vitest'
import { defaultBodyShape, AVATAR_BODY_SHAPES, shapeSurfaceMotion } from '../animatedAvatar/shapes'
import { mapShapeDirection, shapeSilhouette, silhouettePolar } from '../animatedAvatar/projectors'
import { cross } from '../animatedAvatar/math'
import {
  BEE_LATITUDE_BANDS,
  projectLatitudeBandOn,
  projectSurfacePatchOn,
  renderBodyFrame,
} from '../animatedAvatar/render'
import { REST_POSE, SPHERE_RADIUS, VIEWBOX } from '../animatedAvatar/types'

const FRONT = { x: 0, y: 0, z: 1 }
const BACK = { x: 0, y: 0, z: -1 }
const DISC = [
  { x: -0.08, y: -0.04 },
  { x: 0.08, y: -0.04 },
  { x: 0.08, y: 0.04 },
  { x: -0.08, y: 0.04 },
  { x: -0.08, y: -0.04 },
  { x: 0, y: 0 },
]

describe('shapeSurfaceMotion', () => {
  it('is off at idle and on only while processing', () => {
    expect(shapeSurfaceMotion('idle')).toBe('off')
    expect(shapeSurfaceMotion('done')).toBe('off')
    expect(shapeSurfaceMotion('failed')).toBe('off')
    expect(shapeSurfaceMotion('thinking')).toBe('on')
    expect(shapeSurfaceMotion('streaming')).toBe('on')
    expect(shapeSurfaceMotion('working')).toBe('on')
  })
})

describe('defaultBodyShape', () => {
  it('is deterministic and one of the five bodies', () => {
    expect(AVATAR_BODY_SHAPES).toEqual(['sphere', 'blob', 'cube', 'capsule', 'star'])
    expect(defaultBodyShape('codey')).toBe(defaultBodyShape('codey'))
    expect(AVATAR_BODY_SHAPES).toContain(defaultBodyShape('codey'))
    const ids = ['codey', 'stewie', 'support', 'analyst', 'writer', 'ops']
    const shapes = new Set(ids.map((id) => defaultBodyShape(id)))
    expect(shapes.size).toBeGreaterThan(1)
  })
})

describe.each(AVATAR_BODY_SHAPES)('projector: %s', (shape) => {
  it('keeps a front patch visible and culls a back patch', () => {
    const front = projectSurfacePatchOn(shape, FRONT, REST_POSE, DISC)
    expect(front).not.toBeNull()
    expect(front!.path).toMatch(/^M /)
    expect(front!.points.length).toBeGreaterThan(3)
    const back = projectSurfacePatchOn(shape, BACK, REST_POSE, DISC)
    expect(back).toBeNull()
  })

  it('draws eyes at rest and culls them at yaw 180', () => {
    const rest = renderBodyFrame(REST_POSE, null, shape)
    expect(rest.leftEye).not.toBeNull()
    expect(rest.rightEye).not.toBeNull()
    expect(rest.outline.cx).toBeGreaterThan(0)
    expect(rest.outline.cy).toBeGreaterThan(0)
    const spun = renderBodyFrame({ ...REST_POSE, yaw: 180 }, null, shape)
    expect(spun.leftEye).toBeNull()
    expect(spun.rightEye).toBeNull()
  })

  it('projects a bee latitude band on the front and keeps a path', () => {
    const band = projectLatitudeBandOn(shape, BEE_LATITUDE_BANDS[0][0], BEE_LATITUDE_BANDS[0][1], REST_POSE)
    expect(band).not.toBeNull()
    expect(band!.path).toMatch(/^M /)
    const bee = renderBodyFrame(REST_POSE, 'bee', shape)
    expect(bee.themeSurface.length).toBe(BEE_LATITUDE_BANDS.length)
  })
})

describe('cross', () => {
  it('is the right-hand triple on the unit axes', () => {
    expect(cross({ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 })).toEqual({ x: 0, y: 0, z: 1 })
    expect(cross({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 })).toEqual({ x: 1, y: 0, z: 0 })
    expect(cross({ x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 })).toEqual({ x: 0, y: 1, z: 0 })
    const brokenY = { x: 0, y: 1, z: 0 }
    const product = cross({ x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 })
    expect(product.y).not.toBe(brokenY.y - 1)
    expect(product).toEqual({ x: 0, y: 1, z: 0 })
  })
})

function localMaxima(radii: number[]): number {
  const n = radii.length
  const hi = Math.max(...radii)
  const lo = Math.min(...radii)
  const floor = lo + (hi - lo) * 0.62
  let count = 0
  for (let i = 0; i < n; i += 1) {
    const prev = radii[(i - 1 + n) % n]
    const next = radii[(i + 1) % n]
    if (radii[i] > prev && radii[i] >= next && radii[i] >= floor) count += 1
  }
  return count
}

describe('silhouette smoothness', () => {
  it('keeps adjacent polar radii close for convex bodies', () => {
    for (const shape of ['blob', 'cube', 'capsule'] as const) {
      for (const pose of [REST_POSE, { ...REST_POSE, yaw: 25, pitch: 12 }]) {
        const { radii } = silhouettePolar(shape, pose)
        expect(radii.every((radius) => radius > 0)).toBe(true)
        const median = [...radii].sort((a, b) => a - b)[Math.floor(radii.length / 2)]
        for (let i = 0; i < radii.length; i += 1) {
          const delta = Math.abs(radii[i] - radii[(i + 1) % radii.length])
          expect(delta, `${shape} bin ${i}`).toBeLessThan(median * 0.18)
        }
      }
    }
  })

  it('gives the star five distinct outline maxima', () => {
    const { radii } = silhouettePolar('star', REST_POSE)
    expect(localMaxima(radii)).toBe(5)
  })
})

describe('idle silhouettes', () => {
  it('are time-invariant for every body — no blob wobble or star twinkle', () => {
    for (const shape of AVATAR_BODY_SHAPES) {
      const first = shapeSilhouette(shape, REST_POSE)
      const second = shapeSilhouette(shape, REST_POSE)
      expect(first.path).toBe(second.path)
      expect(first.kind).toBe(second.kind)
      expect(first.rx).toBe(second.rx)
      expect(first.ry).toBe(second.ry)
    }
  })
})

describe('silhouette fit', () => {
  it('keeps every body inside the viewBox when a long axis turns toward the screen', () => {
    const pose = { ...REST_POSE, yaw: 45, pitch: 35 }
    const limit = VIEWBOX / 2 - 1
    for (const shape of AVATAR_BODY_SHAPES) {
      let maxLen = 0
      for (let i = 0; i < 20; i += 1) {
        for (let j = 0; j < 10; j += 1) {
          const lon = (i / 20) * Math.PI * 2
          const lat = (j / 9) * Math.PI - Math.PI / 2
          const point = mapShapeDirection(shape, {
            x: Math.cos(lat) * Math.sin(lon),
            y: Math.sin(lat),
            z: Math.cos(lat) * Math.cos(lon),
          })
          maxLen = Math.max(maxLen, Math.hypot(point.x, point.y, point.z))
        }
      }
      expect(maxLen * SPHERE_RADIUS, shape).toBeLessThanOrEqual(limit)
      const frame = renderBodyFrame(pose, null, shape)
      expect(frame.outline.cx + frame.outline.rx, shape).toBeLessThanOrEqual(VIEWBOX)
      expect(frame.outline.cx - frame.outline.rx, shape).toBeGreaterThanOrEqual(0)
      expect(frame.outline.cy + frame.outline.ry, shape).toBeLessThanOrEqual(VIEWBOX)
      expect(frame.outline.cy - frame.outline.ry, shape).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('sphere default path', () => {
  it('keeps the ellipse outline and does not invent a path', () => {
    const frame = renderBodyFrame(REST_POSE, null, 'sphere')
    expect(frame.outline.kind === 'path' ? frame.outline.path : '').toBe('')
    expect(frame.outline.rx).toBeGreaterThan(10)
    expect(frame.outline.ry).toBeGreaterThan(10)
  })

  it('gives every other shape its own silhouette path', () => {
    for (const shape of AVATAR_BODY_SHAPES.filter((item) => item !== 'sphere')) {
      const frame = renderBodyFrame(REST_POSE, null, shape)
      expect(frame.outline.path, shape).toMatch(/^M /)
    }
  })
})
