import { cubicBezierY } from './math'
import type { Clip, Keyframe, Pose } from './types'
import { REST_POSE } from './types'

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function sampleKeyframes<T>(
  keys: Keyframe<T>[],
  t: number,
  mix: (from: T, to: T, amount: number) => T,
): T {
  if (keys.length === 0) {
    throw new Error('clip track is empty')
  }
  if (t <= keys[0].at) return keys[0].value
  for (let i = 1; i < keys.length; i += 1) {
    const prev = keys[i - 1]
    const next = keys[i]
    if (t <= next.at) {
      const span = Math.max(next.at - prev.at, 1e-6)
      const local = (t - prev.at) / span
      const ease = next.ease ?? prev.ease
      const amount = ease ? cubicBezierY(local, ease[0], ease[1], ease[2], ease[3]) : local
      return mix(prev.value, next.value, amount)
    }
  }
  return keys[keys.length - 1].value
}

export function evaluateClip(clip: Clip, elapsedMs: number): Pose {
  const t = clip.durationMs <= 0 ? 1 : Math.min(1, Math.max(0, elapsedMs / clip.durationMs))
  const rotation = sampleKeyframes(clip.rotation, t, (from, to, amount) => ({
    pitch: lerp(from.pitch, to.pitch, amount),
    yaw: lerp(from.yaw, to.yaw, amount),
    roll: lerp(from.roll, to.roll, amount),
  }))
  const position = sampleKeyframes(clip.position, t, (from, to, amount) => ({
    x: lerp(from.x, to.x, amount),
    y: lerp(from.y, to.y, amount),
  }))
  const squash = sampleKeyframes(clip.squash, t, (from, to, amount) => ({
    sx: lerp(from.sx, to.sx, amount),
    sy: lerp(from.sy, to.sy, amount),
  }))
  return {
    pitch: rotation.pitch,
    yaw: rotation.yaw,
    roll: rotation.roll,
    offsetX: position.x,
    offsetY: position.y,
    squashX: squash.sx,
    squashY: squash.sy,
    zoom: sampleKeyframes(clip.zoom, t, lerp),
    lids: sampleKeyframes(clip.lids, t, lerp),
    expression: sampleKeyframes(clip.expression, t, (from, _to, amount) =>
      amount < 0.5 ? from : _to,
    ),
    morph: clip.morph ?? null,
  }
}

export function settleClip(clip: Clip): Pose {
  return evaluateClip(clip, 6000)
}

export function addPoses(base: Pose, extra: Partial<Pose>): Pose {
  return {
    ...base,
    pitch: base.pitch + (extra.pitch ?? 0),
    yaw: base.yaw + (extra.yaw ?? 0),
    roll: base.roll + (extra.roll ?? 0),
    offsetX: base.offsetX + (extra.offsetX ?? 0),
    offsetY: base.offsetY + (extra.offsetY ?? 0),
    squashX: base.squashX * (extra.squashX ?? 1),
    squashY: base.squashY * (extra.squashY ?? 1),
    zoom: base.zoom * (extra.zoom ?? 1),
    lids: Math.max(base.lids, extra.lids ?? 0),
    expression: extra.expression ?? base.expression,
    morph: extra.morph ?? base.morph ?? null,
  }
}

export function restPose(): Pose {
  return { ...REST_POSE }
}
