import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentAvatar from './AgentAvatar'
import RoverAvatar from './RoverAvatar'
import { saveAnimatedAvatarsPreference } from '../lib/animatedAvatar/preference'
import { useAgentStore } from '../lib/agent-store'
import { defaultAvatarTheme, loadAvatarTheme, loadAvatarThemeChoice, loadEnabledAvatarThemes, saveAvatarTheme, saveAvatarThemeChoice } from '../lib/avatarTheme'

let observerCallback: IntersectionObserverCallback
const disconnect = vi.fn()
beforeEach(() => {
  localStorage.clear()
  saveAnimatedAvatarsPreference('on')
  useAgentStore.setState({ avatarThemeByAgent: {} })
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { observerCallback = callback }
    observe = vi.fn()
    disconnect = disconnect
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  disconnect.mockClear()
  localStorage.clear()
})

describe('Rover avatar', () => {
  it('is selectable and persists as the owner default without changing factory or explicit themes', () => {
    expect(defaultAvatarTheme()).toBe('blobs')
    saveAvatarTheme('rover')
    expect(loadAvatarTheme()).toBe('rover')
    expect(loadEnabledAvatarThemes()).toContain('rover')
    saveAvatarThemeChoice('rover')
    expect(loadAvatarThemeChoice()).toBe('rover')
    const view = render(<AgentAvatar alt="Rover" theme="rover" />)
    expect(view.container.querySelector('[data-rover-state]')).toHaveAttribute('data-rover-state', 'idle')
    view.rerender(<AgentAvatar theme="blobs" />)
    expect(view.container.querySelector('svg[data-avatar-theme="blobs"]')).toBeTruthy()
    expect(view.container.querySelector('[data-rover-state]')).toBeNull()
  })
  it('does not equate an open/active surface with work and shows real status changes', () => {
    const view = render(<AgentAvatar theme="rover" active alt="Rover" />)
    expect(view.getByRole('img')).toHaveAccessibleName('Rover: Idle')
    expect(view.container.querySelector('.os-avatar--active')).toBeNull()
    expect(view.container.querySelector('[data-avatar-active]')).toBeNull()
    view.rerender(<AgentAvatar theme="rover" active status="working" alt="Rover" />)
    expect(view.getByRole('img')).toHaveAccessibleName('Rover: Working')
    expect(view.container.querySelector('[data-rover-playing]')).toHaveAttribute('data-rover-playing', 'true')
    view.rerender(<AgentAvatar theme="rover" status="idle" alt="Rover" />)
    expect(view.container.querySelector('[data-rover-playing]')).toHaveAttribute('data-rover-playing', 'false')
  })
  it('keeps uploads ahead of Rover and recovers to Rover when an upload fails', () => {
    const view = render(<AgentAvatar theme="rover" src="/missing.png" alt="Rover" />)
    expect(view.container.querySelector('[data-agent-avatar="custom"]')).toBeTruthy()
    fireEvent.error(view.container.querySelector('img')!)
    expect(view.container.querySelector('[data-rover-state]')).toBeTruthy()
  })
  it('pauses when outside the viewport, hidden, or calm and cleans up on unmount', () => {
    const view = render(<RoverAvatar state="working" size={40} alt="Rover" />)
    const host = view.getByRole('img')
    act(() => observerCallback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(host).toHaveAttribute('data-rover-playing', 'false')
    act(() => observerCallback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(host).toHaveAttribute('data-rover-playing', 'true')
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    fireEvent(document, new Event('visibilitychange'))
    expect(host).toHaveAttribute('data-rover-playing', 'false')
    act(() => saveAnimatedAvatarsPreference('calm'))
    expect(view.container.querySelector('[data-rover-animated]')).toHaveAttribute('data-rover-animated', 'false')
    view.unmount()
    expect(disconnect).toHaveBeenCalled()
  })
  it('keeps state readable with motion off and recovers a missing atlas', () => {
    saveAnimatedAvatarsPreference('off')
    const view = render(<RoverAvatar state="failed" size={40} alt="Rover" />)
    expect(view.getByRole('img')).toHaveAccessibleName('Rover: Failed')
    expect(view.container.querySelector('[data-rover-animated]')).toHaveAttribute('data-rover-animated', 'false')
    fireEvent.error(view.container.querySelector('img')!)
    expect(view.container.querySelector('[data-rover-fallback]')).toBeTruthy()
    expect(view.getByRole('img')).toHaveAccessibleName('Rover: Failed')
  })
})
