import { describe, expect, it } from 'vitest'
import { ROVER_CLIPS, roverState } from './roverAvatar'

describe('Rover activity', () => {
  it('stays idle without a real turn', () => {
    expect(roverState({})).toBe('idle')
    expect(roverState({ status: 'idle', turnActive: false })).toBe('idle')
    expect(roverState({ status: 'idle', turnActive: true })).toBe('working')
  })
  it('maps canonical status and attention without inventing a voice or network state', () => {
    expect(roverState({ status: 'working' })).toBe('working')
    expect(roverState({ status: 'waiting' })).toBe('thinking')
    expect(roverState({ status: 'happy' })).toBe('done')
    expect(roverState({ awaitingUser: true, turnActive: true })).toBe('waiting')
    expect(roverState({ status: 'error', awaitingUser: true })).toBe('failed')
  })
  it('never samples blank atlas cells and holds the sad error poster', () => {
    for (const clip of Object.values(ROVER_CLIPS)) {
      expect(clip.row).toBeGreaterThanOrEqual(0)
      expect(clip.row).toBeLessThan(9)
      expect(clip.frames).toBeLessThanOrEqual(8)
      expect(clip.poster).toBeLessThan(clip.frames)
    }
    expect(ROVER_CLIPS.failed.poster).toBe(3)
    expect(ROVER_CLIPS.done.repeat).toBe(false)
    expect(ROVER_CLIPS.failed.repeat).toBe(false)
  })
})
