/**
 * The chat page hands its thread reads a cancellable request, and cancels it
 * when the pane that asked for it goes away.
 *
 * Why this is a separate file from the transport's own cancellation tests: those
 * prove `apiGet` *honours* a signal. This proves the page actually supplies one
 * and fires it — which is the part a transport test cannot see, and the part a
 * mutation of the `controller.abort()` in the cleanup turns red (mutation 11 and
 * 13 of `mutate-owner-credential.sh`).
 *
 * What is asserted is deliberately narrow, because the honest effect is narrow:
 * `/chat/thread/` is a plain Django view, so nothing here is about identity. The
 * claim is that an unmounted page stops *waiting* on its own hydrate and leaves
 * no late response behind — `#726` still shares the request with whoever asks
 * next, and that is stated rather than pretended away.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import * as agentChat from '../../lib/agentChat'
import { resetConversationThreads } from '../../lib/chatMeter'
import { __resetAgentDraftsForTests } from '../../features/chat/usePerAgentDraft'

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
  close = vi.fn()
  url: string
  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }
  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
  deliver(payload: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }))
  }
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

function renderChat(entry = '/chat?blueprint=codey') {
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

/** Answers the thread read with a promise that only this test can settle. */
function heldThreadServer() {
  let release!: (response: Response) => void
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const method = init?.method ?? 'GET'
    if (path.startsWith('/chat/thread/')) {
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    }
    if (path.startsWith('/v1/chat/jobs/')) return json({ jobs: [] })
    if (path.startsWith('/v1/cli-agents/')) {
      return json({
        seat_capabilities: {
          api: { background: { enabled: true, reason: 'A durable turn runs on the server.' } },
          cli: { background: { enabled: true, reason: 'A durable turn runs the host CLI.' } },
          remote: { background: { enabled: false, reason: 'Background work is unavailable here.' } },
          team: { background: { enabled: false, reason: 'A roster fans a turn out.' } },
        },
      })
    }
    void method
    return json({ data: [] })
  })
  return { fetchMock, settle: () => release(json({ agent_id: 'codey', messages: [], summaries: [] })) }
}

describe('the chat page cancels its own thread read on unmount', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    __resetAgentDraftsForTests()
    window.localStorage.clear()
    resetConversationThreads()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    cleanup()
    __resetAgentDraftsForTests()
    resetConversationThreads()
  })

  it('passes a signal to the hydrate it starts and aborts it when the page goes away', async () => {
    const server = heldThreadServer()
    vi.stubGlobal('fetch', server.fetchMock)

    const signals: AbortSignal[] = []
    const real = agentChat.fetchAgentThread
    const spy = vi
      .spyOn(agentChat, 'fetchAgentThread')
      .mockImplementation(async (agentId, conversationIdOverride, options) => {
        if (options?.signal) signals.push(options.signal)
        return real(agentId, conversationIdOverride, options)
      })

    const view = renderChat()
    await act(async () => { MockWebSocket.instances[0]?.open() })
    await screen.findByRole('textbox', { name: 'Chat message' })
    await waitFor(() => expect(signals.length).toBeGreaterThan(0))

    expect(signals[0].aborted).toBe(false)

    view.unmount()

    expect(signals[0].aborted).toBe(true)
    spy.mockRestore()

    // The shared request is deliberately left running: another surface may be
    // waiting on it, and an unmounting pane does not get to cancel their read.
    server.settle()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    expect(server.fetchMock.mock.calls.some(([path]) => String(path).startsWith('/chat/thread/'))).toBe(true)
  })

  it('reports no hydrate failure for a read the page itself cancelled', async () => {
    const server = heldThreadServer()
    vi.stubGlobal('fetch', server.fetchMock)

    const view = renderChat()
    await act(async () => { MockWebSocket.instances[0]?.open() })
    await screen.findByRole('textbox', { name: 'Chat message' })
    await waitFor(() =>
      expect(server.fetchMock.mock.calls.some(([path]) => String(path).startsWith('/chat/thread/'))).toBe(true),
    )

    view.unmount()
    server.settle()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })

    // A cancelled hydrate is not an error to show: the pane that wanted the
    // transcript is already gone.
    expect(screen.queryByText(/could not restore|couldn.t restore|hydrate/i)).toBeNull()
  })

  // The team and remote panes hydrate through their own effects, with their own
  // controllers. Mutations 12 and 13 stayed green while this file only covered
  // the seat pane, so each is named here rather than assumed.
  it.each([
    ['team', '/chat?team=demo-team'],
    ['remote', '/chat?remote=acme-harness'],
  ])('the %s pane aborts its own thread read on unmount', async (_name, entry) => {
    const server = heldThreadServer()
    vi.stubGlobal('fetch', server.fetchMock)

    const signals: AbortSignal[] = []
    const real = agentChat.fetchAgentThread
    const spy = vi
      .spyOn(agentChat, 'fetchAgentThread')
      .mockImplementation(async (agentId, conversationIdOverride, options) => {
        if (options?.signal) signals.push(options.signal)
        return real(agentId, conversationIdOverride, options)
      })

    const view = renderChat(entry)
    await act(async () => { MockWebSocket.instances[0]?.open() })
    await waitFor(() => expect(signals.length).toBeGreaterThan(0))
    expect(signals[0].aborted).toBe(false)

    view.unmount()

    expect(signals[0].aborted).toBe(true)
    spy.mockRestore()
    server.settle()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  })
})