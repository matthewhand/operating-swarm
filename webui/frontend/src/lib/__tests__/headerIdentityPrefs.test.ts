import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_HEADER_IDENTITY_MODE,
  HEADER_IDENTITY_ATTRIBUTE,
  HEADER_IDENTITY_STORAGE_KEY,
  applyHeaderIdentityAttribute,
  coerceHeaderIdentityMode,
  currentHeaderIdentityMode,
  loadHeaderIdentityMode,
  saveHeaderIdentityMode,
} from '../headerIdentityPrefs'
import { viewportTierFromWidth } from '../responsivePrefs'

function setInnerWidth(px: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px })
}

afterEach(() => {
  localStorage.removeItem(HEADER_IDENTITY_STORAGE_KEY)
  document.documentElement.removeAttribute(HEADER_IDENTITY_ATTRIBUTE)
  setInnerWidth(1024)
})

describe('header identity mode', () => {
  it('ships auto on mobile so a 320/360 pill can collapse, full elsewhere', () => {
    expect(DEFAULT_HEADER_IDENTITY_MODE).toEqual({
      mobile: 'auto',
      tablet: 'full',
      desktop: 'full',
    })
    expect(loadHeaderIdentityMode()).toEqual(DEFAULT_HEADER_IDENTITY_MODE)
  })

  it.each([320, 360] as const)('at %ipx the active mode is the mobile auto default', (width) => {
    setInnerWidth(width)
    expect(viewportTierFromWidth(width)).toBe('mobile')
    expect(currentHeaderIdentityMode()).toBe('auto')
    expect(applyHeaderIdentityAttribute()).toBe('auto')
    expect(document.documentElement.getAttribute(HEADER_IDENTITY_ATTRIBUTE)).toBe('auto')
  })

  it('rejects a stored junk value per tier instead of passing it through', () => {
    expect(coerceHeaderIdentityMode('compact', 'mobile')).toBe('auto')
    expect(coerceHeaderIdentityMode(7, 'desktop')).toBe('full')
  })

  it('an explicit mobile override wins over the shipped auto default', () => {
    setInnerWidth(320)
    saveHeaderIdentityMode({ mobile: 'full', tablet: 'full', desktop: 'avatar' })
    expect(currentHeaderIdentityMode()).toBe('full')
    expect(applyHeaderIdentityAttribute()).toBe('full')
    expect(document.documentElement.getAttribute(HEADER_IDENTITY_ATTRIBUTE)).toBe('full')
  })
})
