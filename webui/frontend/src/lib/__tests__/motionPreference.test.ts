/**
 * Avatar motion defaults to always, including when the OS asks for reduced
 * motion, and that choice is mirrored onto the document root. An explicit
 * saved `system` value is what honours the OS flag and clears the attribute.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AVATAR_MOTION_ATTRIBUTE,
  AVATAR_MOTION_STORAGE_KEY,
  applyAvatarMotionPreference,
  avatarMotionForced,
  loadAvatarMotionPreference,
  prefersReducedMotion,
  saveAvatarMotionPreference,
  systemPrefersReducedMotion,
} from '../motionPreference'

const originalMatchMedia = window.matchMedia

function stubMatchMedia(matches: boolean) {
  const media = {
    matches,
    media: '(prefers-reduced-motion: reduce)',
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockReturnValue(media),
  })
  return media
}

describe('#1244 avatar motion preference', () => {
  beforeEach(() => {
    localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
    document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
  })

  afterEach(() => {
    localStorage.removeItem(AVATAR_MOTION_STORAGE_KEY)
    document.documentElement.removeAttribute(AVATAR_MOTION_ATTRIBUTE)
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    })
  })

  it('defaults to "always" and sets the root attribute', () => {
    stubMatchMedia(false)
    expect(loadAvatarMotionPreference()).toBe('always')
    expect(applyAvatarMotionPreference()).toBe('always')
    expect(document.documentElement).toHaveAttribute(AVATAR_MOTION_ATTRIBUTE, 'always')
    expect(avatarMotionForced()).toBe(true)
  })

  it('animates by default even when system asks for reduced motion', () => {
    stubMatchMedia(true)
    expect(systemPrefersReducedMotion()).toBe(true)
    expect(prefersReducedMotion()).toBe(false)
    // The CSS gate keys off the attribute, not off prefersReducedMotion().
    expect(applyAvatarMotionPreference()).toBe('always')
    expect(document.documentElement).toHaveAttribute(AVATAR_MOTION_ATTRIBUTE, 'always')
  })

  it('honours explicit system preference when saved', () => {
    stubMatchMedia(true)
    expect(saveAvatarMotionPreference('system')).toBe('system')
    expect(localStorage.getItem(AVATAR_MOTION_STORAGE_KEY)).toBe('system')
    expect(document.documentElement).not.toHaveAttribute(AVATAR_MOTION_ATTRIBUTE)
    expect(avatarMotionForced()).toBe(false)
    expect(prefersReducedMotion()).toBe(true)
  })

  it('can explicitly re-enable always', () => {
    stubMatchMedia(true)
    saveAvatarMotionPreference('system')
    expect(saveAvatarMotionPreference('always')).toBe('always')
    expect(localStorage.getItem(AVATAR_MOTION_STORAGE_KEY)).toBe('always')
    expect(document.documentElement).toHaveAttribute(AVATAR_MOTION_ATTRIBUTE, 'always')
    expect(prefersReducedMotion()).toBe(false)
  })

  it('treats unknown stored values as "always"', () => {
    localStorage.setItem(AVATAR_MOTION_STORAGE_KEY, 'nonsense')
    expect(loadAvatarMotionPreference()).toBe('always')
    expect(applyAvatarMotionPreference()).toBe('always')
  })
})
