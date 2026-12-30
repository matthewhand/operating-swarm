/**
 * Leave immediately after Send, before any assistant frame, and the turn is still
 * there when you come back.
 *
 * The gap this closes, and why the earlier fix did not
 * ---------------------------------------------------
 * Root's review of the first pass in this lane: the hydrate merge restored a live
 * row across a navigation, but only if a row EXISTED to restore. Between pressing
 * Send and the server's first frame there is no assistant row — the only record of
 * the send was `awaitingAssistant`, a page-level boolean that the #229 reset effect
 * clears on every `threadKey`/`conversationId` change. So the operator's exact
 * sequence — Send, click away, click back — landed on a seat that looked idle while
 * the turn was genuinely running server-side. That window is the whole of the
 * report's "leaving immediately after Send before any assistant chunk".
 *
 * What closes it, using owners that already exist
 * -----------------------------------------------
 * Two halves, neither of them a new store:
 *
 *   1. `submitUserText` opens the RESPONSE SLOT at Send (`features/chat/
 *      responseSlots.openSlotKey`): an assistant row with no text and
 *      `streaming: true`. It is the empty bubble the server itself sends one frame
 *      later, with its clock stamped at Send, and `assistant_start` ADOPTS it
 *      instead of appending a second row — so there is one row, not two, and the
 *      row's key is the server's container id once the server names it. Nothing is
 *      fabricated: the slot holds no text.
 *
 *   2. The indicator reads `liveThreadMerge.conversationTurnIsActive` — this
 *      thread's OWN bucket holding a live row AND the turn registry (`lib/
 *      agentTurns`, fed by the whole-SPA mux tap) holding a running turn that is
 *      recorded against THIS conversation and belongs to this seat. The response
 *      slot is the bucket half from the moment Send returns; the registry half is
 *      what knows about work that happened while this chat was not on screen.
 *
 * The conjunction is what makes it safe rather than merely convenient, and each
 * half vetoes a different failure:
 *
 *   - a turn that ENDED, was CANCELLED, or was disconnected while the operator was
 *     elsewhere must not come back as a spinner. `turn_finished` retires the
 *     registry entry, and the registry is the only liveness input — so all three
 *     cases fall out of the same bookend, and no separate "did I cancel?" flag has
 *     to be kept in step with it;
 *   - a PEER thread must not inherit the spinner, and neither must ANOTHER
 *     CONVERSATION OF THIS SAME SEAT. The registry records the conversation each
 *     bookend was addressed to — the mux tags every `spa.frame` with it, and a
 *     chat's own socket knows the conversation it subscribed to — so the question
 *     is asked about a conversation rather than about a seat. Asking about the
 *     seat restores a row whose turn finished the moment this seat began its next
 *     one elsewhere.
 *
 * The cases below are the ones where being wrong is worse than the bug being fixed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { resetTurnRegistry } from '../../lib/agentTurns'
import { PENDING_SEND_GRACE_MS } from '../../lib/pendingSends'

/** `system_message.html`: the container, appended to `#message-list`. */
const containerFrame = (id: string) =>
  `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message add-loading-dots mb-2"></div></div>`

/** `_oob_append_html`: one streamed piece, appended into the container. */
const chunkFrame = (id: string, text: string) =>
  `<div hx-swap-oob="beforeend:#${id}">${text}</div>`

/** `ask_user.question_event` as JSON, the way `emit_tool_event` sends it. */
const questionFrame = (id: string, ask: string, choices: string[]) =>
  JSON.stringify({ type: 'user_question', id, ask, choices, other: 'Other', agent_id: 'codey' })

const cards = () => screen.queryAllByTestId('question-card')
const rowOf = (el: Element) => el.closest('[data-message-key]') as HTMLElement

async function clickChoice(card: Element, label: string) {
  const choice = Array.from(card.querySelectorAll('[role="radio"]')).find((node) =>
    node.textContent?.includes(label),
  )
  expect(choice, `no choice labelled ${label}`).toBeTruthy()
  await act(async () => {
    ;(choice as HTMLButtonElement).click()
  })
}

const questionAnswers = () =>
  (socket().send as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((call) => {
      try {
        return JSON.parse(String(call[0])) as Record<string, unknown>
      } catch {
        return null
      }
    })
    .filter((frame): frame is Record<string, unknown> => frame?.type === 'question_answer')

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

const CONTAINER = 'message-response-after-send'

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

/**
 * A real `spa.frame` envelope — the shape the whole-SPA mux puts on the wire.
 *
 * Bookends travel as frames addressed to a conversation, because that envelope
 * is the only place the client learns which conversation a turn belongs to. A
 * bookend handed straight to the registry would arrive with no conversation
 * attached and would prove nothing about the correlation the hydrate asks about.
 */
function envelope(conversationId: string, frame: Record<string, unknown>): string {
  return JSON.stringify({ kind: 'spa.frame', conversationId, data: JSON.stringify(frame) })
}

/**
 * One turn bookend on the socket. A conversation this page has navigated away
 * from is still addressable: the mux keeps the server session sticky and tags its
 * frames, so a background turn's bookend is folded without re-subscribing.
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
function convFor(agent: string): string {
  const frames = MockWebSocket.instances.flatMap(ws =>
    ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)))
  )
  const frame = frames.reverse().find(item => item.kind === 'subscribe' && item.blueprint === agent)
  if (!frame?.conversationId) throw new Error(`No subscription for ${agent}`)
  return frame.conversationId
}

const liveRow = (key: string) =>
  document.querySelector(`[data-message-key="${key}"]`) as HTMLElement | null

/** Assistant rows only — a hydrated history row is an assistant row too. */
const assistantRows = () =>
  Array.from(document.querySelectorAll('[data-message-key]')).filter(
    (row) => row.querySelector('[data-message-role="assistant"]') !== null,
  )

/**
 * Rows the LIVE turn owns, as opposed to committed history.
 *
 * A live assistant row is one the indicator is mounted on — the eye-dots are the
 * existing definition of "this turn is still moving" (`ChatMessageList`'s
 * `isStreamingAssistant`), so this reads the product's own signal rather than
 * re-deriving it from row keys.
 */
const liveAssistantRows = () =>
  assistantRows().filter((row) => row.querySelector('[data-testid="composer-working-indicator"]'))

const workingIndicators = () => screen.queryAllByTestId('composer-working-indicator')

async function goTo(seat: 'codey' | 'stewie') {
  await act(async () => {
    fireEvent.click(screen.getByRole('link', { name: seat === 'codey' ? 'Go Codey' : 'Go Stewie' }))
  })
}

/** Press Send and stop there — no `assistant_start`, no chunk, nothing. */
async function sendAndStop() {
  const input = await screen.findByRole('textbox', { name: /message/i })
  await act(async () => {
    fireEvent.change(input, { target: { value: 'do the thing' } })
  })
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' })
  })
  // The send frame really went out — otherwise this file would be testing a
  // composer that never submitted anything.
  const sends = (socket().send as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((call) => String(call[0]))
    .filter((frame) => frame.includes('do the thing'))
  expect(sends.length).toBeGreaterThan(0)
}

describe('leaving immediately after Send, before any assistant frame', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    /* Show tokens as they arrive — the operator's own setting
     * (`lib/streamReplies`), off by default because partial markdown is easy to
     * mangle. With it off a live bubble renders `LoadingDots` INSTEAD of its text,
     * and a case about which bubble a reply animates in cannot read it. */
    window.localStorage.setItem('os.streamReplies', '1')
    resetConversationThreads()
    resetTurnRegistry()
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
  })

  it('shows the turn is running when you come back, with no frame having arrived', async () => {
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()

    // The turn opens server-side. `turn_started` is the bookend that precedes the
    // container frame, so this is the state the operator is in during the window:
    // the run is registered and nothing has been rendered yet. It arrives as a
    // frame addressed to this conversation, which is what lets the return below
    // tell this conversation's run from any other.
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-send-1', 'codey')
    await sendAndStop()

    // Before leaving: a slot is open, so something is already working.
    expect(liveAssistantRows().length).toBeGreaterThan(0)
    expect(workingIndicators().length).toBeGreaterThan(0)

    await goTo('stewie')
    // Stewie is idle and must show nothing of Codey's turn.
    expect(workingIndicators()).toHaveLength(0)
    expect(screen.queryByText('do the thing')).toBeNull()

    await goTo('codey')
    await waitFor(() => expect(screen.getByText('do the thing')).toBeInTheDocument())
    // Back with the turn STILL running: the indicator is still on screen and the
    // pending echo survived. Under the page-boolean-only implementation this is
    // where the seat showed idle.
    expect(workingIndicators().length).toBeGreaterThan(0)
    // Exactly one assistant row for the live slot — a hydrate that ran on return
    // must not have doubled it.
    expect(liveAssistantRows()).toHaveLength(1)
  })

  it('adopts the slot the server opens, so the container is one row', async () => {
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-send-2', 'codey')
    await sendAndStop()
    const before = liveAssistantRows().length

    // The server names its container one frame later.
    await act(async () => {
      socket().deliver(
        `<div id="message-list" hx-swap-oob="beforeend"><div id="${CONTAINER}" class="assistant-message"></div></div>`,
      )
    })
    // ADOPTED, not appended: still one live assistant row, and it is addressed by
    // the server's container id from here on.
    expect(liveAssistantRows()).toHaveLength(before)
    expect(liveRow(CONTAINER)).not.toBeNull()
    await act(async () => {
      socket().deliver(`<div hx-swap-oob="beforeend:#${CONTAINER}">working on it</div>`)
    })
    // The final makes the streamed text a committed part of the row, so this reads
    // it without depending on the "Stream replies" preference (off by default —
    // partial markdown is easy to mangle — and with it off a live bubble renders
    // `LoadingDots` instead of its text).
    await act(async () => {
      socket().deliver(
        `<div id="${CONTAINER}" class="assistant-message" hx-swap-oob="true">working on it</div>`,
      )
    })
    expect(screen.getByText('working on it')).toBeInTheDocument()
    expect(liveAssistantRows()).toHaveLength(0)
  })

  it('closes the slot when the turn ends without an assistant_start', async () => {
    // The mux can deliver only the final replacement partial for a turn — the SPA
    // socket path used by the session/rail tests does exactly that. The slot opened
    // at Send must then be ADOPTED by the final, not left behind streaming: an
    // adopted slot ends the turn, publishes the completion and releases the
    // composer, where an orphan would pin all three open forever.
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-send-6', 'codey')
    await sendAndStop()
    expect(liveAssistantRows()).toHaveLength(1)

    await act(async () => {
      socket().deliver(
        `<div id="${CONTAINER}" class="assistant-message" hx-swap-oob="true">all done</div>`,
      )
    })
    // One row, still the server's container, and no longer live.
    expect(assistantRows().filter((r) => r.getAttribute('data-message-key') === CONTAINER)).toHaveLength(1)
    expect(liveAssistantRows()).toHaveLength(0)
    expect(screen.getByText('all done')).toBeInTheDocument()
  })

  it('brings back a question the seat is still waiting on, and its history', async () => {
    /* The projection-aware half of the hydrate.
     *
     * A question card is deliberately NOT a streaming row — the seat waits on the
     * operator, so eye-dots on it would misreport the wait — which left the old
     * merge with nothing to carry for it. Returning to a conversation whose question
     * was still unanswered therefore dropped the card, and an answered question plus
     * the text said before it dropped with it, because those rows are frozen and
     * frozen is not live.
     *
     * The whole operator path, driven through real frames:
     *   ask → answer → the run continues and asks again → navigate away → come back
     *   → answer the SECOND question → one correlated frame each, the second reply in
     *   its own bubble, and the first question still on screen above it.
     */
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-q-1', 'codey')

    const C = 'message-response-questions'
    await act(async () => {
      socket().deliver(containerFrame(C))
      socket().deliver(chunkFrame(C, 'Checking the profile. '))
      socket().deliver(questionFrame('q-1', 'Which profile?', ['staging', 'prod']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
    await clickChoice(cards()[0]!, 'staging')

    // The same run asks again — still one container.
    await act(async () => {
      socket().deliver(chunkFrame(C, 'Staging it is. '))
      socket().deliver(questionFrame('q-2', 'Which region?', ['eu', 'us']))
    })
    await waitFor(() => expect(cards()).toHaveLength(2))
    const firstKey = rowOf(cards()[0]!).getAttribute('data-message-key')
    const secondKey = rowOf(cards()[1]!).getAttribute('data-message-key')
    expect(secondKey).not.toBe(firstKey)

    await goTo('stewie')
    expect(await screen.findByText('prior answer stewie')).toBeInTheDocument()
    // Stewie is a different conversation: nothing of Codey's question may appear
    // here, not even the second card.
    expect(cards()).toHaveLength(0)

    await goTo('codey')
    await waitFor(() => expect(cards()).toHaveLength(2))
    // Both questions are back, in order, with their own ids — the history did not
    // collapse into one row while the turn was in flight.
    expect(cards().map((card) => card.getAttribute('data-question-id'))).toEqual(['q-1', 'q-2'])
    // The same two rows, by key — the hydrate carried the projection rather than
    // minting new rows for the same questions.
    expect(rowOf(cards()[0]!).getAttribute('data-message-key')).toBe(firstKey)
    expect(rowOf(cards()[1]!).getAttribute('data-message-key')).toBe(secondKey)
    // The first stays answered and the second is still waiting: answered state is
    // not resurrected by a hydrate.
    expect(cards()[0]).toHaveClass('os-question-card--answered')
    expect(cards()[1]).not.toHaveClass('os-question-card--answered')

    // Answering the restored second card emits exactly one frame, for it.
    socket().send.mockClear()
    await clickChoice(cards()[1]!, 'eu')
    expect(questionAnswers().map((frame) => [frame.id, frame.answer])).toEqual([['q-2', 'eu']])

    // And the reply lands in its own bubble, not in either card's row.
    await act(async () => {
      socket().deliver(chunkFrame(C, 'Region set to eu.'))
    })
    const replyKey = rowOf(screen.getByText(/Region set to eu\./)).getAttribute('data-message-key')
    expect(replyKey).not.toBe(firstKey)
    expect(replyKey).not.toBe(secondKey)
    // The pre-question text is still on its own row above the first question.
    expect(screen.getByText(/Checking the profile\./)).toBeInTheDocument()
  })

  it('drops a question that was never answered once its turn is over', async () => {
    // The bound on the previous case. A question row must not be "live forever":
    // when the turn it belongs to is finished, the canonical snapshot wins and a
    // card nobody ever answered goes with it, exactly as a stale streaming row does.
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-q-2', 'codey')
    const C = 'message-response-abandoned'
    await act(async () => {
      socket().deliver(containerFrame(C))
      socket().deliver(chunkFrame(C, 'One thing first. '))
      socket().deliver(questionFrame('q-1', 'Which profile?', ['staging', 'prod']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))

    // The operator never answers; the turn ends anyway (the ask has a timeout, and
    // a cancel gives up on it), the final lands, and the bookend retires the
    // registry entry.
    await act(async () => {
      socket().deliver(
        `<div id="${C}" class="assistant-message" hx-swap-oob="true">One thing first. Moving on.</div>`,
      )
      socket().deliver(
        envelope(convFor('codey'), { type: 'turn_finished', turn_id: 'turn-q-2', agent_id: 'codey' }),
      )
    })
    await goTo('stewie')
    expect(await screen.findByText('prior answer stewie')).toBeInTheDocument()
    await goTo('codey')
    await waitFor(() => expect(screen.getByText('prior answer codey')).toBeInTheDocument())
    // The card is gone and no part of that turn is resurrected. What replaces it is
    // whatever the DATABASE now holds — this fixture's hydrate returns only the
    // committed prior exchange, so the run's own final text is absent here, which is
    // the hydrate contract (canonical rows win) rather than a claim about it.
    expect(cards()).toHaveLength(0)
    expect(liveAssistantRows()).toHaveLength(0)
    expect(screen.queryByText(/One thing first\./)).toBeNull()
  })

  it('does not come back as a spinner when the turn ended while you were away', async () => {
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-send-3', 'codey')
    await sendAndStop()

    await goTo('stewie')
    // The turn ends — cancelled, finished, or the socket died — with the bookend
    // folded by the whole-SPA tap while this chat is not on screen. The envelope
    // still names this conversation, which is why the return below can tell "this
    // turn is over" from "the seat is busy somewhere".
    await deliverBookend(convFor('codey'), 'turn_finished', 'turn-send-3', 'codey')

    await goTo('codey')
    await waitFor(() => expect(screen.getByText('prior answer codey')).toBeInTheDocument())
    // Nothing resurrected: no working indicator anywhere on this conversation, and
    // no unbound slot left mounted. The pending echo is NOT asserted to survive —
    // the server never confirmed it, so on return the canonical transcript is the
    // authority, which is the pre-existing hydrate contract. What is asserted is
    // that nothing claims a turn is running.
    expect(workingIndicators()).toHaveLength(0)
    for (const row of liveAssistantRows()) {
      expect(row.getAttribute('data-message-key') ?? '').not.toMatch(/^slot-open-/)
    }
    // A second hydrate must not change the answer either.
    await goTo('stewie')
    await goTo('codey')
    await waitFor(() => expect(screen.getByText('prior answer codey')).toBeInTheDocument())
    expect(workingIndicators()).toHaveLength(0)
  })

  it('retires the slot when the server never confirms the send', async () => {
    // The #1168 grace watchdog. It fires only when NO confirmation arrived — the
    // first `user_echo` or turn bookend clears it, and `assistant_start` adopts the
    // slot — so by the time it runs, the slot is still unbound and waiting for a
    // container that is never coming. Leaving it mounted would be a spinner with
    // nothing behind it, which the hydrate merge would then carry across a
    // navigation as though it were live work.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      renderSwitchable()
      await act(async () => {
        socket().open()
      })
      expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
      const before = liveAssistantRows().length

      await sendAndStop()
      expect(liveAssistantRows()).toHaveLength(before + 1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PENDING_SEND_GRACE_MS + 500)
      })
      // Gone: the slot and the still-pending echo, both declared lost.
      expect(liveAssistantRows()).toHaveLength(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves an idle seat alone when a peer seat has a turn in flight', async () => {
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    await goTo('stewie')
    expect(await screen.findByText('prior answer stewie')).toBeInTheDocument()
    // Codey runs in the other conversation. Stewie never streamed and never sent.
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-send-4', 'codey')
    await waitFor(() => expect(screen.getByText('prior answer stewie')).toBeInTheDocument())
    expect(workingIndicators()).toHaveLength(0)
    expect(assistantRows()).toHaveLength(1)
    expect(assistantRows()[0]?.getAttribute('data-message-key')).toBe('hist-1-assistant')
  })

  it('retires the slot when the transport drops before the server named a container', async () => {
    // The unbound slot is the one row a drop can remove outright. Freezing it
    // instead — what every other streaming row gets — would leave an assistant
    // bubble reading "(empty response)" for a turn that never produced one, on a
    // seat whose socket has already gone.
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-drop-1', 'codey')
    await sendAndStop()
    expect(liveAssistantRows()).toHaveLength(1)

    // The transport drops, the way the shared mux socket reports it.
    socket().readyState = 3
    await act(async () => {
      socket().onclose?.(new CloseEvent('close'))
    })

    // No unbound slot is left mounted, and nothing claims a turn is running.
    const unbound = Array.from(document.querySelectorAll('[data-message-key]')).filter((row) =>
      (row.getAttribute('data-message-key') ?? '').startsWith('slot-open-'),
    )
    expect(unbound).toHaveLength(0)
    expect(liveAssistantRows()).toHaveLength(0)
    // The user's own words are still on screen — the #1168 drop path fails the echo
    // for a resend rather than deleting what the operator typed. What must not
    // survive is the empty assistant bubble the drop could not resolve.
    expect(screen.getByText('do the thing')).toBeInTheDocument()
  })

  it('does not resurrect an answered question once its turn has finalised', async () => {
    // The other bound. An answered card is frontend-only state: the canonical
    // snapshot holds the finished assistant message and no question, so once the
    // turn is over the card must not be carried back as if it were live. This is
    // also the honest limit of a frontend-only projection — see the report — a real
    // reload cannot rebuild the cards, because nothing persisted them.
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    await deliverBookend(convFor('codey'), 'turn_started', 'turn-final-1', 'codey')
    const C = 'message-response-finished'
    await act(async () => {
      socket().deliver(containerFrame(C))
      socket().deliver(questionFrame('q-1', 'Which profile?', ['staging', 'prod']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
    await clickChoice(cards()[0]!, 'staging')
    // The turn finishes. The bookend has NOT been folded yet, so the registry still
    // says running — the only thing that can retire the card is the answered state.
    await act(async () => {
      socket().deliver(
        `<div id="${C}" class="assistant-message" hx-swap-oob="true">Deployed to staging.</div>`,
      )
    })

    await goTo('stewie')
    expect(await screen.findByText('prior answer stewie')).toBeInTheDocument()
    await goTo('codey')
    await waitFor(() => expect(screen.getByText('prior answer codey')).toBeInTheDocument())
    // Gone: nothing in that container is live any more.
    expect(cards()).toHaveLength(0)
    expect(liveAssistantRows()).toHaveLength(0)
  })

  it('opens no slot for a send that never reached the socket', async () => {
    // The socket is gone, so the message is queued (`submitUserText`'s
    // `status !== 'open'` branch) and returns before the slot is opened. A slot for
    // a turn that is not happening is worse than no slot: it is a spinner with
    // nothing behind it, and the hydrate merge would then carry it across a
    // navigation as though it were live work.
    renderSwitchable()
    await act(async () => {
      socket().open()
    })
    expect(await screen.findByText('prior answer codey')).toBeInTheDocument()
    const before = liveAssistantRows().length

    socket().readyState = 3
    ;(socket() as unknown as { onclose: WsHandler }).onclose?.(new Event('close'))
    const input = await screen.findByRole('textbox', { name: /message/i })
    await act(async () => {
      fireEvent.change(input, { target: { value: 'never sent' } })
    })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    // No frame went out...
    const sends = (socket().send as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((call) => String(call[0]))
      .filter((frame) => frame.includes('never sent'))
    expect(sends).toHaveLength(0)
    // ...and no slot was opened for it.
    expect(liveAssistantRows()).toHaveLength(before)
  })
})