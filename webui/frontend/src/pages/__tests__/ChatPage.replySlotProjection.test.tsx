/**
 * The reply after an answer animates in a NEW bubble.
 *
 * What the operator reported, and what was still missing after the first fix
 * -----------------------------------------------------------------------
 * "TrueForge five-option question works, but response animation reuses question
 * speech bubble; subsequent question options inert."
 *
 * The first fix in this lane stopped the second question from OVERWRITING the
 * first: a question now takes a row of its own, so both cards survive and both stay
 * clickable. Root's review of that result was precise — it "proves the inert second
 * card but does not complete the first request: first answer must animate in a NEW
 * reply bubble" — and named the tempting wrong answer: "do not declare it blocked
 * merely because backend container id is reused".
 *
 * The measurement that settles it
 * ------------------------------
 * Read from the server rather than inferred from a screenshot:
 *
 *   - `consumers.py::_run_chat_turn_body` mints `message-response-<uuid>` ONCE per
 *     turn and sends it as the container BEFORE dispatching the run.
 *   - `stubs_mixin.respond_with_blueprint` appends every streamed piece into that
 *     same container and the final replaces it with the WHOLE turn.
 *   - `consumers.py::elicit_user_question` awaits a `question_answer` frame INSIDE
 *     that run — the pause does not end the turn and does not open a new container.
 *
 * So one container really does carry the text before the question, the question's
 * moment, and the reply after the answer. That is a fact about the PROTOCOL, and it
 * is also true of every other assistant row in the product, which is why the fix
 * cannot be "make the server send a second container".
 *
 * But a container being one message was never the same claim as it being one
 * BUBBLE. Row identity in the transcript WAS container identity, and that is the
 * actual defect: the reply had nowhere to go but the question's own row.
 *
 * The fix under test
 * ------------------
 * `features/chat/responseSlots` projects one container onto more than one bubble:
 *
 *   slice 1   the text said before the question  (frozen, keeps its own text)
 *   question  the question, as its own historical row
 *   slice 2   the reply after the answer         (a fresh response slot)
 *
 * All three carry the same `containerId`, so the backend still owns one message and
 * still sends one final. No protocol change, no second conversation store, and the
 * cumulative final is SPLIT across the slices by its head rather than copied.
 *
 * Every case below drives REAL server frames — the actual OOB container HTML, the
 * actual `beforeend:#<id>` chunk append, the actual `hx-swap-oob="true"` final
 * replacement, the actual `user_question` JSON — through the real socket, the real
 * parser and the real dispatcher, and answers by CLICKING the card's own buttons.
 * Nothing here asserts on source text.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { resetTurnRegistry } from '../../lib/agentTurns'

type WsHandler = ((ev?: Event) => void) | null

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSED = 3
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

/* ── the real wire shapes, copied from what the server actually sends ─────── */

/** `system_message.html`: the container, appended to `#message-list`. */
const containerFrame = (id: string) =>
  `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message add-loading-dots mb-2"></div></div>`

/** `_oob_append_html`: one streamed piece, appended into the container. */
const chunkFrame = (id: string, text: string) =>
  `<div hx-swap-oob="beforeend:#${id}">${text}</div>`

/** The final replacement of the container: the WHOLE turn, cumulatively. */
const finalFrame = (id: string, text: string, producedBy = 'codey') =>
  `<div id="${id}" class="assistant-message chatbot-text" hx-swap-oob="true" data-produced-by="${producedBy}">${text}</div>`

/** `ask_user.question_event` as JSON, the way `emit_tool_event` sends it. */
const questionFrame = (id: string, ask: string, choices: string[]) =>
  JSON.stringify({ type: 'user_question', id, ask, choices, other: 'Other', agent_id: 'codey' })

/* ── what the assertions read ─────────────────────────────────────────────── */

const cards = () => screen.queryAllByTestId('question-card')
/** The row element a question card is rendered in — its BUBBLE's row. */
const rowOf = (el: Element) => el.closest('[data-message-key]') as HTMLElement
/** Every assistant row key currently on screen, in order. */
const rowKeys = () =>
  Array.from(document.querySelectorAll('[data-message-key]')).map((row) =>
    row.getAttribute('data-message-key'),
  )

const questionFramesSent = (ws: MockWebSocket) =>
  (ws.send as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((call) => {
      try {
        return JSON.parse(String(call[0])) as Record<string, unknown>
      } catch {
        return null
      }
    })
    .filter((frame): frame is Record<string, unknown> => frame?.type === 'question_answer')

describe('the reply after an answer lands in a new bubble', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    /* Show tokens as they arrive.
     *
     * This is the operator's own setting, not a test convenience: "Stream replies"
     * is off by default because partial markdown is easy to mangle
     * (`lib/streamReplies`), and with it off a streaming bubble renders
     * `LoadingDots` INSTEAD of its text. Since the defect under test is which
     * BUBBLE the text animates in, the text has to be on screen to observe it — so
     * the preference is turned on here exactly as the operator who reported it has
     * it. Every assertion below about a mid-flight reply therefore reads a real
     * rendered prefix, not the loading affordance. */
    window.localStorage.setItem('os.streamReplies', '1')
    resetConversationThreads()
    resetTurnRegistry()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return okJson({
            agent_id: 'codey',
            conversation_id: 'agt-codey',
            messages: [
              { role: 'user', content: 'set up the deploy' },
              { role: 'assistant', content: 'ready when you are' },
            ],
            summaries: [],
          })
        }
        return okJson({ data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }] })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
    resetTurnRegistry()
    window.localStorage.clear()
  })

  /** One container id: the run never ends, so it never gets a second one. */
  const CONTAINER = 'message-response-turn1'

  async function mount() {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ToastProvider>
          <MemoryRouter initialEntries={['/chat?blueprint=codey']}>
            <ChatPage />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })
    expect(await screen.findByText('ready when you are')).toBeInTheDocument()
    return MockWebSocket.instances[MockWebSocket.instances.length - 1]!
  }

  /** The operator's exact path: a lead-in, then the five-option question. */
  async function askFiveOptions(ws: MockWebSocket) {
    await act(async () => {
      ws.deliver(containerFrame(CONTAINER))
      ws.deliver(chunkFrame(CONTAINER, 'I can set that up. '))
      ws.deliver(questionFrame('q1', 'Which profile?', ['staging', 'canary', 'prod', 'eu', 'us']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
  }

  const clickChoice = async (card: Element, label: string) => {
    const choice = Array.from(card.querySelectorAll('[role="radio"]')).find(
      (node) => node.textContent?.includes(label),
    )
    expect(choice, `no choice labelled ${label}`).toBeTruthy()
    await act(async () => {
      ;(choice as HTMLButtonElement).click()
    })
  }

  it('animates the reply in its own bubble while the question card stays put', async () => {
    const ws = await mount()
    await askFiveOptions(ws)

    const questionRow = rowOf(cards()[0]!)
    // The lead-in the run streamed BEFORE asking is on its own row, and the
    // question is on a different one. Under the grafting implementation these were
    // the same row — which is exactly why the reply had nowhere else to go.
    expect(questionRow).not.toBeNull()
    expect(screen.getByText(/I can set that up\./)).toBeInTheDocument()
    expect(rowOf(screen.getByText(/I can set that up\./))).not.toBe(questionRow)

    // Answer, the way the operator does: click the first option on the card.
    await clickChoice(cards()[0]!, 'staging')

    // The run continues on the SAME container — no `assistant_start`, no second
    // container id, exactly as `elicit_user_question` behaves.
    await act(async () => {
      ws.deliver(chunkFrame(CONTAINER, 'Deploying to staging now.'))
    })

    // THE REGRESSION. The reply is on its own row, and that row is not the row the
    // question was asked in. Under the grafting implementation the reply text was
    // appended to the question's own row, which is the reported "response animation
    // reuses question speech bubble".
    const replyRow = rowOf(screen.getByText(/Deploying to staging now\./))
    expect(replyRow).not.toBeNull()
    expect(replyRow).not.toBe(questionRow)

    // The question card is unmoved: same row, still the same card, still showing
    // what it asked. A reply that moves the question is not a new bubble, it is the
    // question rewritten.
    expect(cards()).toHaveLength(1)
    expect(rowOf(cards()[0]!)).toBe(questionRow)
    expect(screen.getByText('Which profile?')).toBeInTheDocument()

    // And the two rows are distinct entries, so React is not silently re-keying one
    // node into the other — the history is inspectable by row key.
    const keys = rowKeys()
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('splits the cumulative final across the slices instead of repeating it', async () => {
    const ws = await mount()
    await askFiveOptions(ws)
    await clickChoice(cards()[0]!, 'staging')
    await act(async () => {
      ws.deliver(chunkFrame(CONTAINER, 'Deploying to staging now.'))
    })

    // The final is the WHOLE turn — lead-in plus reply — because the server
    // replaces the one container with everything the run wrote. Handing that to the
    // last slice verbatim would reprint the lead-in.
    const whole = 'I can set that up. Deploying to staging now.'
    await act(async () => {
      ws.deliver(finalFrame(CONTAINER, whole))
    })

    // Each slice shows its own share, once.
    expect(screen.getAllByText(/I can set that up\./)).toHaveLength(1)
    expect(screen.getAllByText(/Deploying to staging now\./)).toHaveLength(1)
    // Neither row is still streaming, and the card is untouched by the final.
    expect(cards()[0]).toBeInTheDocument()
    expect(rowOf(cards()[0]!)?.querySelector('[data-testid="composer-working-indicator"]')).toBeNull()
  })

  it('keeps a second question clickable and correlates each answer to its own card', async () => {
    const ws = await mount()
    await askFiveOptions(ws)
    await clickChoice(cards()[0]!, 'staging')
    await act(async () => {
      ws.deliver(chunkFrame(CONTAINER, 'Deployed. One more thing. '))
      // The SAME run asks again — still no second container.
      ws.deliver(questionFrame('q2', 'And which region?', ['eu', 'us']))
    })
    await waitFor(() => expect(cards()).toHaveLength(2))

    const second = cards()[1]!
    for (const choice of second.querySelectorAll('[role="radio"]')) {
      expect(choice).not.toBeDisabled()
    }
    await clickChoice(second, 'eu')

    // Exactly two answers went out, each addressed to the question it came from.
    // Inspecting every `question_answer` on the wire rather than "the last frame",
    // because what matters is WHICH id was answered.
    const answers = questionFramesSent(ws)
    expect(answers.map((frame) => [frame.id, frame.answer])).toEqual([
      ['q1', 'staging'],
      ['q2', 'eu'],
    ])
    // Both are answered — the first by `staging` above, the second by `eu` — and
    // each was greyed by ITS OWN click. Two answers going out with the right ids is
    // the correlation; two answered cards is the absence of the cross-talk that
    // made the second card inert in the first place.
    expect(cards()[0]).toHaveClass('os-question-card--answered')
    expect(second).toHaveClass('os-question-card--answered')
    // And they are still two cards, still separately addressable.
    expect(cards()).toHaveLength(2)
  })

  it('treats a replayed question frame as the same question, not a new card', async () => {
    const ws = await mount()
    await askFiveOptions(ws)
    await clickChoice(cards()[0]!, 'staging')

    // A reconnect that re-opens the paused run redelivers the frame it already
    // sent. Two cards for one question would offer the operator the same decision
    // twice and answer whichever they clicked.
    await act(async () => {
      ws.deliver(questionFrame('q1', 'Which profile?', ['staging', 'canary', 'prod', 'eu', 'us']))
    })
    expect(cards()).toHaveLength(1)

    // And the answer row must not be re-opened by the replay either: the run is
    // already past the question.
    const answers = questionFramesSent(ws)
    expect(answers.map((frame) => frame.id)).toEqual(['q1'])
  })

  it('routes an answer to the card that was clicked, by question id', async () => {
    // Two cards for questions that happen to share an id — the `ask_user` per-run
    // numbering. `answerQuestion` addresses the row by the question's own id, and
    // this asserts that end to end: the frame is addressed to the id, and the card
    // that greys is the one the operator clicked, not merely the first one found.
    const ws = await mount()
    await act(async () => {
      ws.deliver(containerFrame(CONTAINER))
      ws.deliver(questionFrame('shared', 'First ask?', ['one', 'two']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
    await act(async () => {
      ws.deliver(containerFrame('message-response-turn2'))
      // Something said BEFORE the question, so this container's first slice keeps
      // its text and survives. That matters for what follows: the reply slot must be
      // a NEW row of that container, not the row that already holds the pre-question
      // text.
      ws.deliver(chunkFrame('message-response-turn2', 'Checking regions. '))
      ws.deliver(questionFrame('shared', 'Second ask?', ['three', 'four']))
    })
    await waitFor(() => expect(cards()).toHaveLength(2))

    const second = cards()[1]!
    await clickChoice(second, 'three')

    // The wire frame carries the id the card offered...
    expect(questionFramesSent(ws).map((f) => [f.id, f.answer])).toEqual([['shared', 'three']])
    // ...and the card that changed state is the SECOND one. Addressing the row by
    // its own React key instead would grey the first card and leave the clicked one
    // live, which is the cross-talk this projection exists to remove.
    expect(second).toHaveClass('os-question-card--answered')
    expect(cards()[0]).not.toHaveClass('os-question-card--answered')

    // The reply slot opened AT THE ANSWER, on the container the clicked question
    // interrupted — before a single reply byte exists. That timing is what
    // distinguishes "the answer resolved to this question's row" from "a slot
    // appeared later and happens to be on the right container": only resolving the
    // answer to the right row can know which container to open now.
    const slot = document.querySelector(
      '[data-message-key="message-response-turn2~2"] [data-testid="composer-working-indicator"]',
    )
    expect(slot, 'the answer opened no reply slot on its own container').not.toBeNull()

    await act(async () => {
      ws.deliver(chunkFrame('message-response-turn2', 'Region set to eu.'))
    })
    const replyRow = rowOf(screen.getByText(/Region set to eu\./))
    // The reply is its own slice of the SECOND container, and it is not the row that
    // holds the text said before its question.
    expect(replyRow.getAttribute('data-message-key')).toBe('message-response-turn2~2')
    expect(rowOf(screen.getByText(/Checking regions\./)).getAttribute('data-message-key')).toBe(
      'message-response-turn2',
    )
    expect(rowOf(cards()[0]!)).not.toBe(replyRow)
  })

  it('asks for the same question twice with the same payload across two runs', async () => {
    // `ask_user` numbers per RUN, so two runs can legitimately both ask `q1` with
    // byte-identical content. Collapsing on payload alone would swallow the second
    // one and leave the operator looking at a card for a run that has moved on.
    const ws = await mount()
    await act(async () => {
      ws.deliver(containerFrame(CONTAINER))
      ws.deliver(questionFrame('q1', 'Which profile?', ['staging', 'canary']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
    await clickChoice(cards()[0]!, 'staging')
    await act(async () => {
      ws.deliver(finalFrame(CONTAINER, 'Deployed.'))
      // A later run, same id, same words.
      ws.deliver(containerFrame('message-response-turn2'))
      ws.deliver(questionFrame('q1', 'Which profile?', ['staging', 'canary']))
    })
    await waitFor(() => expect(cards()).toHaveLength(2))
    // The second card is answerable and its answer goes out as a second frame.
    for (const choice of cards()[1]!.querySelectorAll('[role="radio"]')) {
      expect(choice).not.toBeDisabled()
    }
    await clickChoice(cards()[1]!, 'canary')
    expect(questionFramesSent(ws).map((f) => [f.id, f.answer])).toEqual([
      ['q1', 'staging'],
      ['q1', 'canary'],
    ])
  })

  it('leaves the card reachable when the answer could not be sent', async () => {
    // A `question_answer` frame that never reached the socket resolves nothing
    // server-side, so the seat is still blocked on the operator. Greying the card
    // and opening a reply slot for it would be the success animation for a decision
    // that went nowhere.
    const ws = await mount()
    await act(async () => {
      ws.deliver(containerFrame(CONTAINER))
      ws.deliver(questionFrame('q-1', 'Which profile?', ['staging', 'canary']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
    const card = cards()[0]!
    const keysBefore = rowKeys()

    // The socket is gone when the operator answers. Closed the way the transport
    // actually reports it — `onclose` on the mux socket, which is what drives
    // `spaSocket`'s status and therefore the adapter the chat sends through.
    for (const instance of MockWebSocket.instances) {
      instance.readyState = MockWebSocket.CLOSED
      instance.onclose?.(new CloseEvent('close'))
    }
    await clickChoice(card, 'staging')

    // Nothing went out, and nothing about the question changed.
    expect(questionFramesSent(ws)).toHaveLength(0)
    expect(cards()[0]).not.toHaveClass('os-question-card--answered')
    for (const choice of card.querySelectorAll('[role="radio"]')) {
      expect(choice).not.toBeDisabled()
    }
    expect(screen.getByText('Which profile?')).toBeInTheDocument()
    // No reply slot was opened for an answer that was never sent.
    expect(rowKeys()).toEqual(keysBefore)
  })

  it('leaves the card reachable when the send throws', async () => {
    // A socket can throw on a frame it has already given up on; `readyState` said
    // OPEN a moment earlier. A throwing send is a send that did not happen.
    const ws = await mount()
    await act(async () => {
      ws.deliver(containerFrame(CONTAINER))
      ws.deliver(questionFrame('q-1', 'Which profile?', ['staging', 'canary']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
    const card = cards()[0]!
    const keysBefore = rowKeys()
    ;(ws.send as unknown as { mockImplementation: (fn: () => void) => void }).mockImplementation(
      () => {
        throw new Error('socket is gone')
      },
    )

    await clickChoice(card, 'staging')

    expect(cards()[0]).not.toHaveClass('os-question-card--answered')
    for (const choice of card.querySelectorAll('[role="radio"]')) {
      expect(choice).not.toBeDisabled()
    }
    expect(rowKeys()).toEqual(keysBefore)
  })

  it('distinguishes a genuinely new question that reuses an id', async () => {
    // `ask_user` numbers questions per RUN, so `q1` legitimately arrives again in
    // a later run. Collapsing on the id alone would swallow a real question and
    // leave the operator with a card that cannot be answered.
    const ws = await mount()
    await act(async () => {
      ws.deliver(containerFrame(CONTAINER))
      ws.deliver(questionFrame('q1', 'Which profile?', ['staging', 'canary']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
    await clickChoice(cards()[0]!, 'staging')
    await act(async () => {
      ws.deliver(finalFrame(CONTAINER, 'Done.'))
      // A later run, same id, different question.
      ws.deliver(containerFrame('message-response-turn2'))
      ws.deliver(questionFrame('q1', 'Which region?', ['eu', 'us']))
    })
    await waitFor(() => expect(cards()).toHaveLength(2))
    expect(cards()[1]).toHaveAttribute('data-question-id', 'q1')
    expect(screen.getByText('Which region?')).toBeInTheDocument()
  })

  it('does not let the reply slot swallow a following turn', async () => {
    const ws = await mount()
    await askFiveOptions(ws)
    await clickChoice(cards()[0]!, 'staging')
    await act(async () => {
      ws.deliver(chunkFrame(CONTAINER, 'Deploying.'))
      ws.deliver(finalFrame(CONTAINER, 'I can set that up. Deploying.'))
    })
    // A brand new turn gets its own container and its own row.
    await act(async () => {
      ws.deliver(containerFrame('message-response-turn2'))
      ws.deliver(chunkFrame('message-response-turn2', 'Next question: hello'))
      ws.deliver(finalFrame('message-response-turn2', 'Next question: hello'))
    })
    const keys = rowKeys()
    expect(keys).toContain(CONTAINER)
    expect(keys).toContain('message-response-turn2')
    // The first turn's slices are untouched by it: still one lead-in, one card,
    // and its reply still in its own bubble.
    expect(screen.getAllByText(/I can set that up\./)).toHaveLength(1)
    expect(screen.getAllByText(/Deploying\./)).toHaveLength(1)
    expect(screen.getByText(/Next question: hello/)).toBeInTheDocument()
    expect(cards()).toHaveLength(1)
  })
})