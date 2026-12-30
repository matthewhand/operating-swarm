/**
 * Settings → Aesthetics exposes 'Animated avatars' as on / calm / off.
 * The existing reduced-motion override toggle stays; this control is the
 * sphere-engine mode.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ToastProvider } from '../DaisyUI'
import { AestheticsPane } from '../settings/panes/AestheticsPane'
import {
  ANIMATED_AVATARS_STORAGE_KEY,
} from '../../lib/animatedAvatar/preference'
import AgentAvatar from '../AgentAvatar'
import { AVATAR_THEME_STORAGE_KEY, saveAvatarTheme } from '../../lib/avatarTheme'

function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AestheticsPane />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: 'user_preferences', empty: false }),
    } as Response),
  )
}

describe('Aesthetics animated avatars control', () => {
  afterEach(() => {
    localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)
    localStorage.removeItem(AVATAR_THEME_STORAGE_KEY)
    vi.unstubAllGlobals()
  })

  it('defaults to on and persists calm and off', () => {
    stubFetch()
    renderPane()
    const control = screen.getByTestId('animated-avatars-mode') as HTMLSelectElement
    expect(control).toHaveAccessibleName(/animated avatars/i)
    expect(control.value).toBe('on')
    expect(screen.getByText(/Calm skips the swish/)).toBeTruthy()
    expect(screen.getByText(/Small faces skip the long spins/)).toBeTruthy()
    expect(screen.queryByText(/small faces skip the long spins and the swish/i)).toBeNull()
    expect(screen.getByText(/when Animate avatars is off/i)).toBeTruthy()
    expect(screen.queryByText(/always draws one still frame/i)).toBeNull()
    fireEvent.change(control, { target: { value: 'calm' } })
    expect(localStorage.getItem(ANIMATED_AVATARS_STORAGE_KEY)).toBe('calm')
    fireEvent.change(control, { target: { value: 'off' } })
    expect(localStorage.getItem(ANIMATED_AVATARS_STORAGE_KEY)).toBe('off')
    expect((screen.getByTestId('animated-avatars-mode') as HTMLSelectElement).value).toBe('off')
  })

  it('shows Organic with the default animation setting, while keeping sphere for Animated theme', () => {
    saveAvatarTheme('blobs')
    // Do not set Animated avatars: its actual default is On.
    const organic = render(<AgentAvatar agentId="codey" size="sm" />)
    expect(organic.container.querySelector('svg.os-blob-avatar .os-blob-sculpt')).toBeTruthy()
    expect(organic.container.querySelector('[data-animated-avatar]')).toBeNull()
    organic.unmount()

    saveAvatarTheme('animated')
    const sphere = render(<AgentAvatar agentId="codey" size="sm" theme="animated" />)
    expect(sphere.container.querySelector('[data-animated-avatar]')).toBeTruthy()
    sphere.unmount()

    saveAvatarTheme('blobs')
    localStorage.setItem(ANIMATED_AVATARS_STORAGE_KEY, 'off')
    const off = render(<AgentAvatar agentId="codey" size="sm" />)
    expect(off.container.querySelector('[data-animated-avatar]')).toBeNull()
    expect(off.container.querySelector('svg[data-avatar-theme="blobs"]')).toBeTruthy()
  })

  it('keeps a custom uploaded face even when animated avatars are on', () => {
    localStorage.setItem(ANIMATED_AVATARS_STORAGE_KEY, 'on')
    const { container } = render(
      <AgentAvatar agentId="codey" src="/avatars/codey_avatar.png" alt="Codey" size="sm" />,
    )
    expect(container.querySelector('[data-agent-avatar]')).toHaveAttribute(
      'data-agent-avatar',
      'custom',
    )
    expect(container.querySelector('[data-animated-avatar]')).toBeNull()
    expect(container.querySelector('img')).toHaveAttribute('src', '/avatars/codey_avatar.png')
  })
})
