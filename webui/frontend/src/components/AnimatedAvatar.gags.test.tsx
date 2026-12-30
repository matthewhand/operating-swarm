/**
 * The sphere paints the scheduler's decision: squint and its escalation,
 * foot-tap, and props that pass in front of or behind bee stripes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render } from '@testing-library/react'
import AnimatedAvatar from './AnimatedAvatar'
import { saveAnimatedAvatarsPreference } from '../lib/animatedAvatar/preference'
import { MELTDOWN_SPIRAL_MS } from '../lib/animatedAvatar/gags'
import {
  AVATAR_MOTION_ATTRIBUTE,
  AVATAR_MOTION_STORAGE_KEY,
  saveAvatarMotionPreference,
} from '../lib/motionPreference'
import { ANIMATED_AVATARS_STORAGE_KEY } from '../lib/animatedAvatar/preference'

const originalMatchMedia = window.matchMedia

function stubMatchMedia(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: matches && query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}

function box(host: HTMLElement) {
  Object.defineProperty(host, 'getBoundingClientRect', {
    value: () => ({
      left: 0,
      top: 0,
      width: 56,
      height: 56,
      right: 56,
      bottom: 56,
      x: 0,
      y: 0,
      toJSON: () => {},
    }),
  })
}

beforeEach(() => {
  localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)
  localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
  document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
  stubMatchMedia(false)
})

afterEach(() => {
  localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)
  localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
  document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
})

describe('AnimatedAvatar gags', () => {
  it('does not schedule an animation loop while idle', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    const idle = render(<AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" />)
    expect(idle.container.querySelector('[data-animated-avatar-host]')).not.toHaveAttribute(
      'data-avatar-loop',
    )
    expect(idle.container.querySelector('svg')).not.toHaveAttribute('data-gag')
    expect(raf).not.toHaveBeenCalled()
    idle.unmount()
    raf.mockClear()
    const waiting = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" awaitingUser />,
    )
    expect(waiting.container.querySelector('[data-animated-avatar-host]')).toHaveAttribute(
      'data-avatar-loop',
      'true',
    )
    waiting.unmount()
    const working = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="working" workingRunMs={20} />,
    )
    expect(working.container.querySelector('[data-animated-avatar-host]')).toHaveAttribute(
      'data-avatar-loop',
      'true',
    )
    raf.mockRestore()
  })

  it('drops a working gaze when the face goes idle, then looks again on the next move', () => {
    const view = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="working" />,
    )
    const host = view.container.querySelector('[data-animated-avatar-host]') as HTMLElement
    box(host)
    const svg = () => view.container.querySelector('svg[data-animated-avatar="sphere"]')
    act(() => {
      fireEvent.pointerMove(host, { clientX: 56, clientY: 28 })
    })
    expect(Number(svg()?.getAttribute('data-pose-yaw'))).toBeGreaterThan(8)
    view.rerender(<AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" />)
    expect(Math.abs(Number(svg()?.getAttribute('data-pose-yaw')))).toBeLessThan(1)
    expect(Math.abs(Number(svg()?.getAttribute('data-pose-pitch')))).toBeLessThan(1)
    act(() => {
      fireEvent.pointerMove(host, { clientX: 56, clientY: 28 })
    })
    expect(Number(svg()?.getAttribute('data-pose-yaw'))).toBeGreaterThan(8)
  })

  it('lets a thinking effect outrank a waiting phone', () => {
    const { container } = render(
      <AnimatedAvatar
        agentId="codey"
        color="#6366f1"
        size="lg"
        state="thinking"
        awaitingUser
        gagPick={0}
      />,
    )
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).toHaveAttribute('data-gag', 'foot-tap')
    expect(svg).toHaveAttribute('data-gag-feet', 'true')
    expect(svg?.querySelector('[data-gag-prop="phone"]')).toBeNull()
    expect(svg?.querySelector('[data-gag-prop="watch"]')).toBeNull()
  })

  it('squints while working and still turns toward the pointer', () => {
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="working" workingRunMs={20} />,
    )
    const host = container.querySelector('[data-animated-avatar-host]') as HTMLElement
    box(host)
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).toHaveAttribute('data-gag', 'squint')
    expect(svg).toHaveAttribute('data-meltdown', 'squint')
    act(() => {
      fireEvent.pointerMove(host, { clientX: 56, clientY: 28 })
    })
    expect(Number(svg?.getAttribute('data-pose-yaw'))).toBeGreaterThan(8)
    expect(svg).toHaveAttribute('data-gag', 'squint')
  })

  it('climbs the meltdown and drops back to a squint while the pointer is over it', () => {
    const { container } = render(
      <AnimatedAvatar
        agentId="codey"
        color="#6366f1"
        size="lg"
        state="working"
        workingRunMs={MELTDOWN_SPIRAL_MS}
      />,
    )
    const svg = container.querySelector('svg')
    expect(svg).toHaveAttribute('data-meltdown', 'spiral')
    expect(container.querySelector('[data-meltdown-spiral]')).toBeTruthy()
    const host = container.querySelector('[data-animated-avatar-host]') as HTMLElement
    box(host)
    act(() => {
      fireEvent.pointerMove(host, { clientX: 56, clientY: 28 })
    })
    expect(svg).toHaveAttribute('data-meltdown', 'squint')
    expect(container.querySelector('[data-meltdown-spiral]')).toBeNull()
  })

  it('accepts a shorter meltdown clock', () => {
    const { container } = render(
      <AnimatedAvatar
        agentId="codey"
        color="#6366f1"
        size="lg"
        state="working"
        workingRunMs={1_500}
        gagThresholds={{ crossEyedMs: 1_000, spinMs: 4_000, spiralMs: 8_000 }}
      />,
    )
    expect(container.querySelector('svg')).toHaveAttribute('data-meltdown', 'cross')
  })

  it('calm stops at the squint and still taps for a pending answer', () => {
    saveAnimatedAvatarsPreference('calm')
    const spiral = render(
      <AnimatedAvatar
        agentId="codey"
        color="#6366f1"
        size="lg"
        state="working"
        workingRunMs={MELTDOWN_SPIRAL_MS}
      />,
    )
    expect(spiral.container.querySelector('svg')).toHaveAttribute('data-gag', 'squint')
    spiral.unmount()
    const tap = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" awaitingUser />,
    )
    expect(tap.container.querySelector('svg')).toHaveAttribute('data-gag', 'foot-tap')
    expect(tap.container.querySelectorAll('[data-gag-prop="foot"]')).toHaveLength(2)
  })

  it('off and reduced motion paint none of the escalation', () => {
    saveAnimatedAvatarsPreference('off')
    const off = render(
      <AnimatedAvatar
        agentId="codey"
        color="#6366f1"
        size="lg"
        state="working"
        workingRunMs={MELTDOWN_SPIRAL_MS}
        awaitingUser
      />,
    )
    expect(off.container.querySelector('svg')).not.toHaveAttribute('data-gag')
    off.unmount()

    saveAnimatedAvatarsPreference('on')
    stubMatchMedia(true)
    saveAvatarMotionPreference('always')
    const reduced = render(
      <AnimatedAvatar
        agentId="codey"
        color="#6366f1"
        size="lg"
        state="working"
        workingRunMs={MELTDOWN_SPIRAL_MS}
      />,
    )
    act(() => {
      saveAvatarMotionPreference('system')
    })
    expect(reduced.container.querySelector('svg')).toHaveAttribute('data-avatar-static', 'true')
    expect(reduced.container.querySelector('svg')).not.toHaveAttribute('data-gag')
  })

  it('spins the eyes and orbits stars after three quick clicks', () => {
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" />,
    )
    const host = container.querySelector('[data-animated-avatar-host]') as HTMLElement
    fireEvent.click(host)
    fireEvent.click(host)
    fireEvent.click(host)
    expect(host.querySelector('[data-poke="nod"]')).toBeTruthy()
    expect(host.querySelector('svg')).toHaveAttribute('data-gag', 'dizzy')
    expect(host.querySelectorAll('[data-gag-prop="star"]').length).toBe(3)
  })

  it('draws a phone in front of bee stripes, and behind the sphere after a half turn', () => {
    const front = render(
      <AnimatedAvatar
        agentId="codey"
        color="#f4c400"
        size="lg"
        frozen
        frozenGag="phone"
        frozenGagPhase={0.5}
        stripes
      />,
    )
    const svg = front.container.querySelector('svg')!
    const stripes = svg.querySelector('[data-avatar-stripes]')!
    const phone = svg.querySelector('[data-gag-prop="phone"]')!
    const outline = svg.querySelector('[data-avatar-outline]')!
    expect(stripes.compareDocumentPosition(phone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(outline.compareDocumentPosition(phone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(svg.querySelector('[data-screen-glow]')).toBeTruthy()
    front.unmount()

    const back = render(
      <AnimatedAvatar
        agentId="codey"
        color="#f4c400"
        size="lg"
        frozen
        frozenPose={{ pitch: 0, yaw: 180, roll: 0, offsetX: 0, offsetY: 0, squashX: 1, squashY: 1, zoom: 1, lids: 0, expression: 'neutral' }}
        frozenGag="phone"
        frozenGagPhase={0.5}
        stripes
      />,
    )
    const backSvg = back.container.querySelector('svg')!
    const backPhone = backSvg.querySelector('[data-gag-prop="phone"]')!
    const backOutline = backSvg.querySelector('[data-avatar-outline]')!
    expect(backPhone.compareDocumentPosition(backOutline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
