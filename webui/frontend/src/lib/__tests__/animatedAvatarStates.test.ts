/**
 * Map only the agent-turn states that exist today onto the clip playlists.
 * Spec states with no source stay listed, not invented.
 */
import { describe, expect, it } from 'vitest'
import { IDLE_SPIN, IDLE_SWAY, IDLE_TILT } from '../animatedAvatar/clips'
import { REST_POSE } from '../animatedAvatar/types'
import {
  UNMAPPED_SPEC_STATES,
  avatarNeedsAnimationLoop,
  clipsForMotionState,
  pointerPaintsGaze,
  framePoseAt,
  isCompactAvatar,
  mapAvatarMotionState,
  samplePlaylist,
} from '../animatedAvatar/states'
import { AVATAR_BODY_SHAPES } from '../animatedAvatar/shapes'

describe('mapAvatarMotionState', () => {
  it('maps the live AgentStatus + turn fields and no others', () => {
    expect(mapAvatarMotionState({ status: 'idle' })).toBe('idle')
    expect(mapAvatarMotionState({ status: 'waiting' })).toBe('thinking')
    expect(mapAvatarMotionState({ status: 'working', hasActiveTool: true })).toBe('working')
    expect(mapAvatarMotionState({ status: 'working', hasActiveTool: false })).toBe('streaming')
    expect(mapAvatarMotionState({ status: 'working', turnActive: true, hasActiveTool: false })).toBe(
      'streaming',
    )
    expect(mapAvatarMotionState({ status: 'error' })).toBe('failed')
    expect(mapAvatarMotionState({ status: 'happy' })).toBe('done')
    expect(mapAvatarMotionState({ status: 'idle', active: true })).toBe('streaming')
  })

  it('names the spec states that have no source in this tree', () => {
    expect(UNMAPPED_SPEC_STATES).toEqual([
      'listening',
      'searching',
      'celebrate',
      'approving',
      'waking',
      'blocked',
    ])
  })
})

describe('clipsForMotionState', () => {
  it('keeps idle still: no sway, spin, tilt or bob clips', () => {
    expect(isCompactAvatar(24)).toBe(true)
    expect(isCompactAvatar(40)).toBe(true)
    expect(isCompactAvatar(48)).toBe(false)
    expect(clipsForMotionState('idle', { compact: true })).toEqual([])
    expect(clipsForMotionState('idle', { compact: false })).toEqual([])
    expect(clipsForMotionState('idle', { calm: true })).toEqual([])
    expect(framePoseAt([], 0, 1_000)).toEqual(REST_POSE)
  })

  it('does not schedule a loop for a still idle face', () => {
    expect(avatarNeedsAnimationLoop({ state: 'idle' })).toBe(false)
    expect(avatarNeedsAnimationLoop({ state: 'idle', staticFrame: true })).toBe(false)
    expect(avatarNeedsAnimationLoop({ state: 'thinking' })).toBe(true)
    expect(avatarNeedsAnimationLoop({ state: 'streaming' })).toBe(true)
    expect(avatarNeedsAnimationLoop({ state: 'working' })).toBe(true)
    expect(avatarNeedsAnimationLoop({ state: 'failed' })).toBe(true)
    expect(avatarNeedsAnimationLoop({ state: 'idle', awaitingUser: true })).toBe(true)
    expect(avatarNeedsAnimationLoop({ state: 'idle', pokeActive: true })).toBe(true)
    expect(avatarNeedsAnimationLoop({ state: 'done', hopActive: true })).toBe(true)
    expect(avatarNeedsAnimationLoop({ state: 'done', hopActive: false })).toBe(false)
  })

  it('keeps every body shape still at idle, including sphere, and moving while processing', () => {
    for (const shape of AVATAR_BODY_SHAPES) {
      expect(clipsForMotionState('idle', { shape })).toEqual([])
      expect(avatarNeedsAnimationLoop({ state: 'idle', shape })).toBe(false)
      expect(framePoseAt(clipsForMotionState('idle', { shape }), 0, 4000)).toEqual(REST_POSE)
      expect(clipsForMotionState('streaming', { shape }).map((clip) => clip.id)).toContain(
        'stream-wobble',
      )
      expect(avatarNeedsAnimationLoop({ state: 'streaming', shape })).toBe(true)
    }
    expect(avatarNeedsAnimationLoop({ state: 'idle', shape: 'blob', staticFrame: true })).toBe(false)
  })

  it('paints idle gaze from the pointer when the loop is off', () => {
    expect(pointerPaintsGaze(false, false)).toBe(true)
    expect(pointerPaintsGaze(true, false)).toBe(false)
    expect(pointerPaintsGaze(true, true)).toBe(true)
    expect(pointerPaintsGaze(false, true)).toBe(true)
  })

  it('thinking keeps a sway clip; failed droops', () => {
    const thinking = clipsForMotionState('thinking', { compact: false })
    expect(thinking.map((clip) => clip.id)).toEqual(['thinking-sway'])
    expect(thinking.some((clip) => clip.morph === 'dots')).toBe(false)
    const failed = clipsForMotionState('failed', { compact: false })[0]
    const last = failed.rotation[failed.rotation.length - 1]
    expect(last.value.pitch).toBeLessThan(-20)
    expect(failed.position[failed.position.length - 1].value.y).toBeLessThan(-0.15)
  })

  it('working includes a vertical flip, a yaw spin and a roll', () => {
    const ids = clipsForMotionState('working', { compact: false }).map((clip) => clip.id)
    expect(ids).toContain('working-flip')
    expect(ids).toContain('working-spin')
    expect(ids).toContain('working-roll')
  })
})

describe('samplePlaylist clock', () => {
  const playlist = [IDLE_SWAY, IDLE_SPIN, IDLE_TILT]
  const total = playlist.reduce((sum, clip) => sum + clip.durationMs, 0)

  function cursorOf(elapsed: number, seed = 0): number {
    const sample = samplePlaylist(playlist, seed, elapsed)
    let cursor = 0
    for (const clip of playlist) {
      if (clip.id === sample.clip.id) return cursor + sample.localMs
      cursor += clip.durationMs
    }
    return cursor
  }

  it('enters the spin clip on its first keyframe', () => {
    const sample = samplePlaylist(playlist, 0, IDLE_SWAY.durationMs)
    expect(sample.clip.id).toBe('idle-spin')
    expect(sample.localMs).toBe(0)
    expect(framePoseAt(playlist, 0, IDLE_SWAY.durationMs).yaw).toBeCloseTo(0, 5)
    const next = framePoseAt(playlist, 0, IDLE_SWAY.durationMs + 16)
    expect(Math.abs(next.yaw)).toBeLessThan(2)
  })

  it('advances one millisecond per millisecond, including a seed near 2^32', () => {
    const seed = 0xfffff000
    const before = cursorOf(4095, seed)
    const after = cursorOf(4096, seed)
    expect((after - before + total) % total).toBe(1)
  })

  it('holds the end of a done hop and a failed droop', () => {
    const done = clipsForMotionState('done')
    const failed = clipsForMotionState('failed')
    const doneEnd = framePoseAt(done, 0, done[0].durationMs, { hold: true })
    const doneLater = framePoseAt(done, 0, done[0].durationMs + 5000, { hold: true })
    expect(doneLater.expression).toBe('happy')
    expect(doneLater.offsetY).toBeCloseTo(doneEnd.offsetY, 5)
    const replayed = framePoseAt(done, 0, done[0].durationMs + 500, { hold: false })
    expect(Math.abs(replayed.offsetY - doneEnd.offsetY)).toBeGreaterThan(0.05)

    const failedEnd = framePoseAt(failed, 0, failed[0].durationMs, { hold: true })
    const failedLater = framePoseAt(failed, 0, failed[0].durationMs + 400, { hold: true })
    expect(failedLater.pitch).toBeLessThan(-20)
    expect(failedLater.pitch).toBeCloseTo(failedEnd.pitch, 5)
  })
})
