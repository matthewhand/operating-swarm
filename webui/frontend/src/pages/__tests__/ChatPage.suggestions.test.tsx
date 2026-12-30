import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { __resetAgentDraftsForTests } from '../../features/chat/usePerAgentDraft'
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useSearchParams } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { localSettingsKey } from '../../lib/agentSettings'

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

// The wire contract is 3 or 4 chips: a shorter stub list would be dropped by
// the validator, so these fixtures carry the minimum the UI accepts.
const KICKSTART = [
  'What should we explore first?',
  'Show me how this agent is set up',
  'Give me a short status',
]
const CONTINUE = [
  'Can you expand on that?',
  'What are the main risks?',
  'What would a minimal next step look like?',
]

function stubFetch(opts: { useSuggestions?: boolean; cli?: boolean } = {}) {
  const useSuggestions = opts.useSuggestions ?? true
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('/suggestions/')) {
        const chips = url.includes('mode=continue') ? CONTINUE : KICKSTART
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'suggestions', suggestions: chips }),
        } as Response
      }
      if (url.includes('/settings/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            agent_id: 'codey',
            new_chat_per_task: false,
            use_suggestions: useSuggestions,
          }),
        } as Response
      }
      if (url.includes('/chat/thread/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            agent_id: opts.cli ? 'cli_agent' : 'codey',
            conversation_id: 'conv-1',
            messages: [],
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'codey', name: 'Codey', description: 'Coder' },
            {
              id: 'cli_agent',
              name: 'CLI',
              description: 'CLI seat',
              tags: ['cli'],
            },
            {
              id: 'api_agent',
              name: 'API',
              description: 'API seat',
              tags: ['api'],
            },
            {
              id: 'remote_harness',
              name: 'Remote',
              description: 'Remote seat',
              tags: ['remote'],
            },
          ],
        }),
      } as Response
    }),
  )
}

function renderChat(entry = '/chat?blueprint=codey') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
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

describe('ChatPage REQ-85 suggestion chips', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    window.localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    __resetAgentDraftsForTests()
    resetConversationThreads()
  })

  async function openChat(entry = '/chat?blueprint=codey') {
    renderChat(entry)
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    return MockWebSocket.instances[0]!
  }

  it('empty thread + suggestions on → kickstart chips', async () => {
    window.localStorage.setItem(
      localSettingsKey('codey'),
      JSON.stringify({ use_suggestions: true }),
    )
    stubFetch()
    await openChat()
    const chips = await screen.findByTestId('suggestion-chips')
    expect(chips).toBeInTheDocument()
    expect(screen.getByRole('button', { name: KICKSTART[0] })).toBeInTheDocument()
    expect(chips.querySelector('.chat-bubble')).toBeNull()
  })

  function push(ws: MockWebSocket, data: string | object) {
    ws.onmessage?.(
      new MessageEvent('message', { data: typeof data === 'string' ? data : JSON.stringify(data) }),
    )
  }

  function completeReply(ws: MockWebSocket, id: string, text: string) {
    push(ws, '<div id="message-list" hx-swap-oob="beforeend"><div class="user-message">hi</div></div>')
    push(ws, `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message"></div></div>`)
    push(ws, `<div id="${id}" hx-swap-oob="true">${text}</div>`)
  }

  function hasChatSend(ws: MockWebSocket) {
    return ws.send.mock.calls.some(([data]) => JSON.parse(String(data)).kind === 'chat.send')
  }

  it('places a kickstart chip in the composer without sending it', async () => {
    window.localStorage.setItem(
      localSettingsKey('codey'),
      JSON.stringify({ use_suggestions: true }),
    )
    stubFetch()
    const ws = await openChat()
    fireEvent.click(await screen.findByRole('button', { name: KICKSTART[0] }))
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toHaveValue(KICKSTART[0])
    expect(hasChatSend(ws)).toBe(false)
  })

  it('attaches legacy line suggestions to the reply and never fetches continue in the SPA', async () => {
    window.localStorage.setItem(
      localSettingsKey('codey'),
      JSON.stringify({ use_suggestions: true }),
    )
    stubFetch()
    const ws = await openChat()
    await screen.findByTestId('suggestion-chips')
    await act(async () => {
      completeReply(ws, 'message-response-list', 'Done.')
      push(ws, { type: 'suggestions', suggestions: CONTINUE })
    })

    const followup = await screen.findByTestId('followup-suggestions')
    expect(followup.closest('[data-message-key]')).toHaveAttribute('data-message-key', 'message-response-list')
    expect(screen.queryByRole('button', { name: KICKSTART[0] })).not.toBeInTheDocument()
    fireEvent.click(within(followup).getByRole('button', { name: CONTINUE[0] }))
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    expect(composer).toHaveValue(CONTINUE[0])
    await waitFor(() => expect(composer).toHaveFocus())
    expect(hasChatSend(ws)).toBe(false)
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('mode=continue'))).toBe(false)
  })

  it('scopes decision cards to the right seat and reply, then drafts the full prompt and preserves an existing draft', async () => {
    stubFetch({ useSuggestions: false })
    const ws = await openChat('/chat?blueprint=codey&session=conv-1')
    const text = 'Compare the implementation choices in detail, covering cost, rollout and rollback.\nGive the safest next step and explain why.'
    const frame = {
      type: 'suggestions',
      suggestions: [],
      decision: {
        heading: 'Which approach should we compare?',
        options: [
          { label: 'Compare approaches', prompt: text },
          { label: 'Explore the trade-offs', prompt: 'List the trade-offs for both approaches.' },
          { label: 'Choose a path', prompt: 'Choose the safest path and explain how to start.' },
        ],
      },
      reply_id: 'message-response-decision',
      agent_id: 'codey',
      conversation_id: 'conv-1',
    }

    await act(async () => completeReply(ws, frame.reply_id, 'There are three viable approaches.'))
    await act(async () => {
      push(ws, { ...frame, conversation_id: 'wrong-conversation' })
      push(ws, { ...frame, agent_id: 'another-seat' })
      push(ws, { ...frame, reply_id: 'message-response-inactive' })
    })
    expect(screen.queryByTestId('suggestion-decision')).toBeNull()
    await act(async () => push(ws, frame))
    const decision = await screen.findByTestId('suggestion-decision')
    expect(decision).toHaveTextContent(frame.decision.heading)
    const option = within(decision).getByRole('button', { name: 'Compare approaches' })
    expect(option).not.toHaveTextContent(text)
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'A prior draft' } })
    fireEvent.click(option)
    expect(composer).toHaveValue('A prior draft')
    expect(hasChatSend(ws)).toBe(false)
    fireEvent.change(composer, { target: { value: '' } })
    fireEvent.click(option)
    expect(composer).toHaveValue(text)
    expect(hasChatSend(ws)).toBe(false)

    await act(async () => completeReply(ws, 'message-response-new', 'A newer reply.'))
    await act(async () => push(ws, frame))
    expect(screen.queryByTestId('suggestion-decision')).toBeNull()
  })

  it('suggestions off → no chips', async () => {
    stubFetch({ useSuggestions: false })
    await openChat()
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('suggestion-chips')).not.toBeInTheDocument()
  })

  it('CLI agent with suggestions on still shows chips (launch spiel #529)', async () => {
    window.localStorage.setItem(
      localSettingsKey('cli_agent'),
      JSON.stringify({ use_suggestions: true }),
    )
    stubFetch({ cli: true })
    await openChat('/chat?blueprint=cli_agent')
    expect(await screen.findByTestId('suggestion-chips')).toBeInTheDocument()
  })

  it('API agent with suggestions on still shows chips', async () => {
    window.localStorage.setItem(
      localSettingsKey('api_agent'),
      JSON.stringify({ use_suggestions: true }),
    )
    stubFetch()
    await openChat('/chat?blueprint=api_agent')
    expect(await screen.findByTestId('suggestion-chips')).toBeInTheDocument()
  })

  it('remote agent with suggestions on still shows chips', async () => {
    window.localStorage.setItem(
      localSettingsKey('remote_harness'),
      JSON.stringify({ use_suggestions: true }),
    )
    stubFetch()
    await openChat('/chat?blueprint=remote_harness')
    expect(await screen.findByTestId('suggestion-chips')).toBeInTheDocument()
  })

  it('does not apply the previous seat settings after a switch (#333)', async () => {
    let releaseCodey: (value?: unknown) => void = () => {}
    const codeyGate = new Promise((resolve) => {
      releaseCodey = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/agents/codey/settings/')) {
          await codeyGate
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'codey',
              new_chat_per_task: true,
              use_suggestions: true,
            }),
          } as Response
        }
        if (url.includes('/settings/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'api_agent',
              new_chat_per_task: false,
              use_suggestions: false,
            }),
          } as Response
        }
        if (url.includes('/suggestions/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'suggestions',
              suggestions: KICKSTART,
            }),
          } as Response
        }
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: url.includes('api_agent') ? 'api_agent' : 'codey',
              conversation_id: 'conv-1',
              messages: [],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'codey', name: 'Codey', description: 'Coder' },
              { id: 'api_agent', name: 'API', description: 'API seat', tags: ['api'] },
            ],
          }),
        } as Response
      }),
    )

    function Switcher() {
      const [, setParams] = useSearchParams()
      return (
        <button type="button" onClick={() => setParams({ blueprint: 'api_agent' })}>
          switch-api
        </button>
      )
    }

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/chat?blueprint=codey']}>
            <Switcher />
            <ChatPage />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    fireEvent.click(screen.getByRole('button', { name: 'switch-api' }))
    await act(async () => {
      MockWebSocket.instances.at(-1)?.open()
    })
    await act(async () => {
      releaseCodey()
      await codeyGate
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('suggestion-chips')).not.toBeInTheDocument()
  })
})
