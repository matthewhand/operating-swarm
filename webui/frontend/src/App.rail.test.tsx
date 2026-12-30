import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within, fireEvent, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import { NARROW_RAIL_MAX_PX } from './lib/narrowViewport'
import { SWIPE_HINT_STORAGE_KEY } from './lib/swipeHint'
import { swipeHintText } from './components/RailChrome'
import { RAIL_EDGE_PX, MIN_SWIPE_DX } from './lib/railEdgeSwipe'
import { RAIL_SIDE_STORAGE_KEY, type RailSide } from './lib/railSide'
import { RAIL_WIDTH_STORAGE_KEY, ULTRACOMPACT_RAIL_WIDTH } from './lib/railResize'
import { SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE } from './lib/sidePaneBottomLayoutPrefs'

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  onopen: ((ev?: Event) => void) | null = null
  onmessage: ((ev?: Event) => void) | null = null
  onclose: ((ev?: Event) => void) | null = null
  send = vi.fn()
  close = vi.fn()

  constructor(_url: string) {
    MockWebSocket.instances.push(this)
  }

  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
}

const blueprints = [
  {
    id: 'codey',
    object: 'blueprint',
    name: 'Codey',
    description: 'Code assistant',
    abbreviation: null,
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    rail: true,
  },
  {
    id: 'stewie',
    object: 'blueprint',
    name: 'Stewie',
    description: 'Helpful agent',
    abbreviation: null,
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    rail: true,
  },
]

type ChangeListener = EventListener

function installViewport(width: number) {
  let current = width
  const listeners = new Set<ChangeListener>()

  const matchesFor = (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query)
    const min = /min-width:\s*(\d+)px/.exec(query)
    if (max) return current <= Number(max[1])
    if (min) return current >= Number(min[1])
    return false
  }

  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    get: () => current,
  })

  window.matchMedia = ((query: string) => ({
    get matches() {
      return matchesFor(query)
    },
    media: query,
    onchange: null,
    addEventListener: (_event: string, fn: ChangeListener) => {
      listeners.add(fn)
    },
    removeEventListener: (_event: string, fn: ChangeListener) => {
      listeners.delete(fn)
    },
    addListener: (fn: ChangeListener) => {
      listeners.add(fn)
    },
    removeListener: (fn: ChangeListener) => {
      listeners.delete(fn)
    },
    dispatchEvent: () => false,
  })) as typeof window.matchMedia

  return {
    setWidth(next: number) {
      current = next
      listeners.forEach((fn) => fn(new Event('change')))
    },
  }
}

function stubAgentApis() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('team_rosters') || url.includes('team-rosters')) {
        return { ok: true, status: 200, json: async () => [] } as Response
      }
      if (url.includes('herdr')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: [] }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: blueprints }),
      } as Response
    }),
  )
}

async function renderApp(path = '/chat') {
  window.history.pushState({}, '', path)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  )
  // The chat surface is a lazy chunk; wait for the first painted frame instead
  // of racing the dynamic import (under load the default 1s findBy can flake).
  await screen.findByRole('textbox', { name: 'Chat message' }, { timeout: 10000 })
  return view
}

function rail() {
  return document.querySelector('[data-testid="os-agent-rail"]') as HTMLElement
}

/**
 * Synthesize the touch sequence a tucked mobile drawer accepts. Mirrors the
 * real listener: start inside the docked-edge band, travel inward.
 */
function swipeFromRailEdge(side: RailSide = 'left') {
  const viewportWidth = window.innerWidth
  const startX = side === 'right' ? viewportWidth - 8 : 8
  const travel = MIN_SWIPE_DX + 4
  const endX = side === 'right' ? startX - travel : startX + travel
  fireEvent.touchStart(window, {
    touches: [{ identifier: 1, clientX: startX, clientY: 240 }],
  })
  fireEvent.touchMove(window, {
    touches: [{ identifier: 1, clientX: endX, clientY: 244 }],
  })
  fireEvent.touchEnd(window)
}

async function openRailAndPick(name: RegExp, side: RailSide = 'left') {
  // On mobile the header rail toggle is dropped in favour of the edge swipe, so
  // the helper restores the rail the mobile way.
  await act(async () => {
    swipeFromRailEdge(side)
  })
  expect(rail()).toHaveAttribute('data-rail-open', 'true')
  const list = await screen.findByRole('navigation', { name: 'Agent list' })
  fireEvent.click(await within(list).findByRole('link', { name }))
}

describe('REQ-54 mobile rail tuck', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    localStorage.clear()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    stubAgentApis()
    window.history.pushState({}, '', '/')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('a same-tier resize keeps an open side-pane group stamped expanded', async () => {
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await act(async () => {
      swipeFromRailEdge()
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'true')

    const toggle = await screen.findByTestId('os-rail-footer-more')
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
    expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )
    expect(screen.getByTestId('os-rail-feedback-button')).toBeInTheDocument()

    // A resize at the same width. Changing width through the viewport mock
    // broadcasts every matchMedia listener, which the shell treats as a tier
    // crossing and tucks the drawer.
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('os-rail-feedback-button')).toBeInTheDocument()
    expect(screen.getByTestId('os-rail-settings-button')).toBeInTheDocument()
    expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )
  })

  it('hides the rail after an agent pick on a narrow viewport and keeps chat mounted', async () => {
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(document.querySelector('[data-narrow-viewport="true"]')).toBeTruthy()
    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    expect(screen.queryByRole('button', { name: /Open agent list/i })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'OS Bot' })).toBeInTheDocument()
    const dock = screen.getByTestId('chat-bottom-dock')
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeInTheDocument()

    await openRailAndPick(/Codey/)

    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    expect(screen.getByRole('heading', { name: 'Codey' })).toBeInTheDocument()
    expect(screen.getByTestId('chat-bottom-dock')).toBe(dock)
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeInTheDocument()
    expect(screen.getByTestId('os-swipe-hint')).toHaveTextContent(swipeHintText('left'))
  })

  it('restores the tucked mobile rail from the docked-edge swipe', async () => {
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    await openRailAndPick(/Codey/)
    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    // No header toggle on the mobile tier — the edge swipe is the only affordance.
    expect(screen.queryByRole('button', { name: /Open agent list/i })).not.toBeInTheDocument()

    expect(RAIL_EDGE_PX).toBeGreaterThan(0)
    await act(async () => {
      swipeFromRailEdge('left')
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(screen.getByRole('navigation', { name: 'Agent list' })).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: /Close agents sidebar/i })[0])
    expect(rail()).toHaveAttribute('data-rail-open', 'false')

    await act(async () => {
      swipeFromRailEdge('left')
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeInTheDocument()
  })

  it('shows the first-concealment hint then persists dismiss', async () => {
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    await openRailAndPick(/Codey/)
    const hint = screen.getByTestId('os-swipe-hint')
    expect(hint).toHaveTextContent(swipeHintText('left'))
    expect(localStorage.getItem(SWIPE_HINT_STORAGE_KEY)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Dismiss swipe hint/i }))
    expect(screen.queryByTestId('os-swipe-hint')).not.toBeInTheDocument()
    expect(localStorage.getItem(SWIPE_HINT_STORAGE_KEY)).toBe('1')

    await openRailAndPick(/Stewie/)
    expect(screen.queryByTestId('os-swipe-hint')).not.toBeInTheDocument()
    expect(localStorage.getItem(SWIPE_HINT_STORAGE_KEY)).toBe('1')
  })

  it('never auto-hides the rail on a wide viewport', async () => {
    installViewport(NARROW_RAIL_MAX_PX + 1)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(document.querySelector('[data-narrow-viewport="true"]')).toBeNull()
    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(screen.queryByRole('button', { name: /Open agent list/i })).not.toBeInTheDocument()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    fireEvent.click(await within(list).findByRole('link', { name: /Codey/ }))

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Codey' })).toBeInTheDocument()
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(screen.queryByTestId('os-swipe-hint')).not.toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Agent list' })).toBeInTheDocument()
  })

  it('never shows the swipe hint on tablet viewports (>= 640px)', async () => {
    installViewport(768)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    await openRailAndPick(/Codey/)
    expect(screen.queryByTestId('os-swipe-hint')).not.toBeInTheDocument()
  })
})

/**
 * The mobile drawer follows the rail-side preference end to end: dock edge,
 * off-screen translate, restore gesture, dismiss control, and swipe hint. A
 * right-docked rail that still opened from the left was the reported bug, so
 * both preference values are covered.
 */
describe('mobile drawer honours the rail side', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    localStorage.clear()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    stubAgentApis()
    window.history.pushState({}, '', '/')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  function dockRight() {
    localStorage.setItem(RAIL_SIDE_STORAGE_KEY, 'right')
  }

  it('anchors the left-docked drawer to the left edge and translates it off-screen left', async () => {
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(rail()).toHaveClass('left-0')
    expect(rail()).not.toHaveClass('right-0')
    expect(rail()).toHaveClass('-translate-x-full')
    expect(rail()).toHaveAttribute('data-rail-side', 'left')
  })

  it('anchors the right-docked drawer to the right edge and translates it off-screen right', async () => {
    dockRight()
    installViewport(390)
    await renderApp('/chat')
    expect(rail()).toHaveClass('right-0')
    expect(rail()).not.toHaveClass('left-0')
    expect(rail()).toHaveClass('translate-x-full')
    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    expect(rail()).toHaveAttribute('data-rail-side', 'right')
  })

  it('restores the right-docked drawer from a right-edge swipe', async () => {
    dockRight()
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await openRailAndPick(/Codey/, 'right')
    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    await act(async () => {
      swipeFromRailEdge('right')
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(rail()).toHaveAttribute('data-rail-side', 'right')
  })

  it('ignores a left-edge swipe when the rail is docked right', async () => {
    dockRight()
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await openRailAndPick(/Codey/, 'right')
    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    // The historical left-edge gesture must not restore a right-docked drawer.
    await act(async () => {
      swipeFromRailEdge('left')
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'false')
  })

  it('ignores a right-edge swipe when the rail is docked left', async () => {
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await openRailAndPick(/Codey/, 'left')
    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    await act(async () => {
      swipeFromRailEdge('right')
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'false')
  })

  it('puts the drawer dismiss control on the leading edge for both docks', async () => {
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await act(async () => {
      swipeFromRailEdge('left')
    })
    const leftHeader = screen.getByTestId('rail-drawer-header')
    expect(leftHeader).toHaveAttribute('data-rail-side', 'left')
    expect(leftHeader).not.toHaveClass('flex-row-reverse')
    expect(leftHeader.firstElementChild).toBe(
      screen.getByTestId('rail-drawer-close'),
    )
  })

  it('mirrors the drawer dismiss control to the right edge for a right dock', async () => {
    dockRight()
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      swipeFromRailEdge('right')
    })
    const header = screen.getByTestId('rail-drawer-header')
    expect(header).toHaveAttribute('data-rail-side', 'right')
    expect(header).toHaveClass('flex-row-reverse')
    // With flex-row-reverse the close button is still the first DOM child, but
    // visually leads on the right of a right-docked drawer.
    expect(header.firstElementChild).toBe(
      screen.getByTestId('rail-drawer-close'),
    )
  })

  it('mirrors the swipe hint copy and anchoring for a right dock', async () => {
    dockRight()
    installViewport(390)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await openRailAndPick(/Codey/, 'right')
    const hint = screen.getByTestId('os-swipe-hint')
    expect(hint).toHaveTextContent(swipeHintText('right'))
    expect(hint).toHaveClass('os-swipe-hint--right')
    expect(hint).toHaveAttribute('data-rail-side', 'right')
  })

  it('restores the right dock from storage on a fresh mount', async () => {
    dockRight()
    installViewport(390)
    await renderApp('/chat')
    expect(rail()).toHaveAttribute('data-rail-side', 'right')
    expect(rail()).toHaveClass('right-0')
  })
})

describe('desktop rail layout follows the rail side', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    localStorage.clear()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    stubAgentApis()
    window.history.pushState({}, '', '/')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('keeps the wide rail docked and open for the left preference', async () => {
    installViewport(NARROW_RAIL_MAX_PX + 1)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(rail()).toHaveAttribute('data-rail-side', 'left')
    expect(rail()).toHaveClass('left-0')
  })

  it('keeps the wide rail docked and open for the right preference', async () => {
    localStorage.setItem(RAIL_SIDE_STORAGE_KEY, 'right')
    installViewport(NARROW_RAIL_MAX_PX + 1)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(rail()).toHaveAttribute('data-rail-side', 'right')
    expect(rail()).toHaveClass('right-0')
  })

  it('holds the ultra-compact rail on the docked side', async () => {
    // Ultra-compact is a persisted width detent, not a viewport state, so it
    // applies on both docks and must not flip the rail back to the left.
    localStorage.setItem(RAIL_SIDE_STORAGE_KEY, 'right')
    localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(ULTRACOMPACT_RAIL_WIDTH))
    installViewport(NARROW_RAIL_MAX_PX + 1)
    await renderApp('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const railEl = rail()
    expect(railEl).toHaveAttribute('data-avatar-only', 'true')
    expect(railEl).toHaveClass('os-agent-sidebar--avatar-only')
    expect(railEl).toHaveAttribute('data-rail-side', 'right')
    expect(railEl).toHaveClass('right-0')
    const topToggle = screen.getByTestId('rail-top-toggle')
    expect(topToggle).toHaveAttribute('data-rail-side', 'right')
  })
})

describe('narrow drawer focus return', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    localStorage.clear()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    stubAgentApis()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  function markInViewport(node: HTMLElement) {
    vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 8, 40, 24))
    return node
  }

  function dismissButton() {
    return screen.getByTestId('rail-drawer-close')
  }

  it('restores the tablet opener after keyboard dismissal', async () => {
    installViewport(768)
    const user = userEvent.setup()
    await renderApp()
    const opener = markInViewport(screen.getByRole('button', { name: 'Open agent list' }))
    opener.focus()
    await user.keyboard('{Enter}')
    expect(rail()).toHaveAttribute('data-rail-open', 'true')

    dismissButton().focus()
    await user.keyboard('{Enter}')

    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it('restores the tablet opener when the backdrop dismisses the drawer', async () => {
    installViewport(768)
    const user = userEvent.setup()
    await renderApp()
    const opener = markInViewport(screen.getByRole('button', { name: 'Open agent list' }))
    await user.click(opener)

    const backdrop = screen.getAllByRole('button', { name: 'Close agents sidebar' })
      .find((button) => !rail().contains(button))
    if (!backdrop) throw new Error('Expected an overlay backdrop')
    await user.click(backdrop)

    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it.each(['missing', 'usable', 'disabled'])(
    'restores focus after a phone swipe with a %s opener',
    async (openerState) => {
      installViewport(390)
      const user = userEvent.setup()
      await renderApp()
      const composer = markInViewport(screen.getByRole('textbox', { name: 'Chat message' }))
      if (openerState === 'missing') {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        expect(document.body).toHaveFocus()
      } else {
        composer.focus()
        expect(composer).toHaveFocus()
      }
      await act(async () => swipeFromRailEdge())
      expect(rail()).toHaveAttribute('data-rail-open', 'true')
      if (openerState === 'disabled') composer.setAttribute('disabled', '')

      await user.click(dismissButton())

      expect(rail()).toHaveAttribute('data-rail-open', 'false')
      const target = openerState === 'usable' ? composer : screen.getByRole('main')
      await waitFor(() => expect(target).toHaveFocus())
    },
  )

  it('keeps focus where it is while Escape and a same-tier resize leave the drawer open', async () => {
    installViewport(390)
    await renderApp()
    await act(async () => swipeFromRailEdge())
    const close = dismissButton()
    close.focus()

    fireEvent.keyDown(close, { key: 'Escape' })
    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(close).toHaveFocus()

    // A resize inside the existing media-query tier emits no match change.
    act(() => window.dispatchEvent(new Event('resize')))

    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(close).toHaveFocus()
  })

  it('keeps focus in the rail when a resize makes the open drawer in-flow', async () => {
    const viewport = installViewport(768)
    const user = userEvent.setup()
    await renderApp()
    const opener = markInViewport(screen.getByRole('button', { name: 'Open agent list' }))
    await user.click(opener)
    const row = await within(rail()).findByRole('link', { name: /stewie/i })
    row.focus()
    expect(row).toHaveFocus()

    await act(async () => {
      viewport.setWidth(NARROW_RAIL_MAX_PX + 1)
      fireEvent.resize(window)
    })

    expect(rail()).toHaveAttribute('data-rail-open', 'true')
    expect(screen.getByTestId('rail-resize-handle')).toBeInTheDocument()
    expect(row).toHaveFocus()
  })

  it('does not move focus back when another control already has it on dismissal', async () => {
    installViewport(768)
    const user = userEvent.setup()
    await renderApp()
    const opener = markInViewport(screen.getByRole('button', { name: 'Open agent list' }))
    await user.click(opener)
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    composer.focus()

    fireEvent.click(dismissButton())

    expect(rail()).toHaveAttribute('data-rail-open', 'false')
    expect(composer).toHaveFocus()
  })
})
