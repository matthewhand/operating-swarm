import { rotateEuler } from './math'
import { REST_POSE, SPHERE_RADIUS, VIEWBOX, type Pose } from './types'

export const ORBIT_DOT_COUNT = 5
export const ORBIT_PERIOD_MS = 3700
export const ORBIT_TILT_DEG = 32
export const ORBIT_RADIUS = 1.32

export interface OrbitDot {
  index: number
  x: number
  y: number
  z: number
  radius: number
  opacity: number
  layer: 'front' | 'back'
}

const CENTER = VIEWBOX / 2

export function orbitDotsAt(
  elapsedMs: number,
  pose: Pose = REST_POSE,
  options: { slow?: boolean } = {},
): OrbitDot[] {
  const period = options.slow ? ORBIT_PERIOD_MS * 2 : ORBIT_PERIOD_MS
  const elapsed = Number.isFinite(elapsedMs) ? elapsedMs : 0
  const turn = period <= 0 ? 0 : elapsed / period
  const zoom = pose.zoom || 1
  const radius = SPHERE_RADIUS * ORBIT_RADIUS * zoom
  const dots: OrbitDot[] = []

  for (let index = 0; index < ORBIT_DOT_COUNT; index += 1) {
    const angle = (index / ORBIT_DOT_COUNT + turn) * Math.PI * 2
    const local = {
      x: Math.cos(angle),
      y: 0,
      z: Math.sin(angle),
    }
    const tilted = rotateEuler(local, { pitch: ORBIT_TILT_DEG, yaw: 0, roll: 0 })
    const depth = tilted.z
    const depth01 = (depth + 1) / 2
    dots.push({
      index,
      x: CENTER + tilted.x * radius * pose.squashX + pose.offsetX * SPHERE_RADIUS,
      y: CENTER - tilted.y * radius * pose.squashY - pose.offsetY * SPHERE_RADIUS,
      z: depth,
      radius: (2.15 + depth01 * 1.55) * zoom,
      opacity: 0.28 + depth01 * 0.72,
      layer: depth >= 0 ? 'front' : 'back',
    })
  }

  dots.sort((a, b) => a.z - b.z)
  return dots
}

export function orbitAngleAt(elapsedMs: number, index: number, slow = false): number {
  const period = slow ? ORBIT_PERIOD_MS * 2 : ORBIT_PERIOD_MS
  return ((index / ORBIT_DOT_COUNT + elapsedMs / period) * Math.PI * 2) % (Math.PI * 2)
}
