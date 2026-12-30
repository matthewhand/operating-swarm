export type SpriteAvatarState = 'idle' | 'working' | 'thinking' | 'waiting' | 'done' | 'failed'

export interface SpriteAvatarClip {
  row: number
  frames: number
  poster: number
  duration: number
  repeat: boolean
  label: string
}

export type SpriteAvatarClips = Record<SpriteAvatarState, SpriteAvatarClip>

export interface SpriteAvatarPack {
  id: string
  label: string
  atlas: string
  columns: number
  rows: number
  cellWidth: number
  cellHeight: number
  clips: SpriteAvatarClips
}

/** Family ids are explicit catalog values, never user-supplied image URLs. */
export const SPRITE_AVATAR_THEME_IDS = ['rover', 'vela', 'prism', 'torque', 'inky', 'vampire-squid', 'bobtail-squid'] as const
export type SpriteAvatarTheme = (typeof SPRITE_AVATAR_THEME_IDS)[number]
export function isSpriteAvatarTheme(value: unknown): value is SpriteAvatarTheme {
  return typeof value === 'string' && (SPRITE_AVATAR_THEME_IDS as readonly string[]).includes(value)
}
