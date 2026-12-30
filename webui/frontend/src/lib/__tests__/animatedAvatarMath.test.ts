/**
 * Sphere projection and back-face culling for the animated avatar.
 *
 * These assert geometry, not source text: a front-facing point must project
 * near the centre, a yawed head must slide its eyes, and a 180° spin must
 * drop both eyes because they sit on the back hemisphere.
 */
import { describe, expect, it } from 'vitest'
import {
  cullBackHemisphere,
  eyeWidth,
  mapEyeToSphere,
  projectPoint,
  rotateEuler,
  sphereEyeAnchors,
} from '../animatedAvatar/math'
import {
  BEE_LATITUDE_BANDS,
  BEE_SPHERE_STRIPE,
  POSE_PRESETS,
  projectLatitudeBand,
  projectSurfacePatch,
  projectThemeSurface,
  renderSphereFrame,
  themeSurfacePatches,
} from '../animatedAvatar/render'
import { REST_POSE } from '../animatedAvatar/types'

const FRONT = { x: 0, y: 0, z: 1 }

describe('rotateEuler + projectPoint', () => {
  it('leaves a front-facing point near the view centre', () => {
    const rotated = rotateEuler(FRONT, { pitch: 0, yaw: 0, roll: 0 })
    const projected = projectPoint(rotated, 20)
    expect(rotated.z).toBeGreaterThan(0.99)
    expect(projected.x).toBeCloseTo(0, 5)
    expect(projected.y).toBeCloseTo(0, 5)
  })

  it('yaws the front point toward +X when the head turns right', () => {
    const rotated = rotateEuler(FRONT, { pitch: 0, yaw: 40, roll: 0 })
    const projected = projectPoint(rotated, 20)
    expect(projected.x).toBeGreaterThan(4)
    expect(rotated.z).toBeGreaterThan(0)
  })

  it('pitches the front point toward +Y when the head looks up', () => {
    const rotated = rotateEuler(FRONT, { pitch: 30, yaw: 0, roll: 0 })
    const projected = projectPoint(rotated, 20)
    expect(projected.y).toBeGreaterThan(4)
    expect(rotated.z).toBeGreaterThan(0)
  })

  it('puts a 180° yawed front point on the back hemisphere', () => {
    const rotated = rotateEuler(FRONT, { pitch: 0, yaw: 180, roll: 0 })
    expect(rotated.z).toBeLessThan(0)
    expect(cullBackHemisphere(rotated)).toBe(true)
  })
})

describe('mapEyeToSphere', () => {
  it('lands a tangent-plane offset d radians along the surface', () => {
    const anchors = sphereEyeAnchors()
    const wrapped = mapEyeToSphere(anchors.right, 0.2, 0)
    const dot = anchors.right.x * wrapped.x + anchors.right.y * wrapped.y + anchors.right.z * wrapped.z
    const angle = Math.acos(Math.min(1, Math.max(-1, dot)))
    expect(angle).toBeCloseTo(0.2, 3)
    const len = Math.hypot(wrapped.x, wrapped.y, wrapped.z)
    expect(len).toBeCloseTo(1, 5)
  })
})

describe('renderSphereFrame back-face culling', () => {
  it('draws both eyes on a rest pose and culls both at yaw 180', () => {
    const rest = renderSphereFrame({
      pitch: 0,
      yaw: 0,
      roll: 0,
      offsetX: 0,
      offsetY: 0,
      squashX: 1,
      squashY: 1,
      zoom: 1,
      lids: 0,
      expression: 'neutral',
    })
    expect(rest.leftEye).not.toBeNull()
    expect(rest.rightEye).not.toBeNull()
    expect(rest.leftEye!.centroidX).toBeLessThan(20)
    expect(rest.rightEye!.centroidX).toBeGreaterThan(20)

    const back = renderSphereFrame({
      pitch: 0,
      yaw: 180,
      roll: 0,
      offsetX: 0,
      offsetY: 0,
      squashX: 1,
      squashY: 1,
      zoom: 1,
      lids: 0,
      expression: 'neutral',
    })
    expect(back.leftEye).toBeNull()
    expect(back.rightEye).toBeNull()
  })

  it('foreshortens an eye as it slides toward the silhouette', () => {
    const rest = renderSphereFrame({
      pitch: 0,
      yaw: 0,
      roll: 0,
      offsetX: 0,
      offsetY: 0,
      squashX: 1,
      squashY: 1,
      zoom: 1,
      lids: 0,
      expression: 'neutral',
    })
    const turned = renderSphereFrame({
      pitch: 0,
      yaw: 55,
      roll: 0,
      offsetX: 0,
      offsetY: 0,
      squashX: 1,
      squashY: 1,
      zoom: 1,
      lids: 0,
      expression: 'neutral',
    })
    expect(rest.rightEye).not.toBeNull()
    expect(turned.rightEye).not.toBeNull()
    expect(eyeWidth(turned.rightEye!)).toBeLessThan(eyeWidth(rest.rightEye!))
    expect(turned.rightEye!.centroidX).toBeGreaterThan(rest.rightEye!.centroidX)
  })

  it('keeps a foreshortened eye on the mid-spin three-quarter turn', () => {
    const rest = renderSphereFrame(POSE_PRESETS.idle)
    const mid = renderSphereFrame(POSE_PRESETS['mid-spin'])
    expect(mid.leftEye).not.toBeNull()
    expect(mid.rightEye).not.toBeNull()
    expect(mid.rightEye!.centroidX).toBeGreaterThan(rest.rightEye!.centroidX + 2)
    expect(eyeWidth(mid.rightEye!)).toBeLessThan(eyeWidth(rest.rightEye!))
  })
})

describe('theme surface seam', () => {
  it('registers latitude bands for bee and stays empty for other themes', () => {
    expect(themeSurfacePatches('blobs')).toEqual([])
    expect(themeSurfacePatches('chassis')).toEqual([])
    expect(themeSurfacePatches('bland')).toEqual([])
    expect(themeSurfacePatches('bee')).toHaveLength(BEE_LATITUDE_BANDS.length)
    expect(themeSurfacePatches('bee').every((spec) => spec.kind === 'latitude-band')).toBe(true)
    expect(projectThemeSurface('blobs', REST_POSE)).toEqual([])
    expect(renderSphereFrame(REST_POSE, 'blobs').themeSurface).toEqual([])
  })

  it('projects a front patch and culls a back-hemisphere patch like the eyes', () => {
    const disc = [
      { x: -0.08, y: -0.04 },
      { x: 0.08, y: -0.04 },
      { x: 0.08, y: 0.04 },
      { x: -0.08, y: 0.04 },
      { x: -0.08, y: -0.04 },
      { x: 0, y: 0 },
    ]
    const front = projectSurfacePatch({ x: 0, y: 0, z: 1 }, REST_POSE, disc)
    expect(front).not.toBeNull()
    expect(front!.path).toMatch(/^M /)
    const back = projectSurfacePatch({ x: 0, y: 0, z: -1 }, REST_POSE, disc)
    expect(back).toBeNull()
  })

  it('projects bee latitude bands and culls the back hemisphere', () => {
    const rest = projectLatitudeBand(-0.1, 0.1, REST_POSE)
    expect(rest).not.toBeNull()
    expect(rest!.path).toMatch(/^M /)
    const spun = projectLatitudeBand(-0.1, 0.1, { ...REST_POSE, yaw: 180 })
    expect(spun).not.toBeNull()
    const mid = projectLatitudeBand(-0.1, 0.1, POSE_PRESETS['mid-spin'])
    expect(mid).not.toBeNull()
    expect(mid!.path).not.toEqual(rest!.path)
    const bee = projectThemeSurface('bee', REST_POSE)
    expect(bee).toHaveLength(BEE_LATITUDE_BANDS.length)
    expect(bee.every((patch) => patch.fill === BEE_SPHERE_STRIPE)).toBe(true)
    expect(renderSphereFrame(REST_POSE, 'bee').themeSurface).toHaveLength(3)
    expect(renderSphereFrame(POSE_PRESETS['mid-spin'], 'bee').themeSurface.length).toBeGreaterThan(0)
  })

  it('keeps bee bands attached through a swish yaw and a zoom', () => {
    const rest = renderSphereFrame(REST_POSE, 'bee')
    const swish = renderSphereFrame({ ...REST_POSE, yaw: 90, pitch: 22 }, 'bee')
    const zoomed = renderSphereFrame({ ...REST_POSE, zoom: 1.2, yaw: 48, pitch: 12 }, 'bee')
    expect(rest.themeSurface.length).toBeGreaterThan(0)
    expect(swish.themeSurface.length).toBeGreaterThan(0)
    expect(zoomed.themeSurface.length).toBeGreaterThan(0)
    expect(swish.themeSurface[0].path).not.toEqual(rest.themeSurface[0].path)
    const restSpread = Math.max(...rest.themeSurface[0].points.map((point) => point.x))
    const zoomSpread = Math.max(...zoomed.themeSurface[0].points.map((point) => point.x))
    expect(zoomSpread).toBeGreaterThan(restSpread)
  })

  it('projects a pole band at yaw 0 and culls it at pitch 90', () => {
    const pole: [number, number] = [0.88, 0.98]
    const front = projectLatitudeBand(pole[0], pole[1], { ...REST_POSE, yaw: 0 })
    expect(front).not.toBeNull()
    expect(front!.path).toMatch(/^M /)
    expect(front!.points.length).toBeGreaterThan(5)
    const tipped = projectLatitudeBand(pole[0], pole[1], { ...REST_POSE, pitch: 90 })
    expect(tipped).toBeNull()
  })
})
