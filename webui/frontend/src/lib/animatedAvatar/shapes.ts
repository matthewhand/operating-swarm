import { hashAgentId } from '../blobAvatar'
import type { AvatarMotionState } from './types'

export const AVATAR_BODY_SHAPES = ['sphere', 'blob', 'cube', 'capsule', 'star'] as const
export type AvatarBodyShape = (typeof AVATAR_BODY_SHAPES)[number]
export const DEFAULT_AVATAR_BODY_SHAPE: AvatarBodyShape = 'sphere'

/**
 * Shape-specific surface motion (a blob wobble, a star twinkle) is off at
 * idle. Processing states may turn it on; the silhouette functions stay
 * time-invariant until a caller passes that flag.
 */
export function shapeSurfaceMotion(state: AvatarMotionState): 'off' | 'on' {
  return state === 'thinking' || state === 'streaming' || state === 'working' ? 'on' : 'off'
}

export const AVATAR_BODY_SHAPE_LABELS: Record<AvatarBodyShape, string> = {
  sphere: 'Sphere',
  blob: 'Blob',
  cube: 'Cube',
  capsule: 'Capsule',
  star: 'Star',
}

export function isAvatarBodyShape(value: unknown): value is AvatarBodyShape {
  return (AVATAR_BODY_SHAPES as readonly string[]).includes(String(value || ''))
}

export function defaultBodyShape(agentId: string): AvatarBodyShape {
  const hash = hashAgentId(`${agentId || 'agent'}:body-shape`)
  return AVATAR_BODY_SHAPES[hash % AVATAR_BODY_SHAPES.length]
}

export function resolveBodyShape(
  agentId: string,
  override?: string | null,
): AvatarBodyShape {
  if (isAvatarBodyShape(override)) return override
  return defaultBodyShape(agentId)
}
