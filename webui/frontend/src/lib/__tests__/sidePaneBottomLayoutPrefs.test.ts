import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_SIDE_PANE_BOTTOM_LAYOUT,
  SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE,
  SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY,
  applySidePaneBottomLayoutAttribute,
  coerceSidePaneBottomLayout,
  currentSidePaneBottomLayout,
  loadSidePaneBottomLayout,
  saveSidePaneBottomLayout,
} from '../sidePaneBottomLayoutPrefs'
import {
  RAIL_FOOTER_MODE_STORAGE_KEY,
  saveRailFooterMode,
  viewportTierFromWidth,
} from '../responsivePrefs'

function setInnerWidth(px: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px })
}

afterEach(() => {
  localStorage.removeItem(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY)
  localStorage.removeItem(RAIL_FOOTER_MODE_STORAGE_KEY)
  document.documentElement.removeAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)
  setInnerWidth(1024)
})

describe('side pane bottom items layout', () => {
  it('ships compact controls on all tiers', () => {
    expect(DEFAULT_SIDE_PANE_BOTTOM_LAYOUT).toEqual({
      mobile: 'collapsed',
      tablet: 'collapsed',
      desktop: 'collapsed',
    })
    expect(loadSidePaneBottomLayout()).toEqual(DEFAULT_SIDE_PANE_BOTTOM_LAYOUT)
  })

  it.each([
    [360, 'mobile', 'collapsed'],
    [390, 'mobile', 'collapsed'],
    [768, 'tablet', 'collapsed'],
    [1280, 'desktop', 'collapsed'],
    [1920, 'desktop', 'collapsed'],
  ] as const)(
    'at %ipx the active layout is the %s %s default',
    (width, tier, layout) => {
      setInnerWidth(width)
      expect(viewportTierFromWidth(width)).toBe(tier)
      expect(currentSidePaneBottomLayout()).toBe(layout)
      expect(applySidePaneBottomLayoutAttribute()).toBe(layout)
      expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
        layout,
      )
    },
  )

  it('rejects a stored junk value per tier instead of passing it through', () => {
    expect(coerceSidePaneBottomLayout('auto', 'mobile')).toBe('collapsed')
    expect(coerceSidePaneBottomLayout(7, 'desktop')).toBe('collapsed')
  })

  it('an explicit mobile override wins over the shipped collapsed default', () => {
    setInnerWidth(360)
    saveSidePaneBottomLayout({ mobile: 'expanded', tablet: 'collapsed', desktop: 'expanded' })
    expect(currentSidePaneBottomLayout()).toBe('expanded')
    expect(applySidePaneBottomLayoutAttribute()).toBe('expanded')
    expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )
    expect(loadSidePaneBottomLayout()).toEqual({
      mobile: 'expanded',
      tablet: 'collapsed',
      desktop: 'expanded',
    })
  })

  it('a session stamp can differ from the stored default without writing storage', () => {
    setInnerWidth(360)
    expect(currentSidePaneBottomLayout()).toBe('collapsed')
    expect(applySidePaneBottomLayoutAttribute(document.documentElement, 'expanded')).toBe(
      'expanded',
    )
    expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )
    expect(loadSidePaneBottomLayout().mobile).toBe('collapsed')
  })

  it('a failed write leaves the previously stored layout alone', () => {
    // The attempted write has to differ from what is already stored. Saving the
    // shipped default and expecting the shipped default also passes when the
    // write succeeds. jsdom's Storage.setItem is a host method, so a spy on it
    // does not run and cannot be the thing that throws.
    const stored = {
      mobile: 'expanded' as const,
      tablet: 'collapsed' as const,
      desktop: 'expanded' as const,
    }
    expect(saveSidePaneBottomLayout(stored)).toEqual(stored)
    applySidePaneBottomLayoutAttribute(document.documentElement, 'collapsed')

    const memory = new Map<string, string>()
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key) memory.set(key, localStorage.getItem(key) ?? '')
    }
    const shim = {
      getItem: (key: string) => (memory.has(key) ? (memory.get(key) ?? null) : null),
      setItem: (_key: string, _value: string) => {
        throw new Error('quota')
      },
      removeItem: (key: string) => {
        memory.delete(key)
      },
      clear: () => {
        memory.clear()
      },
      key: (index: number) => [...memory.keys()][index] ?? null,
      get length() {
        return memory.size
      },
    }
    const targets = [window, globalThis].filter(
      (target, index, all) => all.indexOf(target) === index,
    )
    const descriptors = targets.map(
      (target) => [target, Object.getOwnPropertyDescriptor(target, 'localStorage')] as const,
    )
    for (const target of targets) {
      Object.defineProperty(target, 'localStorage', {
        value: shim,
        configurable: true,
        writable: true,
      })
    }
    try {
      const saved = saveSidePaneBottomLayout({
        mobile: 'collapsed',
        tablet: 'expanded',
        desktop: 'collapsed',
      })
      expect(saved).toEqual(stored)
      expect(loadSidePaneBottomLayout()).toEqual(stored)
      expect(JSON.parse(shim.getItem(RAIL_FOOTER_MODE_STORAGE_KEY) ?? '{}')).toEqual({
        mobile: 'rail',
        tablet: 'popout',
        desktop: 'rail',
      })
      expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
        'collapsed',
      )
    } finally {
      for (const [target, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(target, 'localStorage', descriptor)
        else Reflect.deleteProperty(target, 'localStorage')
      }
    }
  })

  it('leaves the rail-footer store as the fallback until the side-pane key exists', () => {
    saveRailFooterMode({ mobile: 'rail', tablet: 'rail', desktop: 'rail' })
    expect(localStorage.getItem(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY)).toBeNull()
    expect(loadSidePaneBottomLayout()).toEqual({
      mobile: 'expanded',
      tablet: 'expanded',
      desktop: 'expanded',
    })
  })

  it('a later rail-footer save still collapses once the side-pane key exists', () => {
    saveSidePaneBottomLayout({
      mobile: 'expanded',
      tablet: 'expanded',
      desktop: 'expanded',
    })
    saveRailFooterMode({ mobile: 'popout', tablet: 'popout', desktop: 'popout' })
    expect(loadSidePaneBottomLayout()).toEqual({
      mobile: 'collapsed',
      tablet: 'collapsed',
      desktop: 'collapsed',
    })
    expect(JSON.parse(localStorage.getItem(RAIL_FOOTER_MODE_STORAGE_KEY) ?? '{}')).toEqual({
      mobile: 'popout',
      tablet: 'popout',
      desktop: 'popout',
    })
  })
})
