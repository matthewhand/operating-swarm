/**
 * Return to a chat and the in-progress turn is still there.
 *
 * What the operator reported
 * --------------------------
 * "Click away from an active chat and back, in-progress response indicators
 * disappear." Not "the reply is wrong" and not "the socket dropped" — the work
 * was still running server-side, and coming back showed a transcript that had
 * quietly forgotten it.
 *
 * The cause, read from the source rather than guessed
 * ---------------------------------------------------
 * `ChatPage`'s hydrate effect ends in
 *
 *   setThreads(prev => ({ ...prev, [key]: hydrateThreadRows(thread.messages) }))
 *
 * which REPLACES the conversation's bucket with the database snapshot. The bucket
 * is the only place the live turn is recorded — the streaming assistant row, its
 * tool cards, the pending user echo — because none of that is persisted until the
 * turn finalises. So the moment you return, the canonical-but-incomplete rows
 * overwrite the rows that were still moving, and every indicator mounted off them
 * (the eye-dots, the stop slot, the tool badge) goes with them.
 *
 * What this change does, and what it deliberately does not do
 * ----------------------------------------------------------
 * The hydrate now MERGES: while a running turn is recorded against THIS
 * conversation for this seat, the rows the database cannot yet hold are carried
 * across the replace. There is no second is-running store — the registry is
 * `lib/agentTurns`, the same one the rail, the header and the phase badge read,
 * and it is fed by the whole-SPA tap that keeps folding bookends after you click
 * away. Nothing is fabricated: no assistant reply is invented, and the merge only
 * ever preserves rows that this conversation already had on screen.
 *
 * The registry is asked about a CONVERSATION, not about a seat, and that is the
 * whole of the correction below. It can answer that question because it records
 * the conversation each bookend was observed in: the mux tags every `spa.frame`
 * with the `conversationId` it was addressed to, and a chat's own socket knows
 * the conversation it subscribed to. The seat-scoped reader (`isAgentTurnActive`)
 * is untouched, so a background turn still animates the rail and the header.
 *
 * The properties below are the ones that make the merge safe rather than merely
 * convenient, and each is a case where being wrong is a worse bug than the one
 * being fixed:
 *
 *   1. returning while the turn runs restores the live row and its indicator;
 *   2. a PEER thread does not inherit it — a running turn in another conversation
 *      must never put a spinner in a conversation that never streamed;
 *   3. a turn that FINISHED while you were away is not resurrected — the canonical
 *      row wins and appears once, with no stuck spinner;
 *   4. a hydrate that resolves late, after the turn ended, cannot put the old live
 *      row back;
 *   5. NEITHER does another conversation of the SAME seat, which is the case a
 *      seat-scoped rule gets wrong: this turn ended, and the seat is busy — over
 *      there;
 *   6. an unconfirmed user echo survives a hydrate on its own authority, with no
 *      turn running at all, because a lost send is not a phase of a turn.
 *
 * No skip, no xfail, no relaxed assertion. Every bookend in this file is delivered
 * as a real `spa.frame` envelope addressed to a conversation: calling the registry
 * directly would hand the merge a turn belonging to nowhere and assert nothing
 * about the correlation under test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { peekConversationIdForAgent, rememberVerifiedAgentConversation } from '../../lib/agentChat'
import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'
import { isAgentTurnActive, isConversationTurnActive, resetTurnRegistry } from '../../lib/agentTurns'
import { PENDING_SEND_GRACE_MS } from '../../lib/pendingSends'

const OWNER = 'a'.repeat(64)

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

  deliver(data: string) {
    this.onmessage?.(new MessageEvent('message', { data }))
  }
}

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

/** The persisted thread. The live turn is NOT in it — that is the whole point. */
function threadFor(agent: string) {
  return {
    agent_id: agent,
    conversation_id: `agt-${agent}`,
    messages: [
      { role: 'user', content: `prior question ${agent}` },
      { role: 'assistant', content: `prior answer ${agent}` },
    ],
    summaries: [],
  }
}

function renderSwitchable() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/chat?blueprint=codey']}>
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

const socket = () => MockWebSocket.instances[MockWebSocket.instances.length - 1]!

async function openSocket() {
  await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0))
  await act(async () => {
    socket().open()
  })
}

/**
 * A real `spa.frame` envelope — the shape the whole-SPA mux puts on the wire.
 *
 * The conversation id is the envelope's own, which is the only place the client
 * ever learns which conversation a frame belongs to. Delivering a bookend by
 * calling the registry directly would hand the merge a turn with no
 * conversation attached and assert nothing about the correlation this file
 * exists to pin, so nothing here does that: every bookend travels as a frame,
 * addressed to a conversation, exactly as the server addresses it.
 */
function envelope(conversationId: string, frame: Record<string, unknown>): string {
  return JSON.stringify({ kind: 'spa.frame', conversationId, data: JSON.stringify(frame) })
}

/**
 * One turn bookend, delivered on the socket for `conversationId`.
 *
 * A conversation this page has navigated away from is still addressable: the mux
 * keeps the server session sticky and tags its frames, so the tap folds a
 * background turn's bookend without the page ever having subscribed again.
 */
async function deliverBookend(
  conversationId: string,
  kind: 'turn_started' | 'turn_finished',
  turnId: string,
  agentId: string,
) {
  await act(async () => {
    socket().deliver(envelope(conversationId, { type: kind, turn_id: turnId, agent_id: agentId }))
  })
}

/** The conversation the page really subscribed to for a seat. */
const convFor = (agent: string) => peekConversationIdForAgent(agent)!

/** Mints the live assistant row, the way the server's own frames do. */
async function startLiveReply(id: string) {
  await act(async () => {
    socket().deliver(
      `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message"></div></div>`,
    )
  })
}

/**
 * The live row, addressed the way it is addressed everywhere else.
 *
 * By its SERVER-ISSUED CONTAINER ID, never by its text and never by its index:
 * a hydrated row is keyed `hist-<page>-<role>` and a live row is keyed by the id
 * the `assistant_start` frame named. So finding this node proves the live row
 * itself survived, and cannot be satisfied by a canonical row that happens to
 * hold similar words.
 */
const liveRow = (id: string) =>
  document.querySelector(`[data-message-key="${id}"]`) as HTMLElement | null

const liveId = 'message-response-live1'

async function goTo(seat: 'codey' | 'stewie') {
  await act(async () => {
    fireEvent.click(screen.getByRole('link', { name: seat === 'codey' ? 'Go Codey' : 'Go Stewie' }))
  })
}

describe('returning to a chat with a live turn (navigate away and back)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    __resetRailPreviewScopeForTests(OWNER)
    resetConversationThreads()
    resetTurnRegistry()
    rememberVerifiedAgentConversation('codey', 'agt-codey', OWNER)
    rememberVerifiedAgentConversation('stewie', 'agt-stewie', OWNER)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          const agent = new URL(url, 'http://localhost').searchParams.get('agent') ?? 'codey'
          return okJson(threadFor(agent))
        }
        return okJson({
          data: [
            { id: 'codey', name: 'Codey', description: 'Code assistant' },
            { id: 'stewie', name: 'Stewie', description: 'Helpful agent' },
          ],
        })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
    resetTurnRegistry()
    window.localStorage.clear()
    __resetRailPreviewScopeForTests(OWNER)
  })

  it('keeps the running turn visible when the turn is still running when you come back', async () => {
    renderSwitchable()
    await openSocket()
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()

    // A turn opens on this conversation, announced by a real bookend addressed to
    // it. The registry is the existing owner of that fact — the same entry the
    // rail avatar and the phase badge read — and the envelope is what tells it
    // which conversation the turn belongs to.
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-live-1', 'codey')
    await startLiveReply(liveId)
    await waitFor(() => expect(liveRow(liveId)).not.toBeNull())

    await goTo('stewie')
    expect(await screen.findByText('prior answer stewie')).toBeInTheDocument()
    // Stewie's transcript is its own: no inherited row, and — the half that is
    // easy to get wrong — no inherited spinner from a turn on another seat.
    expect(liveRow(liveId)).toBeNull()
    expect(screen.queryByTestId('composer-working-indicator')).toBeNull()
    expect(screen.queryByTestId('agent-row-running')).toBeNull()

    await goTo('codey')
    // Back on Codey with its turn still running: the live row is still on screen,
    // the indicator mounted off it is still on screen, and the canonical history
    // it re-hydrated from is still there too. Neither replaces the other.
    await waitFor(() => expect(screen.getByText('prior answer codey')).toBeInTheDocument())
    expect(liveRow(liveId)).not.toBeNull()
    expect(liveRow(liveId)?.querySelector('[data-testid="composer-working-indicator"]')).not.toBeNull()
    expect(screen.getByText('prior question codey')).toBeInTheDocument()
    // Exactly one live row: the merge must not append the same row twice if the
    // hydrate runs again for this conversation.
    expect(document.querySelectorAll(`[data-message-key="${liveId}"]`)).toHaveLength(1)
  })

  it('does not resurrect a turn that finished while you were away', async () => {
    renderSwitchable()
    await openSocket()
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-live-2', 'codey')
    await startLiveReply(liveId)
    await waitFor(() => expect(liveRow(liveId)).not.toBeNull())

    await goTo('stewie')
    // The turn ends while this conversation is not on screen. The sticky server
    // session keeps sending, tagged with the conversation it is for, and the
    // whole-SPA tap folds the bookend — so the registry already knows.
    await deliverBookend(convFor('codey'), 'turn_finished', 'turn-live-2', 'codey')

    // The server persisted the finished turn, so the database is now AHEAD of
    // what the transcript holds. Return and the canonical row must win.
    ;(fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          const agent = new URL(url, 'http://localhost').searchParams.get('agent') ?? 'codey'
          return okJson({
            agent_id: agent,
            conversation_id: `agt-${agent}`,
            messages: [
              { role: 'user', content: `prior question ${agent}` },
              { role: 'assistant', content: `prior answer ${agent}` },
              { role: 'user', content: 'the question asked live' },
              { role: 'assistant', content: 'the complete final answer' },
            ],
            summaries: [],
          })
        }
        return okJson({
          data: [
            { id: 'codey', name: 'Codey', description: 'Code assistant' },
            { id: 'stewie', name: 'Stewie', description: 'Helpful agent' },
          ],
        })
      },
    )

    await goTo('codey')
    expect(await screen.findByText('the complete final answer')).toBeInTheDocument()
    expect(screen.getByText('the question asked live')).toBeInTheDocument()
    // The stale live row is gone and the finished turn is not doubled: a
    // container id the registry has retired must not survive a return.
    expect(liveRow(liveId)).toBeNull()
    expect(screen.getAllByText('the complete final answer')).toHaveLength(1)
    // And nothing is left spinning.
    expect(screen.queryByTestId('composer-working-indicator')).toBeNull()
    expect(screen.queryByTestId('agent-row-running')).toBeNull()
  })

  it('cannot put the live row back through a hydrate that resolves after the turn ended', async () => {
    renderSwitchable()
    await openSocket()
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-live-3', 'codey')
    await startLiveReply(liveId)
    await waitFor(() => expect(liveRow(liveId)).not.toBeNull())

    // Hold the NEXT thread fetch open so its resolution lands after the turn has
    // ended — the ordering a slow request on a busy host produces, and the one a
    // naive "preserve what was there" would get wrong.
    let release: (() => void) | null = null
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    const baseImpl = fetchMock.getMockImplementation() as (input: RequestInfo) => Promise<Response>
    fetchMock.mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('/chat/thread/') && url.includes('agent=codey') && release) {
        await held
        release = null
      }
      return baseImpl(input)
    })

    await goTo('stewie')
    // The turn ends while Codey's hydrate is still in flight.
    await deliverBookend(convFor('codey'), 'turn_finished', 'turn-live-3', 'codey')
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: 'Go Codey' }))
    })
    // Let the held hydrate land.
    await act(async () => {
      release?.()
    })

    await waitFor(() => {
      expect(screen.getByText('prior question codey')).toBeInTheDocument()
    })
    // A stale response committing into a finished turn is exactly the case where
    // "merge what was live" would resurrect a spinner nothing can clear.
    expect(liveRow(liveId)).toBeNull()
    expect(screen.queryByTestId('composer-working-indicator')).toBeNull()
  })

  it('survives a hydrate of a conversation the server has no rows for yet', async () => {
    // The same defect through the other door. A brand-new chat has no persisted
    // rows at all, so every hydrate of it takes the `messages.length === 0`
    // branch, and that branch used to WIPE the bucket outright on a seat switch.
    // The first turn of a new conversation is therefore the case most likely to
    // lose its indicators, and the case where "the database has nothing" is
    // exactly true rather than merely stale.
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>
    fetchMock.mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('/chat/thread/')) {
        const agent = new URL(url, 'http://localhost').searchParams.get('agent') ?? 'codey'
        // Stewie has history; Codey is the fresh conversation.
        return okJson(
          agent === 'codey'
            ? { agent_id: agent, conversation_id: 'agt-codey', messages: [], summaries: [] }
            : threadFor(agent),
        )
      }
      return okJson({
        data: [
          { id: 'codey', name: 'Codey', description: 'Code assistant' },
          { id: 'stewie', name: 'Stewie', description: 'Helpful agent' },
        ],
      })
    })

    renderSwitchable()
    await openSocket()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-live-5', 'codey')
    await startLiveReply(liveId)
    await waitFor(() => expect(liveRow(liveId)).not.toBeNull())

    await goTo('stewie')
    await goTo('codey')

    await waitFor(() => expect(screen.getByRole('link', { name: 'Go Codey' })).toBeInTheDocument())
    expect(liveRow(liveId)).not.toBeNull()
    expect(liveRow(liveId)?.querySelector('[data-testid="composer-working-indicator"]')).not.toBeNull()
  })

  it('leaves a seat that never streamed completely alone, even with a peer turn running', async () => {
    // Stewie streams nothing of its own. A Codey turn running in another
    // conversation must not put anything on Stewie's screen: no row, no
    // indicator, and no first-token "working" row either — the last one is the
    // version that would look like Stewie was working when it is idle.
    renderSwitchable()
    await openSocket()
    await goTo('stewie')
    expect(await screen.findByText('prior answer stewie')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-live-4', 'codey')
    await waitFor(() => {
      expect(screen.getByText('prior answer stewie')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('composer-working-indicator')).toBeNull()
    expect(screen.queryByTestId('agent-row-running')).toBeNull()
  })
})

/**
 * The same SEAT, two conversations — where a seat-scoped liveness rule is wrong.
 *
 * The counterexample, in the order it happens: you leave conversation A with its
 * reply streaming; A's turn finishes while you are away; the same bot starts its
 * NEXT turn, in conversation B. Ask "is this seat busy?" and the answer is yes.
 * Ask "is a turn running in A?" and the answer is no, and the difference is a
 * live row: restoring A's abandoned streaming row on the strength of B's turn
 * puts back a spinner whose turn ended and whose bookend has already been
 * delivered.
 *
 * Both conversations belong to ONE seat on purpose — `?session=` gives the same
 * blueprint two server conversations, so the two buckets differ while the seat
 * does not. That is the only arrangement in which the seat check cannot rescue
 * the conversation check, and it is why the two are asserted on the same
 * registry entry rather than as separate lookups.
 */
describe('one seat, two conversations (navigate between ?session= threads)', () => {
  const SEAT = 'codey'
  const CONV_A = 'session-alpha'
  const CONV_B = 'session-beta'

  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    __resetRailPreviewScopeForTests(OWNER)
    resetConversationThreads()
    resetTurnRegistry()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          const params = new URL(url, 'http://localhost').searchParams
          const agent = params.get('agent') ?? SEAT
          const conv = params.get('conversation_id') || agent
          return okJson({
            agent_id: agent,
            conversation_id: conv,
            messages: [
              { role: 'user', content: `prior question ${conv}` },
              { role: 'assistant', content: `prior answer ${conv}` },
            ],
            summaries: [],
          })
        }
        return okJson({
          data: [
            { id: 'codey', name: 'Codey', description: 'Code assistant' },
            { id: 'stewie', name: 'Stewie', description: 'Helpful agent' },
          ],
        })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
    resetTurnRegistry()
    window.localStorage.clear()
    __resetRailPreviewScopeForTests(OWNER)
  })

  function renderTwoSessions() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={[`/chat?blueprint=${SEAT}&session=${CONV_A}`]}>
            <nav>
              <Link to={`/chat?blueprint=${SEAT}&session=${CONV_A}`}>Go Alpha</Link>
              <Link to={`/chat?blueprint=${SEAT}&session=${CONV_B}`}>Go Beta</Link>
            </nav>
            <Routes>
              <Route path="/chat" element={<ChatPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
  }

  async function goTo(label: 'Go Alpha' | 'Go Beta') {
    await act(async () => {
      fireEvent.click(screen.getByRole('link', { name: label }))
    })
  }

  it('does not restore a finished conversation from the same seat running in another', async () => {
    renderTwoSessions()
    await openSocket()
    expect(await screen.findByText(`prior answer ${CONV_A}`)).toBeInTheDocument()

    // A turn opens in A and streams.
    await deliverBookend(CONV_A, 'turn_started', 'turn-a-1', SEAT)
    await startLiveReply('message-response-in-a')
    await waitFor(() => expect(liveRow('message-response-in-a')).not.toBeNull())

    // Leave A. Its turn finishes while we are gone, and the SAME seat opens its
    // next turn in B — which is what the seat rail is now truthfully showing.
    await goTo('Go Beta')
    expect(await screen.findByText(`prior answer ${CONV_B}`)).toBeInTheDocument()
    await deliverBookend(CONV_A, 'turn_finished', 'turn-a-1', SEAT)
    await deliverBookend(CONV_B, 'turn_started', 'turn-b-1', SEAT)

    // B is genuinely working, and the SEAT is busy — which is precisely why the
    // seat-scoped question cannot be the one this merge asks.
    await waitFor(() => expect(isAgentTurnActive(SEAT)).toBe(true))
    expect(isConversationTurnActive(CONV_B, SEAT)).toBe(true)
    expect(isConversationTurnActive(CONV_A, SEAT)).toBe(false)

    // Back to A, whose turn is over. The canonical history is all that is left:
    // no resurrected streaming row, and no indicator mounted on anything.
    await goTo('Go Alpha')
    await waitFor(() => expect(screen.getByText(`prior answer ${CONV_A}`)).toBeInTheDocument())
    expect(liveRow('message-response-in-a')).toBeNull()
    expect(screen.queryByTestId('composer-working-indicator')).toBeNull()
  })

  it('still restores the conversation whose own turn is running', async () => {
    // The other half of the same pair, so the rule cannot be satisfied by
    // refusing everything: A and B both have a running turn, and each is carried
    // only by its own.
    renderTwoSessions()
    await openSocket()
    expect(await screen.findByText(`prior answer ${CONV_A}`)).toBeInTheDocument()
    await deliverBookend(CONV_A, 'turn_started', 'turn-a-2', SEAT)
    await startLiveReply('message-response-in-a2')
    await waitFor(() => expect(liveRow('message-response-in-a2')).not.toBeNull())

    await goTo('Go Beta')
    expect(await screen.findByText(`prior answer ${CONV_B}`)).toBeInTheDocument()
    // B has a live row of its own now.
    await deliverBookend(CONV_B, 'turn_started', 'turn-b-2', SEAT)
    await act(async () => {
      socket().deliver(
        `<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-in-b" class="assistant-message"></div></div>`,
      )
    })
    await waitFor(() => expect(liveRow('message-response-in-b')).not.toBeNull())

    // Neither conversation inherits the other's row.
    expect(liveRow('message-response-in-a2')).toBeNull()

    await goTo('Go Alpha')
    await waitFor(() => expect(screen.getByText(`prior answer ${CONV_A}`)).toBeInTheDocument())
    expect(liveRow('message-response-in-a2')).not.toBeNull()
    expect(liveRow('message-response-in-a2')?.querySelector('[data-testid="composer-working-indicator"]')).not.toBeNull()
    expect(liveRow('message-response-in-b')).toBeNull()

    // …and finishing one does not retire the other, because they are two turns.
    await deliverBookend(CONV_A, 'turn_finished', 'turn-a-2', SEAT)
    await goTo('Go Beta')
    await waitFor(() => expect(screen.getByText(`prior answer ${CONV_B}`)).toBeInTheDocument())
    expect(liveRow('message-response-in-b')).not.toBeNull()
  })

  it('keeps a send the server never confirmed, in an idle conversation', async () => {
    // The second counterexample, and it needs no running turn at all: the
    // operator's words did not reach the server, and the only affordance for
    // sending them again lives on that row. Gating it on the assistant being busy
    // deleted it from every quiet conversation — which is where a failed send
    // usually is found.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      renderTwoSessions()
      await openSocket()
      expect(await screen.findByText(`prior answer ${CONV_A}`)).toBeInTheDocument()

      // A send that leaves and is never confirmed. The grace watchdog is the
      // existing mechanism that decides this, and it fires precisely when no
      // `user_echo` and no bookend arrive — which is what makes the row a resend
      // offer rather than a pending one.
      const input = screen.getByRole('textbox', { name: /message/i })
      await act(async () => {
        fireEvent.change(input, { target: { value: 'this never reached the server' } })
      })
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Enter' })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PENDING_SEND_GRACE_MS + 500)
      })
      await waitFor(() => expect(screen.getByTestId('resend-button')).toBeInTheDocument())
      // No turn is running anywhere, which is the state that used to lose it.
      expect(isAgentTurnActive(SEAT)).toBe(false)

      // Away and back.
      await goTo('Go Beta')
      expect(await screen.findByText(`prior answer ${CONV_B}`)).toBeInTheDocument()
      // The other conversation shows none of it: an echo belongs to the thread
      // that sent it.
      expect(screen.queryByText('this never reached the server')).toBeNull()
      expect(screen.queryByTestId('resend-button')).toBeNull()

      await goTo('Go Alpha')
      await waitFor(() =>
        expect(screen.getByText('this never reached the server')).toBeInTheDocument(),
      )
      // The words are still on screen AND still offer the resend: neither half of
      // the promise was dropped by the hydrate.
      expect(screen.getByTestId('resend-button')).toBeInTheDocument()
      expect(screen.queryByTestId('composer-working-indicator')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})