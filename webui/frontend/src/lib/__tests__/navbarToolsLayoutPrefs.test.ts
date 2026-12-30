import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NAVBAR_TOOLS_LAYOUT,
  NAVBAR_TOOLS_LAYOUT_ATTRIBUTE,
  NAVBAR_TOOLS_LAYOUT_STORAGE_KEY,
  applyNavbarToolsLayoutAttribute,
  coerceNavbarToolsLayout,
  currentNavbarToolsLayout,
  loadNavbarToolsLayout,
  saveNavbarToolsLayout,
} from '../navbarToolsLayoutPrefs'
import { viewportTierFromWidth } from '../responsivePrefs'

function setInnerWidth(px: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px })
}

afterEach(() => {
  localStorage.removeItem(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY)
  document.documentElement.removeAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE)
  setInnerWidth(1024)
})

describe('navbar tools layout', () => {
  it('ships collapsed on the phone and expanded on tablet and desktop', () => {
    expect(DEFAULT_NAVBAR_TOOLS_LAYOUT).toEqual({
      mobile: 'collapsed',
      tablet: 'expanded',
      desktop: 'expanded',
    })
    expect(loadNavbarToolsLayout()).toEqual(DEFAULT_NAVBAR_TOOLS_LAYOUT)
  })

  it.each([320, 360, 390] as const)(
    'at %ipx the active layout is the mobile collapsed default',
    (width) => {
      setInnerWidth(width)
      expect(viewportTierFromWidth(width)).toBe('mobile')
      expect(currentNavbarToolsLayout()).toBe('collapsed')
      expect(applyNavbarToolsLayoutAttribute()).toBe('collapsed')
      expect(document.documentElement.getAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE)).toBe(
        'collapsed',
      )
    },
  )

  it.each([
    [768, 'tablet'],
    [1280, 'desktop'],
    [1920, 'desktop'],
  ] as const)('at %ipx the active layout is the %s expanded default', (width, tier) => {
    setInnerWidth(width)
    expect(viewportTierFromWidth(width)).toBe(tier)
    expect(currentNavbarToolsLayout()).toBe('expanded')
    expect(applyNavbarToolsLayoutAttribute()).toBe('expanded')
    expect(document.documentElement.getAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )
  })

  it('rejects a stored junk value per tier instead of passing it through', () => {
    expect(coerceNavbarToolsLayout('auto', 'mobile')).toBe('collapsed')
    expect(coerceNavbarToolsLayout(7, 'desktop')).toBe('expanded')
  })

  it('an explicit mobile override wins over the shipped collapsed default', () => {
    setInnerWidth(320)
    saveNavbarToolsLayout({ mobile: 'expanded', tablet: 'collapsed', desktop: 'expanded' })
    expect(currentNavbarToolsLayout()).toBe('expanded')
    expect(applyNavbarToolsLayoutAttribute()).toBe('expanded')
    expect(document.documentElement.getAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )
    expect(loadNavbarToolsLayout()).toEqual({
      mobile: 'expanded',
      tablet: 'collapsed',
      desktop: 'expanded',
    })
  })

  it('a session stamp can differ from the stored default without writing storage', () => {
    setInnerWidth(320)
    expect(currentNavbarToolsLayout()).toBe('collapsed')
    expect(applyNavbarToolsLayoutAttribute(document.documentElement, 'expanded')).toBe(
      'expanded',
    )
    expect(document.documentElement.getAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )
    expect(loadNavbarToolsLayout().mobile).toBe('collapsed')
  })

  it('a failed write leaves the stored layout and the document attribute alone', () => {
    setInnerWidth(320)
    applyNavbarToolsLayoutAttribute(document.documentElement, 'expanded')
    const setItem = vi.spyOn(window.Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    try {
      const saved = saveNavbarToolsLayout({
        mobile: 'expanded',
        tablet: 'collapsed',
        desktop: 'collapsed',
      })
      // jsdom Storage is an exotic object: an instance spy never intercepts
      // its prototype method. Prove the quota path actually executed.
      expect(setItem).toHaveBeenCalledOnce()
      expect(setItem).toHaveBeenCalledWith(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY, JSON.stringify({
        mobile: 'expanded', tablet: 'collapsed', desktop: 'collapsed',
      }))
      expect(localStorage.getItem(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY)).toBeNull()
      expect(saved).toEqual(DEFAULT_NAVBAR_TOOLS_LAYOUT)
      expect(loadNavbarToolsLayout()).toEqual(DEFAULT_NAVBAR_TOOLS_LAYOUT)
      expect(document.documentElement.getAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE)).toBe(
        'expanded',
      )
    } finally {
      setItem.mockRestore()
    }
  })
})
