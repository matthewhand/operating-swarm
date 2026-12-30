import type { AgentStatus } from '../../types/agent'
import {
  DONE_HOP,
  FAILED_DROOP,
  STREAM_SPIN,
  STREAM_WOBBLE,
  THINKING_SWAY,
  WORKING_FLIP,
  WORKING_ROLL,
  WORKING_SPIN,
} from './clips'
import { evaluateClip } from './engine'
import { type AvatarBodyShape } from './shapes'
import { REST_POSE, type AvatarMotionState, type Clip, type Pose } from './types'

export const UNMAPPED_SPEC_STATES = [
  'listening',
  'searching',
  'celebrate',
  'approving',
  'waking',
  'blocked',
] as const

export interface MotionStateInput {
  status?: AgentStatus | null
  hasActiveTool?: boolean
  turnActive?: boolean
  active?: boolean
}

export function mapAvatarMotionState(input: MotionStateInput = {}): AvatarMotionState {
  const status = input.status ?? 'idle'
  if (status === 'error') return 'failed'
  if (status === 'happy') return 'done'
  if (status === 'waiting') return 'thinking'
  if (status === 'working') return input.hasActiveTool ? 'working' : 'streaming'
  if (input.active || input.turnActive) return 'streaming'
  return 'idle'
}

export function isCompactAvatar(sizePx: number): boolean {
  return sizePx < 48
}

export function clipsForMotionState(
  state: AvatarMotionState,
  options: { compact?: boolean; calm?: boolean; shape?: AvatarBodyShape } = {},
): Clip[] {
  const calm = Boolean(options.compact || options.calm)
  switch (state) {
    case 'thinking':
      return [THINKING_SWAY]
    case 'streaming':
      return calm ? [STREAM_WOBBLE] : [STREAM_WOBBLE, STREAM_SPIN]
    case 'working':
      return calm ? [WORKING_ROLL] : [WORKING_FLIP, WORKING_SPIN, WORKING_ROLL]
    case 'done':
      return [DONE_HOP]
    case 'failed':
      return [FAILED_DROOP]
    case 'idle':
    default:
      // Every body, including sphere: idle playlist is empty.
      return []
  }
}

export function avatarNeedsAnimationLoop(input: {
  state: AvatarMotionState
  awaitingUser?: boolean
  pokeActive?: boolean
  hopActive?: boolean
  staticFrame?: boolean
  shape?: AvatarBodyShape
}): boolean {
  if (input.staticFrame) return false
  if (input.pokeActive) return true
  if (input.awaitingUser) return true
  if (input.state === 'idle') return false
  if (input.state === 'done') return Boolean(input.hopActive)
  return true
}

/**
 * The frame loop damps gaze while it is running. Idle does not run that
 * loop, so the pointer handler paints the look or the face stops tracking.
 * Tests never start the loop, so they always paint from the handler.
 */
export function pointerPaintsGaze(needsLoop: boolean, testMode: boolean): boolean {
  return testMode || !needsLoop
}

export function seedFromAgent(agentId: string): number {
  let hash = 2166136261
  for (let i = 0; i < agentId.length; i += 1) {
    hash ^= agentId.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export interface PlaylistSample {
  clip: Clip
  /** Milliseconds from the start of `clip`. Equal to its duration when holding the end pose. */
  localMs: number
}

function positiveMod(value: number, modulus: number): number {
  if (!(modulus > 0) || !Number.isFinite(value)) return 0
  const wrapped = value % modulus
  return wrapped < 0 ? wrapped + modulus : wrapped
}

/**
 * Where `elapsedMs` sits in a looping playlist.
 *
 * The seed only shifts the start. It is not added in uint32 space: a seed near
 * 2^32 used to wrap `(seed + elapsed) >>> 0` and teleport the pose. The local
 * time is the offset inside the chosen clip, not `elapsed % clip.duration`,
 * which restarts a clip while the playlist is still in the middle of it.
 * `hold` sits on the last keyframe once the playlist has played through, which
 * is how done and failed avoid hopping or drooping forever.
 */
export function samplePlaylist(
  playlist: Clip[],
  seed: number,
  elapsedMs: number,
  options: { hold?: boolean } = {},
): PlaylistSample {
  if (playlist.length === 0) {
    throw new Error('playlist is empty')
  }
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  const durations = playlist.map((clip) => Math.max(0, clip.durationMs))
  const total = durations.reduce((sum, duration) => sum + duration, 0)
  if (total <= 0) return { clip: playlist[0], localMs: 0 }
  if (options.hold && elapsed >= total) {
    const clip = playlist[playlist.length - 1]
    return { clip, localMs: Math.max(0, clip.durationMs) }
  }
  let remaining = positiveMod(positiveMod(seed, total) + elapsed, total)
  for (let index = 0; index < playlist.length; index += 1) {
    const duration = durations[index]
    if (remaining < duration || index === playlist.length - 1) {
      return {
        clip: playlist[index],
        localMs: duration === 0 ? 0 : Math.min(remaining, duration),
      }
    }
    remaining -= duration
  }
  return { clip: playlist[0], localMs: 0 }
}

export function framePoseAt(
  playlist: Clip[],
  seed: number,
  elapsedMs: number,
  options: { hold?: boolean } = {},
): Pose {
  if (playlist.length === 0) return { ...REST_POSE }
  const sample = samplePlaylist(playlist, seed, elapsedMs, options)
  return evaluateClip(sample.clip, sample.localMs)
}

export function pickClip(playlist: Clip[], seed: number, elapsedMs: number): Clip | null {
  if (playlist.length === 0) return null
  return samplePlaylist(playlist, seed, elapsedMs).clip
}
