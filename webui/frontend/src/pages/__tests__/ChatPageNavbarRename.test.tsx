import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { ToastProvider } from '../../components/DaisyUI'
import { saveAgentEdit } from '../../lib/agentEdits'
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

describe('BUG #697: Agent rename updates rail and top navbar in real time', () => {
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
  })

  it('updates top navbar agent title immediately when selected agent is renamed', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })

    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/chat?blueprint=support']}>
            <ChatPage />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )

    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    // Initially says Primary — the day-to-day seat's name, which is not its role
    const headerIdentity = screen.getByTestId('selected-agent-header')
    expect(headerIdentity).toHaveTextContent('Primary')

    // Now rename agent via saveAgentEdit (as done in right sidepane editor)
    await act(async () => {
      saveAgentEdit('support', { name: 'Super Concierge' })
    })

    // Navbar title updates immediately on the same frame without reselecting
    expect(headerIdentity).toHaveTextContent('Super Concierge')
    expect(screen.getByRole('button', { name: 'Rename Super Concierge' })).toBeInTheDocument()
  })
})
