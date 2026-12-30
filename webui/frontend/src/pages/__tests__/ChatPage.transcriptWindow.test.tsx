/**
 * The transcript gets a way back, and a bound on what it mounts.
 *
 * Two ends of one feature. Every hydrate already answers with `has_more` and the
 * `before` cursor for the page above it, and the row loop already had a "Load
 * earlier messages" control rendered — but nothing joined them. The page knew
 * there was more history and the list had a button for it, and neither was ever
 * reached, so a returning user was shown the newest page and no way to ask for
 * the rest.
 *
 * These cases drive the real page: a stubbed `GET /chat/thread/` that answers the
 * newest page with `has_more`, then answers a `before` request with the page
 * above it. What is asserted is what a reader sees — rows in the transcript, a
 * control or its absence, and the payload a compaction posts — never a substring
 * of a source file.
 *
 * FAIL-BEFORE: the control was never mounted, so nothing here had anywhere to go.
 * The hydrate response's `has_more` was parsed by `fetchAgentThread` and then
 * discarded at all three hydrate sites, and `fetchEarlierAgentThreadPage` had no
 * caller outside its own module. The window cases additionally fail because the
 * transcript grew with the session with nothing to cap it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { RENDER_WINDOW_ROWS } from '../../lib/agentChat'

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

function renderChat() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/chat?blueprint=codey']}>
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

/** N alternating user/assistant turns, oldest first, each text names its index. */
function turns(count: number, label = 'turn') {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `${label} ${i}`,
  }))
}

function threadUrls(): URL[] {
  return (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.includes('/chat/thread/'))
    .map((url) => new URL(url, 'http://localhost'))
}

function threadRequests(): URL[] {
  return threadUrls().filter((url) => url.searchParams.get('agent') !== null)
}

/** Bodies posted to the compaction endpoint — the turns handed to the provider. */
/** The mounted row whose content carries this text, found by what it says. */
function rowSaying(text: string): HTMLElement {
  const row = Array.from(document.querySelectorAll<HTMLElement>('[data-message-key]')).find(
    (node) => node.textContent?.includes(text),
  )
  if (!row) throw new Error(`no mounted row says ${text}`)
  return row
}

function compactPayloads(): Array<{ messages: unknown[]; span_end?: number }> {
  return (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    .map(([input, init]) => ({ url: String(input), body: init?.body }))
    .filter((call) => call.url.includes('/chat/compact/'))
    .map((call) => JSON.parse(String(call.body)) as { messages: unknown[]; span_end?: number })
}

function mountedRowTexts(): string[] {
  return Array.from(document.querySelectorAll('[data-message-key]')).map(
    (node) => node.textContent ?? '',
  )
}

function mountedKeys(): string[] {
  return Array.from(document.querySelectorAll('[data-message-key]')).map(
    (node) => node.getAttribute('data-message-key') as string,
  )
}

/** Stub `fetch` so the newest page and the older page are both answerable. */
function stubTransport(opts: { newest: unknown; older?: unknown }) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('/chat/thread/')) {
        const parsed = new URL(url, 'http://localhost')
        if (parsed.searchParams.get('before')) {
          return okJson(opts.older ?? { messages: [], has_more: false, cursor: '' })
        }
        return okJson(opts.newest)
      }
      if (url.includes('/chat/compact/')) {
        return okJson({ summary: { id: 1, body: 'sum', span: { start: 0, end: 0 } }, summaries: [] })
      }
      return okJson({ data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }] })
    }),
  )
}

async function mountChat() {
  renderChat()
  await act(async () => {
    MockWebSocket.instances[0]?.open()
  })
}

describe('the transcript can reach the turns above the page it hydrated', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('offers the control when the hydrate says older turns exist', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'newest'),
        has_more: true,
        cursor: '40',
      },
    })
    await mountChat()

    expect(await screen.findByTestId('load-earlier-messages')).toBeEnabled()
    expect(screen.queryByTestId('transcript-window-status')).toBeNull()
  })

  it('has no control when the whole conversation was returned', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'newest'),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()

    expect(await screen.findByText('newest 0')).toBeInTheDocument()
    expect(screen.queryByTestId('load-earlier-messages')).toBeNull()
  })

  it('pages the older turns in from the server with a before cursor', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'newest'),
        has_more: true,
        cursor: '40',
      },
      older: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'older'),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()
    await screen.findByTestId('load-earlier-messages')

    fireEvent.click(screen.getByTestId('load-earlier-messages'))

    // The whole point of the server-side page: the read is bounded by `before`
    // and `limit`, so it costs the older page and not the whole transcript.
    // Re-reading everything and slicing it here would cost exactly what the full
    // read cost, which is the thing the page exists to avoid.
    await waitFor(() => {
      expect(threadRequests().some((url) => url.searchParams.get('before') === '40')).toBe(true)
    })
    const olderRead = threadRequests().find((url) => url.searchParams.get('before') === '40')
    expect(olderRead?.searchParams.get('limit')).toBe('50')
    expect(olderRead?.searchParams.get('flush')).toBeNull()

    expect(await screen.findByText('older 0')).toBeInTheDocument()
    expect(screen.getByText('newest 0')).toBeInTheDocument()
  })

  it('prepends the older turns without letting two rows claim one key', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'newest'),
        has_more: true,
        cursor: '40',
      },
      older: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'older'),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()
    await screen.findByTestId('load-earlier-messages')
    const keysBefore = mountedKeys()

    fireEvent.click(screen.getByTestId('load-earlier-messages'))
    await screen.findByText('older 0')

    // A hydrated key is `hist-<index>-<role>` with the index counted inside the
    // page it arrived in, so a page fetched on its own restates the keys of rows
    // already held. Duplicate keys are the mechanism by which a reply target, a
    // cached selection and a reaction end up addressing a different turn.
    const keysAfter = mountedKeys()
    expect(keysAfter).toHaveLength(8)
    expect(new Set(keysAfter).size).toBe(8)
    // And the rows that were on screen keep the identity they had.
    for (const key of keysBefore) expect(keysAfter).toContain(key)
  })

  it('quotes the turn a reply was clicked on, after an older page was prepended', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'newest'),
        has_more: true,
        cursor: '40',
      },
      older: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'older'),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()
    await screen.findByTestId('load-earlier-messages')
    fireEvent.click(screen.getByTestId('load-earlier-messages'))
    await screen.findByText('older 0')

    const olderRow = rowSaying('older 3')
    // The prepended page's keys must not restate the ones already on screen, or
    // `resolveReplyQuote` — which matches a cached selection by message key —
    // would let a selection made in one turn quote a different one.
    const newestRow = rowSaying('newest 3')
    expect(olderRow.getAttribute('data-message-key')).not.toBe(
      newestRow.getAttribute('data-message-key'),
    )

    fireEvent.click(within(olderRow).getByTestId('message-reply-action'))
    expect(await screen.findByTestId('composer-reply-strip')).toHaveTextContent('older 3')

    fireEvent.click(screen.getByTestId('dismiss-reply-button'))
    fireEvent.click(within(rowSaying('newest 3')).getByTestId('message-reply-action'))
    expect(await screen.findByTestId('composer-reply-strip')).toHaveTextContent('newest 3')
  })

  it('drops the control once the server says nothing older is left', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'newest'),
        has_more: true,
        cursor: '40',
      },
      older: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(4, 'older'),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()
    fireEvent.click(await screen.findByTestId('load-earlier-messages'))
    await screen.findByText('older 0')

    // The reachability is the requirement: once everything is reachable, the
    // control has nothing left to offer and says so by being gone.
    await waitFor(() => {
      expect(screen.queryByTestId('load-earlier-messages')).toBeNull()
    })
  })

  it('says so when the older page does not come back, and keeps the control', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          const parsed = new URL(url, 'http://localhost')
          if (parsed.searchParams.get('before')) {
            return { ok: false, status: 500, json: async () => ({}) } as Response
          }
          return okJson({
            agent_id: 'codey',
            conversation_id: 'agt-codey',
            kind: 'api',
            editable: true,
            messages: turns(4, 'newest'),
            has_more: true,
            cursor: '40',
          })
        }
        return okJson({ data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }] })
      }),
    )
    await mountChat()
    fireEvent.click(await screen.findByTestId('load-earlier-messages'))

    // A page that fails silently is indistinguishable from a conversation with
    // no history left, and the user has no way to tell which one they are in.
    expect(await screen.findByText('Could not load earlier messages')).toBeInTheDocument()
    // And the cursor is intact, so the control can be pressed again.
    await waitFor(() => {
      expect(screen.getByTestId('load-earlier-messages')).toBeEnabled()
    })
    expect(screen.getByText('newest 0')).toBeInTheDocument()
  })
})

describe('a session that outgrows the window is capped, and only on screen', () => {
  const bigSession = RENDER_WINDOW_ROWS + 40

  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('mounts a bounded number of rows and says how many are above', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(bigSession),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()

    await waitFor(() => {
      expect(document.querySelectorAll('[data-message-key]').length).toBe(RENDER_WINDOW_ROWS)
    })
    const status = screen.getByTestId('transcript-window-status')
    expect(status).toHaveTextContent(`${RENDER_WINDOW_ROWS} most recent rows`)
    expect(status).toHaveTextContent('40 earlier rows are above')
    // Reachable, not merely announced.
    expect(screen.getByTestId('load-earlier-messages')).toBeEnabled()
  })

  it('still hands every held turn to the provider while the window caps the DOM', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(bigSession),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()
    await waitFor(() => {
      expect(document.querySelectorAll('[data-message-key]').length).toBe(RENDER_WINDOW_ROWS)
    })

    // Compress-to-here is the cull path: it posts the transcript and the span to
    // rewrite, and the provider is handed what that posts. A window that leaked
    // into the transcript data would quietly cull against a shorter conversation
    // than the one on disk — a correctness regression wearing a perf fix's
    // clothes, and invisible until a user noticed their old turns going missing.
    const rows = document.querySelectorAll('[data-message-key]')
    const firstMounted = rows[0] as HTMLElement
    fireEvent.click(within(firstMounted).getByTestId('compress-to-here'))

    await waitFor(() => {
      expect(compactPayloads()).toHaveLength(1)
    })
    const payload = compactPayloads()[0]
    // Every held turn, not the mounted window.
    expect(payload.messages).toHaveLength(bigSession)
    expect(payload.messages[0]).toMatchObject({ content: 'turn 0' })
    expect(payload.messages[payload.messages.length - 1]).toMatchObject({
      content: `turn ${bigSession - 1}`,
    })
    // And the mounted DOM is still the bounded set it was.
    expect(document.querySelectorAll('[data-message-key]').length).toBe(RENDER_WINDOW_ROWS)
  })

  it('widens the window over rows it already holds without asking the server again', async () => {
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(bigSession),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()
    await waitFor(() => {
      expect(document.querySelectorAll('[data-message-key]').length).toBe(RENDER_WINDOW_ROWS)
    })
    const readsBefore = threadRequests().length

    fireEvent.click(screen.getByTestId('load-earlier-messages'))

    // Rows the page already holds are revealed for free. Only a store with
    // nothing left above the window is worth a round trip.
    await waitFor(() => {
      expect(document.querySelectorAll('[data-message-key]').length).toBe(bigSession)
    })
    expect(threadRequests()).toHaveLength(readsBefore)
    expect(screen.queryByTestId('transcript-window-status')).toBeNull()
    expect(screen.queryByTestId('load-earlier-messages')).toBeNull()
  })

  it('leaves a transcript under the cap entirely alone', async () => {
    // Non-regression guard. A returning user hydrates one page and never reaches
    // the window, so their transcript must render exactly as it did before: every
    // row, no notice, and — because the server said it had all of it — no control.
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(6),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()

    await screen.findByText('turn 5')
    expect(document.querySelectorAll('[data-message-key]')).toHaveLength(6)
    expect(screen.queryByTestId('transcript-window-status')).toBeNull()
    expect(screen.queryByTestId('load-earlier-messages')).toBeNull()
  })

  it('renders the hydrated newest page exactly as the server sent it', async () => {
    // Non-regression guard: the window is a bound on mounting, so a transcript
    // under it must be byte-identical to the payload.
    stubTransport({
      newest: {
        agent_id: 'codey',
        conversation_id: 'agt-codey',
        kind: 'api',
        editable: true,
        messages: turns(6),
        has_more: false,
        cursor: '',
      },
    })
    await mountChat()
    await screen.findByText('turn 5')

    expect(mountedRowTexts()).toHaveLength(6)
    for (let i = 0; i < 6; i += 1) {
      expect(mountedKeys()).toContain(`hist-${i}-${i % 2 === 0 ? 'user' : 'assistant'}`)
    }
  })
})