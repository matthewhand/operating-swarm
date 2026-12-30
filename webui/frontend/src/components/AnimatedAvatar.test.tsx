/**
 * AnimatedAvatar: sphere SVG, state→clip mapping, reduced-motion static frame,
 * hover gaze, and the click poke cycle. Frozen poses keep these independent
 * of requestAnimationFrame so a pass is a geometry/DOM assertion, not a
 * scheduler race.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, fireEvent, render } from '@testing-library/react'
import AnimatedAvatar from './AnimatedAvatar'
import { ANIMATED_AVATARS_STORAGE_KEY } from '../lib/animatedAvatar/preference'
import { setAvatarEffectDebug } from '../lib/animatedAvatar/debug'
import { seedFromAgent } from '../lib/animatedAvatar/states'
import { sampleSwishTimeline, swishClockAtYaw } from '../lib/animatedAvatar/swish'
import {
  AVATAR_MOTION_ATTRIBUTE,
  AVATAR_MOTION_STORAGE_KEY,
  saveAvatarMotionPreference,
} from '../lib/motionPreference'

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

beforeEach(() => {
  localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)
  localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
  document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
  stubMatchMedia(false)
})

afterEach(() => {
  setAvatarEffectDebug(null)
  localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)
  localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
  document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
})

describe('AnimatedAvatar sphere', () => {
  it('renders an inline SVG sphere with a per-shape seam and no canvas/WebGL', () => {
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#ef4444" size="lg" state="idle" />,
    )
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).toBeTruthy()
    expect(svg).toHaveAttribute('data-agent-id', 'codey')
    expect(svg?.querySelector('canvas')).toBeNull()
    expect(svg?.querySelector('[data-avatar-shape-seam="sphere"]')).toBeTruthy()
    expect(svg?.querySelector('[data-avatar-outline]')).toBeTruthy()
    expect(svg?.querySelector('[data-avatar-eye-seat]')).toBeTruthy()
    expect(svg?.querySelector('[data-avatar-theme-surface]')).toBeTruthy()
    expect(svg?.querySelectorAll('[data-theme-surface-patch]')).toHaveLength(0)
    expect(container.querySelector('.os-agent-avatar--lg')).toBeTruthy()
  })

  it('pins the motion state from the effect debug hook', () => {
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" />,
    )
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).toHaveAttribute('data-avatar-motion-state', 'idle')
    act(() => {
      setAvatarEffectDebug({ state: 'thinking', swishAt: 'mid' })
    })
    expect(svg).toHaveAttribute('data-avatar-motion-state', 'thinking')
    expect(svg).toHaveAttribute('data-avatar-effect', 'orbit')
    expect(Math.abs(Number(svg?.getAttribute('data-swish-yaw')))).toBeGreaterThan(80)
  })

  it('paints bee latitude stripes on the sphere and leaves other themes bare', () => {
    const bee = render(
      <AnimatedAvatar agentId="codey" color="#22c55e" size="lg" state="idle" theme="bee" />,
    )
    const beeSvg = bee.container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(beeSvg?.querySelector('[data-avatar-theme-surface="bee"]')).toBeTruthy()
    expect(beeSvg?.querySelectorAll('[data-theme-surface-patch]').length).toBeGreaterThan(0)
    expect(beeSvg?.querySelector('[data-theme-surface-kind="latitude-band"]')).toBeTruthy()
    expect(beeSvg?.querySelector('[data-avatar-outline]')).toHaveAttribute('fill')
    expect(beeSvg?.querySelector('[data-avatar-outline]')?.getAttribute('fill')).not.toBe('#22c55e')
    bee.unmount()

    const blobs = render(
      <AnimatedAvatar agentId="codey" color="#22c55e" size="lg" state="idle" theme="blobs" />,
    )
    expect(blobs.container.querySelectorAll('[data-theme-surface-patch]')).toHaveLength(0)
    expect(blobs.container.querySelector('[data-avatar-outline]')).toHaveAttribute('fill', '#22c55e')
    blobs.unmount()
  })

  it('paints the sphere in the agent colour', () => {
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#22c55e" size="md" state="idle" />,
    )
    const outline = container.querySelector('[data-avatar-outline]')
    expect(outline).toHaveAttribute('fill', '#22c55e')
  })

  it('marks compact sizes and keeps the existing box class', () => {
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="sm" state="idle" />,
    )
    const host = container.querySelector('[data-animated-avatar="sphere"]')
    expect(host).toHaveAttribute('data-compact', 'true')
    expect(container.querySelector('.os-agent-avatar--sm')).toBeTruthy()
  })

  it('thinking draws the orbit halo; failed droops and bangs', () => {
    const thinking = render(
      <AnimatedAvatar agentId="codey" color="#f59e0b" size="lg" state="thinking" frozen />,
    )
    const svg = thinking.container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).toHaveAttribute('data-avatar-effect', 'orbit')
    expect(thinking.container.querySelectorAll('[data-orbit-dot]').length).toBe(5)
    expect(thinking.container.querySelector('[data-orbit-layer="back"]')).toBeTruthy()
    expect(thinking.container.querySelector('[data-orbit-layer="front"]')).toBeTruthy()
    expect(thinking.container.querySelector('[data-avatar-morph="dots"]')).toBeNull()
    thinking.unmount()

    const failed = render(
      <AnimatedAvatar agentId="codey" color="#ef4444" size="lg" state="failed" frozen />,
    )
    const pitch = Number(failed.container.querySelector('[data-pose-pitch]')?.getAttribute('data-pose-pitch'))
    expect(pitch).toBeLessThan(-20)
    expect(failed.container.querySelector('[data-bang-mark]')).toBeTruthy()
    expect(failed.container.querySelector('[data-bang-bar]')).toBeTruthy()
    expect(failed.container.querySelector('[data-bang-dot]')).toBeTruthy()
    expect(failed.container.querySelector('[data-bang-mark]')?.textContent?.trim()).toBe('')
    const bar = failed.container.querySelector('[data-bang-bar]')
    const outline = failed.container.querySelector('[data-avatar-outline]')
    expect(bar?.tagName.toLowerCase()).toBe('path')
    expect(bar?.getAttribute('d')).toMatch(/^M /)
    expect(failed.container.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 40 40')
    expect(bar).toHaveAttribute('fill', '#f8fafc')
    expect(bar).not.toHaveAttribute('stroke')
    expect(outline?.getAttribute('fill')?.toLowerCase()).not.toBe('#ef4444')
    failed.unmount()

    const beeFailed = render(
      <AnimatedAvatar agentId="stewie" color="#6366f1" size="lg" state="failed" theme="bee" frozen />,
    )
    const beeBar = beeFailed.container.querySelector('[data-bang-bar]')
    expect(beeBar).toHaveAttribute('fill', '#111111')
    beeFailed.unmount()
  })

  it('maps streaming, working and pulses onto the overlay layer', () => {
    const stream = render(
      <AnimatedAvatar agentId="codey" color="#3b82f6" size="lg" state="streaming" frozen />,
    )
    expect(stream.container.querySelector('[data-progress-ring]')).toBeTruthy()
    expect(stream.container.querySelector('[data-progress-arc]')).toBeTruthy()
    stream.unmount()

    const work = render(
      <AnimatedAvatar agentId="codey" color="#3b82f6" size="lg" state="working" frozen />,
    )
    expect(work.container.querySelectorAll('[data-radar-ring]')).toHaveLength(3)
    work.unmount()

    const send = render(
      <AnimatedAvatar agentId="codey" color="#3b82f6" size="lg" state="idle" pulse="send" clockMs={220} />,
    )
    const sendPacket = send.container.querySelector('[data-packet="send"]')
    expect(sendPacket).toBeTruthy()
    expect(Number(sendPacket?.getAttribute('cx'))).toBeGreaterThan(22)
    send.unmount()

    const atBody = render(
      <AnimatedAvatar agentId="codey" color="#3b82f6" size="lg" state="idle" pulse="send" clockMs={0} />,
    )
    const startPacket = atBody.container.querySelector('[data-packet="send"]')
    expect(startPacket).toBeTruthy()
    expect(Number(startPacket?.getAttribute('cx'))).toBeLessThan(22)
    atBody.unmount()

    const expired = render(
      <AnimatedAvatar agentId="codey" color="#3b82f6" size="lg" state="idle" pulse="send" clockMs={900} />,
    )
    expect(expired.container.querySelector('[data-packet="send"]')).toBeNull()
    expired.unmount()

    const receive = render(
      <AnimatedAvatar
        agentId="codey"
        color="#3b82f6"
        size="lg"
        state="idle"
        pulse="receive"
        clockMs={400}
      />,
    )
    expect(receive.container.querySelector('[data-packet="receive"]')).toBeTruthy()
  })

  it('keeps bee bands on the sphere through a mid-swish yaw', () => {
    const { container } = render(
      <AnimatedAvatar
        agentId="stewie"
        color="#f59e0b"
        size="lg"
        state="thinking"
        theme="bee"
        frozen
        clockMs={200}
      />,
    )
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).toHaveAttribute('data-avatar-theme', 'bee')
    expect(svg).toHaveAttribute('data-avatar-effect-phase', 'swish-to-effect')
    const yaw = Number(svg?.getAttribute('data-pose-yaw'))
    const swish = sampleSwishTimeline(200, {
      seed: seedFromAgent('stewie'),
      presentation: 'full',
    })
    expect(Math.abs(yaw)).toBeGreaterThan(40)
    expect(Math.abs(yaw - swish.yaw)).toBeLessThan(15)
    expect(container.querySelectorAll('[data-theme-surface-patch]').length).toBeGreaterThan(0)
    expect(container.querySelector('[data-theme-surface-kind="latitude-band"]')).toBeTruthy()
  })

  it('keeps a slid, foreshortened eye on a pinned 90° swish', () => {
    const seed = seedFromAgent('codey')
    const clock = swishClockAtYaw(seed, 90)
    const { container } = render(
      <AnimatedAvatar
        agentId="codey"
        color="#3b82f6"
        size="lg"
        state="thinking"
        frozen
        clockMs={clock}
      />,
    )
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(Math.abs(Number(svg?.getAttribute('data-swish-yaw')))).toBeGreaterThan(80)
    expect(Math.abs(Number(svg?.getAttribute('data-swish-yaw')))).toBeLessThan(100)
    const left = svg?.getAttribute('data-eye-left-cx') || ''
    const right = svg?.getAttribute('data-eye-right-cx') || ''
    const visible = [left, right].filter((value) => value !== '')
    expect(visible).toHaveLength(1)
    expect(Math.abs(Number(visible[0]) - 20)).toBeGreaterThan(8)
  })

  it('calm skips the swish; reduced motion keeps a static state badge', () => {
    localStorage.setItem(ANIMATED_AVATARS_STORAGE_KEY, 'calm')
    const calm = render(
      <AnimatedAvatar agentId="codey" color="#f59e0b" size="lg" state="thinking" />,
    )
    expect(
      Math.abs(Number(calm.container.querySelector('[data-pose-yaw]')?.getAttribute('data-pose-yaw'))),
    ).toBeLessThan(20)
    expect(calm.container.querySelectorAll('[data-orbit-dot]').length).toBe(5)
    calm.unmount()
    localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)

    stubMatchMedia(true)
    saveAvatarMotionPreference('system')
    const badge = render(
      <AnimatedAvatar agentId="codey" color="#f59e0b" size="lg" state="thinking" />,
    )
    const svg = badge.container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).toHaveAttribute('data-avatar-static', 'true')
    expect(svg).toHaveAttribute('data-state-badge', 'orbit')
    expect(badge.container.querySelectorAll('[data-orbit-dot]').length).toBe(5)
  })

  it('freezes a mounted face when reduced motion is handed back to the system', () => {
    stubMatchMedia(true)
    saveAvatarMotionPreference('always')
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" />,
    )
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).not.toHaveAttribute('data-avatar-static')
    act(() => {
      saveAvatarMotionPreference('system')
    })
    expect(svg).toHaveAttribute('data-avatar-static', 'true')
  })

  it('reduced motion draws one static frame and ignores hover and click', () => {
    stubMatchMedia(true)
    saveAvatarMotionPreference('system')
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" />,
    )
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(svg).toHaveAttribute('data-avatar-static', 'true')
    const before = svg?.getAttribute('data-pose-yaw')
    fireEvent.pointerMove(svg!, { clientX: 400, clientY: 0 })
    expect(svg?.getAttribute('data-pose-yaw')).toBe(before)
    fireEvent.click(svg!)
    expect(svg?.getAttribute('data-poke')).toBeNull()
  })
})

describe('AnimatedAvatar hover and poke', () => {
  it('turns the head toward a pointer on the tile and recentres on leave', () => {
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="xl" state="idle" />,
    )
    const host = container.querySelector('[data-animated-avatar-host]') as HTMLElement
    Object.defineProperty(host, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 56, height: 56, right: 56, bottom: 56, x: 0, y: 0, toJSON: () => {} }),
    })
    act(() => {
      fireEvent.pointerMove(host, { clientX: 56, clientY: 28 })
    })
    const svg = container.querySelector('svg[data-animated-avatar="sphere"]')
    expect(Number(svg?.getAttribute('data-pose-yaw'))).toBeGreaterThan(8)
    act(() => {
      fireEvent.pointerLeave(host)
    })
    expect(Math.abs(Number(svg?.getAttribute('data-pose-yaw')))).toBeLessThan(4)
  })

  it('cycles poke reactions spin → bounce → nod', () => {
    const { container } = render(
      <AnimatedAvatar agentId="codey" color="#6366f1" size="lg" state="idle" />,
    )
    const host = container.querySelector('[data-animated-avatar-host]') as HTMLElement
    expect(host).toHaveAttribute('role', 'button')
    expect(host).toHaveAttribute('data-avatar-poke', 'on')
    fireEvent.click(host)
    expect(host.querySelector('[data-poke="spin"]')).toBeTruthy()
    fireEvent.click(host)
    expect(host.querySelector('[data-poke="bounce"]')).toBeTruthy()
    fireEvent.click(host)
    expect(host.querySelector('[data-poke="nod"]')).toBeTruthy()
    fireEvent.click(host)
    expect(host.querySelector('[data-poke="spin"]')).toBeTruthy()
  })

  it('does not poke when nested inside an existing button', () => {
    const { container } = render(
      <button type="button" aria-label="Open Codey configuration">
        <AnimatedAvatar agentId="codey" color="#6366f1" size="sm" state="idle" />
      </button>,
    )
    const host = container.querySelector('[data-animated-avatar-host]') as HTMLElement
    expect(host).not.toHaveAttribute('role', 'button')
    expect(host).toHaveAttribute('data-avatar-poke', 'off')
    fireEvent.click(host)
    expect(host.getAttribute('data-poke')).toBeNull()
    expect(host.querySelector('[data-poke]')).toBeNull()
  })
})
