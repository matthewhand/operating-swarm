import type { AgentStatus } from '../types/agent'
import metadata from '../assets/rover/rover-clips.json'
import type { SpriteAvatarClips, SpriteAvatarState } from './spriteAvatar'

export type RoverState = SpriteAvatarState

/** Existing turn/attention signals only. A connected socket is not work. */
export function roverState(input: {
  status?: AgentStatus
  turnActive?: boolean
  awaitingUser?: boolean
}): RoverState {
  if (input.status === 'error') return 'failed'
  if (input.awaitingUser) return 'waiting'
  if (input.status === 'happy') return 'done'
  if (input.status === 'waiting') return 'thinking'
  if (input.status === 'working' || input.turnActive) return 'working'
  return 'idle'
}

/** Original atlas metadata, shared with independent browser probes. */
export const ROVER_CLIPS: SpriteAvatarClips = metadata.clips
