import type { EulerPose, Vec2, Vec3 } from './types'

export function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value))
}

export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180
}

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}

function scale(v: Vec3, s: number): Vec3 {
  return { x: v.x * s, y: v.y * s, z: v.z * s }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

export function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z)
  if (len < 1e-9) return { x: 0, y: 0, z: 1 }
  return { x: v.x / len, y: v.y / len, z: v.z / len }
}

function rotateX(v: Vec3, rad: number): Vec3 {
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return { x: v.x, y: v.y * c - v.z * s, z: v.y * s + v.z * c }
}

function rotateY(v: Vec3, rad: number): Vec3 {
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c }
}

function rotateZ(v: Vec3, rad: number): Vec3 {
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c, z: v.z }
}

function rotateAroundAxis(v: Vec3, axis: Vec3, angle: number): Vec3 {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  const d = dot(axis, v)
  return add(add(scale(v, c), scale(cross(axis, v), s)), scale(axis, d * (1 - c)))
}

/** Apply roll, then look-up pitch, then yaw. Camera looks down +Z. */
export function rotateEuler(point: Vec3, pose: EulerPose): Vec3 {
  let next = rotateZ(point, degToRad(pose.roll))
  next = rotateX(next, -degToRad(pose.pitch))
  next = rotateY(next, degToRad(pose.yaw))
  return next
}

/** Inverse of `rotateEuler` so a view-space sample can be mapped on the body. */
export function inverseRotateEuler(point: Vec3, pose: EulerPose): Vec3 {
  let next = rotateY(point, -degToRad(pose.yaw))
  next = rotateX(next, degToRad(pose.pitch))
  next = rotateZ(next, -degToRad(pose.roll))
  return next
}

export function projectPoint(point: Vec3, radius: number): Vec2 & { z: number } {
  return { x: point.x * radius, y: point.y * radius, z: point.z }
}

export function cullBackHemisphere(point: Vec3): boolean {
  return point.z < 0
}

export function sphereEyeAnchors(): { left: Vec3; right: Vec3 } {
  return {
    left: normalize({ x: -0.22, y: 0.08, z: 1 }),
    right: normalize({ x: 0.22, y: 0.08, z: 1 }),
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

/** A tangent-plane offset of length d lands d radians along the sphere. */
export function mapEyeToSphere(anchor: Vec3, u: number, v: number): Vec3 {
  const { right, up } = tangentBasis(anchor)
  const dir = add(scale(right, u), scale(up, v))
  const distance = Math.hypot(dir.x, dir.y, dir.z)
  if (distance < 1e-9) return anchor
  return rotateAroundAxis(anchor, normalize(cross(anchor, dir)), distance)
}

export function eyeWidth(eye: { points: Vec2[] }): number {
  if (eye.points.length === 0) return 0
  let minX = Infinity
  let maxX = -Infinity
  for (const point of eye.points) {
    if (point.x < minX) minX = point.x
    if (point.x > maxX) maxX = point.x
  }
  return maxX - minX
}

export function cubicBezierY(
  t: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const clamped = clamp(t, 0, 1)
  let s = clamped
  for (let i = 0; i < 8; i += 1) {
    const x = bezierCoord(s, x1, x2) - clamped
    const dx = bezierDeriv(s, x1, x2)
    if (Math.abs(dx) < 1e-6) break
    s = clamp(s - x / dx, 0, 1)
  }
  return bezierCoord(s, y1, y2)
}

function bezierCoord(s: number, a: number, b: number): number {
  const inv = 1 - s
  return 3 * inv * inv * s * a + 3 * inv * s * s * b + s * s * s
}

function bezierDeriv(s: number, a: number, b: number): number {
  const inv = 1 - s
  return 3 * inv * inv * a + 6 * inv * s * (b - a) + 3 * s * s * (1 - b)
}
