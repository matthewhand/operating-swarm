import { beforeEach as beforeScopeEach } from 'vitest'
import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'
/**
 * Session isolation: two sessions of ONE seat are two transcripts.
 *
 * A chat row's destination carries both halves of its identity
 * (`/chat?blueprint=<seat>&session=<session>`), so anything that resolves
 * identity from the seat alone collapses every session of a seat into one.
 *
 * The suite is in two halves, and the split is the diagnosis:
 *
 *  - `the conversation the pane addresses` — the hydrate target, the
 *    conversation the send frame names, and the mux subscription. These are the
 *    three places a reply could be *misfiled*, and all three already resolve
 *    seat+session. They are pinned here because the obvious wrong fix for the
 *    reported symptom is to make one of them seat-scoped.
 *
 *  - `the transcript the pane publishes` — the derived preview cache the rail
 *    reads. Its writer resolved the seat alone, so a reply sent in a new
 *    session was published under the SEAT and surfaced on the original agent's
 *    row, while the new session's own row never showed anything at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { getRowLastMessage } from '../../lib/chatTime'
import { railChatRowId } from '../../lib/railChatRows'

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

const SEAT = 'codey'
const FIRST = 'sess-one'
const SECOND = 'sess-two'

/** Turns that exist only in one of the two sessions. */
const TURNS: Record<string, { user: string; assistant: string }> = {
  [FIRST]: { user: 'first session question', assistant: 'first session answer' },
  [SECOND]: { user: 'second session question', assistant: 'second session answer' },
  'team-preview-fixture': { user: 'team question', assistant: 'team answer' },
}

/** What the operator sent, and what came back, per session. */
const REPLY: Record<string, string> = {
  [FIRST]: 'reply that belongs to the first session',
  [SECOND]: 'reply that belongs to the second session',
}

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

/** Records every hydrate ask so a test can assert WHICH conversation was read. */
function makeServer() {
  const threadRequests: string[] = []
  const stub = vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/chat/thread/')) {
      const params = new URL(url, 'http://localhost').searchParams
      const conversationId = params.get('conversation_id') ?? ''
      threadRequests.push(conversationId)
      const turns = TURNS[conversationId]
      return okJson({
        agent_id: params.get('agent') ?? '',
        rail_cache_scope: 'a'.repeat(64),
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
    if (url.includes('/settings/')) {
      return okJson({ agent_id: SEAT, new_chat_per_task: false, use_suggestions: false })
    }
    return okJson({
      data: [{ id: SEAT, name: SEAT, description: `${SEAT} seat` }],
    })
  })
  return { stub, threadRequests }
}

function renderSwitchableChat(initialEntry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <nav>
            <Link to={`/chat?blueprint=${SEAT}&session=${FIRST}`}>Go first</Link>
            <Link to={`/chat?blueprint=${SEAT}&session=${SECOND}`}>Go second</Link>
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
  await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0))
  await act(async () => {
    MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
  })
}

function socket(): MockWebSocket {
  const live = MockWebSocket.instances[MockWebSocket.instances.length - 1]
  if (!live) throw new Error('no socket')
  return live
}

/** Every `chat.send` the mux put on the wire, decoded. */
function sentChatFrames(ws: MockWebSocket): Array<Record<string, unknown>> {
  return ws.send.mock.calls
    .map(([raw]) => String(raw))
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter((frame) => frame.kind === 'chat.send')
}

/** Deliver one assistant reply on the mux, tagged to `conversationId`. */
async function deliverReply(conversationId: string, text: string): Promise<void> {
  await act(async () => {
    socket().onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          kind: 'spa.frame',
          conversationId,
          data: { text: `<div id="message-response-a1b2c3d4" hx-swap-oob="true">${text}</div>` },
        }),
      }),
    )
  })
}

async function sendMessage(text: string): Promise<void> {
  const composer = await screen.findByRole('textbox', { name: 'Chat message' })
  fireEvent.change(composer, { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
}

/** The conversation the mux was last told to subscribe to — the pane's own. */
function subscribedConversation(): string {
  const frames = socket()
    .send.mock.calls.map(([raw]) => String(raw))
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter((frame) => frame.kind === 'subscribe')
  const last = frames[frames.length - 1]
  if (!last) throw new Error('no subscribe frame')
  return String(last.conversationId)
}

/** Open the pane, send a turn, and take the reply that comes back. */
async function sendAndReceive(label: string, expectedConversation = label): Promise<void> {
  const live = socket()
  // Read the pane's own conversation BEFORE clearing, so the reply is tagged
  // with whatever the pane is actually subscribed to — a session id for a chat
  // row, the seat's stored id for the bare seat pane.
  await waitFor(() => expect(subscribedConversation()).toBe(expectedConversation))
  const conversationId = subscribedConversation()
  live.send.mockClear()
  await sendMessage(`asked in ${label}`)
  await deliverReply(conversationId, REPLY[label])
  await screen.findByText(REPLY[label])
}

/**
 * What the rail shows on one row's preview line. A chat row is asked for by its
 * own id and gets no scale-out fallback (it already IS one session); the seat
 * row keeps the scale-out list.
 */
function railPreview(rowId: string, sessions: Array<{ updatedAt?: number; snippet?: string }> = []): string {
  return getRowLastMessage(rowId, sessions, undefined, null).snippet ?? ''
}

function chatRowPreview(session: string): string {
  return railPreview(railChatRowId(SEAT, session))
}

function seatRowPreview(): string {
  return railPreview(SEAT)
}

describe('the conversation the pane addresses', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('reads the second session’s transcript and never the first’s', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat(`/chat?blueprint=${SEAT}&session=${FIRST}`)
    await openLatestSocket()
    expect(await screen.findByText(TURNS[FIRST].user)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('link', { name: 'Go second' }))
    await openLatestSocket()

    expect(await screen.findByText(TURNS[SECOND].user)).toBeInTheDocument()
    expect(screen.getByText(TURNS[SECOND].assistant)).toBeInTheDocument()
    expect(screen.queryByText(TURNS[FIRST].user)).not.toBeInTheDocument()
    expect(screen.queryByText(TURNS[FIRST].assistant)).not.toBeInTheDocument()
    expect(server.threadRequests).toContain(SECOND)
  })

  it('sends the turn into the session in the URL, not the session stored for the seat', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat(`/chat?blueprint=${SEAT}&session=${FIRST}`)
    await openLatestSocket()
    await screen.findByText(TURNS[FIRST].user)

    fireEvent.click(screen.getByRole('link', { name: 'Go second' }))
    await openLatestSocket()
    await screen.findByText(TURNS[SECOND].user)

    const live = socket()
    live.send.mockClear()
    await sendMessage('asked in the second session')

    const frames = sentChatFrames(live)
    expect(frames.length).toBeGreaterThan(0)
    for (const frame of frames) {
      expect(frame.conversationId).toBe(SECOND)
      expect(frame.conversationId).not.toBe(FIRST)
    }
  })

  it('subscribes the mux to the session in the URL, so a reply is delivered to it', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat(`/chat?blueprint=${SEAT}&session=${FIRST}`)
    await openLatestSocket()
    await screen.findByText(TURNS[FIRST].user)

    fireEvent.click(screen.getByRole('link', { name: 'Go second' }))
    await openLatestSocket()
    await screen.findByText(TURNS[SECOND].user)

    const subscribed = socket()
      .send.mock.calls.map(([raw]) => String(raw))
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((frame) => frame.kind === 'subscribe')
      .map((frame) => String(frame.conversationId))

    expect(subscribed).toContain(SECOND)
    expect(subscribed[subscribed.length - 1]).toBe(SECOND)
  })
})

describe('the transcript the pane publishes', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('shows the authenticated snapshot on its own chat row without copying unscoped live frames', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat(`/chat?blueprint=${SEAT}&session=${FIRST}`)
    await openLatestSocket()
    await screen.findByText(TURNS[FIRST].user)
    await sendAndReceive(FIRST)

    expect(chatRowPreview(FIRST)).toBe(TURNS[FIRST].assistant)
  })

  it('never puts one session’s reply on another session’s chat row', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat(`/chat?blueprint=${SEAT}&session=${FIRST}`)
    await openLatestSocket()
    await screen.findByText(TURNS[FIRST].user)
    await sendAndReceive(FIRST)

    fireEvent.click(screen.getByRole('link', { name: 'Go second' }))
    await openLatestSocket()
    await screen.findByText(TURNS[SECOND].user)
    await sendAndReceive(SECOND)

    expect(chatRowPreview(SECOND)).toBe(TURNS[SECOND].assistant)
    expect(chatRowPreview(FIRST)).toBe(TURNS[FIRST].assistant)
  })

  it('does not surface a session’s reply on the seat row', async () => {
    // The report, stated as a property: the seat row is the AGENT, and a
    // session's reply belongs to the session's own row. Publishing under the
    // seat made the new session's answer appear on the original agent's chat.
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat(`/chat?blueprint=${SEAT}&session=${FIRST}`)
    await openLatestSocket()
    await screen.findByText(TURNS[FIRST].user)
    await sendAndReceive(FIRST)

    fireEvent.click(screen.getByRole('link', { name: 'Go second' }))
    await openLatestSocket()
    await screen.findByText(TURNS[SECOND].user)
    await sendAndReceive(SECOND)

    expect(seatRowPreview()).not.toContain(REPLY[SECOND])
    expect(seatRowPreview()).not.toContain(REPLY[FIRST])
  })

  it('files authenticated team history under the rail team ID rather than an agent ID', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)
    renderSwitchableChat('/chat?team=preview-fixture')
    await screen.findByText('team answer')
    expect(railPreview('team:preview-fixture')).toBe('team answer')
    expect(railPreview('team-preview-fixture')).toBe('')
  })

  it('does not write a live frame to the seat’s row without snapshot provenance', async () => {
    // The seat row is the seat's chat while the seat pane is what is open. The
    // fix must re-key only the pane that NAMES a session, not every pane.
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderSwitchableChat(`/chat?blueprint=${SEAT}`)
    await openLatestSocket()
    const current = subscribedConversation()
    expect(current).not.toBe(FIRST)
    await sendAndReceive(FIRST, current)

    expect(seatRowPreview()).not.toContain(REPLY[FIRST])
  })
})
beforeScopeEach(() => __resetRailPreviewScopeForTests('a'.repeat(64)))
