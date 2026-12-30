/**
 * Avatar motion: bundled/custom image faces must animate while idle and while
 * working. jsdom cannot run keyframes, so the contract is the motion class on
 * the face plus the seeded CSS keyframes/gates.
 *
 * Seat faces are blob/theme; provider and platform brand art has no seat
 * motion contract because it has no seat to wear it. That gate is pinned in
 * `AgentAvatar.providerGlyphGate.test.tsx`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { saveAnimatedAvatarsPreference } from '../lib/animatedAvatar/preference'
import { render } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'
import AgentAvatar from './AgentAvatar'
import { AVATAR_MOTION_ATTRIBUTE } from '../lib/motionPreference'

const CSS = fs.readFileSync(path.resolve(__dirname, '../index.css'), 'utf8')

describe('avatar motion across image and theme faces', () => {
  beforeEach(() => {
    saveAnimatedAvatarsPreference('off')
  })

  afterEach(() => {
    localStorage.clear()
    document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
  })

  it('bundled image face floats while idle, pulses while working', () => {
    const idle = render(<AgentAvatar src="/avatars/codey_avatar.png" alt="Codey" />)
    const idleFace = idle.container.querySelector('.os-agent-avatar')
    expect(idleFace).toHaveClass('os-agent-avatar--idle')
    expect(idle.container.querySelector('[data-agent-avatar="custom"]')).toHaveAttribute(
      'data-avatar-motion',
      'idle',
    )
    idle.unmount()

    const active = render(
      <AgentAvatar src="/avatars/codey_avatar.png" alt="Codey" active status="working" />,
    )
    expect(active.container.querySelector('.os-agent-avatar')).toHaveClass(
      'os-agent-avatar--active',
    )
    expect(active.container.querySelector('[data-testid="still-working-eyes"]')).toBeTruthy()
    active.unmount()
  })

  it('ships the idle keyframe for the image face', () => {
    expect(CSS).toMatch(/@keyframes os-agent-avatar-float/)
    expect(CSS).toMatch(/\.os-agent-avatar--idle\s*\{[\s\S]*?animation:\s*os-agent-avatar-float/)
  })

  it('gates reduced-motion suppression behind the opt-in attribute (registry contract)', () => {
    // Every avatar reduced-motion selector must be escapable by the opt-in;
    // otherwise the setting would be cosmetic.
    expect(CSS).toMatch(
      /html:not\(\[data-avatar-motion='always'\]\) \.os-agent-avatar--idle/,
    )
    expect(CSS).toMatch(
      /html:not\(\[data-avatar-motion='always'\]\) \.os-bland-avatar\[data-eye-state="active"\] \.os-bland-eyes/,
    )
    expect(CSS).toMatch(
      /html:not\(\[data-avatar-motion='always'\]\) \.os-robot-avatar\[data-eye-state="active"\] \.os-robot-pupils/,
    )
    expect(CSS).toMatch(
      /html:not\(\[data-avatar-motion='always'\]\) \.os-bee-avatar\[data-eye-state="active"\] \.os-bee-pupils/,
    )
    // The base animations the opt-in restores must still exist.
    expect(CSS).toMatch(/@keyframes os-avatar-pulse/)
  })
})
