import { crossEyeDrift, squintBlink, type GagLook } from './gags'
import {
  cullBackHemisphere,
  mapEyeToSphere,
  normalize,
  projectPoint,
  rotateEuler,
  sphereEyeAnchors,
} from './math'
import {
  isShapeVisible,
  mapShapeTangent,
  shapeLatitudePoint,
  shapeSilhouette,
  toShapeScreen,
} from './projectors'
import { DEFAULT_AVATAR_BODY_SHAPE, type AvatarBodyShape } from './shapes'
import {
  REST_POSE,
  SPHERE_RADIUS,
  VIEWBOX,
  type EyeExpression,
  type Pose,
  type ProjectedEye,
  type SphereFrame,
  type ThemeSurfacePatch,
  type ThemeSurfaceSpec,
  type Vec2,
  type Vec3,
} from './types'

/** Bee body gold + the dark stripe the geometric Bee mark already uses. */
export const BEE_SPHERE_STRIPE = '#1D2226'
export const BEE_LATITUDE_BANDS: Array<[number, number]> = [
  [0.12, 0.30],
  [-0.18, -0.02],
  [-0.48, -0.32],
]

const CENTER = VIEWBOX / 2

function stadium(width: number, height: number, samples = 28): Vec2[] {
  const hw = width / 2
  const hh = height / 2
  const radius = Math.min(hw, hh)
  const points: Vec2[] = []
  for (let i = 0; i < samples; i += 1) {
    const t = (i / samples) * Math.PI * 2
    const c = Math.cos(t)
    const s = Math.sin(t)
    if (height >= width) {
      const straight = hh - radius
      points.push({
        x: c * radius,
        y: s * radius + Math.sign(s || 1) * straight * (Math.abs(s) > 0.15 ? 1 : Math.abs(s) / 0.15),
      })
    } else {
      points.push({ x: c * hw, y: s * hh })
    }
  }
  return points
}

function spinPoints(points: Vec2[], turns: number): Vec2[] {
  const angle = turns * Math.PI * 2
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return points.map((point) => ({
    x: point.x * c - point.y * s,
    y: point.x * s + point.y * c,
  }))
}

function eyeLocalPoints(expression: EyeExpression, lids: number, look?: GagLook): Vec2[] {
  const close = 1 - lids * 0.92
  let points: Vec2[]
  switch (expression) {
    case 'inspect':
      points = stadium(0.18, 0.18 * close)
      break
    case 'sad':
      points = stadium(0.2, 0.12 * close).map((point) => ({
        x: point.x,
        y: point.y + point.x * 0.25,
      }))
      break
    case 'happy':
      points = stadium(0.22, 0.1 * close).map((point, index) => ({
        x: point.x,
        y: point.y - Math.abs(Math.sin((index / 28) * Math.PI)) * 0.03,
      }))
      break
    case 'surprised':
      points = stadium(0.16, 0.24 * close)
      break
    case 'neutral':
    default:
      points = stadium(0.14, 0.26 * close)
  }
  if (look?.kind === 'squint') {
    points = points.map((point) => ({ x: point.x * 0.92, y: point.y * 0.34 }))
  } else if (look?.kind === 'cross') {
    points = points.map((point) => ({ x: point.x * 0.9, y: point.y * 0.62 }))
  }
  if (look?.kind === 'spin') {
    points = spinPoints(points, look.phase * 3)
  }
  return points
}

function anchorsForLook(look?: GagLook): { left: Vec3; right: Vec3 } {
  const base = sphereEyeAnchors()
  if (look?.kind !== 'cross') return base
  const drift = crossEyeDrift(look.phase)
  return {
    left: normalize({
      x: base.left.x + drift.left.x,
      y: base.left.y + drift.left.y,
      z: base.left.z,
    }),
    right: normalize({
      x: base.right.x + drift.right.x,
      y: base.right.y + drift.right.y,
      z: base.right.z,
    }),
  }
}

function projectAnchor(anchor: Vec3, pose: Pose): Vec2 | null {
  const rotated = rotateEuler(anchor, pose)
  if (cullBackHemisphere(rotated)) return null
  const projected = projectPoint(rotated, SPHERE_RADIUS * pose.zoom)
  return {
    x: CENTER + projected.x * pose.squashX + pose.offsetX * SPHERE_RADIUS,
    y: CENTER - projected.y * pose.squashY - pose.offsetY * SPHERE_RADIUS,
  }
}

function pathFromPoints(points: Vec2[]): string {
  if (points.length === 0) return ''
  const [first, ...rest] = points
  return `M ${first.x.toFixed(2)} ${first.y.toFixed(2)} ${rest
    .map((point) => `L ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
    .join(' ')} Z`
}

function projectOnSphere(
  anchor: Vec3,
  pose: Pose,
  local: Vec2[],
): ProjectedEye | null {
  const wrappedCenter = mapEyeToSphere(anchor, 0, 0)
  const rotatedCenter = rotateEuler(wrappedCenter, pose)
  if (cullBackHemisphere(rotatedCenter)) return null

  const points: Vec2[] = []
  for (const localPoint of local) {
    const wrapped = mapEyeToSphere(anchor, localPoint.x, localPoint.y)
    const rotated = rotateEuler(wrapped, pose)
    if (cullBackHemisphere(rotated)) continue
    const projected = projectPoint(rotated, SPHERE_RADIUS * pose.zoom)
    points.push({
      x: CENTER + projected.x * pose.squashX + pose.offsetX * SPHERE_RADIUS,
      y: CENTER - projected.y * pose.squashY - pose.offsetY * SPHERE_RADIUS,
    })
  }
  if (points.length < 5) return null
  const centroidX = points.reduce((sum, point) => sum + point.x, 0) / points.length
  const centroidY = points.reduce((sum, point) => sum + point.y, 0) / points.length
  return {
    path: pathFromPoints(points),
    centroidX,
    centroidY,
    points,
  }
}

function projectEye(
  anchor: Vec3,
  pose: Pose,
  local: Vec2[],
): ProjectedEye | null {
  return projectOnSphere(anchor, pose, local)
}

/**
 * Project a tangent-plane patch onto the sphere and drop it when the
 * patch centre is on the back hemisphere — the same wrap + cull the eyes use.
 * Theme overlays go through this or `projectLatitudeBand`, not a second
 * projector.
 */
export function projectSurfacePatch(
  anchor: Vec3,
  pose: Pose,
  local: Vec2[],
): ThemeSurfacePatch | null {
  return projectOnSphere(anchor, pose, local)
}

function latitudePoint(y: number, theta: number): Vec3 {
  const ring = Math.sqrt(Math.max(0, 1 - y * y))
  return { x: ring * Math.cos(theta), y, z: ring * Math.sin(theta) }
}

function toScreen(point: Vec3, pose: Pose): Vec2 {
  const projected = projectPoint(point, SPHERE_RADIUS * pose.zoom)
  return {
    x: CENTER + projected.x * pose.squashX + pose.offsetX * SPHERE_RADIUS,
    y: CENTER - projected.y * pose.squashY - pose.offsetY * SPHERE_RADIUS,
  }
}

/**
 * A constant-Y stripe on the unit sphere. Samples the two latitude circles,
 * keeps only the front-hemisphere run, and projects it with the same
 * rotate + cull + orthographic path the eyes use.
 */
export function projectLatitudeBand(
  y0: number,
  y1: number,
  pose: Pose,
  samples = 64,
): ThemeSurfacePatch | null {
  const merged: Pose = { ...REST_POSE, ...pose }
  const lo = Math.min(y0, y1)
  const hi = Math.max(y0, y1)
  const visible: boolean[] = []
  for (let i = 0; i < samples; i += 1) {
    const theta = ((i + 0.5) / samples) * Math.PI * 2
    const mid = rotateEuler(latitudePoint((lo + hi) / 2, theta), merged)
    visible.push(!cullBackHemisphere(mid))
  }
  const runs: Array<[number, number]> = []
  let start = -1
  for (let i = 0; i < samples; i += 1) {
    if (visible[i] && start < 0) start = i
    if (!visible[i] && start >= 0) {
      runs.push([start, i - 1])
      start = -1
    }
  }
  if (start >= 0) runs.push([start, samples - 1])
  if (
    runs.length >= 2 &&
    runs[0][0] === 0 &&
    runs[runs.length - 1][1] === samples - 1
  ) {
    const last = runs.pop()!
    runs[0] = [last[0], runs[0][1] + samples]
  }
  if (runs.length === 0) return null

  const parts: string[] = []
  const allPoints: Vec2[] = []
  for (const [from, to] of runs) {
    const upper: Vec2[] = []
    const lower: Vec2[] = []
    for (let i = from; i <= to + 1; i += 1) {
      const theta = ((i % samples) / samples) * Math.PI * 2
      upper.push(toScreen(rotateEuler(latitudePoint(hi, theta), merged), merged))
      lower.push(toScreen(rotateEuler(latitudePoint(lo, theta), merged), merged))
    }
    const ring = [...upper, ...lower.reverse()]
    allPoints.push(...ring)
    parts.push(pathFromPoints(ring))
  }
  const centroidX = allPoints.reduce((sum, point) => sum + point.x, 0) / allPoints.length
  const centroidY = allPoints.reduce((sum, point) => sum + point.y, 0) / allPoints.length
  return { path: parts.join(' '), centroidX, centroidY, points: allPoints, kind: 'latitude-band' }
}

/**
 * Per-theme surface decorations. Bee registers latitude stripes; every other
 * theme is a plain sphere until a later overlay lands.
 */
export function themeSurfacePatches(
  theme: string | null | undefined,
): ThemeSurfaceSpec[] {
  if (theme === 'bee') {
    return BEE_LATITUDE_BANDS.map(([y0, y1]) => ({
      kind: 'latitude-band' as const,
      y0,
      y1,
      fill: BEE_SPHERE_STRIPE,
    }))
  }
  return []
}

export function projectThemeSurface(
  theme: string | null | undefined,
  pose: Pose,
  shape: AvatarBodyShape = DEFAULT_AVATAR_BODY_SHAPE,
): ThemeSurfacePatch[] {
  const merged: Pose = { ...REST_POSE, ...pose }
  const patches: ThemeSurfacePatch[] = []
  for (const spec of themeSurfacePatches(theme)) {
    if (spec.kind === 'latitude-band') {
      const projected = projectLatitudeBandOn(shape, spec.y0, spec.y1, merged)
      if (projected) patches.push({ ...projected, fill: spec.fill, kind: spec.kind })
      continue
    }
    const projected = projectSurfacePatchOn(shape, spec.anchor, merged, spec.local)
    if (projected) patches.push({ ...projected, fill: spec.fill, kind: spec.kind })
  }
  return patches
}

export function renderSphereFrame(
  pose: Pose,
  lookOrTheme?: GagLook | string | null,
  theme?: string | null,
): SphereFrame {
  const look: GagLook | undefined =
    typeof lookOrTheme === 'object' && lookOrTheme !== null ? lookOrTheme : undefined
  const resolvedTheme: string | null | undefined =
    typeof lookOrTheme === 'string' ? lookOrTheme : theme
  const merged: Pose = { ...REST_POSE, ...pose }
  if (look?.kind === 'squint') {
    merged.lids = Math.max(merged.lids, squintBlink(look.phase))
  }
  const local = eyeLocalPoints(merged.expression, merged.lids, look)
  const anchors = anchorsForLook(look)
  const spiral = look?.kind === 'spiral'
  return {
    outline: {
      cx: CENTER + merged.offsetX * SPHERE_RADIUS,
      cy: CENTER - merged.offsetY * SPHERE_RADIUS,
      rx: SPHERE_RADIUS * merged.squashX * merged.zoom,
      ry: SPHERE_RADIUS * merged.squashY * merged.zoom,
    },
    leftEye: spiral ? null : projectEye(anchors.left, merged, local),
    rightEye: spiral ? null : projectEye(anchors.right, merged, local),
    eyeCenters: {
      left: projectAnchor(anchors.left, merged),
      right: projectAnchor(anchors.right, merged),
    },
    themeSurface: projectThemeSurface(resolvedTheme, merged),
    pose: merged,
  }
}

function projectOnShape(
  shape: AvatarBodyShape,
  anchor: Vec3,
  pose: Pose,
  local: Vec2[],
): ProjectedEye | null {
  if (shape === 'sphere') return projectOnSphere(anchor, pose, local)
  if (!isShapeVisible(shape, anchor, pose)) return null

  const points: Vec2[] = []
  for (const localPoint of local) {
    const wrapped = mapShapeTangent(shape, anchor, localPoint.x, localPoint.y)
    const rotated = rotateEuler(wrapped, pose)
    if (rotated.z < -0.15) continue
    points.push(toShapeScreen(rotated, pose))
  }
  if (points.length < 5) return null
  const centroidX = points.reduce((sum, point) => sum + point.x, 0) / points.length
  const centroidY = points.reduce((sum, point) => sum + point.y, 0) / points.length
  return {
    path: pathFromPoints(points),
    centroidX,
    centroidY,
    points,
  }
}

/**
 * Shape-aware cousin of `projectSurfacePatch`. The sphere argument keeps the
 * original wrap + back-hemisphere cull; every other body supplies its own
 * silhouette mapping.
 */
export function projectSurfacePatchOn(
  shape: AvatarBodyShape,
  anchor: Vec3,
  pose: Pose,
  local: Vec2[],
): ThemeSurfacePatch | null {
  return projectOnShape(shape, anchor, pose, local)
}

function projectLatitudeBandOnShape(
  shape: AvatarBodyShape,
  y0: number,
  y1: number,
  pose: Pose,
  samples = 64,
): ThemeSurfacePatch | null {
  const merged: Pose = { ...REST_POSE, ...pose }
  const lo = Math.min(y0, y1)
  const hi = Math.max(y0, y1)
  const midY = (lo + hi) / 2
  const visible: boolean[] = []
  for (let i = 0; i < samples; i += 1) {
    const theta = ((i + 0.5) / samples) * Math.PI * 2
    const dir = {
      x: Math.sqrt(Math.max(0, 1 - midY * midY)) * Math.cos(theta),
      y: midY,
      z: Math.sqrt(Math.max(0, 1 - midY * midY)) * Math.sin(theta),
    }
    visible.push(isShapeVisible(shape, dir, merged))
  }
  const runs: Array<[number, number]> = []
  let start = -1
  for (let i = 0; i < samples; i += 1) {
    if (visible[i] && start < 0) start = i
    if (!visible[i] && start >= 0) {
      runs.push([start, i - 1])
      start = -1
    }
  }
  if (start >= 0) runs.push([start, samples - 1])
  if (
    runs.length >= 2 &&
    runs[0][0] === 0 &&
    runs[runs.length - 1][1] === samples - 1
  ) {
    const last = runs.pop()!
    runs[0] = [last[0], runs[0][1] + samples]
  }
  if (runs.length === 0) return null

  const parts: string[] = []
  const allPoints: Vec2[] = []
  for (const [from, to] of runs) {
    const upper: Vec2[] = []
    const lower: Vec2[] = []
    for (let i = from; i <= to + 1; i += 1) {
      const theta = ((i % samples) / samples) * Math.PI * 2
      upper.push(toShapeScreen(rotateEuler(shapeLatitudePoint(shape, hi, theta), merged), merged))
      lower.push(toShapeScreen(rotateEuler(shapeLatitudePoint(shape, lo, theta), merged), merged))
    }
    const ring = [...upper, ...lower.reverse()]
    allPoints.push(...ring)
    parts.push(pathFromPoints(ring))
  }
  const centroidX = allPoints.reduce((sum, point) => sum + point.x, 0) / allPoints.length
  const centroidY = allPoints.reduce((sum, point) => sum + point.y, 0) / allPoints.length
  return { path: parts.join(' '), centroidX, centroidY, points: allPoints, kind: 'latitude-band' }
}

export function projectLatitudeBandOn(
  shape: AvatarBodyShape,
  y0: number,
  y1: number,
  pose: Pose,
  samples = 64,
): ThemeSurfacePatch | null {
  if (shape === 'sphere') return projectLatitudeBand(y0, y1, pose, samples)
  return projectLatitudeBandOnShape(shape, y0, y1, pose, samples)
}

export function renderBodyFrame(
  pose: Pose,
  theme?: string | null,
  shape: AvatarBodyShape = DEFAULT_AVATAR_BODY_SHAPE,
  look?: GagLook,
): SphereFrame {
  if (shape === 'sphere') return renderSphereFrame(pose, look, theme)
  const merged: Pose = { ...REST_POSE, ...pose }
  const local = eyeLocalPoints(merged.expression, merged.lids)
  const sphereAnchors = sphereEyeAnchors()
  const leftEye = projectOnShape(shape, sphereAnchors.left, merged, local)
  const rightEye = projectOnShape(shape, sphereAnchors.right, merged, local)
  return {
    outline: shapeSilhouette(shape, merged),
    leftEye,
    rightEye,
    eyeCenters: {
      left: leftEye ? { x: leftEye.centroidX, y: leftEye.centroidY } : null,
      right: rightEye ? { x: rightEye.centroidX, y: rightEye.centroidY } : null,
    },
    themeSurface: projectThemeSurface(theme, merged, shape),
    pose: merged,
  }
}

export const POSE_PRESETS: Record<string, Pose> = {
  idle: { ...REST_POSE },
  'gaze-left': { ...REST_POSE, yaw: -28, pitch: 4, offsetX: -0.03, expression: 'inspect' },
  'gaze-right': { ...REST_POSE, yaw: 28, pitch: 4, offsetX: 0.03, expression: 'inspect' },
  'gaze-up': { ...REST_POSE, pitch: 21, yaw: -8, offsetY: 0.024, expression: 'inspect' },
  'gaze-down': { ...REST_POSE, pitch: -18, yaw: 10, offsetY: -0.02, expression: 'inspect' },
  'mid-spin': { ...REST_POSE, yaw: 52, pitch: 8, expression: 'inspect' },
  thinking: { ...REST_POSE, morph: 'dots', pitch: 3, yaw: -6 },
  failed: { ...REST_POSE, pitch: -22, yaw: 6, roll: -4, offsetY: -0.2, expression: 'sad' },
}
