import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { ToastProvider } from '../../components/DaisyUI'
import ChatPage from '../ChatPage'

class MockWebSocket {
  static instances: MockWebSocket[] = []
  url: string
  readyState = 0
  onopen: ((e?: unknown) => void) | null = null
  onclose: ((e?: unknown) => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  send = vi.fn()
  close = vi.fn()

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  open() {
    this.readyState = 1
    this.onopen?.()
  }
}

function renderChat(entry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('navbar workspace subtitle (#65)', () => {
  beforeEach(() => {
    localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    MockWebSocket.instances = []
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ results: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('hides the subtitle when no folder, workspace, or branch is bound', async () => {
    renderChat('/chat?blueprint=support')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const card = screen.getByTestId('selected-agent-header')
    expect(card.querySelector('h1')).toHaveTextContent('OS Bot')
    expect(screen.queryByTestId('os-navbar-workspace-subtitle')).not.toBeInTheDocument()
    const title = card.querySelector('h1')
    expect(title).toHaveClass('os-navbar-identity-label')
    expect(title).not.toHaveClass('truncate')
  })

  it('does NOT offer it on an API seat, whose editor has no folder control', async () => {
    // The other half of #1713, on the seat the affordance used to appear on.
    // A control that looks actionable and lands on a "Coming soon" stub is the
    // defect; asserting its absence here is what keeps it fixed.
    renderChat('/chat?blueprint=support')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.queryByTestId('os-navbar-workspace-subtitle-unset')).toBeNull()
    // The subtitle row itself is untouched — only the unset button is gated.
    expect(screen.queryByTestId('os-navbar-workspace-subtitle')).toBeNull()
  })
})
