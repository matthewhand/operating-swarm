/* eslint-disable testing-library/no-container, testing-library/no-node-access --
   The rail's scroll container and its class hooks are the thing under test: the
   strip is CSS over existing nodes, so there is no role to query for "the row
   the tabs live in", and the tab count is the assertion that swipe stayed
   additive rather than exclusive. */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import { SETTINGS_NAV_GROUPS, SETTINGS_SECTIONS } from '../settings/kernel'
import {
  ACTIVE_SETTINGS_TAB_SELECTOR,
  SETTINGS_STRIP_MAX_PX,
} from '../../lib/settingsTabStrip'
import {
  atRuleBlocks,
  declaration,
  declarationIn,
  widthRange,
} from '../../lib/__tests__/helpers/cssRules'

/**
 * The mobile Settings section strip.
 *
 * Two halves, because the fix has two halves and a test that only saw one would
 * keep passing if the other were quietly reverted: the sheet wires the rail as
 * a horizontally scrolling row and reveals the active tab, which only a render
 * can show; and the stylesheet puts that behaviour inside the mobile band and
 * nowhere else, which is a claim about a file no render can check.
 */

/**
 * jsdom leaves `scrollIntoView` off `Element.prototype` entirely, so the
 * production guard would skip the reveal and every wiring assertion here would
 * pass for the wrong reason. Installed at module scope, before any render.
 */
const scrollIntoView = vi.fn()
Object.defineProperty(Element.prototype, 'scrollIntoView', {
  configurable: true,
  writable: true,
  value: scrollIntoView,
})

/** The one band every strip rule must live inside. */
function mobileBand(css: string) {
  const bands = atRuleBlocks(css, '@media').filter((block) => {
    const { max, min } = widthRange(block.prelude)
    return max === SETTINGS_STRIP_MAX_PX && min === undefined
  })
  expect(bands).toHaveLength(1)
  return bands[0]
}

/**
 * A declaration read from inside the mobile band.
 *
 * The band's prelude is taken from the file rather than restated, so this can
 * never read a neighbouring band that happens to hold the old condition text.
 */
function mobileDecl(
  css: string,
  selector: string,
  prop: string,
): string | undefined {
  return declarationIn(css, selector, prop, mobileBand(css).prelude)
}

function stripCss(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs') as typeof import('fs')
  const path = require('path') as typeof import('path')
  return fs.readFileSync(
    path.resolve(__dirname, '../settings/settingsTabs.css'),
    'utf8',
  )
}

/** The rail's scroll container, as the sheet owns it. */
function stripOf(view: { container: HTMLElement }) {
  const strip = view.container.querySelector('.os-settings-nav__body')
  expect(strip).not.toBeNull()
  return strip as HTMLElement
}

function renderSheet() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) } as Response),
  )
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsSheet isOpen onClose={vi.fn()} initialSurface="operator" />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/**
 * Give the strip the geometry jsdom leaves at zero, and nothing else: the whole
 * point of the production guard is that a rail which does not overflow is left
 * alone, so the two layouts have to be distinguishable in a test.
 */
function asOverflowingStrip(strip: HTMLElement) {
  Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 360 })
  Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 1480 })
}

/**
 * Let the sheet's prefetch settle.
 *
 * Its own open effect writes several pieces of state when the prefs response
 * arrives, which lands after a synchronous test body and reads as an unwrapped
 * update. Draining it here keeps the strip assertions the only thing these tests
 * are about.
 */
async function settled() {
  await act(async () => {
    await Promise.resolve()
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SettingsSheet mobile section strip', () => {
  it('renders the rail as a scrollable row whose tabs are all still reachable', async () => {
    const view = renderSheet()
    await settled()
    const strip = stripOf(view)

    expect(strip).toHaveClass('os-settings-nav__body')
    expect(strip.querySelector('.os-settings-nav__scroll')).not.toBeNull()
    const list = strip.querySelector('.os-settings-nav__list')
    expect(list?.tagName).toBe('UL')

    // Every section stays in the DOM: the strip reveals a subset *at a time*,
    // so nothing may be dropped to make room. A tab count below the catalog
    // would mean swipe had become exclusive of click and keyboard.
    const tabs = view.container.querySelectorAll('.os-settings-nav__tab')
    expect(tabs).toHaveLength(SETTINGS_SECTIONS.length)
    for (const tab of Array.from(tabs)) {
      expect(tab.tagName).toBe('BUTTON')
      expect(tab).toHaveAttribute('type', 'button')
      // No roving tabindex: swiping is additive, so every tab stays in the tab
      // order rather than collapsing to one entry point plus arrow keys.
      expect(tab).not.toHaveAttribute('tabindex')
    }

    // Exactly one tab advertises itself as current — the indicator the operator
    // uses to find their place in a row they swiped.
    const current = strip.querySelectorAll('[aria-current="page"]')
    expect(current).toHaveLength(1)
    expect(current[0]).toHaveTextContent('Retention')
    expect(current[0]).toHaveClass('menu-active')

    // The category headings stay too — hidden in the row by CSS, load-bearing on
    // the vertical sidebar. Dropping them from the markup would take the
    // sidebar's grouping with them. Which headings is the registry's business;
    // what this file owns is that every one of them survived into the strip, one
    // per declared group and in declared order.
    const headings = Array.from(
      strip.querySelectorAll('.os-settings-nav__list > .menu-title'),
    ).map((node) => node.querySelector('span')?.textContent ?? '')
    expect(headings).toEqual(SETTINGS_NAV_GROUPS.map((group) => group.title))
  })

  it('reveals the selected tab once the strip overflows', async () => {
    const view = renderSheet()
    await settled()
    asOverflowingStrip(stripOf(view))
    scrollIntoView.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Speech' }))

    const active = stripOf(view).querySelector<HTMLElement>(ACTIVE_SETTINGS_TAB_SELECTOR)
    expect(active).toHaveTextContent('Speech')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.instances[0]).toBe(active)
  })

  it('re-reveals on every selection, not once on mount', async () => {
    const view = renderSheet()
    await settled()
    asOverflowingStrip(stripOf(view))
    scrollIntoView.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Speech' }))
    fireEvent.click(screen.getByRole('button', { name: 'Hostname' }))

    // An effect keyed on the selection, not a one-shot: without this the strip
    // would only ever reveal its first tab and every later one would open
    // off-screen.
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
    expect(scrollIntoView.mock.instances[1]).toBe(
      stripOf(view).querySelector('[aria-current="page"]'),
    )
  })

  it('leaves a rail that does not overflow alone', async () => {
    const view = renderSheet()
    await settled()
    const strip = stripOf(view)
    // The desktop shape: the sidebar is exactly as wide as its content.
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 224 })
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 224 })
    scrollIntoView.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Speech' }))

    expect(scrollIntoView).not.toHaveBeenCalled()
  })
})

describe('settingsTabs.css responsive layout', () => {
  it('bounds the mobile band at the width the shell stops stacking the rail', () => {
    expect(widthRange(mobileBand(stripCss()).prelude)).toEqual({
      max: SETTINGS_STRIP_MAX_PX,
    })
  })

  it('configures the mobile chooser and hides desktop brand logo on mobile', () => {
    const css = stripCss()
    expect(mobileDecl(css, '.os-settings-nav__brand', 'display')).toBe('none')
    expect(mobileDecl(css, '.os-settings-nav__picker', 'display')).toBe('flex')
    expect(mobileDecl(css, '.os-settings-nav__scroll', 'display')).toBe('none')
    expect(mobileDecl(css, ".os-settings-nav__scroll[data-open='true']", 'display')).toBe('block')
  })

  it('stacks the shell vertically on mobile', () => {
    expect(mobileDecl(stripCss(), '.os-settings-shell', 'flex-direction')).toBe('column')
  })

  it('colours only through theme tokens, so dark mode needs no second pass', () => {
    const css = stripCss().replace(/\/\*[\s\S]*?\*\//g, ' ')
    // A raw hex here would be the one declaration that reads wrong in whichever
    // theme the operator is not currently using.
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    // And a `prefers-color-scheme` block would override the theme the operator
    // actually chose, which is worse than being wrong in one of them.
    expect(css).not.toContain('prefers-color-scheme')
  })

  it('keeps the active tab legible without relying on position', () => {
    const css = stripCss()
    expect(declaration(css, ".os-settings-nav__tab[aria-current='page']", 'font-weight')).toBe(
      '600',
    )
    expect(
      declaration(css, ".os-settings-nav__tab[aria-current='page']", 'box-shadow'),
    ).toContain('inset')
  })
})