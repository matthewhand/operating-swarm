import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SPRITE_AVATAR_THEME_IDS } from './spriteAvatar'
import { SPRITE_AVATAR_PACKS } from './spriteAvatarPacks'
import { ROVER_CLIPS } from './roverAvatar'
import { motionProfileForTheme } from './avatarMotion'

describe('sprite atlas and metadata contracts', () => {
  it('binds every selectable sprite family to complete metadata and no independent animation', () => {
    expect(Object.keys(SPRITE_AVATAR_PACKS)).toEqual([...SPRITE_AVATAR_THEME_IDS])
    for (const id of SPRITE_AVATAR_THEME_IDS) {
      const pack = SPRITE_AVATAR_PACKS[id]
      expect(pack.id).toBe(id)
      expect(pack.columns).toBe(8)
      expect(pack.rows).toBe(11)
      expect(pack.cellWidth).toBe(192)
      expect(pack.cellHeight).toBe(208)
      expect(motionProfileForTheme(id).idleMotion).toBe('none')
      expect(motionProfileForTheme(id).blink.enabled).toBe(false)
      for (const clip of Object.values(pack.clips)) {
        expect(Number.isInteger(clip.row)).toBe(true)
        expect(clip.row).toBeGreaterThanOrEqual(0)
        expect(clip.row).toBeLessThan(9) // Rows 9/10 are not activity clips.
        expect(clip.frames).toBeGreaterThan(0)
        expect(clip.frames).toBeLessThanOrEqual(pack.columns)
        expect(clip.poster).toBeGreaterThanOrEqual(0)
        expect(clip.poster).toBeLessThan(clip.frames)
      }
    }
  })
  const exactAtlasHashes = {
    'rover': 'f5d0556e285d2dc3754d3281009059322ead42d53ed6d6a611b648c2671adb0e',
    'vela': '08ef11b39e71fc1f3267200d6a721bf9659364112fd0d4fbef9b22561e76c2aa',
    'prism': '57a9b63d28093f18c31458995604dc8d228d53d9d09bb0ece084a65e09027b50',
    'torque': 'acbed2c47677fda3b3fec2642d6495cfe61309d207407b16cbd34efa854c2523',
    'inky': '3ea3ba46c0ff1ab7d21c4d8dfac51ceb6e98ae6fae6d1ce3efadad0ee6496843',
    'vampire-squid': '529fa7314a64335cfc452c3e947d4853e7740861bbc2510d7d56c00910179284',
    'bobtail-squid': '7c732eb0c5a7ca56cbbeeb1b6993a4939ff9892c44a6c0d9b0057e308c799028',
  }
  it.each(SPRITE_AVATAR_THEME_IDS)('preserves %s exact bytes and dimensions', (id) => {
    const filename = id === 'rover' ? 'spritesheet.png' : id + '-atlas.png'
    const bytes = readFileSync(resolve(process.cwd(), 'src/assets', id, filename))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(exactAtlasHashes[id])
    expect(bytes.readUInt32BE(16)).toBe(1536)
    expect(bytes.readUInt32BE(20)).toBe(2288)
    expect(bytes[25]).toBe(6) // PNG RGBA colour type.
  })
  it.each(SPRITE_AVATAR_THEME_IDS.filter(id => id !== 'rover'))('protects %s idle and final poster differences', (id) => {
    const clips = SPRITE_AVATAR_PACKS[id].clips
    expect(Object.values(clips).reduce((sum, clip) => sum + clip.frames, 0)).toBe(32)
    expect(clips.idle.frames).toBe(1)
    expect(clips.working.poster).toBe(2)
    expect(clips.done.poster).toBe(4)
    expect(clips.failed.poster).toBe(3)
    expect(ROVER_CLIPS.working.poster).toBe(1)
    expect(ROVER_CLIPS.done.poster).toBe(0)
  })
})
