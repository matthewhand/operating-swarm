/**
 * Add-agent menu: dock anchor, active-row reveal contract, and native
 * search editing.
 *
 * Home and End inside the search field must not be swallowed. Arrow keys and
 * Enter still move and run the list. Alt+Home and Alt+End are the list-edge
 * shortcut once Home and End belong to the caret. jsdom has no layout engine,
 * so rectangle, scroll, and hit tests live in the browser script; these
 * assertions are the behavioural ones that go red when the handler steals the
 * key or the panel forgets its align.
 */
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import AddBotMenu, {
  placeAddBotMenuPanel,
  revealAddBotMenuRow,
  ADD_BOT_MENU_CREATE_BOT_TESTID,
  ADD_BOT_MENU_CREATE_GROUP_TESTID,
  ADD_BOT_MENU_EMPTY_TESTID,
  ADD_BOT_MENU_OPTION_TESTID,
  ADD_BOT_MENU_PANEL_TESTID,
  ADD_BOT_MENU_SEARCH_TESTID,
  ADD_BOT_MENU_TRIGGER_TESTID,
  type AddBotMenuAgent,
} from './AddBotMenu'

const AGENTS: AddBotMenuAgent[] = [
  { id: 'codey', label: 'Codey' },
  { id: 'stewie', label: 'Stewie' },
  { id: 'ada', label: 'Ada' },
]

function setup(overrides: Partial<Parameters<typeof AddBotMenu>[0]> = {}) {
  const props = {
    agents: AGENTS,
    onCreateBot: vi.fn(),
    onCreateGroupChat: vi.fn(),
    onStartChat: vi.fn(),
    ...overrides,
  }
  const utils = render(<AddBotMenu {...props} />)
  return { ...utils, ...props }
}

function openMenu() {
  fireEvent.click(screen.getByTestId(ADD_BOT_MENU_TRIGGER_TESTID))
  return screen.getByTestId(ADD_BOT_MENU_PANEL_TESTID)
}

function searchBox(panel: HTMLElement) {
  return within(panel).getByTestId(ADD_BOT_MENU_SEARCH_TESTID) as HTMLInputElement
}

/** Dispatch a real keydown so `defaultPrevented` is the browser flag, not a mock. */
function key(el: Element, init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    el.dispatchEvent(event)
  })
  return event
}

describe('Add agent menu anchor and search editing', () => {
  it('defaults the panel to the left-dock start edge', () => {
    setup()
    const panel = openMenu()
    expect(panel).toHaveAttribute('data-align', 'start')
  })

  it('stamps the right-dock end edge when the caller passes sideAwarePopupAlign', () => {
    setup({ align: 'end' })
    const panel = openMenu()
    expect(panel).toHaveAttribute('data-align', 'end')
  })

  it('leaves Home and End to the search caret and keeps the active row', async () => {
    setup()
    const panel = openMenu()
    const search = searchBox(panel)
    await waitFor(() => expect(document.activeElement).toBe(search))
    fireEvent.change(search, { target: { value: 'code' } })
    search.setSelectionRange(2, 2)
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveAttribute('data-active', 'true')

    const home = key(search, { key: 'Home' })
    expect(home.defaultPrevented).toBe(false)
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveAttribute('data-active', 'true')
    expect(search.value).toBe('code')

    const end = key(search, { key: 'End' })
    expect(end.defaultPrevented).toBe(false)
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveAttribute('data-active', 'true')

    const shiftHome = key(search, { key: 'Home', shiftKey: true })
    expect(shiftHome.defaultPrevented).toBe(false)
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveAttribute('data-active', 'true')
  })

  it('uses Alt+Home and Alt+End for the first and last row without stealing Ctrl or Meta', () => {
    setup()
    const panel = openMenu()
    const search = searchBox(panel)
    fireEvent.keyDown(search, { key: 'ArrowDown' })

    const ctrlHome = key(search, { key: 'Home', ctrlKey: true })
    expect(ctrlHome.defaultPrevented).toBe(false)
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveAttribute('data-active', 'true')

    const altEnd = key(search, { key: 'End', altKey: true })
    expect(altEnd.defaultPrevented).toBe(true)
    expect(screen.getByTestId(ADD_BOT_MENU_OPTION_TESTID('ada'))).toHaveAttribute('data-active', 'true')

    const altHome = key(search, { key: 'Home', altKey: true })
    expect(altHome.defaultPrevented).toBe(true)
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_BOT_TESTID)).toHaveAttribute('data-active', 'true')

    const ctrlArrow = key(search, { key: 'ArrowDown', ctrlKey: true })
    expect(ctrlArrow.defaultPrevented).toBe(false)
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_BOT_TESTID)).toHaveAttribute('data-active', 'true')

    const metaArrow = key(search, { key: 'ArrowDown', metaKey: true })
    expect(metaArrow.defaultPrevented).toBe(false)
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_BOT_TESTID)).toHaveAttribute('data-active', 'true')
  })

  it('still moves with unmodified arrows, wraps, and Enter runs the active row', () => {
    const { onStartChat } = setup()
    const panel = openMenu()
    const search = searchBox(panel)

    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(screen.getByTestId(ADD_BOT_MENU_OPTION_TESTID('codey'))).toHaveAttribute('data-active', 'true')
    expect(search).toHaveAttribute('aria-activedescendant', expect.stringContaining('codey'))

    fireEvent.keyDown(search, { key: 'ArrowUp' })
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveAttribute('data-active', 'true')

    fireEvent.keyDown(search, { key: 'ArrowUp' })
    fireEvent.keyDown(search, { key: 'ArrowUp' })
    expect(screen.getByTestId(ADD_BOT_MENU_OPTION_TESTID('ada'))).toHaveAttribute('data-active', 'true')

    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onStartChat).toHaveBeenCalledWith('ada')
    expect(screen.queryByTestId(ADD_BOT_MENU_PANEL_TESTID)).toBeNull()
  })

  it('does not run a row on Enter during composition', () => {
    const { onCreateBot, onStartChat } = setup()
    const panel = openMenu()
    const search = searchBox(panel)
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(onCreateBot).not.toHaveBeenCalled()
    expect(onStartChat).not.toHaveBeenCalled()
    expect(screen.getByTestId(ADD_BOT_MENU_PANEL_TESTID)).toBeInTheDocument()
  })

  it('Escape closes and returns focus to the trigger', async () => {
    setup()
    const panel = openMenu()
    const search = searchBox(panel)
    await waitFor(() => expect(document.activeElement).toBe(search))
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(screen.queryByTestId(ADD_BOT_MENU_PANEL_TESTID)).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId(ADD_BOT_MENU_TRIGGER_TESTID))
  })

  it('filters to empty, keeps the create rows, and unmounts an open menu cleanly', () => {
    const { unmount, onCreateGroupChat } = setup()
    const panel = openMenu()
    const search = searchBox(panel)
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(screen.getByTestId(ADD_BOT_MENU_EMPTY_TESTID)).toHaveTextContent('No matching agents')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveAttribute('data-active', 'true')
    key(search, { key: 'End', altKey: true })
    expect(screen.getByTestId(ADD_BOT_MENU_CREATE_GROUP_TESTID)).toHaveAttribute('data-active', 'true')
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onCreateGroupChat).toHaveBeenCalledTimes(1)

    openMenu()
    expect(() => unmount()).not.toThrow()
    expect(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    }).not.toThrow()
    expect(screen.queryByTestId(ADD_BOT_MENU_PANEL_TESTID)).toBeNull()
  })

  it('pulls a right-edge panel back inside a 1440 viewport', () => {
    const menu = document.createElement('div')
    const panel = document.createElement('div')
    document.body.append(menu, panel)
    const menuLeft = 1366.5
    const menuWidth = 32
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(menuLeft, 40, menuWidth, 32),
    )
    vi.spyOn(panel, 'getBoundingClientRect').mockImplementation(() => {
      const width = panel.style.width ? Number.parseFloat(panel.style.width) : 272
      return new DOMRect(0, 0, width, 396)
    })
    const previous = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth')
    Object.defineProperty(document.documentElement, 'clientWidth', {
      configurable: true,
      get: () => 1440,
    })
    try {
      placeAddBotMenuPanel(menu, panel, 'end')
      const left = Number.parseFloat(panel.style.left)
      const width = Number.parseFloat(panel.style.width)
      const viewportLeft = left
      const viewportRight = viewportLeft + width
      expect(viewportLeft).toBeGreaterThanOrEqual(8)
      expect(viewportRight).toBeLessThanOrEqual(1440 - 8)
      expect(viewportRight).toBeLessThan(1638)
    } finally {
      if (previous) Object.defineProperty(document.documentElement, 'clientWidth', previous)
      menu.remove()
      panel.remove()
    }
  })

  it('reveals a row whose box is below the scroller without touching the page', () => {
    const scroller = document.createElement('div')
    const row = document.createElement('div')
    let top = 0
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = value
      },
    })
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 51.6, 272, 395.8))
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 1218.7, 260, 33.6))
    const scrollY = window.scrollY
    revealAddBotMenuRow(scroller, row)
    expect(top).toBeGreaterThan(700)
    expect(window.scrollY).toBe(scrollY)
  })
})
