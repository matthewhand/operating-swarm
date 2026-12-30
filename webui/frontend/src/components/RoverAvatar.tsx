import SpriteAvatar from './SpriteAvatar'
import { SPRITE_AVATAR_PACKS } from '../lib/spriteAvatarPacks'
import type { RoverState } from '../lib/roverAvatar'

/** Backwards-compatible Rover surface over the shared metadata-bound renderer. */
export default function RoverAvatar({ state, size, alt = '' }: {
  state: RoverState
  size: number
  alt?: string
}) {
  return <SpriteAvatar pack={SPRITE_AVATAR_PACKS.rover} state={state} size={size} alt={alt} />
}
