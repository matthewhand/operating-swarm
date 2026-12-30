/**
 * Per-agent body shape persistence must merge localStorage before the first
 * write so one save cannot wipe another agent's stored shape. Another tab's
 * write has to replace the in-memory copy, or a rail that is already open
 * keeps the shape from when it mounted.
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  peekAgentProfile,
  rememberProfile,
  resetAgentProfileCache,
} from '../agentProfile'
import {
  AVATAR_BODY_LOOK_STORAGE_KEY,
  isAvatarBodyShapeMigrated,
  markAvatarBodyShapeMigrated,
  migrateLocalBodyShapeToProfile,
  peekAvatarBodyShape,
  resetAvatarBodyLooks,
  saveAvatarBodyShape,
  useAvatarBodyShape,
} from '../animatedAvatar/bodyLook'

afterEach(() => {
  resetAvatarBodyLooks()
  resetAgentProfileCache()
})

describe('avatar body look storage', () => {
  it('keeps other agents when save runs before peek', () => {
    window.localStorage.setItem(
      AVATAR_BODY_LOOK_STORAGE_KEY,
      JSON.stringify({ stewie: 'cube', support: 'capsule' }),
    )
    saveAvatarBodyShape('codey', 'star')
    expect(peekAvatarBodyShape('stewie')).toBe('cube')
    expect(peekAvatarBodyShape('support')).toBe('capsule')
    expect(peekAvatarBodyShape('codey')).toBe('star')
    const stored = JSON.parse(window.localStorage.getItem(AVATAR_BODY_LOOK_STORAGE_KEY) || '{}')
    expect(stored).toMatchObject({ stewie: 'cube', support: 'capsule', codey: 'star' })
  })
})

describe('useAvatarBodyShape', () => {
  it('adopts a shape written to storage in another tab', () => {
    saveAvatarBodyShape('codey', 'sphere')
    const { result } = renderHook(() => useAvatarBodyShape('codey'))
    expect(result.current).toBe('sphere')

    window.localStorage.setItem(
      AVATAR_BODY_LOOK_STORAGE_KEY,
      JSON.stringify({ codey: 'star' }),
    )
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: AVATAR_BODY_LOOK_STORAGE_KEY }),
      )
    })

    expect(result.current).toBe('star')
  })
})

describe('migrateLocalBodyShapeToProfile', () => {
  it('copies a local shape onto the profile once, then localStorage is not the source of truth', async () => {
    saveAvatarBodyShape('codey', 'star')
    const persist = vi.fn(async (shape: string) => {
      rememberProfile('codey', { avatar_body_shape: shape })
    })
    await expect(migrateLocalBodyShapeToProfile('codey', persist)).resolves.toBe(true)
    expect(persist).toHaveBeenCalledWith('star')
    expect(peekAgentProfile('codey')?.avatar_body_shape).toBe('star')
    expect(peekAvatarBodyShape('codey')).toBeNull()

    persist.mockClear()
    await expect(migrateLocalBodyShapeToProfile('codey', persist)).resolves.toBe(false)
    expect(persist).not.toHaveBeenCalled()
    expect(peekAgentProfile('codey')?.avatar_body_shape).toBe('star')
  })

  it('does not restore a leftover local shape after Reset cleared the profile', async () => {
    rememberProfile('codey', { avatar_body_shape: '' })
    markAvatarBodyShapeMigrated('codey')
    saveAvatarBodyShape('codey', 'cube')
    const persist = vi.fn()
    await expect(migrateLocalBodyShapeToProfile('codey', persist)).resolves.toBe(false)
    expect(persist).not.toHaveBeenCalled()
    expect(peekAvatarBodyShape('codey')).toBeNull()
    expect(peekAgentProfile('codey')?.avatar_body_shape).toBe('')
  })

  it('keeps the local shape and retries when the profile write fails', async () => {
    saveAvatarBodyShape('codey', 'star')
    const failing = vi.fn(async (_shape: string): Promise<void> => {
      throw new Error('profile save failed')
    })
    await expect(migrateLocalBodyShapeToProfile('codey', failing)).rejects.toThrow(/profile save failed/)
    expect(failing).toHaveBeenCalledWith('star')
    expect(peekAvatarBodyShape('codey')).toBe('star')
    expect(isAvatarBodyShapeMigrated('codey')).toBe(false)

    const persist = vi.fn(async (shape: string) => {
      rememberProfile('codey', { avatar_body_shape: shape })
    })
    await expect(migrateLocalBodyShapeToProfile('codey', persist)).resolves.toBe(true)
    expect(peekAvatarBodyShape('codey')).toBeNull()
    expect(isAvatarBodyShapeMigrated('codey')).toBe(true)
    expect(peekAgentProfile('codey')?.avatar_body_shape).toBe('star')
  })

  it('joins an in-flight migration instead of starting a second write', async () => {
    saveAvatarBodyShape('codey', 'star')
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let writes = 0
    const persist = vi.fn(async (shape: string) => {
      writes += 1
      await gate
      rememberProfile('codey', { avatar_body_shape: shape })
    })
    const first = migrateLocalBodyShapeToProfile('codey', persist)
    const second = migrateLocalBodyShapeToProfile('codey', vi.fn())
    release()
    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
    expect(writes).toBe(1)
    expect(peekAvatarBodyShape('codey')).toBeNull()
    expect(isAvatarBodyShapeMigrated('codey')).toBe(true)
  })

  it('keeps a shape already stored on the profile and drops the leftover local copy', async () => {
    saveAvatarBodyShape('codey', 'cube')
    rememberProfile('codey', { avatar_body_shape: 'capsule' })
    const persist = vi.fn()
    await expect(migrateLocalBodyShapeToProfile('codey', persist, 'capsule')).resolves.toBe(false)
    expect(persist).not.toHaveBeenCalled()
    expect(peekAvatarBodyShape('codey')).toBeNull()
    expect(isAvatarBodyShapeMigrated('codey')).toBe(true)
    expect(peekAgentProfile('codey')?.avatar_body_shape).toBe('capsule')
  })
})
