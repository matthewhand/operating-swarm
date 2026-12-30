import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, act, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { clearDynamicSubagents, registerDynamicSubagent } from '../../lib/dynamicSubagents'

class MockWebSocket {
  static instances: MockWebSocket[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: (() => void) | null = null
  onerror: ((event: Event) => void) | null = null
  sent: string[] = []

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.onclose?.()
  }

  open() {
    this.onopen?.()
  }
}

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/chat/thread/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          agent_id: 'codey',
          conversation_id: 'conv-test',
          messages: [],
        }),
      } as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [] }),
    } as Response
  })
}

function renderChat(initialEntry = '/chat?blueprint=codey') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('ChatPage parent subagent history (#2558)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    window.localStorage.clear()
    clearDynamicSubagents()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    clearDynamicSubagents()
    resetConversationThreads()
  })

  it('keeps the list out of the stream and the navbar unchanged', async () => {
    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Web input',
      parentAgentId: 'codey',
      status: 'running',
      prompt: 'Bind web input events.',
    })
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const log = await screen.findByRole('log', { name: 'Conversation' })
    expect(within(log).queryByTestId('subagent-history')).toBeNull()
    expect(screen.queryByTestId('subagent-history-pane')).toBeNull()
    expect(screen.queryByTestId('os-navbar-subagents-btn')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Subagents' })).toBeNull()
    expect(screen.getByRole('button',{name:'Expand agent panel'})).toBeInTheDocument()
    expect(screen.getByTestId('chat-bottom-dock')).toBeInTheDocument()
  })

})
