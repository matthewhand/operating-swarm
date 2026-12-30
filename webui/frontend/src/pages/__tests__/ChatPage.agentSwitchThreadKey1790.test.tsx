import { rememberVerifiedAgentConversation } from '../../lib/agentChat'
import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'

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
}

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

const TURNS: Record<string, { user: string; assistant: string }> = {
  codey: {
    user: 'codey was asked about the parser',
    assistant: 'codey answered about the parser',
  },
  stewie: {
    user: 'stewie was asked about the scheduler',
    assistant: 'stewie answered about the scheduler',
  },
}

const SEATS = ['codey', 'stewie'] as const
type Seat = (typeof SEATS)[number]

function enableNewChatPerTask(seat: Seat): void {
  window.localStorage.setItem(
    `swarm_agent_settings:${seat}`,
    JSON.stringify({ new_chat_per_task: true }),
  )
}

/** Persisted conversation id for a seat — the steady state after a real chat. */
function seedConversationId(seat: Seat, conversationId: string): void {
  const owner = 'b'.repeat(48)
  __resetRailPreviewScopeForTests(owner)
  rememberVerifiedAgentConversation(seat, conversationId, owner)
}

/** Task sessions the rail badges for a seat (`activeTaskSessionCount`). */
function taskSessions(seat: Seat): string[] {
  const raw = window.localStorage.getItem(`swarm_agent_tasks:${seat}`)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as string[]) : []
  } catch {
    return []
  }
}

/**
 * A thread endpoint that can be held open per seat, so a test can observe the
 * copy already on screen rather than whatever the next fetch happens to land.
 */
function makeThreadServer() {
  const held = new Set<string>()
  const gates = new Map<string, Array<() => void>>()
  const requests: Array<{ agent: string; conversationId: string }> = []

  const stub = vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/chat/thread/')) {
      const params = new URL(url, 'http://localhost').searchParams
      const agent = params.get('agent') ?? ''
      const conversationId = params.get('conversation_id') ?? ''
      requests.push({ agent, conversationId })
      if (held.has(agent)) {
        await new Promise<void>((resolve) => {
          const waiters = gates.get(agent) ?? []
          waiters.push(resolve)
          gates.set(agent, waiters)
        })
      }
      const turns = TURNS[agent]
      return okJson({
        agent_id: agent,
        conversation_id: conversationId,
        messages: turns
          ? [
              { role: 'user', content: turns.user, ts: '2026-01-01T00:00:00.000Z' },
              { role: 'assistant', content: turns.assistant, ts: '2026-01-01T00:00:01.000Z' },
            ]
          : [],
        summaries: [],
      })
    }
    // The page re-reads its own seat settings after mount and writes the answer
    // back over localStorage, so this has to agree with what the test seeded —
    // otherwise the seat silently drops out of newChatPerTask mid-test and the
    // hydrate re-fires, which is a different (also real) code path.
    if (url.includes('/settings/')) {
      const agent = decodeURIComponent(url.split('/v1/agents/')[1]!.split('/')[0]!)
      return okJson({ agent_id: agent, new_chat_per_task: true, use_suggestions: false })
    }
    return okJson({
      data: SEATS.map((id) => ({ id, name: id, description: `${id} seat` })),
    })
  })

  return {
    stub,
    requests,
    hold: (agent: string) => held.add(agent),
    release: async (agent: string) => {
      held.delete(agent)
      const waiters = gates.get(agent) ?? []
      gates.delete(agent)
      await act(async () => {
        for (const resolve of waiters) resolve()
      })
    },
  }
}

function renderSwitchableChat(initialEntry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <nav>
            <Link to="/chat?blueprint=codey">Go Codey</Link>
            <Link to="/chat?blueprint=stewie">Go Stewie</Link>
          </nav>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

async function openLatestSocket(): Promise<void> {
  await act(async () => {
    MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
  })
}

async function clickSeat(name: 'Go Codey' | 'Go Stewie'): Promise<void> {
  fireEvent.click(screen.getByRole('link', { name }))
  await openLatestSocket()
}

function transcript(): HTMLElement {
  return screen.getByTestId('chat-messages-container')
}

function loadPhase(): string | null {
  return transcript().getAttribute('data-load-phase')
}

describe('ChatPage agent switch thread key (newChatPerTask)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
  })

  afterEach(() => {
    __resetRailPreviewScopeForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('shows each seat its own transcript across an agent switch, and never the other seat’s', async () => {
    enableNewChatPerTask('codey')
    enableNewChatPerTask('stewie')
    seedConversationId('codey', 'conv-codey')
    seedConversationId('stewie', 'conv-stewie')

    const server = makeThreadServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat('/chat?blueprint=codey')
    await openLatestSocket()
    expect(await screen.findByText(TURNS.codey.user)).toBeInTheDocument()
    expect(screen.getByText(TURNS.codey.assistant)).toBeInTheDocument()

    await clickSeat('Go Stewie')
    expect(await screen.findByText(TURNS.stewie.user)).toBeInTheDocument()
    expect(screen.getByText(TURNS.stewie.assistant)).toBeInTheDocument()
    expect(screen.queryByText(TURNS.codey.user)).not.toBeInTheDocument()
    expect(screen.queryByText(TURNS.codey.assistant)).not.toBeInTheDocument()

    // Come back with the hydrate held open: what is on screen is then the copy
    // cached under the seat now selected, which is the row that must not have
    // been clobbered by the seat we just left.
    server.hold('codey')
    await clickSeat('Go Codey')
    await waitFor(() => expect(loadPhase()).toBe('loading-stale'))

    expect(screen.getByText(TURNS.codey.user)).toBeInTheDocument()
    expect(screen.getByText(TURNS.codey.assistant)).toBeInTheDocument()
    expect(screen.queryByText(TURNS.stewie.user)).not.toBeInTheDocument()
    expect(screen.queryByText(TURNS.stewie.assistant)).not.toBeInTheDocument()

    await server.release('codey')
    await waitFor(() => expect(loadPhase()).toBe('ready'))
    expect(screen.getByText(TURNS.codey.user)).toBeInTheDocument()
    expect(screen.getByText(TURNS.codey.assistant)).toBeInTheDocument()
    expect(screen.queryByText(TURNS.stewie.user)).not.toBeInTheDocument()
    expect(screen.queryByText(TURNS.stewie.assistant)).not.toBeInTheDocument()
  })

  it('settles on one session per seat instead of re-entering hydrate on its own state', async () => {
    // No persisted conversation id: the very first visit to a seat takes the
    // fresh-session path, which mints an id.
    enableNewChatPerTask('codey')

    // Harness bound. A tab that keeps minting ids never yields, so stop the id
    // source from changing after a few calls — a runaway then terminates and
    // can be counted instead of hanging the worker.
    const realUuid = globalThis.crypto.randomUUID.bind(globalThis.crypto)
    const exhausted: `${string}-${string}-${string}-${string}-${string}` =
      '00000000-0000-4000-8000-000000000000'
    let mints = 0
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
      mints += 1
      return mints <= 6 ? realUuid() : exhausted
    })

    const server = makeThreadServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat('/chat?blueprint=codey')
    await openLatestSocket()

    await waitFor(() => expect(['ready', 'empty']).toContain(loadPhase()))
    expect(mints).toBeLessThanOrEqual(3)
    expect(taskSessions('codey').length).toBeLessThanOrEqual(2)
  })
})