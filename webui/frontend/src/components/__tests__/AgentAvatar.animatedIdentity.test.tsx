/**
 * The animated sphere remains available for legacy themes, while Organic
 * Blobs keep their own animated SVG body under normal On/Calm settings.
 * Bee still uses the sphere's latitude stripes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import AgentAvatar from '../AgentAvatar'
import { AgentAvatar as AgentsPageAvatar } from '../AgentSidebar/AgentAvatar'
import { ANIMATED_AVATARS_STORAGE_KEY } from '../../lib/animatedAvatar/preference'
import { AVATAR_THEME_STORAGE_KEY, saveAvatarTheme } from '../../lib/avatarTheme'
import type { Agent } from '../../types/agent'

function seat(overrides: Partial<Agent> = {}): Agent {
  return {
    agent_id: 'codey',
    name: 'Codey',
    specialty: 'code',
    color: '#22c55e',
    ...overrides,
  } as Agent
}

beforeEach(() => {
  localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)
  localStorage.removeItem(AVATAR_THEME_STORAGE_KEY)
})

afterEach(() => {
  localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)
  localStorage.removeItem(AVATAR_THEME_STORAGE_KEY)
})

describe('animated avatar identity and Organic precedence', () => {
  it.each(['bland', 'bee', 'chassis', 'robot3d', 'animated'] as const)(
    'replaces the %s face with the sphere when the engine is on',
    (theme) => {
      saveAvatarTheme(theme === 'chassis' || theme === 'robot3d' ? 'blobs' : theme)
      const { container } = render(<AgentAvatar agentId="codey" theme={theme} size="sm" />)
      expect(container.querySelector('[data-animated-avatar]')).toBeTruthy()
      expect(container.querySelector('[data-avatar-theme-surface]')).toBeTruthy()
      expect(container.querySelector('[data-avatar-stripes]')).toBeNull()
      const patches = container.querySelectorAll('[data-theme-surface-patch]')
      if (theme === 'bee') {
        expect(patches.length).toBeGreaterThan(0)
        expect(container.querySelector('[data-avatar-theme-surface="bee"]')).toBeTruthy()
      } else {
        expect(patches).toHaveLength(0)
      }
    },
  )

  it.each(['on', 'calm'] as const)(
    'keeps the approved Organic body under default sphere mode %s, with waiting state',
    (mode) => {
      localStorage.setItem(ANIMATED_AVATARS_STORAGE_KEY, mode)
      saveAvatarTheme('blobs')
      const { container, rerender } = render(
        <AgentAvatar agentId="codey" theme="blobs" status="idle" size="sm" />,
      )
      expect(container.querySelector('[data-animated-avatar]')).toBeNull()
      expect(container.querySelector('svg.os-blob-avatar .os-blob-sculpt')).toBeTruthy()
      expect(container.querySelector('[data-testid="avatar-waiting-dots"]')).toBeNull()
      rerender(<AgentAvatar agentId="codey" theme="blobs" status="waiting" size="sm" />)
      expect(container.querySelector('svg.os-blob-avatar')).toHaveAttribute('data-eye-state', 'active')
      expect(container.querySelector('[data-testid="avatar-waiting-dots"]')).toBeTruthy()
      rerender(<AgentAvatar agentId="codey" theme="blobs" status="idle" size="sm" />)
      expect(container.querySelector('.os-blob-eyes')).toBeTruthy()
    },
  )

  it('keeps a custom upload as an image', () => {
    const { container } = render(
      <AgentAvatar agentId="codey" src="/avatars/codey_avatar.png" alt="Codey" size="sm" />,
    )
    expect(container.querySelector('[data-animated-avatar]')).toBeNull()
    expect(container.querySelector('img')).toHaveAttribute('src', '/avatars/codey_avatar.png')
  })

  it('keeps the same Organic identity in the Agents page as in the rail', () => {
    const { container } = render(
      <AgentsPageAvatar agent={seat()} theme="blobs" size={40} animated />,
    )
    expect(container.querySelector('[data-animated-avatar]')).toBeNull()
    expect(container.querySelector('svg.os-blob-avatar .os-blob-sculpt')).toBeTruthy()
  })

  it('lets the Agents-page resolver hand robot-pack seats to the shared sphere', () => {
    const { container } = render(
      <AgentsPageAvatar agent={seat()} theme="chassis" size={40} animated />,
    )
    expect(container.querySelector('[data-animated-avatar]')).toBeTruthy()
    expect(container.querySelector('[data-pack-variant="chassis"]')).toBeNull()
  })
})
