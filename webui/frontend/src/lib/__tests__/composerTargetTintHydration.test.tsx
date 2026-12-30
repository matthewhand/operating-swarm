import { render, screen, act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyPrefsToLocal, hydrateRailPrefs, __resetUserPrefsCacheForTests } from '../userPrefs'
import {
  loadComposerTargetTint,
  saveComposerTargetTint,
  subscribeComposerTargetTint,
  COMPOSER_TARGET_TINT_PREF_KEY,
} from '../composerTargetTintPrefs'
import { ComposerTargetTintControl } from '../../components/settings/panes/ComposerTargetTintControl'
import * as client from '../api/client'

describe('ComposerTargetTint — applyPrefsToLocal & Hydration Integration', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetUserPrefsCacheForTests()
    vi.clearAllMocks()
  })

  afterEach(() => {
    localStorage.clear()
    __resetUserPrefsCacheForTests()
    vi.clearAllMocks()
  })

  it('hydrates server false: explicit server false overrides absent local storage and defaults', () => {
    // Fresh browser: no localStorage value
    expect(localStorage.getItem('swarm:composer-target-tint')).toBeNull()
    expect(loadComposerTargetTint()).toBe(true) // Shipped default ON

    applyPrefsToLocal({
      favourites: [],
      hidden_agents: [],
      values: { [COMPOSER_TARGET_TINT_PREF_KEY]: false },
    })

    expect(loadComposerTargetTint()).toBe(false)
    expect(localStorage.getItem('swarm:composer-target-tint')).toBe('off')
  })

  it('hydrates server false over stale local cache: explicit server false overrides stale "on" cache', () => {
    saveComposerTargetTint(true)
    expect(localStorage.getItem('swarm:composer-target-tint')).toBe('on')

    applyPrefsToLocal({
      favourites: [],
      hidden_agents: [],
      values: { [COMPOSER_TARGET_TINT_PREF_KEY]: false },
    })

    expect(loadComposerTargetTint()).toBe(false)
    expect(localStorage.getItem('swarm:composer-target-tint')).toBe('off')
  })

  it('hydrates server true over stale local cache: explicit server true overrides stale "off" cache', () => {
    saveComposerTargetTint(false)
    expect(localStorage.getItem('swarm:composer-target-tint')).toBe('off')

    applyPrefsToLocal({
      favourites: [],
      hidden_agents: [],
      values: { [COMPOSER_TARGET_TINT_PREF_KEY]: true },
    })

    expect(loadComposerTargetTint()).toBe(true)
    expect(localStorage.getItem('swarm:composer-target-tint')).toBe('on')
  })

  it('hydrates default ON: empty server values preserve default ON in clean browser', () => {
    expect(localStorage.getItem('swarm:composer-target-tint')).toBeNull()

    applyPrefsToLocal({
      favourites: [],
      hidden_agents: [],
      values: {},
    })

    expect(loadComposerTargetTint()).toBe(true)
    expect(localStorage.getItem('swarm:composer-target-tint')).toBe('on')
  })

  it('exercises real hydrateRailPrefs fetching server preferences with composer_target_tint=false', async () => {
    vi.spyOn(client, 'apiGet').mockResolvedValueOnce({
      object: 'user_preferences',
      principal: 'operator',
      guest: false,
      empty: false,
      favourites: [],
      hidden_agents: [],
      composer_target_tint: false,
      values: { [COMPOSER_TARGET_TINT_PREF_KEY]: false },
    })

    expect(localStorage.getItem('swarm:composer-target-tint')).toBeNull()

    await hydrateRailPrefs()

    expect(loadComposerTargetTint()).toBe(false)
    expect(localStorage.getItem('swarm:composer-target-tint')).toBe('off')
  })

  it('updates mounted ComposerTargetTintControl toggle when applyPrefsToLocal hydrates server false', () => {
    const { unmount } = render(<ComposerTargetTintControl />)
    const toggle = screen.getByTestId('composer-target-tint-toggle') as HTMLInputElement
    expect(toggle.checked).toBe(true)

    act(() => {
      applyPrefsToLocal({
        favourites: [],
        hidden_agents: [],
        values: { [COMPOSER_TARGET_TINT_PREF_KEY]: false },
      })
    })

    expect(toggle.checked).toBe(false)
    expect(loadComposerTargetTint()).toBe(false)
    unmount()
  })

  it('unsubscribes on unmount without throwing or triggering stale callbacks', () => {
    const callback = vi.fn()
    const unsubscribe = subscribeComposerTargetTint(callback)

    // Trigger update
    act(() => {
      applyPrefsToLocal({
        favourites: [],
        hidden_agents: [],
        values: { [COMPOSER_TARGET_TINT_PREF_KEY]: false },
      })
    })
    expect(callback).toHaveBeenCalledWith(false)

    // Unsubscribe and trigger another update
    callback.mockClear()
    unsubscribe()

    act(() => {
      applyPrefsToLocal({
        favourites: [],
        hidden_agents: [],
        values: { [COMPOSER_TARGET_TINT_PREF_KEY]: true },
      })
    })

    expect(callback).not.toHaveBeenCalled()
  })

  it('preserves established preferences sync alongside composer target tint', () => {
    applyPrefsToLocal({
      favourites: [],
      hidden_agents: [],
      values: {
        [COMPOSER_TARGET_TINT_PREF_KEY]: false,
        chat_width: { uncapped: true, percent: 75 },
      },
    })

    expect(loadComposerTargetTint()).toBe(false)
    expect(localStorage.getItem('swarm_chat_width')).toBe(JSON.stringify({ uncapped: true, percent: 75 }))
  })
})
