import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, act, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { clearDynamicSubagents, loadDynamicSubagents } from '../../lib/dynamicSubagents'
import * as agentSettings from '../../lib/agentSettings'

class MockWebSocket {
  static instances: MockWebSocket[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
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

describe('ChatPage subagent fan-out lifecycle (#2559)', () => {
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

  it('renders harness lifecycle lines and opens the read-only run from a glyph', async () => {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]
    expect(ws).toBeDefined()

    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'subagent_lifecycle',
            phase: 'started',
            names: ['Research', 'Critique', 'Summary'],
            ids: ['sub-web-input', 'sub-web-controls', 'sub-grid'],
            parent_id: 'codey',
            children: [
              { id: 'sub-web-input', name: 'Research', prompt: 'Look up the API', status: 'running' },
              { id: 'sub-web-controls', name: 'Critique', prompt: 'Find the holes', status: 'running' },
              { id: 'sub-grid', name: 'Summary', prompt: 'Write the brief', status: 'running' },
            ],
            tool_summary: {
              text: 'Edited a file, ran commands',
              details: [{ name: 'write_file' }, { name: 'run_command' }],
            },
          }),
        }),
      )
    })

    expect(await screen.findByTestId('subagent-lifecycle-line')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-lifecycle-text')).toHaveTextContent(
      'Research, Critique and Summary started working',
    )
    expect(screen.getAllByTestId('subagent-lifecycle-glyph')).toHaveLength(3)
    expect(screen.getByTestId('collapsed-tool-calls')).toHaveTextContent(
      'Edited a file, ran commands',
    )

    const log = screen.getByRole('log', { name: 'Conversation' })
    expect(within(log).queryByTestId('subagent-history')).toBeNull()
    expect(screen.queryByTestId('subagent-fan-out-block')).toBeNull()

    const openSpy = vi.spyOn(agentSettings, 'openAgentEditor')
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('subagent-lifecycle-glyph')[0])
    })
    expect(openSpy).toHaveBeenCalledWith({
      agentId: 'codey',
      section: 'subagents',
      runId: 'sub-web-input',
    })
    expect(screen.queryByTestId('subagent-history-pane')).toBeNull()
    expect(screen.getByTestId('chat-bottom-dock')).toBeInTheDocument()
    expect(within(log).queryByTestId('subagent-run-view')).toBeNull()
    openSpy.mockRestore()
  })

  it('stores the child result instead of the harness sentence', async () => {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'subagent_lifecycle',
            phase: 'finished',
            names: ['Research'],
            ids: ['sub-web-input'],
            text: 'Research finished',
            parent_id: 'codey',
            children: [
              {
                id: 'sub-web-input',
                name: 'Research',
                prompt: 'Look up the API',
                result: 'Research completed.',
                status: 'completed',
              },
            ],
          }),
        }),
      )
    })
    const stored = loadDynamicSubagents().find((item) => item.id === 'sub-web-input')
    expect(stored?.prompt).toBe('Look up the API')
    expect(stored?.result).toBe('Research completed.')
    expect(stored?.summary).toBe('Research completed.')
    expect(stored?.result).not.toBe('Research finished')
  })

  it('groups finished lifecycle lines before the parent follow-up', async () => {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'subagent_lifecycle',
            phase: 'started',
            names: ['Research', 'Critique', 'Summary'],
            ids: ['r', 'c', 's'],
            parent_id: 'codey',
          }),
        }),
      )
    })
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'subagent_lifecycle',
            phase: 'finished',
            names: ['Research'],
            ids: ['r'],
          }),
        }),
      )
    })
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'subagent_lifecycle',
            phase: 'finished',
            names: ['Critique', 'Summary'],
            ids: ['c', 's'],
          }),
        }),
      )
    })

    const lines = screen.getAllByTestId('subagent-lifecycle-line')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toHaveAttribute('data-phase', 'started')
    expect(lines[1]).toHaveAttribute('data-phase', 'finished')
    expect(lines[1]).toHaveTextContent('Research, Critique and Summary finished')
    expect(screen.queryByTestId('subagent-fan-out-block')).toBeNull()
  })
})
