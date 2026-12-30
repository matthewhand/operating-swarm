import roverAtlas from '../assets/rover/spritesheet.png'
import roverMetadata from '../assets/rover/rover-clips.json'
import velaAtlas from '../assets/vela/vela-atlas.png'
import velaMetadata from '../assets/vela/vela-clips.json'
import prismAtlas from '../assets/prism/prism-atlas.png'
import prismMetadata from '../assets/prism/prism-clips.json'
import torqueAtlas from '../assets/torque/torque-atlas.png'
import torqueMetadata from '../assets/torque/torque-clips.json'
import inkyAtlas from '../assets/inky/inky-atlas.png'
import inkyMetadata from '../assets/inky/inky-clips.json'
import vampireSquidAtlas from '../assets/vampire-squid/vampire-squid-atlas.png'
import vampireSquidMetadata from '../assets/vampire-squid/vampire-squid-clips.json'
import bobtailSquidAtlas from '../assets/bobtail-squid/bobtail-squid-atlas.png'
import bobtailSquidMetadata from '../assets/bobtail-squid/bobtail-squid-clips.json'
import { ROVER_CLIPS } from './roverAvatar'
import type { SpriteAvatarPack, SpriteAvatarTheme } from './spriteAvatar'

/** Bind each atlas to its own counts, posters and timing. No PNG substitution. */
export const SPRITE_AVATAR_PACKS: Record<SpriteAvatarTheme, SpriteAvatarPack> = {
  'rover': {
    id: 'rover', label: 'Rover', atlas: roverAtlas,
    columns: roverMetadata.atlas.columns, rows: roverMetadata.atlas.rows,
    cellWidth: roverMetadata.atlas.cellWidth, cellHeight: roverMetadata.atlas.cellHeight,
    clips: ROVER_CLIPS,
  },
  'vela': {
    id: 'vela', label: 'Vela', atlas: velaAtlas,
    columns: velaMetadata.atlas.columns, rows: velaMetadata.atlas.rows,
    cellWidth: velaMetadata.atlas.cellWidth, cellHeight: velaMetadata.atlas.cellHeight,
    clips: velaMetadata.clips,
  },
  'prism': {
    id: 'prism', label: 'Prism', atlas: prismAtlas,
    columns: prismMetadata.atlas.columns, rows: prismMetadata.atlas.rows,
    cellWidth: prismMetadata.atlas.cellWidth, cellHeight: prismMetadata.atlas.cellHeight,
    clips: prismMetadata.clips,
  },
  'torque': {
    id: 'torque', label: 'Torque', atlas: torqueAtlas,
    columns: torqueMetadata.atlas.columns, rows: torqueMetadata.atlas.rows,
    cellWidth: torqueMetadata.atlas.cellWidth, cellHeight: torqueMetadata.atlas.cellHeight,
    clips: torqueMetadata.clips,
  },
  'inky': {
    id: 'inky', label: 'Inky', atlas: inkyAtlas,
    columns: inkyMetadata.atlas.columns, rows: inkyMetadata.atlas.rows,
    cellWidth: inkyMetadata.atlas.cellWidth, cellHeight: inkyMetadata.atlas.cellHeight,
    clips: inkyMetadata.clips,
  },
  'vampire-squid': {
    id: 'vampire-squid', label: 'Vampire squid', atlas: vampireSquidAtlas,
    columns: vampireSquidMetadata.atlas.columns, rows: vampireSquidMetadata.atlas.rows,
    cellWidth: vampireSquidMetadata.atlas.cellWidth, cellHeight: vampireSquidMetadata.atlas.cellHeight,
    clips: vampireSquidMetadata.clips,
  },
  'bobtail-squid': {
    id: 'bobtail-squid', label: 'Bobtail squid', atlas: bobtailSquidAtlas,
    columns: bobtailSquidMetadata.atlas.columns, rows: bobtailSquidMetadata.atlas.rows,
    cellWidth: bobtailSquidMetadata.atlas.cellWidth, cellHeight: bobtailSquidMetadata.atlas.cellHeight,
    clips: bobtailSquidMetadata.clips,
  },
}
