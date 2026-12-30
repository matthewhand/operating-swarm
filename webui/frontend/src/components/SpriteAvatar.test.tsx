import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentAvatar from './AgentAvatar'
import SpriteAvatar from './SpriteAvatar'
import { SPRITE_AVATAR_THEME_IDS } from '../lib/spriteAvatar'
import { SPRITE_AVATAR_PACKS } from '../lib/spriteAvatarPacks'
import { saveAnimatedAvatarsPreference } from '../lib/animatedAvatar/preference'
import { saveAvatarTheme, saveAvatarThemeChoice, loadAvatarThemeChoice, loadEnabledAvatarThemes } from '../lib/avatarTheme'
import { rememberGeneratedAvatar, resetGeneratedAvatars } from '../lib/agentAvatars'
import { useAgentStore } from '../lib/agent-store'

let callback: IntersectionObserverCallback
const disconnect = vi.fn()
beforeEach(() => {
  localStorage.clear()
  saveAnimatedAvatarsPreference('on')
  useAgentStore.setState({ avatarThemeByAgent: {} })
  vi.stubGlobal('IntersectionObserver', class {
    constructor(fn: IntersectionObserverCallback) { callback = fn }
    observe = vi.fn()
    disconnect = disconnect
  })
})
afterEach(() => {
  cleanup()
  resetGeneratedAvatars()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  disconnect.mockClear()
  localStorage.clear()
})

describe('metadata-bound sprite families', () => {
  it('selects Vela without changing an explicit Rover identity or factory choices', () => {
    saveAvatarTheme('vela')
    saveAvatarThemeChoice('vela')
    expect(loadEnabledAvatarThemes()).toContain('vela')
    expect(loadAvatarThemeChoice()).toBe('vela')
    const view = render(<AgentAvatar theme="vela" active alt="Vela" />)
    expect(view.getByRole('img')).toHaveAccessibleName('Vela: Idle')
    expect(view.container.querySelector('[data-sprite-family]')).toHaveAttribute('data-sprite-family', 'vela')
    expect(view.container.querySelector('[data-sprite-playing]')).toHaveAttribute('data-sprite-playing', 'false')
    expect(view.container.querySelector('.os-avatar--active')).toBeNull()
    view.rerender(<AgentAvatar theme="rover" alt="Rover" />)
    expect(view.container.querySelector('[data-sprite-family]')).toHaveAttribute('data-sprite-family', 'rover')
  })
  it.each(SPRITE_AVATAR_THEME_IDS)('keeps %s state truthful and recovers from image failure without losing custom precedence', (id) => {
    const label = SPRITE_AVATAR_PACKS[id].label
    rememberGeneratedAvatar('each-sprite-agent', '/generated/still.png')
    const view = render(<AgentAvatar theme={id} agentId="each-sprite-agent" src="/custom.png" active alt={label} />)
    expect(view.container.querySelector('[data-agent-avatar="custom"]')).toBeTruthy()
    fireEvent.error(view.container.querySelector('img')!)
    expect(view.getByRole('img')).toHaveAccessibleName(label + ': Idle')
    expect(view.container.querySelector('[data-sprite-family]')).toHaveAttribute('data-sprite-family', id)
    expect(view.container.querySelector('[data-sprite-playing]')).toHaveAttribute('data-sprite-playing', 'false')
    view.rerender(<AgentAvatar theme={id} agentId="each-sprite-agent" status="working" alt={label} />)
    expect(view.container.querySelector('[data-sprite-state]')).toHaveAttribute('data-sprite-state', 'working')
    fireEvent.error(view.container.querySelector('img')!)
    expect(view.container.querySelector('[data-sprite-fallback]')).toBeTruthy()
    expect(view.getByRole('img')).toHaveAccessibleName(label + ': Working')
    expect(view.container.querySelector('[data-sprite-playing]')).toHaveAttribute('data-sprite-playing', 'false')
    const alternate = id === 'rover' ? 'vela' : 'rover'
    view.rerender(<AgentAvatar theme={alternate} alt="Other" />)
    expect(view.container.querySelector('[data-sprite-fallback]')).toBeNull()
    view.rerender(<AgentAvatar theme={id} alt={label} />)
    expect(view.container.querySelector('[data-sprite-fallback]')).toBeNull()
    expect(view.getByRole('img')).toHaveAccessibleName(label + ': Idle')
  })
  it('uses Vela posters rather than Rover selectors under motion off', () => {
    saveAnimatedAvatarsPreference('off')
    const view = render(<SpriteAvatar pack={SPRITE_AVATAR_PACKS.vela} state="done" size={52} alt="Vela" />)
    const host = view.getByRole('img')
    expect(host.style.getPropertyValue('--sprite-poster')).toBe('-192px')
    expect(host).toHaveAccessibleName('Vela: Completed')
    view.rerender(<SpriteAvatar pack={SPRITE_AVATAR_PACKS.vela} state="working" size={52} alt="Vela" />)
    expect(host.style.getPropertyValue('--sprite-poster')).toBe('-96px')
    expect(view.container.querySelector('[data-sprite-animated]')).toHaveAttribute('data-sprite-animated', 'false')
  })
  it('remounts one-shot playback after a state transition and family switch', () => {
    const view = render(<SpriteAvatar pack={SPRITE_AVATAR_PACKS.vela} state="done" size={40} />)
    const first = view.container.querySelector('.os-avatar-sprite')
    view.rerender(<SpriteAvatar pack={SPRITE_AVATAR_PACKS.vela} state="working" size={40} />)
    expect(view.container.querySelector('.os-avatar-sprite')).not.toBe(first)
    view.rerender(<SpriteAvatar pack={SPRITE_AVATAR_PACKS.vela} state="done" size={40} />)
    const repeated = view.container.querySelector('.os-avatar-sprite')
    expect(repeated).not.toBe(first)
    view.rerender(<SpriteAvatar pack={SPRITE_AVATAR_PACKS.rover} state="done" size={40} />)
    expect(view.container.querySelector('.os-avatar-sprite')).not.toBe(repeated)
  })
  it('retains upload precedence, ignores generated stills on Vela, and recovers from failure', () => {
    rememberGeneratedAvatar('sprite-agent', '/generated/still.png')
    const view = render(<AgentAvatar theme="vela" agentId="sprite-agent" src="/custom.png" alt="Vela" />)
    expect(view.container.querySelector('[data-agent-avatar="custom"]')).toBeTruthy()
    fireEvent.error(view.container.querySelector('img')!)
    expect(view.container.querySelector('[data-sprite-family]')).toHaveAttribute('data-sprite-family', 'vela')
    view.rerender(<AgentAvatar theme="vela" agentId="sprite-agent" alt="Vela" />)
    expect(view.container.querySelector('[data-sprite-family]')).toHaveAttribute('data-sprite-family', 'vela')
    fireEvent.error(view.container.querySelector('img')!)
    expect(view.container.querySelector('[data-sprite-fallback]')).toBeTruthy()
    view.rerender(<AgentAvatar theme="rover" agentId="sprite-agent" alt="Rover" />)
    expect(view.container.querySelector('[data-sprite-fallback]')).toBeNull()
  })
  it('pauses every family through the same observer and cleans up on unmount', () => {
    for (const pack of Object.values(SPRITE_AVATAR_PACKS)) {
      const view = render(<SpriteAvatar pack={pack} state="working" size={40} alt={pack.label} />)
      act(() => callback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver))
      expect(view.getByRole('img')).toHaveAttribute('data-sprite-playing', 'false')
      act(() => saveAnimatedAvatarsPreference('calm'))
      expect(view.container.querySelector('[data-sprite-animated]')).toHaveAttribute('data-sprite-animated', 'false')
      view.unmount()
      act(() => saveAnimatedAvatarsPreference('on'))
    }
    expect(disconnect).toHaveBeenCalledTimes(SPRITE_AVATAR_THEME_IDS.length)
  })
})
