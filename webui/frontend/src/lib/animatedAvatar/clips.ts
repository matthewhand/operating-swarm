import type { Clip, EulerPose, EyeExpression, Keyframe } from './types'

const EASE: [number, number, number, number] = [0.42, 0, 0.58, 1]
const BLINK: [number, number, number, number] = [0.4, 0.22, 0.28, 1.34]

function rot(
  at: number,
  pitch: number,
  yaw: number,
  roll = 0,
  ease: [number, number, number, number] = EASE,
): Keyframe<EulerPose> {
  return { at, value: { pitch, yaw, roll }, ease }
}

function pos(
  at: number,
  x: number,
  y: number,
  ease: [number, number, number, number] = EASE,
): Keyframe<{ x: number; y: number }> {
  return { at, value: { x, y }, ease }
}

function squash(
  at: number,
  sx: number,
  sy: number,
  ease: [number, number, number, number] = EASE,
): Keyframe<{ sx: number; sy: number }> {
  return { at, value: { sx, sy }, ease }
}

function scalar(
  at: number,
  value: number,
  ease: [number, number, number, number] = EASE,
): Keyframe<number> {
  return { at, value, ease }
}

function face(
  at: number,
  value: EyeExpression,
): Keyframe<EyeExpression> {
  return { at, value }
}

function blinkPair(start: number, end: number): Keyframe<number>[] {
  const mid = start + 0.13
  const reopen = start + 0.26
  if (reopen > end) return [scalar(start, 0)]
  return [
    scalar(start, 0, BLINK),
    scalar(mid, 1, BLINK),
    scalar(reopen, 0, BLINK),
  ]
}

const HOLD_SQUASH = [squash(0, 1, 1), squash(1, 1, 1)]
const HOLD_ZOOM = [scalar(0, 1), scalar(1, 1)]
const NEUTRAL_FACE = [face(0, 'neutral'), face(1, 'neutral')]

export const IDLE_SWAY: Clip = {
  id: 'idle-sway',
  durationMs: 4000,
  rotation: [
    rot(0, 0, 0),
    rot(0.25, 4, 6),
    rot(0.5, -3, -5),
    rot(0.75, 3, 4),
    rot(1, 0, 0),
  ],
  position: [pos(0, 0, 0), pos(0.5, 0.02, 0.015), pos(1, 0, 0)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [...blinkPair(0.28, 1), ...blinkPair(0.68, 1), scalar(1, 0)],
  expression: NEUTRAL_FACE,
}

export const IDLE_SPIN: Clip = {
  id: 'idle-spin',
  durationMs: 6000,
  rotation: [rot(0, 4, 0), rot(0.5, 4, 180), rot(1, 4, 360)],
  position: [pos(0, 0, 0), pos(1, 0, 0)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [...blinkPair(0.2, 1), ...blinkPair(0.7, 1), scalar(1, 0)],
  expression: [face(0, 'neutral'), face(0.45, 'inspect'), face(1, 'neutral')],
}

export const IDLE_TILT: Clip = {
  id: 'idle-tilt',
  durationMs: 6000,
  rotation: [rot(0, 6, -18, -8), rot(0.5, 8, 16, 8), rot(1, 6, -18, -8)],
  position: [pos(0, -0.02, 0.01), pos(1, 0.02, 0.01)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [...blinkPair(0.3, 1), ...blinkPair(0.72, 1), scalar(1, 0)],
  expression: NEUTRAL_FACE,
}

export const THINKING_SWAY: Clip = {
  id: 'thinking-sway',
  durationMs: 4000,
  rotation: [rot(0, 2, -6), rot(0.5, -2, 6), rot(1, 2, -6)],
  position: [pos(0, 0, 0), pos(0.5, 0, 0.02), pos(1, 0, 0)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [scalar(0, 0), scalar(1, 0)],
  expression: NEUTRAL_FACE,
}

export const STREAM_WOBBLE: Clip = {
  id: 'stream-wobble',
  durationMs: 2500,
  rotation: [rot(0, 0, 0, 0), rot(0.35, 12, -18, 15), rot(0.7, -10, 16, -12), rot(1, 0, 0, 0)],
  position: [pos(0, 0, 0), pos(0.5, 0, 0.04), pos(1, 0, 0)],
  squash: [squash(0, 1, 1), squash(0.5, 1.04, 0.96), squash(1, 1, 1)],
  zoom: HOLD_ZOOM,
  lids: [scalar(0, 0), scalar(0.4, 0.4), scalar(1, 0)],
  expression: [face(0, 'surprised'), face(1, 'inspect')],
}

export const STREAM_SPIN: Clip = {
  id: 'stream-spin',
  durationMs: 2600,
  rotation: [rot(0, 8, 0), rot(1, 8, 360)],
  position: [pos(0, 0, 0.02), pos(1, 0, 0.02)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [scalar(0, 0), scalar(1, 0)],
  expression: [face(0, 'surprised'), face(1, 'surprised')],
}

export const WORKING_FLIP: Clip = {
  id: 'working-flip',
  durationMs: 6000,
  rotation: [rot(0, 0, 10), rot(1, 360, 10)],
  position: [pos(0, 0, 0), pos(1, 0, 0)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [...blinkPair(0.4, 1), scalar(1, 0)],
  expression: [face(0, 'inspect'), face(1, 'surprised')],
}

export const WORKING_SPIN: Clip = {
  id: 'working-spin',
  durationMs: 5000,
  rotation: [rot(0, 6, 0, 8), rot(1, 6, 360, 8)],
  position: [pos(0, 0, 0), pos(1, 0, 0)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [...blinkPair(0.35, 1), scalar(1, 0)],
  expression: [face(0, 'inspect'), face(1, 'inspect')],
}

export const WORKING_ROLL: Clip = {
  id: 'working-roll',
  durationMs: 4000,
  rotation: [rot(0, 4, -8, -30), rot(0.5, 6, 8, 32), rot(1, 4, -8, -30)],
  position: [pos(0, 0, 0), pos(1, 0, 0)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [...blinkPair(0.45, 1), scalar(1, 0)],
  expression: [face(0, 'inspect'), face(1, 'neutral')],
}

export const DONE_HOP: Clip = {
  id: 'done-hop',
  durationMs: 900,
  rotation: [rot(0, 0, 0), rot(0.45, -8, 0), rot(1, 0, 0)],
  position: [pos(0, 0, 0), pos(0.45, 0, 0.27), pos(1, 0, 0)],
  squash: [squash(0, 1, 1), squash(0.2, 1.08, 0.93), squash(0.45, 0.93, 1.12), squash(1, 1, 1)],
  zoom: HOLD_ZOOM,
  lids: [scalar(0, 0), scalar(1, 0)],
  expression: [face(0, 'happy'), face(1, 'happy')],
}

export const FAILED_DROOP: Clip = {
  id: 'failed-droop',
  durationMs: 800,
  rotation: [rot(0, 0, 0), rot(1, -22, 6, -4)],
  position: [pos(0, 0, 0), pos(1, 0, -0.2)],
  squash: [squash(0, 1, 1), squash(1, 1.04, 0.96)],
  zoom: HOLD_ZOOM,
  lids: [scalar(0, 0), scalar(1, 0.15)],
  expression: [face(0, 'neutral'), face(1, 'sad')],
}

export const POKE_SPIN: Clip = {
  id: 'poke-spin',
  durationMs: 900,
  rotation: [rot(0, 0, 0), rot(1, 0, 360, 0, EASE)],
  position: [pos(0, 0, 0), pos(1, 0, 0)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [scalar(0, 0), scalar(1, 0)],
  expression: [face(0, 'inspect'), face(1, 'neutral')],
}

export const POKE_BOUNCE: Clip = {
  id: 'poke-bounce',
  durationMs: 620,
  rotation: [rot(0, 0, 0), rot(1, 0, 0)],
  position: [pos(0, 0, 0), pos(0.45, 0, 0.3), pos(1, 0, 0)],
  squash: [squash(0, 1, 1), squash(0.2, 1.08, 0.92), squash(0.45, 0.94, 1.08), squash(1, 1, 1)],
  zoom: HOLD_ZOOM,
  lids: [scalar(0, 0), scalar(1, 0)],
  expression: [face(0, 'surprised'), face(1, 'neutral')],
}

export const POKE_NOD: Clip = {
  id: 'poke-nod',
  durationMs: 500,
  rotation: [rot(0, 0, 0), rot(0.5, -16, 0), rot(1, 0, 0)],
  position: [pos(0, 0, 0), pos(1, 0, 0)],
  squash: HOLD_SQUASH,
  zoom: HOLD_ZOOM,
  lids: [scalar(0, 0.2), scalar(1, 0)],
  expression: NEUTRAL_FACE,
}
