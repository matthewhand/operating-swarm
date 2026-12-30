/**
 * A second question gets its own reply slot, and stays clickable.
 *
 * Operator feedback (additive steering, received mid-lane)
 * -------------------------------------------------------
 * "TrueForge five-option question works, but response animation reuses question
 * speech bubble; subsequent question options inert." Root's requirement: distinct
 * question/choice history, a fresh assistant reply slot, and an independently
 * clickable second question.
 *
 * The cause, read from source rather than inferred from a screenshot
 * -----------------------------------------------------------------
 * `attachQuestionToThread` chose its host row as "the last assistant row",
 * whatever state that row was in. So the SECOND question overwrote the FIRST
 * question's `question` / `questionAnswered` on one row. Two symptoms, one root:
 *
 *   - there is no question HISTORY: question one is gone from the transcript the
 *     moment question two arrives, so the reply animation has nothing to animate
 *     but the row that already holds the bubble;
 *   - the second card can be INERT, because `QuestionCard`'s `disabled` is
 *     `questionAnswered === true || tools.some(t => t.needsApproval)`, and the
 *     reused row still carries the FIRST turn's tool chrome. A question with a
 *     five-option choice almost always arrives behind an approval tool, so the
 *     inherited `needsApproval` is what actually greys the new options out.
 *
 * The fix is to stop inheriting: a question may only be hosted on an assistant row
 * that does not already carry one. When every candidate already has, the function
 * takes the branch it already had for "no assistant row at all" and mints a fresh
 * host — so the second question arrives on a row with no question, no resolved
 * state and no tools, which is what makes it independently clickable.
 *
 * This file drives the frames through the real socket and the real dispatcher, so
 * it fails against the reusing implementation and passes against this one. It does
 * NOT claim the follow-up REPLY lands in the new slot: that depends on the server
 * opening a new assistant container for the turn after an answer, which this file
 * cannot observe and which is called out in the lane report.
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

function questionFrame(id: string, ask: string, choices: string[]) {
  return JSON.stringify({ type: 'user_question', id, ask, choices, other: 'Other' })
}

const cards = () => screen.queryAllByTestId('question-card')

describe('a second question in the same conversation', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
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
              { role: 'user', content: 'a prior question' },
              { role: 'assistant', content: 'a prior answer' },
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

  async function mountAndAskTwo() {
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
    expect(await screen.findByText('a prior answer')).toBeInTheDocument()

    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!
    // The reply that asks the first question.
    await act(async () => {
      ws.deliver(
        '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-q1" class="assistant-message"></div></div>',
      )
      ws.deliver(questionFrame('q-1', 'First question?', ['alpha', 'beta']))
    })
    await waitFor(() => expect(cards()).toHaveLength(1))
    // Answer it, the way the operator does.
    await act(async () => {
      ;(screen.getAllByRole('radio')[0] as HTMLButtonElement).click()
    })
    // The next turn asks again.
    await act(async () => {
      ws.deliver(questionFrame('q-2', 'Second question?', ['gamma', 'delta']))
    })
    return ws
  }

  it('keeps both questions on screen instead of replacing the first', async () => {
    await mountAndAskTwo()
    // TWO cards. Under the reusing implementation this was one: the second
    // question overwrote `question` on the row that already held the first.
    expect(cards()).toHaveLength(2)
    expect(screen.getByText('First question?')).toBeInTheDocument()
    expect(screen.getByText('Second question?')).toBeInTheDocument()
    // Each card is its own question, addressed by its own id — which is what makes
    // the history inspectable rather than a single mutable field.
    expect(cards()[0]).toHaveAttribute('data-question-id', 'q-1')
    expect(cards()[1]).toHaveAttribute('data-question-id', 'q-2')
    expect(
      document.querySelectorAll('[data-question-id]').length,
      'a question id that no element carries cannot be correlated',
    ).toBe(2)
  })

  it('leaves the second question independently clickable', async () => {
    const ws = await mountAndAskTwo()
    const second = cards()[1]!
    // Not disabled. The reusing implementation hosted question two on the row that
    // already held question one's resolved state and its tool chrome, and
    // `QuestionCard` reads `disabled` off exactly that.
    expect(second).not.toHaveClass('os-question-card--answered')
    for (const choice of second.querySelectorAll('[role="radio"]')) {
      expect(choice).not.toBeDisabled()
    }
    // And clicking it actually sends the answer frame for the SECOND question,
    // addressed by its own id — not the first question's. Every `question_answer`
    // on the wire is inspected rather than "the last frame", because what matters
    // is which id was answered, not what else the socket happened to send after.
    // The id field is `id` — that is the frame `buildQuestionAnswerFrame` builds,
    // so a rename there would fail this rather than silently pass.
    await act(async () => {
      ;(second.querySelectorAll('[role="radio"]')[1] as HTMLButtonElement).click()
    })
    const frames = (ws.send as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((call) => {
        try {
          return JSON.parse(String(call[0])) as Record<string, unknown>
        } catch {
          return null
        }
      })
      .filter((frame): frame is Record<string, unknown> => frame?.type === 'question_answer')
    expect(frames.map((frame) => frame.id)).toEqual(['q-1', 'q-2'])
    expect(frames.at(-1)?.answer).toBe('delta')
    // The FIRST card is now the answered one, and only the first: answering the
    // second question must not grey out the history above it twice.
    expect(cards()[0]).toHaveClass('os-question-card--answered')
  })
  it('does not present a managed answer as accepted before the exact server receipt', async () => {
    const ws = await mountAndAskTwo()
    await act(async () => {
      ws.deliver(JSON.stringify({type:'user_question',id:'ask-unique',ask:'Managed?',choices:['yes','no'],other:'Other',managed:true,turn_id:'turn-proof',agent_id:'codey'}))
    })
    const card = cards().find(card => card.getAttribute('data-question-id') === 'ask-unique')!
    expect(card).toBeTruthy()
    await act(async () => {
      ;(card.querySelector('[role="radio"]') as HTMLButtonElement).click()
    })
    expect(card).toHaveTextContent('Awaiting confirmation')
    expect(card).not.toHaveTextContent('Answered')
    await act(async () => {
      ws.deliver(JSON.stringify({type:'question_settled',id:'wrong',state:'answered',resume:true,turn_id:'turn-proof'}))
    })
    expect(card).toHaveTextContent('Awaiting confirmation')
    await act(async () => {
      ws.deliver(JSON.stringify({type:'question_settled',id:'ask-unique',state:'answered',resume:true,turn_id:'turn-proof'}))
    })
    expect(card).toHaveTextContent('Answered')
    expect(card.querySelector('[role="radio"]')).toBeDisabled()
    await act(async () => {
      ws.deliver(JSON.stringify({type:'user_question',id:'ask-next',ask:'Cancel me?',choices:['yes','no'],other:'Other',managed:true,turn_id:'turn-next',agent_id:'codey'}))
    })
    const cancel = cards().find(card => card.getAttribute('data-question-id') === 'ask-next')!
    await act(async () => {
      ;(Array.from(cancel.querySelectorAll('button')).find(btn=>btn.textContent==='Cancel question') as HTMLButtonElement).click()
    })
    expect(cancel).toHaveTextContent('Awaiting confirmation')
    expect(ws.send.mock.calls.some(call => String(call[0]).includes('"type":"question_cancel"') && String(call[0]).includes('"id":"ask-next"'))).toBe(true)
    await act(async () => {
      ws.deliver(JSON.stringify({type:'question_settled',id:'ask-next',state:'cancelled',resume:true,turn_id:'turn-next'}))
    })
    expect(cancel).toHaveTextContent('Cancelled')
    expect(cancel.querySelector('[role="radio"]')).toBeDisabled()
  })

})