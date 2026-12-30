import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AgentSidebar, { OPEN_CALENDAR_EVENT } from './AgentSidebar'
import WorkspaceControlsPane from './settings/panes/WorkspaceControlsPane'

type WsHandler = ((ev?: Event) => void) | null

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  onopen: WsHandler = null
  onmessage: WsHandler = null
  onclose: WsHandler = null
  send = vi.fn()
  close = vi.fn(() => {
    this.readyState = 3
    this.onclose?.(new CloseEvent('close', { code: 1000 }))
  })

  url: string

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
}

function renderSidebar() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar onClose={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('REQ-913 (#512) — rail entry reads Routines', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
    MockWebSocket.instances = []
    try {
      localStorage.clear()
    } catch {
      /* non-browser */
    }
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({}), { status: 200 }))),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps the Routines label and existing event in Settings', () => {
    const leave = vi.fn()
    const listener = vi.fn()
    window.addEventListener(OPEN_CALENDAR_EVENT, listener)
    try {
      render(<WorkspaceControlsPane onLeaveSettings={leave} onSelectSection={vi.fn()} />)
      fireEvent.click(screen.getByRole('button', { name: 'Routines' }))
      expect(leave).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener(OPEN_CALENDAR_EVENT, listener)
    }
  })

  it('makes Routines available only behind the hamburger and invokes its actual event', () => {
    const listener = vi.fn()
    window.addEventListener(OPEN_CALENDAR_EVENT, listener)
    try {
      renderSidebar()
      expect(screen.queryByTestId('os-calendar-button')).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId('os-rail-footer-more'))
      fireEvent.click(screen.getByTestId('os-calendar-button'))
      expect(listener).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('os-calendar-button')).toBeNull()
    } finally { window.removeEventListener(OPEN_CALENDAR_EVENT, listener) }
  })
})
