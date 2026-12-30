import {
  cross,
  inverseRotateEuler,
  mapEyeToSphere,
  normalize,
  projectPoint,
  rotateEuler,
  sphereEyeAnchors,
} from './math'
import { DEFAULT_AVATAR_BODY_SHAPE, type AvatarBodyShape } from './shapes'
import {
  REST_POSE,
  SPHERE_RADIUS,
  VIEWBOX,
  type Pose,
  type Vec2,
  type Vec3,
} from './types'

const CENTER = VIEWBOX / 2

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function scale(v: Vec3, s: number): Vec3 {
  return { x: v.x * s, y: v.y * s, z: v.z * s }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value))
}

function latitudeDir(y: number, theta: number): Vec3 {
  const ring = Math.sqrt(Math.max(0, 1 - y * y))
  return { x: ring * Math.cos(theta), y, z: ring * Math.sin(theta) }
}

/** Static blob silhouette. Do not read a clock here — idle bodies stay still. */
function blobRadius(dir: Vec3): number {
  const lon = Math.atan2(dir.x, dir.z)
  const lat = Math.asin(clamp(dir.y, -1, 1))
  return 1 + 0.11 * Math.sin(3 * lon) * Math.cos(2 * lat) + 0.055 * Math.sin(5 * lat)
}

/**
 * The rounded cube is expanded so its largest component is 1, which puts a
 * corner at length √3. A yaw/pitch that aims that corner at the screen
 * would draw past the viewBox. Scale the whole body so the corner stays
 * one pixel inside the half-view, and the face stays a smaller square.
 */
const CUBE_FIT = (VIEWBOX / 2 - 1.25) / SPHERE_RADIUS / Math.sqrt(3)

function roundedCubePoint(dir: Vec3): Vec3 {
  const d = normalize(dir)
  const m = Math.max(Math.abs(d.x), Math.abs(d.y), Math.abs(d.z)) || 1
  const cube = { x: d.x / m, y: d.y / m, z: d.z / m }
  const roundness = 0.38
  const mixed = {
    x: cube.x * (1 - roundness) + d.x * roundness,
    y: cube.y * (1 - roundness) + d.y * roundness,
    z: cube.z * (1 - roundness) + d.z * roundness,
  }
  const ext = Math.max(Math.abs(mixed.x), Math.abs(mixed.y), Math.abs(mixed.z)) || 1
  return scale(
    { x: mixed.x / ext, y: mixed.y / ext, z: mixed.z / ext },
    CUBE_FIT,
  )
}

function capsulePoint(dir: Vec3): Vec3 {
  const d = normalize(dir)
  return { x: d.x * 0.7, y: d.y * 1.14, z: d.z * 0.7 }
}

/** Static star silhouette. Five points live in the view plane so the outline reads as a star. */
function starRadius(dir: Vec3): number {
  const ring = Math.hypot(dir.x, dir.y)
  if (ring < 1e-6) return 0.6
  const around = Math.atan2(dir.y, dir.x)
  const spike = Math.abs(Math.cos((5 * around) / 2)) ** 1.2
  return 0.56 + 0.44 * spike
}

export function mapShapeDirection(shape: AvatarBodyShape, dir: Vec3): Vec3 {
  const d = normalize(dir)
  switch (shape) {
    case 'blob':
      return scale(d, blobRadius(d))
    case 'cube':
      return roundedCubePoint(d)
    case 'capsule':
      return capsulePoint(d)
    case 'star':
      return scale(d, starRadius(d))
    case 'sphere':
    default:
      return d
  }
}

function tangentBasis(anchor: Vec3): { right: Vec3; up: Vec3 } {
  const worldUp = { x: 0, y: 1, z: 0 }
  let right = cross(worldUp, anchor)
  if (Math.hypot(right.x, right.y, right.z) < 1e-6) right = { x: 1, y: 0, z: 0 }
  right = normalize(right)
  const up = normalize(cross(anchor, right))
  return { right, up }
}

export function shapeNormal(shape: AvatarBodyShape, dir: Vec3): Vec3 {
  const d = normalize(dir)
  if (shape === 'sphere') return d
  const { right, up } = tangentBasis(d)
  const epsilon = 0.03
  const p = mapShapeDirection(shape, d)
  const px = mapShapeDirection(shape, normalize(add(d, scale(right, epsilon))))
  const py = mapShapeDirection(shape, normalize(add(d, scale(up, epsilon))))
  let n = normalize(cross(sub(px, p), sub(py, p)))
  if (dot(n, p) < 0) n = scale(n, -1)
  return n
}

export function shapeLatitudePoint(shape: AvatarBodyShape, y: number, theta: number): Vec3 {
  return mapShapeDirection(shape, latitudeDir(y, theta))
}

export function shapeEyeAnchors(shape: AvatarBodyShape): { left: Vec3; right: Vec3 } {
  const anchors = sphereEyeAnchors()
  return {
    left: mapShapeDirection(shape, anchors.left),
    right: mapShapeDirection(shape, anchors.right),
  }
}

export function mapShapeTangent(
  shape: AvatarBodyShape,
  anchor: Vec3,
  u: number,
  v: number,
): Vec3 {
  const dir = normalize(anchor)
  if (shape === 'sphere') return mapEyeToSphere(dir, u, v)
  const wrapped = mapEyeToSphere(dir, u, v)
  return mapShapeDirection(shape, wrapped)
}

export function isShapeVisible(shape: AvatarBodyShape, dir: Vec3, pose: Pose): boolean {
  const rotated = rotateEuler(shapeNormal(shape, dir), pose)
  return rotated.z >= 0
}

export interface ShapeOutline {
  cx: number
  cy: number
  rx: number
  ry: number
  path: string
  kind: 'ellipse' | 'path'
}

export function toShapeScreen(point: Vec3, pose: Pose): Vec2 {
  const projected = projectPoint(point, SPHERE_RADIUS * pose.zoom)
  return {
    x: CENTER + projected.x * pose.squashX + pose.offsetX * SPHERE_RADIUS,
    y: CENTER - projected.y * pose.squashY - pose.offsetY * SPHERE_RADIUS,
  }
}

const SILHOUETTE_BINS = 192
const SILHOUETTE_ELEV = 64

function pathFromPoints(points: Vec2[]): string {
  if (points.length === 0) return ''
  if (points.length < 3) {
    const [first, ...rest] = points
    return `M ${first.x.toFixed(2)} ${first.y.toFixed(2)} ${rest
      .map((point) => `L ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
      .join(' ')} Z`
  }
  const n = points.length
  const at = (index: number) => points[(index + n) % n]
  let d = `M ${at(0).x.toFixed(2)} ${at(0).y.toFixed(2)}`
  for (let i = 0; i < n; i += 1) {
    const p0 = at(i - 1)
    const p1 = at(i)
    const p2 = at(i + 1)
    const p3 = at(i + 2)
    const c1x = p1.x + (p2.x - p0.x) / 6
    const c1y = p1.y + (p2.y - p0.y) / 6
    const c2x = p2.x - (p3.x - p1.x) / 6
    const c2y = p2.y - (p3.y - p1.y) / 6
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`
  }
  return `${d} Z`
}

export function silhouettePolar(
  shape: AvatarBodyShape,
  pose: Pose = REST_POSE,
): { points: Vec2[]; radii: number[] } {
  const merged: Pose = { ...REST_POSE, ...pose }
  const cx = CENTER + merged.offsetX * SPHERE_RADIUS
  const cy = CENTER - merged.offsetY * SPHERE_RADIUS
  const points: Vec2[] = []
  const radii: number[] = []
  for (let i = 0; i < SILHOUETTE_BINS; i += 1) {
    const theta = -Math.PI + ((i + 0.5) / SILHOUETTE_BINS) * Math.PI * 2
    const ux = Math.cos(theta)
    const uy = Math.sin(theta)
    let best = 0
    for (let j = 0; j <= SILHOUETTE_ELEV; j += 1) {
      const t = (j / SILHOUETTE_ELEV) * 2 - 1
      const ring = Math.sqrt(Math.max(0, 1 - t * t))
      const view = { x: ux * ring, y: -uy * ring, z: t }
      const model = inverseRotateEuler(view, merged)
      const screen = toShapeScreen(rotateEuler(mapShapeDirection(shape, model), merged), merged)
      const along = (screen.x - cx) * ux + (screen.y - cy) * uy
      if (along > best) best = along
    }
    points.push({ x: cx + best * ux, y: cy + best * uy })
    radii.push(best)
  }
  return { points, radii }
}

function sampleSilhouette(shape: AvatarBodyShape, pose: Pose): Vec2[] {
  return silhouettePolar(shape, pose).points
}

export function shapeSilhouette(shape: AvatarBodyShape, pose: Pose): ShapeOutline {
  const merged: Pose = { ...REST_POSE, ...pose }
  const cx = CENTER + merged.offsetX * SPHERE_RADIUS
  const cy = CENTER - merged.offsetY * SPHERE_RADIUS
  const rx = SPHERE_RADIUS * merged.squashX * merged.zoom
  const ry = SPHERE_RADIUS * merged.squashY * merged.zoom
  if (shape === 'sphere' || shape === DEFAULT_AVATAR_BODY_SHAPE) {
    return { cx, cy, rx, ry, path: '', kind: 'ellipse' }
  }
  const points = sampleSilhouette(shape, merged)
  const xs = points.map((point) => Math.abs(point.x - cx))
  const ys = points.map((point) => Math.abs(point.y - cy))
  return {
    cx,
    cy,
    rx: xs.length ? Math.max(...xs) : rx,
    ry: ys.length ? Math.max(...ys) : ry,
    path: pathFromPoints(points),
    kind: 'path',
  }
}
