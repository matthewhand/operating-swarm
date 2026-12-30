/**
 * Settings → Aesthetics 'Animated avatars' (on / calm / off), combined with
 * the existing reduced-motion helper. Off and reduced motion both settle to
 * one static frame.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ANIMATED_AVATARS_STORAGE_KEY,
  loadAnimatedAvatarsPreference,
  resolveAnimatedAvatarMode,
  saveAnimatedAvatarsPreference,
} from '../animatedAvatar/preference'
import {
  AVATAR_MOTION_ATTRIBUTE,
  AVATAR_MOTION_STORAGE_KEY,
  saveAvatarMotionPreference,
} from '../motionPreference'

const originalMatchMedia = window.matchMedia

function stubMatchMedia(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockReturnValue({
      matches,
      media: '(prefers-reduced-motion: reduce)',
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  })
}

describe('animated avatars preference', () => {
  beforeEach(() => {
    localStorage.removeItem(ANIMATED_AVATARS_STORAGE_KEY)
    localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
    document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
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

  it('defaults to on', () => {
    expect(loadAnimatedAvatarsPreference()).toBe('on')
  })

  it('persists on, calm and off and rejects unknown values', () => {
    expect(saveAnimatedAvatarsPreference('calm')).toBe('calm')
    expect(localStorage.getItem(ANIMATED_AVATARS_STORAGE_KEY)).toBe('calm')
    expect(saveAnimatedAvatarsPreference('off')).toBe('off')
    expect(loadAnimatedAvatarsPreference()).toBe('off')
    localStorage.setItem(ANIMATED_AVATARS_STORAGE_KEY, 'nope')
    expect(loadAnimatedAvatarsPreference()).toBe('on')
  })

  it('honours prefers-reduced-motion through the existing system preference', () => {
    stubMatchMedia(true)
    saveAvatarMotionPreference('system')
    expect(resolveAnimatedAvatarMode()).toBe('static')
    saveAnimatedAvatarsPreference('calm')
    expect(resolveAnimatedAvatarMode()).toBe('static')
  })

  it('keeps calm when motion is allowed', () => {
    stubMatchMedia(false)
    saveAnimatedAvatarsPreference('calm')
    expect(resolveAnimatedAvatarMode()).toBe('calm')
  })

  it('off is static even when motion is allowed', () => {
    stubMatchMedia(false)
    saveAnimatedAvatarsPreference('off')
    expect(resolveAnimatedAvatarMode()).toBe('off')
  })
})
