/**
 * State → effect mapping for sphere overlays. Waiting becomes the orbit
 * halo, streaming the progress ring, a tool-running turn the radar, and
 * error the bang. Send and receive are one-shot pulses from motion-state
 * edges, not a second event bus. Presentation follows the Aesthetics
 * control: on = full, calm = no swish, off / reduced-motion = a static
 * badge.
 */
import { describe, expect, it } from 'vitest'
import {
  avatarFrameSnapshot,
  effectClockDrivesFrame,
  effectForMotionState,
  pulseForStateChange,
  resolveEffectPresentation,
} from '../animatedAvatar/effects'

describe('effectForMotionState', () => {
  it('maps only the live motion states onto looping overlays', () => {
    expect(effectForMotionState('thinking')).toBe('orbit')
    expect(effectForMotionState('streaming')).toBe('progress')
    expect(effectForMotionState('working')).toBe('radar')
    expect(effectForMotionState('failed')).toBe('bang')
    expect(effectForMotionState('idle')).toBe('none')
    expect(effectForMotionState('done')).toBe('none')
  })

  it('does not invent overlays for unmapped spec states', () => {
    expect(effectForMotionState('idle')).not.toBe('orbit')
    expect(effectForMotionState('done')).not.toBe('bang')
  })
})

describe('pulseForStateChange', () => {
  it('fires a send packet when a turn leaves idle or done', () => {
    expect(pulseForStateChange('idle', 'thinking')).toBe('send')
    expect(pulseForStateChange('idle', 'streaming')).toBe('send')
    expect(pulseForStateChange('done', 'working')).toBe('send')
    expect(pulseForStateChange('idle', 'idle')).toBeNull()
    expect(pulseForStateChange('thinking', 'thinking')).toBeNull()
  })

  it('fires a receive packet when a reply starts or lands', () => {
    expect(pulseForStateChange('thinking', 'streaming')).toBe('receive')
    expect(pulseForStateChange('streaming', 'done')).toBe('receive')
    expect(pulseForStateChange('working', 'done')).toBe('receive')
    expect(pulseForStateChange('thinking', 'failed')).toBeNull()
    expect(pulseForStateChange('idle', 'done')).toBeNull()
  })
})

describe('effectClockDrivesFrame', () => {
  it('keeps a held face stable across clocks and keeps a live overlay moving', () => {
    const held = {
      yaw: 0,
      pitch: -24,
      offsetX: 0,
      offsetY: 0,
      zoom: 1,
      squashX: 1,
      pulse: null,
      pulseMs: 0,
      phase: 'face',
    }
    const early = avatarFrameSnapshot({
      ...held,
      clock: 16,
      clockDrivesFrame: effectClockDrivesFrame({
        presentation: 'full',
        effect: 'none',
        pulse: null,
      }),
    })
    const later = avatarFrameSnapshot({
      ...held,
      clock: 480,
      clockDrivesFrame: effectClockDrivesFrame({
        presentation: 'full',
        effect: 'none',
        pulse: null,
      }),
    })
    expect(early).toBe(later)

    const orbitEarly = avatarFrameSnapshot({
      ...held,
      clock: 16,
      phase: 'effect',
      clockDrivesFrame: effectClockDrivesFrame({
        presentation: 'full',
        effect: 'orbit',
        pulse: null,
      }),
    })
    const orbitLater = avatarFrameSnapshot({
      ...held,
      clock: 480,
      phase: 'effect',
      clockDrivesFrame: effectClockDrivesFrame({
        presentation: 'full',
        effect: 'orbit',
        pulse: null,
      }),
    })
    expect(orbitEarly).not.toBe(orbitLater)
    expect(
      effectClockDrivesFrame({ presentation: 'calm', effect: 'bang', pulse: null }),
    ).toBe(false)
    expect(
      effectClockDrivesFrame({ presentation: 'full', effect: 'none', pulse: 'send' }),
    ).toBe(true)
  })
})

describe('resolveEffectPresentation', () => {
  it('is full when the control is on, calm without a swish, and a badge when off or reduced-motion', () => {
    expect(resolveEffectPresentation('on', false)).toBe('full')
    expect(resolveEffectPresentation('calm', false)).toBe('calm')
    expect(resolveEffectPresentation('off', false)).toBe('badge')
    expect(resolveEffectPresentation('on', true)).toBe('badge')
    expect(resolveEffectPresentation('calm', true)).toBe('badge')
  })
})
