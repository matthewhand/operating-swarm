import { clamp } from './math'

const BASE_YAW = 18
const BASE_PITCH = 14
const LEAN = 1.55
export const GAZE_YAW_MAX = BASE_YAW * LEAN
export const GAZE_PITCH_MAX = BASE_PITCH * LEAN
const SLIDE_X = 0.03
const SLIDE_Y = 0.024
const TIME_CONSTANT = 0.11

export interface GazeTarget {
  nx: number
  ny: number
  yaw: number
  pitch: number
  offsetX: number
  offsetY: number
}

/** Pointer offset from the avatar centre, in the same units as `width`. */
export function pointerToGaze(dx: number, dy: number, width = 40): GazeTarget {
  const radius = 0.5 * width
  const nx = radius === 0 ? 0 : clamp(dx / radius, -1, 1)
  const ny = radius === 0 ? 0 : clamp(dy / radius, -1, 1)
  const yaw = nx * GAZE_YAW_MAX
  const pitch = -ny * GAZE_PITCH_MAX
  const offsetX = nx * SLIDE_X
  const offsetY = -ny * SLIDE_Y
  return {
    nx,
    ny,
    yaw: yaw === 0 ? 0 : yaw,
    pitch: pitch === 0 ? 0 : pitch,
    offsetX: offsetX === 0 ? 0 : offsetX,
    offsetY: offsetY === 0 ? 0 : offsetY,
  }
}

export function dampToward(current: number, target: number, dt: number): number {
  const alpha = 1 - Math.exp(-Math.max(0, dt) / TIME_CONSTANT)
  return current + (target - current) * alpha
}
