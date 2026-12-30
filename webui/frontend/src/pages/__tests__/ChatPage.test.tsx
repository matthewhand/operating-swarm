import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter, Route, Routes, useSearchParams } from 'react-router-dom'
import ChatPage, { chatLoginHref, chatLoginNext } from '../ChatPage'
import { ToastProvider, TOAST_KIND_WS_DISCONNECT } from '../../components/DaisyUI'
import AgentAvatar from '../../components/AgentAvatar'
import { resetConversationThreads } from '../../lib/chatMeter'
import { clearAllQueuedSends } from '../../lib/chatQueue'
import { AVATAR_THEME_STORAGE_KEY, saveAvatarTheme } from '../../lib/avatarTheme'
import { OPEN_AGENT_EDITOR_EVENT, saveLocalAgentDropdown } from '../../lib/agentSettings'
import { OPEN_GENERATIONS_EVENT } from '../../components/settings/generationsEntry'
import { saveEnabledPluginToolIds } from '../../lib/chatPluginTools'
import { CLI_RUN_STATE_EVENT, cliRunStateFromEvent } from '../../lib/cliRunState'
import { peekApprovalWait, resetAgentAttention } from '../../lib/agentAttention'
import { __resetAgentDraftsForTests } from '../../features/chat/usePerAgentDraft'
import { VOICE_NOTE_HOLD_MS } from '../../lib/voiceNotes'
import { saveBubbleTheme } from '../../lib/bubbleTheme'
import { saveSendButtonTiers } from '../../lib/composerAffordances'
import { revealNavbarTools } from '../../lib/__tests__/helpers/navbarTools'

/**
 * #1874: a plain progress notice now follows a per-tier presentation mode, and
 * it ships `none` on every tier. The assertions in this file are about status
 * CHROME — that a CLI session start is reconstructed as a status line with a
 * `data-ts` and no bubble, that a resume does not print a second "Started a
 * new" line — and they were written when the row was unconditional.
 *
 * So this suite pins the mode to `inline` and asserts exactly what it always
 * asserted. Presentation-mode coverage lives in
 * `features/chat/__tests__/ChatMessageList.noticeRouting.test.tsx`, which owns
 * all three modes including the default. Nothing here is relaxed or deleted; it
 * is given the precondition it now needs.
 */
vi.mock('../../lib/responsivePrefs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/responsivePrefs')>()
  return {
    ...actual,
    loadNotificationModes: () => ({ mobile: 'inline', tablet: 'inline', desktop: 'inline' }),
  }
})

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
  close = vi.fn(() => {
    this.readyState = 3
    this.onclose?.(new CloseEvent('close', { code: 1000 }))
  })

  url: string

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }

  /** Simulate handshake/network failure before onopen (opaque browser 1006). */
  failBeforeOpen(code = 1006) {
    this.readyState = 3
    this.onclose?.(new CloseEvent('close', { code }))
  }

  /** Simulate DjangoChatConsumer auth gate (accept then close 4401). */
  rejectAuth() {
    this.open()
    this.readyState = 3
    this.onclose?.(
      new CloseEvent('close', { code: 4401, reason: 'authentication required' }),
    )
  }
}

function verifiedThreadFetch(input: RequestInfo | URL) {
  const url = new URL(String(input), 'http://localhost')
  const data = url.pathname === '/chat/thread/'
    ? {
        agent_id: url.searchParams.get('agent'),
        conversation_id: url.searchParams.get('conversation_id'),
        messages: [],
      }
    : { data: [] }
  return Promise.resolve({ ok: true, status: 200, json: async () => data } as Response)
}

function renderChat(initialEntry = '/chat') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('chatLoginHref helpers', () => {
  it('builds a rooted next path and encodes the Sign-in CTA', () => {
    expect(chatLoginNext(new URLSearchParams())).toBe('/chat')
    expect(chatLoginNext(new URLSearchParams('blueprint=codey'))).toBe(
      '/chat?blueprint=codey',
    )
    expect(chatLoginHref(new URLSearchParams('blueprint=codey'))).toBe(
      `/accounts/login/?next=${encodeURIComponent('/chat?blueprint=codey')}`,
    )
  })
})

describe('#1149 optimistic user echo', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('renders the submitted message immediately, before any WS frame', async () => {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'instant echo please' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    // No WS frame has been flushed — the row must already be visible.
    const row = await screen.findByText('instant echo please')
    expect(row).toBeTruthy()
  })

  it('the server user_echo upgrades the pending row instead of duplicating it', async () => {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'echo once only' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    await screen.findByText('echo once only')
    // Server confirms: the SPA frame carries the legacy inner HTML shape.
    await act(async () => {
      MockWebSocket.instances[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            kind: 'spa.frame',
            conversationId: 'blueprint:codey',
            data: {
              type: 'message',
              html: '<div id="message-list" hx-swap-oob="beforeend"><div class="user-message">echo once only</div></div>',
            },
          }),
        }),
      )
    })
    await waitFor(() => {
      expect(screen.getAllByText('echo once only')).toHaveLength(1)
    })
  })
})

describe('ChatPage reconnect focus', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('does not auto-focus the composer on the initial connect', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    expect(composer).not.toHaveFocus()
    expect(composer).not.toBeDisabled()
  })

  it('moves focus to the composer after a successful reconnect', async () => {
    renderChat()

    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    // Drop the socket so the reconnect CTA appears.
    await act(async () => {
      MockWebSocket.instances[0]?.close()
    })

    const reconnect = await screen.findByRole('button', { name: /Reconnect/i })
    fireEvent.click(reconnect)

    await waitFor(() => {
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2)
    })
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    await waitFor(() => {
      expect(composer).not.toBeDisabled()
    })
    expect(composer).toHaveFocus()
  })
})

describe('ChatPage Unavailable / Sign-in CTA + connection status', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('keeps the composer typeable while connecting and stays silent when healthy', async () => {
    renderChat()

    const statusRegion = screen.getByRole('status', { name: 'Connection status' })
    expect(statusRegion).toHaveAttribute('aria-live', 'polite')
    expect(statusRegion).toHaveTextContent(/Connecting/i)

    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    // #167: a connecting/closed socket must never block typing.
    expect(composer).not.toBeDisabled()
    expect(composer).toHaveAttribute('placeholder', 'Message OS Bot')
    // #1070: the send button is permanently mounted — idle renders it disabled, not absent.
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Voice input' })).toBeInTheDocument()
    expect(screen.getByTestId('chat-conn-status')).toBeInTheDocument()
    expect(screen.queryByText(/^Connected$/)).not.toBeInTheDocument()

    fireEvent.change(composer, { target: { value: 'typed while connecting' } })
    expect(composer).toHaveValue('typed while connecting')
    // A draft reveals Send; offline it queues instead of being disabled away.
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeInTheDocument()

    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    await waitFor(() => {
      expect(screen.queryByTestId('chat-conn-status')).not.toBeInTheDocument()
    })
    expect(composer).not.toBeDisabled()
    expect(screen.queryByText(/^Connected$/)).not.toBeInTheDocument()
    expect(statusRegion).toHaveTextContent('')
  })

  it('shows session-cookie Sign-in CTA when the server closes with 4401', async () => {
    renderChat('/chat?blueprint=hybrid_team')

    await act(async () => {
      MockWebSocket.instances[0]?.rejectAuth()
    })

    const signIn = await screen.findByRole('link', { name: /Sign in/i })
    expect(signIn).toHaveAttribute(
      'href',
      `/accounts/login/?next=${encodeURIComponent('/chat?blueprint=hybrid_team')}`,
    )
    const authNotice = screen.getByTestId('chat-auth-required')
    expect(authNotice).toContainElement(signIn)
    expect(authNotice).toHaveAttribute('aria-live', 'polite')
    expect(authNotice).toHaveTextContent('Your draft is kept locally.')
    expect(screen.queryByRole('button', { name: /Reconnect/i })).not.toBeInTheDocument()
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'draft while signed out' } })
    expect(composer).toHaveValue('draft while signed out')
  })

  it('does not blame login when the socket never opens (ASGI/network)', async () => {
    renderChat()

    await act(async () => {
      MockWebSocket.instances[0]?.failBeforeOpen()
    })

    expect(
      await screen.findByText(/Unavailable — websocket unreachable/i),
    ).toBeInTheDocument()
    expect(screen.getByText(/ALLOWED_HOSTS/i)).toBeInTheDocument()
    expect(screen.queryByText(/session cookie/i)).not.toBeInTheDocument()
  })

  it('clears the composer draft on Escape', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'draft that should clear' } })
    expect(composer).toHaveValue('draft that should clear')

    fireEvent.keyDown(composer, { key: 'Escape' })
    expect(composer).toHaveValue('')
  })
})

/**
 * Pull the chat payload out of the mux-era send log: skip the singleton's
 * `subscribe` envelopes and unwrap `chat.send` down to its inner frame, so
 * payload assertions stay written against the legacy wire contract.
 */
function chatSendPayload(ws: MockWebSocket): Record<string, unknown> {
  const frames = ws.send.mock.calls
    .map((c) => String(c[0]))
    .filter((s) => !s.includes('"kind":"subscribe"'))
    .map((s) => JSON.parse(s) as Record<string, unknown>)
  const last = frames.at(-1) as (Record<string, unknown> & { kind?: string }) | undefined
  if (last && typeof last.kind === 'string' && last.kind !== 'chat.send') return last
  if (last && last.kind === 'chat.send') {
    const { kind: _k, conversationId: _c, ...inner } = last
    return inner
  }
  return (frames.at(-1) ?? {}) as Record<string, unknown>
}

describe('ChatPage websocket constructor-failure reconnect (#334)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('clears the reconnect timer when the constructor-failure effect unmounts', async () => {
    const { resetSpaSocketForTests } = await import('../../lib/spaSocket')
    const reconnectIds: number[] = []
    const origSetTimeout = globalThis.setTimeout.bind(globalThis)
    const origClearTimeout = globalThis.clearTimeout.bind(globalThis)
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: TimerHandler,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = origSetTimeout(fn, ms, ...args)
      if (ms === 1000) reconnectIds.push(Number(id))
      return id
    }) as typeof setTimeout)
    const cleared: number[] = []
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
      id?: number | ReturnType<typeof setTimeout>,
    ) => {
      if (id !== undefined) cleared.push(Number(id))
      return origClearTimeout(id as Parameters<typeof origClearTimeout>[0])
    }) as typeof clearTimeout)

    class ThrowSocket {
      constructor() {
        throw new Error('constructor failed')
      }
    }
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', ThrowSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )

    // #334 under the mux era: the constructor throws inside the spaSocket
    // singleton, which schedules its own ≈1s backoff retry — the same clock
    // the legacy hook drove. Chat surfaces the honest failure immediately.
    renderChat()
    expect(await screen.findByText(/Unavailable — websocket unreachable/i)).toBeInTheDocument()
    expect(reconnectIds.length).toBeGreaterThan(0)

    // The retry clock belongs to the sticky singleton, NOT the mount: unmount
    // must not cancel it (that is exactly the #1118 doctrine — background
    // subscriptions keep their transport), so resetSpaSocketForTests() owns
    // teardown and MUST clear the pending retry timer.
    resetSpaSocketForTests()
    expect(cleared.some((id) => reconnectIds.includes(id))).toBe(true)
    setSpy.mockRestore()
    clearSpy.mockRestore()
  })
})

describe('ChatPage default Primary query (#336)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it.each([
    { entry: '/chat?cli=grok&model=x&session=s1', cli: 'grok', blueprint: 'cli_agent', other: 'support' },
    { entry: '/chat?model=x&session=s1', cli: null, blueprint: 'support', other: 'cli_agent' },
  ])('defaults to $blueprint while preserving the query', async ({ entry, cli, blueprint, other }) => {
    class MockWs {
      static OPEN = 1
      static instances: MockWs[] = []
      readyState = 1
      url: string
      onopen: WsHandler = null
      onmessage: WsHandler = null
      onclose: WsHandler = null
      send = vi.fn()
      close = vi.fn()
      constructor(url: string) {
        this.url = url
        MockWs.instances.push(this)
        queueMicrotask(() => {
          this.onopen?.(new Event('open'))
        })
      }
    }
    MockWs.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWs as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn(verifiedThreadFetch),
    )

    function QueryProbe() {
      const [params] = useSearchParams()
      return <div data-testid="chat-query">{params.toString()}</div>
    }

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={[entry]}>
            <QueryProbe />
            <ChatPage />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      const qs = screen.getByTestId('chat-query').textContent || ''
      const params = new URLSearchParams(qs)
      // `?cli=` names a host on the shared CLI blueprint. Injecting `support`
      // here made the picked CLI an API seat: `isCliAgent` read false and the
      // host, its models and its conversation were ignored.
      expect(params.get('blueprint')).toBe(blueprint)
      expect(params.get('cli')).toBe(cli)
      expect(params.get('model')).toBe('x')
      expect(params.get('session')).toBe('s1')
    })
    await waitFor(() => expect(MockWs.instances.some((ws) => ws.send.mock.calls.length)).toBe(true))
    const subscribeBlueprints = MockWs.instances
      .flatMap((w) => w.send.mock.calls.map((c) => JSON.parse(String(c[0]))))
      .filter((frame) => frame.kind === 'subscribe')
      .map((frame) => frame.blueprint)
    expect(subscribeBlueprints).not.toContain(other)
    expect(subscribeBlueprints).toContain(blueprint)
  })
})

describe('ChatPage disconnect toasts (REQ-112 #489)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  function disconnectToasts() {
    return document.querySelectorAll(`[data-toast-kind="${TOAST_KIND_WS_DISCONNECT}"]`)
  }

  it('shows at most one disconnect toast, clears it on reconnect, and keeps unrelated toasts', async () => {
    renderChat()

    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await act(async () => {
      MockWebSocket.instances[0]?.close()
    })

    expect(await screen.findByText('Chat disconnected')).toBeInTheDocument()
    expect(disconnectToasts()).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Voice input' }))
    expect(await screen.findByText(/Microphone capture is not available/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Reconnect/i }))
    await waitFor(() => {
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2)
    })
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.failBeforeOpen()
    })

    expect(await screen.findByText('Chat websocket unreachable')).toBeInTheDocument()
    expect(disconnectToasts()).toHaveLength(1)
    expect(screen.queryByText('Chat disconnected')).not.toBeInTheDocument()
    expect(screen.getByText(/Microphone capture is not available/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Reconnect/i }))
    await waitFor(() => {
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(3)
    })
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })

    await waitFor(() => {
      expect(disconnectToasts()).toHaveLength(0)
    })
    expect(screen.queryByText('Chat disconnected')).not.toBeInTheDocument()
    expect(screen.queryByText('Chat websocket unreachable')).not.toBeInTheDocument()
    expect(screen.getByText(/Microphone capture is not available/i)).toBeInTheDocument()
  })

  it('does not stack disconnect toasts when ChatPage remounts while the socket is down', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/chat']}>
            <ChatPage key="one" />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )

    await act(async () => {
      MockWebSocket.instances[0]?.failBeforeOpen()
    })
    expect(await screen.findByText('Chat websocket unreachable')).toBeInTheDocument()
    expect(disconnectToasts()).toHaveLength(1)

    rerender(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/chat']}>
            <ChatPage key="two" />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2)
    })
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.failBeforeOpen()
    })

    expect(disconnectToasts()).toHaveLength(1)
    expect(screen.getAllByText('Chat websocket unreachable')).toHaveLength(1)
  })
})

describe('ChatPage agent header (no blueprint dropdown)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('uses the ?blueprint= id as the chat header without a catalog dropdown', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }],
        }),
      } as Response),
    )

    renderChat('/chat?blueprint=just_launched_team')

    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByRole('heading', { name: 'just_launched_team' })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Blueprint' })).not.toBeInTheDocument()
  })

  it('shows the discoverable agent name in the header', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }],
        }),
      } as Response),
    )

    renderChat('/chat?blueprint=codey')

    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByRole('heading', { name: 'Codey' })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Blueprint' })).not.toBeInTheDocument()
  })

  it('renders the selected agent avatar next to the name (REQ-60)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }],
        }),
      } as Response),
    )

    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const identity = await screen.findByTestId('selected-agent-header')
    const heading = within(identity).getByRole('heading', { name: 'Codey' })
    const avatar = identity.querySelector('[data-agent-avatar]')
    expect(avatar).toBeTruthy()
    expect(avatar).toHaveAttribute('data-agent-avatar', 'default')
    expect(avatar).toHaveClass('os-chat-header__avatar')
    // #224: the avatar sits inside the generations trigger button — still the
    // header's first child, still preceding the heading.
    expect(identity.firstElementChild?.contains(avatar!)).toBe(true)
    expect(heading.compareDocumentPosition(avatar!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(within(identity).getByRole('button', { name: 'Rename Codey' })).toBeInTheDocument()
  })

  it('uses the same custom face in the header as AgentAvatar would on the rail', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: 'codey',
              name: 'Codey',
              description: 'Code assistant',
              avatar_path: '/avatars/codey_avatar.png',
            },
          ],
        }),
      } as Response),
    )

    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const identity = await screen.findByTestId('selected-agent-header')
    const headerImg = identity.querySelector('img')
    expect(identity.querySelector('[data-agent-avatar]')).toHaveAttribute(
      'data-agent-avatar',
      'custom',
    )
    expect(headerImg).toHaveAttribute('src', '/avatars/codey_avatar.png')

    const rail = render(
      <AgentAvatar src="/avatars/codey_avatar.png" size="sm" />,
    )
    expect(rail.container.querySelector('img')).toHaveAttribute(
      'src',
      headerImg?.getAttribute('src'),
    )
    rail.unmount()
  })
})

function deliverMockInference(
  ws: MockWebSocket,
  reply: string,
  id = 'message-response-mock1',
) {
  ws.onmessage?.(
    new MessageEvent('message', {
      data: `<div id="message-list" hx-swap-oob="beforeend"><div class="user-message">echo</div></div>`,
    }),
  )
  ws.onmessage?.(
    new MessageEvent('message', {
      data: `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message"></div></div>`,
    }),
  )
  ws.onmessage?.(
    new MessageEvent('message', {
      data: `<div id="${id}" class="assistant-message" hx-swap-oob="true">${reply}</div>`,
    }),
  )
}

describe('ChatPage Send path with mock inference', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.removeItem('swarm_notify_agents')
    window.localStorage.removeItem('swarm_agent_chat:support')
    window.localStorage.removeItem('swarm_chat_plugin_tools')
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  })

  it('renders mock assistant content after the user types and clicks Send', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'ping the mock' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const ws = MockWebSocket.instances[0]!
    expect(ws.send).toHaveBeenCalled()
    expect(JSON.parse(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string as string)).toMatchObject({
      message: 'ping the mock',
      blueprint: 'support',
      params: { skill: 'support-session-ownership', enabled_tools: [] },
    })

    await act(async () => {
      deliverMockInference(ws, 'MOCK_INFERENCE_VITEST_REPLY')
    })

    expect(screen.getByText('MOCK_INFERENCE_VITEST_REPLY')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'follow-up' },
    })
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeEnabled()
  })

  it('sends the per-agent enabled_tools allowlist on Send (#805, re-keyed #516)', async () => {
    window.localStorage.setItem('swarm_agent_chat:support', 'conv-support-805')
    saveEnabledPluginToolIds('support', ['web_search', 'web_fetch'])
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'use search' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const ws = MockWebSocket.instances[0]!
    expect(JSON.parse(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string as string)).toMatchObject({
      message: 'use search',
      blueprint: 'support',
      params: {
        skill: 'support-session-ownership',
        enabled_tools: ['web_search', 'web_fetch'],
      },
    })
  })
})

describe('ChatPage Send button honesty while streaming', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('keeps a real Send control (no busy spinner) while an assistant reply streams', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-abc123" class="assistant-message"></div></div>',
        }),
      )
    })

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'follow-up while streaming' },
    })
    const send = screen.getByRole('button', { name: /^Send$/i })
    expect(send).not.toHaveAttribute('aria-busy', 'true')
    expect(send).not.toHaveClass('loading')
    expect(send.querySelector('.loading')).toBeNull()

    const loaders = screen.getAllByRole('status', { name: 'Loading' })
    expect(loaders.length).toBeGreaterThan(0)
  })

  it('notifies rail bump when a generation completes', async () => {
    const completed: string[] = []
    const onComplete = (event: Event) => {
      completed.push((event as CustomEvent<{ agentId?: string }>).detail?.agentId || '')
    }
    window.addEventListener('swarm:generation-complete', onComplete)
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-response-done1" hx-swap-oob="true">finished</div>',
        }),
      )
    })
    expect(completed).toEqual(['codey'])
    window.removeEventListener('swarm:generation-complete', onComplete)
  })

  it('REQ-98: Notification constructor runs only when On + granted + hidden tab', async () => {
    const { NOTIFY_AGENTS_STORAGE_KEY, resetNotifyDedupe } = await import(
      '../../lib/agentNotifications'
    )
    localStorage.setItem(NOTIFY_AGENTS_STORAGE_KEY, JSON.stringify(['codey']))
    resetNotifyDedupe()
    const instances: Array<{ title: string; body?: string }> = []
    class MockNotification {
      static permission: NotificationPermission = 'granted'
      static requestPermission = vi.fn(async () => 'granted' as NotificationPermission)
      title: string
      options?: NotificationOptions
      onclick: ((this: Notification, ev: Event) => void) | null = null
      close = vi.fn()
      constructor(title: string, options?: NotificationOptions) {
        this.title = title
        this.options = options
        instances.push({ title, body: options?.body })
      }
    }
    vi.stubGlobal('Notification', MockNotification)
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })

    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-response-done-n1" hx-swap-oob="true">finished quietly</div>',
        }),
      )
    })
    expect(instances.length).toBeGreaterThan(0)
    expect(instances[0].body).toContain('finished quietly')

    instances.length = 0
    localStorage.setItem(NOTIFY_AGENTS_STORAGE_KEY, '[]')
    resetNotifyDedupe()
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-response-done-n2" hx-swap-oob="true">should not popup</div>',
        }),
      )
    })
    expect(instances).toHaveLength(0)
  })
})

describe('ChatPage auto-reconnect backoff', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('reconnects with backoff after unexpected drop, and skips auth 4401', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    await act(async () => {
      const ws = MockWebSocket.instances[0]!
      ws.readyState = 3
      ws.onclose?.(new CloseEvent('close', { code: 1006 }))
    })

    expect(MockWebSocket.instances).toHaveLength(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2)

    // Auth gate must not auto-reconnect.
    const authClient = MockWebSocket.instances.length
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.rejectAuth()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(MockWebSocket.instances.length).toBe(authClient)
  })
})

describe('#1168 pending-send watchdog', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  async function openAndSend(text: string) {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: text } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
  }

  it('marks the echo as failed when no server confirmation arrives within the grace window', async () => {
    await openAndSend('lost in the void')
    expect(screen.queryByTestId('send-failed')).toBeNull()
    // Grace elapses with zero frames from the server.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_500)
    })
    expect(screen.getByTestId('send-failed')).toBeTruthy()
    expect(screen.getByTestId('resend-button')).toBeTruthy()
  })

  it('does NOT fail the row when the server confirms within the grace window', async () => {
    await openAndSend('arrived safely')
    // The echo must be tagged with the conversation the page actually
    // subscribed to (the subscribe frame carries the live UUID).
    const convId = JSON.parse(
      String(MockWebSocket.instances[0].send.mock.calls[0][0]),
    ).conversationId as string
    await act(async () => {
      MockWebSocket.instances[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            kind: 'spa.frame',
            conversationId: convId,
            data: '<div id="message-list" hx-swap-oob="beforeend"><div class="user-message">arrived safely</div></div>',
          }),
        }),
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(screen.queryByTestId('send-failed')).toBeNull()
  })

  it('resend re-sends the SAME text through the socket and restores pending', async () => {
    await openAndSend('try again please')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_500)
    })
    const ws = MockWebSocket.instances[0]!
    const sendsBefore = ws.send.mock.calls.length
    fireEvent.click(screen.getByTestId('resend-button'))
    expect(ws.send.mock.calls.length).toBeGreaterThan(sendsBefore)
    const lastFrame = JSON.parse(ws.send.mock.calls.at(-1)![0] as string)
    expect(JSON.stringify(lastFrame)).toContain('try again please')
    // Failed marker cleared; the row is pending (not failed) again.
    expect(screen.queryByTestId('send-failed')).toBeNull()
  })

  it('fails the echo immediately when the socket died between check and send', async () => {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'stale socket victim' } })
    // Socket dies AFTER the status check would have passed.
    await act(async () => {
      const sock = MockWebSocket.instances[0]!
      sock.readyState = 3
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    // The mux swallowed the frame (stale registry socket) — from the page's
    // view the send "succeeded", so the grace watchdog is the safety net.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_500)
    })
    expect(screen.getByTestId('send-failed')).toBeTruthy()
  })
})

describe('#1167 typing anywhere focuses the composer', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
    // #1331/#1354: drafts live in a module-level store; a value typed in one
    // case must not leak into the next (it made the #1167 assertions order-
    // dependent).
    __resetAgentDraftsForTests()
  })

  async function openChat(entry = '/chat?blueprint=codey') {
    renderChat(entry)
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await screen.findByRole('textbox', { name: 'Chat message' })
  }

  function typeOnBody(key: string) {
    fireEvent.keyDown(document.body, { key, bubbles: true })
  }

  it('a printable key with body focus lands in the composer', async () => {
    await openChat()
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    typeOnBody('h')
    typeOnBody('i')
    expect(composer).toHaveFocus()
    expect((composer as HTMLTextAreaElement).value).toBe('hi')
  })

  it('does NOT capture when the key target is an editable control', async () => {
    await openChat()
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'x' } })
    // A keydown whose target is a real input/textarea (any other field) is
    // left alone — the keystroke already has a home.
    const other = document.createElement('textarea')
    document.body.appendChild(other)
    fireEvent.keyDown(other, { key: 'q', bubbles: true })
    expect((composer as HTMLTextAreaElement).value).toBe('x')
    other.remove()
  })

  it('does NOT capture modifier shortcuts (ctrl/meta/alt)', async () => {
    await openChat()
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    composer.blur()
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true, bubbles: true })
    expect((composer as HTMLTextAreaElement).value).toBe('')
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true, bubbles: true })
    expect((composer as HTMLTextAreaElement).value).toBe('')
  })

  it('does NOT capture named keys (Tab, Escape, F2, arrows)', async () => {
    await openChat()
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    composer.blur()
    for (const key of ['Tab', 'Escape', 'F2', 'ArrowLeft', 'Enter', 'Shift']) {
      fireEvent.keyDown(document.body, { key, bubbles: true })
    }
    expect((composer as HTMLTextAreaElement).value).toBe('')
  })
})

describe('ChatPage computer-control pane (REQ-80)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => ({
        ok: true,
        status: 200,
        json: async () => String(input).includes('/activity/?capability=1')
          ? { supported: true, computer_supported: true } : ({ data: [] }),
      } as Response)),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens Computer control from Advanced agent settings', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    const tools = screen.getByText('Advanced', { selector: 'summary' }).parentElement!
    fireEvent.click(tools.querySelector('summary')!)
    const trigger = await screen.findByRole('button', { name: 'Computer control' })
    expect(tools).toContainElement(trigger)
    expect(trigger).toHaveAttribute('aria-label', 'Computer control')
    expect(trigger).not.toHaveTextContent(/Computer control/i)
    expect(trigger.closest('.tooltip')).toHaveAttribute('data-tip', 'Computer control')

    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Computer control', hidden: true })
    expect(dialog).toHaveClass('modal-open')
    expect(dialog).toHaveClass('modal-end')
    expect(dialog).toHaveTextContent(/Desktop Pool/)
    expect(dialog).not.toHaveTextContent(/Routines/)
    expect(dialog).toHaveTextContent(/screen/)
    expect(dialog.textContent).not.toMatch(/WIP|:8001/i)
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeInTheDocument()
  })
})

describe('ChatPage header Edit control (REQ-120)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is an icon-only pencil that still opens the agent editor', async () => {
    const opened: unknown[] = []
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent).detail)
    }
    window.addEventListener(OPEN_AGENT_EDITOR_EVENT, onOpen)

    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const header = screen.getByTestId('selected-agent-header')
    const edit = within(header).getByRole('button', { name: 'Edit agent' })
    expect(edit).toHaveAttribute('aria-label', 'Edit agent')
    expect(edit).toHaveClass('btn-square')
    expect(edit.querySelector('svg')).toBeTruthy()
    expect(edit).not.toHaveTextContent(/^Edit$/i)
    expect(within(header).queryByText('Edit')).not.toBeInTheDocument()
    expect(edit.closest('.tooltip')).toHaveAttribute('data-tip', 'Edit agent')

    fireEvent.click(edit)
    expect(screen.getByRole('button',{name:'Settings'})).toHaveAttribute('aria-pressed','true')
    const advanced = screen.getByText('Advanced', { selector: 'summary' })
    fireEvent.click(advanced)
    fireEvent.click(screen.getByRole('button', { name: 'Open agent configuration' }))
    expect(opened).toEqual([{ agentId: 'support', agentName: 'OS Bot' }])
    window.removeEventListener(OPEN_AGENT_EDITOR_EVENT, onOpen)
  })
})

describe('ChatPage markdown bubbles', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('defaults /chat to Primary with a quiet system pill, not a transcript dump', async () => {
    const briefing =
      '**Agents**\n- Support · support\n\n**Inference** off\n\n**Gate** — dangerous tool call? yes/no. Until wired, all approved.\n**Skeptic** — prompt done? If not, findings go back to retry.'
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/support/context')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'support.context',
              briefing,
              welcome: briefing,
              inference: { configured: false },
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'codey', name: 'Codey', description: 'Code' },
              {
                id: 'support',
                name: 'Primary',
                description: 'Onboarding. First team.',
                // The role moved from `support` to `primary` in #2096. The
                // catalog row is what `/v1/blueprints/` now serves.
                role: 'primary',
              },
            ],
          }),
        } as Response
      }),
    )

    renderChat('/chat')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(screen.getByRole('heading', { name: 'Primary' })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Blueprint' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('chat-md')).not.toBeInTheDocument()
    expect(screen.queryByText('Connected and ready')).not.toBeInTheDocument()
    expect(screen.queryByText(/Welcome —/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Inference/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Gate/)).not.toBeInTheDocument()
  })

  it('renders assistant markdown (bold/code) in the bubble', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-md1" class="assistant-message"></div></div>',
        }),
      )
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-response-md1" hx-swap-oob="true" class="assistant-message">**hello** and `code`</div>',
        }),
      )
    })

    expect(screen.getByText('hello').tagName).toBe('STRONG')
    expect(screen.getByText('code').tagName).toBe('CODE')
    expect(screen.getByRole('button', { name: 'Read aloud' })).toBeInTheDocument()
  })

  it('shows the default agent avatar in the header and on assistant bubbles', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const identity = screen.getByLabelText('Agent identity: OS Bot')
    expect(within(identity).getByRole('heading', { name: 'OS Bot' })).toBeInTheDocument()
    expect(identity.querySelector('[data-agent-avatar="default"]')).toBeTruthy()
  })

  it('paints the selected agent custom avatar in header, empty chat, and bubbles', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: 'codey',
              name: 'Codey',
              description: 'Code assistant',
              avatar_path: '/avatars/codey_avatar.png',
            },
          ],
        }),
      } as Response),
    )

    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const identity = await screen.findByLabelText('Agent identity: Codey')
    expect(within(identity).getByRole('heading', { name: 'Codey' })).toBeInTheDocument()
    const headerAvatar = identity.querySelector('[data-agent-avatar="custom"]')
    expect(headerAvatar).toBeTruthy()
    const headerImg = identity.querySelector('img')
    expect(headerImg).toHaveAttribute('src', '/avatars/codey_avatar.png')
  })
})

describe('ChatPage per-agent persistence (no retention chrome)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  it('restores a persisted agent thread after load and keeps retention off the chrome', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'jeeves',
              conversation_id: 'agt-1-jeeves',
              messages: [
                { role: 'user', content: 'prior question' },
                { role: 'assistant', content: 'prior answer' },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'jeeves', name: 'Jeeves', description: 'Butler' }],
          }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=jeeves')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByText('prior question')).toBeInTheDocument()
    expect(screen.getByText('prior answer')).toBeInTheDocument()
    expect(screen.getByTestId('chat-status')).toHaveTextContent('Restored session')
    expect(screen.queryByText(/Move to trash/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Empty trash/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Disk used/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /archive/i })).not.toBeInTheDocument()
  })

  it('renders a CLI session notice without a chat-start/chat-end bubble', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'cli_agent',
              conversation_id: 'agt-1-cli',
              messages: [
                { role: 'user', content: 'hello' },
                {
                  role: 'status',
                  content: 'Started a new grok session.',
                  ts: '2026-09-05T12:00:00Z',
                },
                { role: 'assistant', content: 'hi' },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'cli_agent', name: 'CLI Agent', description: 'CLI' }],
          }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const notices = await screen.findAllByTestId('chat-status')
    expect(notices[0]).toHaveTextContent('Resumed CLI session')
    const started = notices.find((n) => n.textContent?.includes('Started a new grok session.'))
    expect(started).toBeTruthy()
    expect(started).toHaveAttribute('data-role', 'status')
    expect(started).toHaveClass('os-chat-status')
    expect(started!.className).not.toMatch(/chat-start|chat-end/)
    expect(started!.querySelector('.chat-bubble')).toBeNull()
    expect(started!.querySelector('span')).toHaveTextContent('Started a new grok session.')
    expect(started!.querySelector('[data-testid="chat-status-time"]')).toBeTruthy()
    expect(started).toHaveAttribute('data-ts', '2026-09-05T12:00:00Z')
    expect(screen.getByText('hello').closest('.chat-end')).toBeTruthy()
    expect(screen.getByText('hi').closest('.chat-start')).toBeTruthy()
    const startedPos = started!.compareDocumentPosition(screen.getByText('hi'))
    expect(startedPos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('reconstructs status chrome from turns + ui_events metadata', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'cli_agent',
              conversation_id: 'agt-1-cli',
              turns: [
                { role: 'user', content: 'hello', seq: 0 },
                { role: 'assistant', content: 'hi', seq: 2 },
              ],
              ui_events: [
                {
                  role: 'status',
                  content: 'Started a new grok session.',
                  ts: '2026-09-05T12:00:00Z',
                  seq: 1,
                },
              ],
              messages: [{ role: 'user', content: 'stale mixed should be ignored' }],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'cli_agent', name: 'CLI Agent', description: 'CLI' }],
          }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const notices = await screen.findAllByTestId('chat-status')
    const started = notices.find((n) => n.textContent?.includes('Started a new grok session.'))
    expect(started).toBeTruthy()
    expect(started!.querySelector('[data-testid="chat-status-time"]')).toBeTruthy()
    expect(started).toHaveAttribute('data-ts', '2026-09-05T12:00:00Z')
    expect(screen.queryByText('stale mixed should be ignored')).not.toBeInTheDocument()
    expect(screen.getByText('hello')).toBeInTheDocument()
    expect(screen.getByText('hi')).toBeInTheDocument()
  })

  it('renders prior history as a System/Agent family pill, not a deleted transcript', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'cli_agent',
              conversation_id: 'cli-cli_agent-abc',
              messages: [
                {
                  role: 'system',
                  content: '**User:** old question\n\n**Assistant:** old answer',
                  kind: 'prior_history',
                },
                { role: 'status', content: 'Switched to grok session sid-1.' },
                { role: 'user', content: 'from cli' },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'cli_agent', name: 'CLI Agent', description: 'CLI' }],
          }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=cli_agent&session=cli-cli_agent-abc')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const pill = await screen.findByRole('button', { name: /Prior history/i })
    expect(pill).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('system-preload-content')).not.toBeInTheDocument()
    const switchNotice = screen
      .getAllByTestId('chat-status')
      .find((n) => n.textContent?.includes('Switched to grok session sid-1.'))
    expect(switchNotice).toBeTruthy()
    expect(screen.getByText('from cli')).toBeInTheDocument()

    fireEvent.click(pill)
    expect(pill).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('system-preload-content')).toHaveTextContent('old question')
    expect(screen.getByTestId('system-preload-content')).toHaveTextContent('old answer')
  })

  it('REQ-92: live new-session status lands immediately before the assistant reply', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'cli_agent', name: 'CLI Agent', description: 'CLI' }],
        }),
      } as Response),
    )

    renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'hello grok' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div class="user-message">hello grok</div></div>',
        }),
      )
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-cli1" class="assistant-message"></div></div>',
        }),
      )
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div class="chat-status-line os-chat-status">Started a new grok session.</div></div>',
        }),
      )
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-response-cli1" class="assistant-message" hx-swap-oob="true">reply after start</div>',
        }),
      )
    })

    const started = screen.getByText('Started a new grok session.')
    const reply = screen.getByText('reply after start')
    expect(started.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(started.closest('.chat-start')).toBeNull()
  })

  it('REQ-92: a resume turn does not print a second Started a new line', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'cli_agent',
              conversation_id: 'agt-1-cli',
              messages: [
                { role: 'user', content: 'hello' },
                { role: 'status', content: 'Started a new grok session.' },
                { role: 'assistant', content: 'hi' },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'cli_agent', name: 'CLI Agent', description: 'CLI' }],
          }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByText('Started a new grok session.')).toBeInTheDocument()

    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div class="user-message">again</div></div>',
        }),
      )
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-cli2" class="assistant-message"></div></div>',
        }),
      )
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div class="chat-status-line os-chat-status">Resumed grok session.</div></div>',
        }),
      )
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-response-cli2" class="assistant-message" hx-swap-oob="true">second reply</div>',
        }),
      )
    })

    expect(screen.getAllByText('Started a new grok session.')).toHaveLength(1)
    const resumed = screen.getByText('Resumed grok session.')
    expect(resumed.compareDocumentPosition(screen.getByText('second reply')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders info and system thread rows as centred status chrome', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'cli_agent',
              conversation_id: 'agt-1-cli',
              messages: [
                { role: 'info', content: 'Connecting…' },
                { role: 'system', content: 'Session ready.' },
                { role: 'user', content: 'ping' },
                { role: 'assistant', content: 'pong' },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'cli_agent', name: 'CLI Agent', description: 'CLI' }],
          }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const lines = await screen.findAllByTestId('chat-status')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toHaveTextContent('Resumed CLI session')
    expect(lines[1]).toHaveTextContent('Connecting…')
    expect(lines[2]).toHaveTextContent('Session ready.')
    for (const line of lines) {
      expect(line).toHaveClass('os-chat-status')
      expect(line.className).not.toMatch(/chat-start|chat-end/)
      expect(line.querySelector('.chat-bubble')).toBeNull()
    }
    expect(screen.getByText('ping').closest('.chat-end')).toBeTruthy()
    expect(screen.getByText('pong').closest('.chat-start')).toBeTruthy()
  })

  it('REQ-161: restores API / CLI / remote / team threads with a quiet status line', async () => {
    const fixtures: Array<{ entry: string; agent: string; status: string }> = [
      { entry: '/chat?blueprint=codey', agent: 'codey', status: 'Restored session' },
      { entry: '/chat?blueprint=grok_agent', agent: 'grok_agent', status: 'Resumed CLI session' },
      { entry: '/chat?remote=omb', agent: 'remote:omb', status: 'Reconnected remote' },
      { entry: '/chat?team=demo-team', agent: 'team-demo-team', status: 'Restored session' },
    ]
    for (const fixture of fixtures) {
      MockWebSocket.instances = []
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo) => {
          const url = String(input)
          if (url.includes('/chat/thread/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent_id: fixture.agent,
                conversation_id: `c-${fixture.agent}`,
                messages: [
                  { role: 'user', content: `prior ${fixture.agent}` },
                  { role: 'assistant', content: 'ok' },
                ],
              }),
            } as Response
          }
          if (url.includes('team_rosters')) {
            return {
              ok: true,
              status: 200,
              json: async () => [{ id: 'demo-team', name: 'Demo Team', members: [] }],
            } as Response
          }
          return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
        }),
      )
      const view = renderChat(fixture.entry)
      await act(async () => {
        MockWebSocket.instances[0]?.open()
      })
      expect(await screen.findByTestId('chat-status')).toHaveTextContent(fixture.status)
      expect(screen.getByText(`prior ${fixture.agent}`)).toBeInTheDocument()
      view.unmount()
    }
  })

  it('REQ-127: composer textarea keeps fenced newlines and user bubbles render pre/code', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'codey',
              conversation_id: 'c-codey',
              messages: [
                {
                  role: 'user',
                  content: '```python\ndef hello():\n    return 1\n```',
                },
              ],
            }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const fence = await screen.findByTestId('chat-md')
    expect(fence.querySelector('pre')).toBeTruthy()
    expect(fence.querySelector('code')).toBeTruthy()
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    expect(composer.tagName).toBe('TEXTAREA')
    fireEvent.change(composer, {
      target: { value: '```python\nprint(1)\nprint(2)\n```' },
    })
    expect((composer as HTMLTextAreaElement).value).toContain('\n')
    expect((composer as HTMLTextAreaElement).value.split('\n')).toHaveLength(4)
  })
})

describe('ChatPage Grok composer and per-agent threads', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('uses a pill composer with + operator menu and mic', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(screen.getByRole('textbox', { name: 'Chat message' })).toHaveAttribute(
      'placeholder',
      'Message OS Bot',
    )
    const file = vi.spyOn(screen.getByTestId('composer-file-input'), 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(file).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu', { name: 'Chat actions' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Compact' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Blueprints' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Teams' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Settings' })).not.toBeInTheDocument()
    // Settings is rail chrome: the navbar's top-right no longer carries a gear,
    // and the rail footer entry is pinned by
    // `components/__tests__/RailFooterSettings1942.test.tsx`. The picker menu
    // above must stay free of a Settings item too.
    expect(screen.queryByRole('button', { name: 'Open settings' })).not.toBeInTheDocument()
    revealNavbarTools()
    expect(screen.getByRole('button', {name:'Expand agent panel'})).toBeVisible()
    expect(screen.getByRole('button', { name: 'Edit agent' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Voice input' })).toBeInTheDocument()
    // #776: the navbar estimate meter is gone. The composer badge is the one
    // meter, and it renders only once usage is known (WS frame / API) — no
    // invented numbers on a fresh chat.
    expect(screen.queryByTestId('context-usage-badge')).toBeNull()
    expect(document.querySelector('.os-chat-header__layer [data-avatar-theme="blobs"]')).toBeInTheDocument()
  })

  it('#427: clicking Add files on a CLI seat toasts explanation and closes menu', async () => {
    renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const addFilesBtn = screen.getByRole('button', { name: 'Add' })
    expect(addFilesBtn).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(addFilesBtn)
    expect(await screen.findByText(/File attachments aren’t supported for CLI or remote seats/)).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Add files' })).not.toBeInTheDocument()
  })

  it('#1230: a CLI seat lists no Compact item at all — no disabled "not available" state', async () => {
    renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    // The menu is open (Add files is there) but Compact is absent, not greyed.
    expect(screen.queryByRole('menu', { name: 'Chat actions' })).toBeNull()
    expect(screen.queryByTestId('composer-compact-button')).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Compact' })).not.toBeInTheDocument()
    expect(screen.queryByText(/no api is configured/i)).not.toBeInTheDocument()
  })

  it('#550: Compact stays live on an API seat', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Context window usage' }))
    const compact = await screen.findByRole('button', { name: 'Compact' })
    expect(compact).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('shows an explanatory toast when Add files is clicked on an unsupported seat', async () => {
    vi.mocked(fetch).mockImplementation(async (info) => {
      const url = String(info)
      if (url.includes('/api/remotes/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'omb', name: 'OpenMousBot', kind: 'remote', base_url: 'http://127.0.0.1:9' },
            ],
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response
    })
    renderChat('/chat?remote=omb')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const addFilesBtn = screen.getByRole('button', { name: 'Add' })
    expect(addFilesBtn).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(addFilesBtn)

    expect(await screen.findByText(/File attachments aren’t supported/i)).toBeInTheDocument()
  })

  it('REQ-76: circular up-arrow send appears only while the field has text', async () => {
    // This pins the PAINTED control's own cosmetics (the round class and its
    // glyph), so it asks for a tier that paints it — desktop now ships hidden,
    // and the clipped stand-in that hides behind has neither. The hidden tier's
    // own contract lives in ChatBottomDock.sendVisibility.test.tsx.
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: true })
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    // #1070: the send button is permanently mounted — idle renders it disabled, not absent.
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Voice input' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()

    fireEvent.change(composer, { target: { value: 'hi' } })
    const send = screen.getByRole('button', { name: /^Send$/i })
    expect(send).toBeEnabled()
    expect(send).toHaveClass('os-composer__send')
    expect(send.querySelector('svg')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Voice input' })).toBeInTheDocument()

    fireEvent.change(composer, { target: { value: '   ' } })
    // #1070: the send button is permanently mounted — idle renders it disabled, not absent.
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Voice input' })).toBeInTheDocument()

    fireEvent.change(composer, { target: { value: 'hi' } })
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeInTheDocument()
    fireEvent.change(composer, { target: { value: '' } })
    // #1070: the send button is permanently mounted — idle renders it disabled, not absent.
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Voice input' })).toBeInTheDocument()

    fireEvent.change(composer, { target: { value: 'hi' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(composer).toHaveValue('')
    // #1070: the send button is permanently mounted — idle renders it disabled, not absent.
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeDisabled()
    // #1096 (supersedes the #632 morph): the composer carries no stop — the
    // mic is untouched and the stop affordance lives on the agent's row.
    expect(screen.getByRole('button', { name: 'Voice input' })).toBeInTheDocument()
    expect(screen.queryByTestId('composer-stop')).toBeNull()
  })

  it('ghosts every composer shortcut chip — the composer paints no kbd at all', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    expect(screen.queryByTestId('first-load-tips')).not.toBeInTheDocument()
    // No queue → no ↵ hint (its hover purpose is gone with #631).
    expect(screen.queryByTestId('composer-send-hint')).not.toBeInTheDocument()

    fireEvent.focus(composer)
    expect(screen.queryByTestId('composer-send-hint')).not.toBeInTheDocument()
    fireEvent.change(composer, { target: { value: 'draft' } })
    expect(screen.queryByTestId('composer-clear-hint')).toBeNull()

    fireEvent.change(composer, { target: { value: '' } })
    expect(screen.queryByTestId('composer-send-hint')).not.toBeInTheDocument()
  })

  it('shows a Blobs header avatar by default and falls back to bland when opted in', async () => {
    localStorage.setItem('os.animatedAvatars', 'off')
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const headerBlob = document.querySelector('.os-chat-header__layer [data-avatar-theme="blobs"]')
    expect(headerBlob).toBeInTheDocument()
    expect(headerBlob).toHaveAttribute('data-eye-state', 'idle')

    act(() => {
      saveAvatarTheme('bland')
    })
    expect(document.querySelector('.os-chat-header__layer [data-avatar-theme="blobs"]')).not.toBeInTheDocument()
    localStorage.removeItem(AVATAR_THEME_STORAGE_KEY)
  })

  it('shows Bee header avatars when the Bee theme is selected', async () => {
    localStorage.setItem('os.animatedAvatars', 'off')
    saveAvatarTheme('bee')
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const headerBee = document.querySelector('.os-chat-header__layer [data-avatar-theme="bee"]')
    expect(headerBee).toBeInTheDocument()
    expect(headerBee?.querySelector('[data-googly="true"]')).toBeTruthy()
    expect(['side-on', 'face-only', 'flying', 'honeycell', 'bumblebee', 'top-down']).toContain(
      headerBee?.querySelector('svg')?.getAttribute('data-bee-variant')
      || headerBee?.getAttribute('data-bee-variant'),
    )
    localStorage.removeItem(AVATAR_THEME_STORAGE_KEY)
  })

  it('opens a unique websocket thread per agent', async () => {
    const first = renderChat('/chat?blueprint=codey')
    // Mux era: one shared /ws/spa/ socket; per-agent threads live in the
    // subscribe/chat.send envelopes (conversationId), not the URL.
    expect(MockWebSocket.instances[0]?.url).toContain('/ws/spa/')
    const codeyUrl = MockWebSocket.instances[0]!.url
    first.unmount()

    renderChat('/chat?blueprint=stewie')
    const stewieUrl = MockWebSocket.instances[MockWebSocket.instances.length - 1]!.url
    // Mux era: same shared socket; the per-agent thread is the subscribe
    // envelope's conversationId, asserted above via the /ws/spa/ transport.
    expect(stewieUrl).toContain('/ws/spa/')
    expect(stewieUrl).toBe(codeyUrl)
  })

  it('opens the session id from ?session= without leaving Chat mounted', async () => {
    vi.stubGlobal('fetch', vi.fn(verifiedThreadFetch))
    renderChat('/chat?blueprint=codey&session=sess-worker-2')
    await waitFor(() => expect(MockWebSocket.instances[0]?.url).toContain('/ws/spa/'))
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeInTheDocument()
  })

  it('renders a bordered Summary block after Compact (nested parent stays inside)', async () => {
    const compactPayload = {
      summary: {
        id: 2,
        conversation_id: 'c-compact',
        span: { start: 0, end: 1 },
        parent_summary_id: 1,
        body: 'outer digest',
        created_at: '2026-09-03T00:00:00Z',
        replaced_count: 2,
      },
      summaries: [
        {
          id: 1,
          conversation_id: 'c-compact',
          span: { start: 0, end: 1 },
          parent_summary_id: null,
          body: 'inner digest',
          created_at: '2026-09-03T00:00:00Z',
          replaced_count: 2,
        },
        {
          id: 2,
          conversation_id: 'c-compact',
          span: { start: 0, end: 1 },
          parent_summary_id: 1,
          body: 'outer digest',
          created_at: '2026-09-03T00:00:00Z',
          replaced_count: 2,
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/compact/') && init?.method === 'POST') {
          return {
            ok: true,
            status: 200,
            json: async () => compactPayload,
          } as Response
        }
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'jeeves',
              conversation_id: 'c-compact',
              messages: [
                { role: 'user', content: 'prior question' },
                { role: 'assistant', content: 'prior answer' },
              ],
              summaries: [],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=jeeves')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByText('prior question')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Context window usage' }))
    const compact = await screen.findByRole('button', { name: 'Compact' })
    await act(async () => { fireEvent.click(compact) })

    const blocks = await screen.findAllByTestId('chat-summary')
    expect(blocks.length).toBe(2)
    expect(blocks[0]).toHaveClass('chat-summary')
    expect(blocks[1]).toHaveClass('chat-summary')
    expect(blocks[1]).toHaveClass('chat-summary--nested')
    expect(screen.getAllByText('Summary').length).toBe(2)
    expect(screen.getByText('outer digest')).toBeInTheDocument()
    expect(screen.getByText('inner digest')).toBeInTheDocument()
    expect(screen.queryByText('prior question')).not.toBeInTheDocument()
  })
})

const DEMO_ROSTER = {
  object: 'list',
  data: [
    {
      id: 'demo-team',
      object: 'team_roster',
      name: 'Demo Team',
      description: 'Example multi-agent roster',
      members: [
        { id: 'codey', name: 'Codey', kind: 'agent', role: 'coder' },
        { id: 'stewie', name: 'Stewie', kind: 'agent', role: 'ops' },
      ],
    },
  ],
}

function stubTeamAndBlueprints(directCodey = false) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('team_rosters') || url.includes('team-rosters')) {
        return {
          ok: true,
          status: 200,
          json: async () => DEMO_ROSTER,
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'codey', name: 'Codey', description: 'Code assistant',
            ...(directCodey ? { rail: true, seat_listed: true, seat_kind: 'api', chat_ready: true } : {}) }],
        }),
      } as Response
    }),
  )
}

describe('ChatPage remotes dropdown (REQ-59)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  it('lists only configured remotes plus Manage Remote on remote agents', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/remotes')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              kinds: [
                { id: 'hermes', label: 'Hermes' },
                { id: 'omb', label: 'OpenMousBot' },
                { id: 'rakazo', label: 'Rakazo' },
              ],
              configured: [
                {
                  id: 'omb',
                  kind: 'omb',
                  label: 'OpenMousBot',
                  title: 'OpenMousBot',
                  host_label: '',
                  base_url: 'http://127.0.0.1:8802',
                  source: 'config',
                },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
    renderChat('/chat?remote=omb')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    const provider = await screen.findByLabelText('Remote provider')
    expect(provider).toHaveValue('omb')
    expect(screen.queryByTestId('navbar-routing-picker')).toBeNull()
    const options = within(provider).getAllByRole('option').map(row => row.textContent)
    expect(options.every((text) => !text?.includes('Hermes'))).toBe(true)
    expect(options.every((text) => !text?.includes('Rakazo'))).toBe(true)
    expect(options.every((text) => !/\bOMB\b/.test(text || ''))).toBe(true)
    expect(provider).toHaveTextContent('OpenMousBot')
    expect(provider).not.toHaveTextContent('No remotes')
  })

  it('shows the bound remote name for a remote agent (Issue #745)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              kinds: [{ id: 'omb', label: 'OpenMousBot' }],
              configured: [
                {
                  id: 'omb',
                  kind: 'omb',
                  label: 'OpenMousBot',
                  title: 'OpenMousBot',
                  host_label: '',
                  base_url: 'http://127.0.0.1:8802',
                  source: 'config',
                },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
    renderChat('/chat?remote=omb')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    const provider = await screen.findByLabelText('Remote provider')
    expect(provider).toHaveValue('omb')
    expect(screen.queryByTestId('navbar-routing-picker')).toBeNull()
    // No agents are configured for this remote in the fixture, and no
    // 'No remotes' chrome ever appears.
    expect(screen.queryByTestId('composer-picker-breadcrumb')).toBeNull()
    expect(screen.queryByText('No remotes')).not.toBeInTheDocument()
  })

  it('opens Add remote instead of No remotes chrome when none are configured', async () => {
    const opened: unknown[] = []
    const listener = (event: Event) => opened.push((event as CustomEvent).detail)
    window.addEventListener('swarm:open-settings', listener)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              kinds: [{ id: 'omb', label: 'OpenMousBot' }],
              configured: [],
              data: [],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
    renderChat('/chat?blueprint=starter-remote')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    fireEvent.click(await screen.findByRole('button',{name:'Add remote'}))
    expect(screen.queryByRole('combobox', { name: 'Remote' })).not.toBeInTheDocument()
    expect(screen.queryByText('No remotes')).not.toBeInTheDocument()
    expect(opened).toContainEqual({ section: 'remotes', addRemote: true })
    window.removeEventListener('swarm:open-settings', listener)
  })

  it('offers Pick a remote when remotes exist but the agent is unbound', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              kinds: [
                { id: 'hermes', label: 'Hermes' },
                { id: 'omb', label: 'OpenMousBot' },
              ],
              configured: [
                {
                  id: 'omb',
                  kind: 'omb',
                  label: 'OpenMousBot',
                  title: 'OpenMousBot',
                  host_label: '',
                  base_url: 'http://127.0.0.1:8802',
                  source: 'config',
                },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
    renderChat('/chat?blueprint=starter-remote')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    const provider = await screen.findByLabelText('Remote provider')
    expect(provider).toHaveValue('')
    fireEvent.change(provider, {target:{value:'omb'}})
    await waitFor(() => expect(provider).toHaveValue('omb'))
    expect(screen.queryByText('No remotes')).not.toBeInTheDocument()
  })

  it('hides the Remotes control on local API and CLI agents', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          kinds: [{ id: 'omb', label: 'OpenMousBot' }],
          configured: [{ id: 'omb', kind: 'omb', label: 'OpenMousBot' }],
        }),
      } as Response),
    )
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(screen.queryByRole('combobox', { name: 'Remote' })).not.toBeInTheDocument()
  })

  it('hides the Remotes control on local teams', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              {
                id: 'local-team',
                name: 'Local Team',
                members: [{ id: 'codey', kind: 'agent' }],
              },
            ],
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
    renderChat('/chat?team=local-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(screen.queryByRole('combobox', { name: 'Remote' })).not.toBeInTheDocument()
  })

  it('shows the Remotes control on remote-backed teams', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              {
                id: 'remote-team',
                name: 'Remote Team',
                members: [{ id: 'omb-bot', kind: 'remote' }],
              },
            ],
          } as Response
        }
        if (url.includes('/v1/remotes')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              kinds: [{ id: 'omb', label: 'OpenMousBot' }],
              configured: [{ id: 'omb', kind: 'omb', label: 'OpenMousBot' }],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
    renderChat('/chat?team=remote-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByLabelText('Team recipient')).toBeInTheDocument()
    expect(screen.queryByTestId('navbar-routing-picker')).toBeNull()
  })
})

describe('ChatPage team member dropdown', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    stubTeamAndBlueprints()
  })

  afterEach(() => {
    clearAllQueuedSends()
    vi.unstubAllGlobals()
  })

  it('lists All members first, then name + kind/role, with Manage Team as the footer action (#755)', async () => {
    renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    await screen.findByTestId('os-model-search-palette')
    expect(screen.queryByText('Blueprint')).not.toBeInTheDocument()
    const options = ['all', 'codey', 'stewie'].map((id) =>
      screen.getByTestId(`os-model-row-${id}`).textContent,
    )
    // Palette rows carry group/index chrome — assert the label is present.
    expect(options[0]).toContain('All members')
    expect(options[1]).toContain('Codey (agent/coder)')
    expect(options[2]).toContain('Stewie (agent/ops)')
    expect(screen.getByTestId('os-model-manage-api')).toHaveTextContent('Manage teams')
    expect(screen.getByRole('heading', { name: 'Demo Team' })).toBeInTheDocument()
  })

  it('opens only the exact verified fleet member and returns to the original channel', async () => {
    stubTeamAndBlueprints(true)
    renderChat('/chat?team=demo-team&session=stewie')
    const member = await screen.findByRole('button', { name: /Open Codey chat/ })
    expect(member.querySelector('[data-role-ring="fleet"]')).not.toBeNull()
    expect(screen.queryByRole('button', { name: /Open Stewie chat/ })).toBeNull()

    fireEvent.click(member)
    const back = await screen.findByRole('button', { name: 'Return to Demo Team' })
    expect(screen.getByTestId('selected-agent-header')).not.toHaveAttribute('data-pill-mode', 'group')
    expect(screen.getByTestId('selected-agent-header')).toHaveTextContent('Codey')
    fireEvent.click(back)
    expect(await screen.findByRole('heading', { name: 'Demo Team' })).toBeInTheDocument()
    expect(screen.getByTestId('header-team-avatar')).toHaveAttribute('data-face-agent-id', 'stewie')
  })

  it('#528: the navbar shows independent team member pills rather than a composite', async () => {
    renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    // Previously this rendered nothing for a team without a declared roster, so
    // the header showed a bare name where a single agent gets an avatar.
    const button = await screen.findByTestId('header-team-avatar')
    // #1362: the team's navbar face is its membership — the demo team's two
    // members render as two avatars in a circle — while the chat-target id
    // stays on the button.
    expect(button).toHaveAttribute('data-face-agent-id', 'codey')
    expect(within(button).queryByTestId('os-group-avatar')).not.toBeInTheDocument()
    expect(within(button).getAllByTestId('header-team-member-pill')).toHaveLength(2)
    expect(screen.queryByTestId('header-avatar-generations')).not.toBeInTheDocument()

    // Adding a second member must not paint the joined id as a face.
    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-row-stewie'))
    await waitFor(() => {
      expect(screen.getByTestId('routing-pill-agent').getAttribute('title') || '').toContain('codey,stewie')
      expect(screen.getByTestId('header-team-avatar')).toHaveAttribute(
        'data-face-agent-id',
        'codey',
      )
    })

    // An exclusive switch still updates the face (#755 picker path).
    fireEvent.click(await screen.findByTestId('os-model-row-all'))
    fireEvent.click(await screen.findByTestId('os-model-row-stewie'))
    await waitFor(() => {
      expect(screen.getByTestId('header-team-avatar')).toHaveAttribute(
        'data-face-agent-id',
        'stewie',
      )
    })
  })

  it('#528: an empty channel keeps its editor without a phantom member', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: [{ id: 'empty-team', name: 'Empty', members: [] }] }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
    renderChat('/chat?team=empty-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const channel = await screen.findByRole('group', { name: 'Channel: Empty' })
    expect(screen.queryByTestId('header-team-avatar')).not.toBeInTheDocument()
    expect(channel.querySelector('button[title="Edit channel: Empty"]')).toBeEnabled()
  })

  it('shows Mode A kind-clear names in the team chat header dropdown', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 'demo-harness-kinds',
                  object: 'team_roster',
                  name: 'Demo Harness Kinds',
                  members: [
                    { id: 'grok-cli', name: 'Grok CLI', kind: 'cli', role: 'default' },
                    { id: 'litellm-api', name: 'LiteLLM API', kind: 'api', role: 'default' },
                    { id: 'openmousbot-remote', name: 'OpenMousBot Remote', kind: 'remote', role: 'default' },
                  ],
                },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
    renderChat('/chat?team=demo-harness-kinds')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByRole('heading', { name: 'Demo Harness Kinds' })).toBeInTheDocument()
    // #755: the roster rows now live in the composer picker's palette.
    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    await screen.findByTestId('os-model-search-palette')
    const options = ['all', 'grok-cli', 'litellm-api', 'openmousbot-remote'].map((id) =>
      screen.queryByTestId(`os-model-row-${id}`)?.textContent,
    )
    expect(options[0]).toContain('All members')
    expect(options[1]).toContain('Grok CLI (cli/default)')
    expect(options[2]).toContain('LiteLLM API (api/default)')
    expect(options[3]).toContain('OpenMousBot Remote (remote/default)')
    expect(options.join(' ')).not.toMatch(/\bOMB\b/)
  })

  it('sends params {team, target} for all-members and a chosen member', async () => {
    renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    // #169: the picker defaults to the first member; go explicit for the all-members frame.
    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-row-all'))
    fireEvent.change(composer, { target: { value: 'hello team' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const ws = MockWebSocket.instances[0]!
    await waitFor(() => {
      expect(ws.send).toHaveBeenCalled()
    })
    expect(chatSendPayload(ws)).toEqual({
      message: 'hello team',
      params: { team: 'demo-team', target: 'all', enabled_tools: [] },
    })

    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-row-codey'))
    fireEvent.change(composer, { target: { value: 'just codey' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    // ADR-017 PR-5: a member-targeted send does NOT queue behind the team —
    // it serialises on the member server-side (team#member lock) and goes
    // straight on the wire while the all-members turn is still in flight.
    await waitFor(() => {
      const userFrames = ws.send.mock.calls
        .map((call) => JSON.parse(String(call[0])))
        .filter((frame) => frame.kind === 'chat.send' && frame.message && frame.type !== 'status')
        .map(({ kind: _k, conversationId: _c, ...inner }) => inner)
      expect(userFrames).toHaveLength(2)
      expect(userFrames[1]).toEqual({
        message: 'just codey',
        params: { team: 'demo-team', target: 'codey', enabled_tools: [] },
      })
    })
    expect(screen.queryByTestId('queued-row')).toBeNull()

    // The all-members turn finishes; the transcript keeps both rows.
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-team1" class="assistant-message"></div></div>',
        }),
      )
    })
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-response-team1" class="assistant-message" hx-swap-oob="true">ack</div>',
        }),
      )
    })

    await waitFor(() => {
      const userFrames = ws.send.mock.calls
        .map((call) => JSON.parse(String(call[0])))
        .filter((frame) => frame.kind === 'chat.send' && frame.message && frame.type !== 'status')
        .map(({ kind: _k, conversationId: _c, ...inner }) => inner)
      expect(userFrames).toHaveLength(2)
      expect(userFrames[1]).toEqual({
        message: 'just codey',
        params: { team: 'demo-team', target: 'codey', enabled_tools: [] },
      })
    })
  })

  it('queues an all-members send while another all-members turn is in flight (#603)', async () => {
    renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-row-all'))
    fireEvent.change(composer, { target: { value: 'first compose' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const ws = MockWebSocket.instances[0]!
    await waitFor(() => {
      expect(ws.send).toHaveBeenCalled()
    })

    // REQ-171A-3 / #603 preserved for the team-wide compose: second Send
    // while awaitingAssistant queues on the pane, not a racing {message}.
    fireEvent.change(composer, { target: { value: 'second compose' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    const queued = await screen.findByTestId('queued-row')
    expect(queued).toHaveTextContent('second compose')
    expect(
      ws.send.mock.calls
        .map((call) => JSON.parse(String(call[0])))
        .filter((frame) => frame.message && frame.type !== 'status'),
    ).toHaveLength(1)
  })

  it('queues a multi-member send while an all-members turn is in flight', async () => {
    renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-row-all'))
    fireEvent.change(composer, { target: { value: 'first compose' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const ws = MockWebSocket.instances[0]!
    await waitFor(() => {
      expect(ws.send).toHaveBeenCalled()
    })

    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-row-codey'))
    fireEvent.click(await screen.findByTestId('os-model-row-stewie'))
    fireEvent.change(composer, { target: { value: 'both of them' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    const queued = await screen.findByTestId('queued-row')
    expect(queued).toHaveTextContent('both of them')
    expect(
      ws.send.mock.calls
        .map((call) => JSON.parse(String(call[0])))
        .filter((frame) => frame.kind === 'chat.send' && frame.message && frame.type !== 'status'),
    ).toHaveLength(1)
  })

  it('keeps Manage Team as the footer action and does not send when it is chosen (#755)', async () => {
    renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    await screen.findByTestId('os-model-search-palette')
    expect(screen.getByTestId('os-model-manage-api')).toHaveTextContent('Manage teams')
    // Mux era: the singleton's subscribe envelope always fires on mount; the
    // pin is "no chat.send" — picking Manage Team must not send a frame.
    expect(
      MockWebSocket.instances[0]!.send.mock.calls.some((c) => String(c[0]).includes('"kind":"chat.send"')),
    ).toBe(false)
  })

  it('REQ-23 #331 & REQ-152: Manage Team navigates to /teams/#team_id and does not WS-send', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })

    renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-manage-api'))
    expect(assign).toHaveBeenCalledWith('/teams/#demo-team')
    expect(chatSendPayload(MockWebSocket.instances[0]!)).toEqual({})
  })
})

function SearchProbe() {
  const [params] = useSearchParams()
  return <div data-testid="search-probe">{params.toString()}</div>
}

function renderSwitchableChat(initialEntry = '/chat?blueprint=codey') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <nav>
            <Link to="/chat?blueprint=codey">Go Codey</Link>
            <Link to="/chat?blueprint=stewie">Go Stewie</Link>
          </nav>
          <SearchProbe />
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('ChatPage per-agent thread switch (REQ-14 #319)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          const agent = new URL(url, 'http://localhost').searchParams.get('agent')
          if (agent === 'codey') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent_id: 'codey',
                conversation_id: 'agt-codey',
                messages: [
                  { role: 'user', content: 'prior question A' },
                  { role: 'assistant', content: 'prior answer A' },
                ],
              }),
            } as Response
          }
          if (agent === 'stewie') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent_id: 'stewie',
                conversation_id: 'agt-stewie',
                messages: [
                  { role: 'user', content: 'prior question B' },
                  { role: 'assistant', content: 'prior answer B' },
                ],
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ agent_id: agent, messages: [], summaries: [] }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'codey', name: 'Codey', description: 'Code assistant' },
              { id: 'stewie', name: 'Stewie', description: 'Helpful agent' },
            ],
          }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('rehydrates a distinct persisted thread when the rail switches agents', async () => {
    renderSwitchableChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByText('prior question A')).toBeInTheDocument()
    expect(screen.getByText('prior answer A')).toBeInTheDocument()
    expect(screen.queryByText('prior question B')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('link', { name: 'Go Stewie' }))
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })

    expect(await screen.findByText('prior question B')).toBeInTheDocument()
    expect(screen.queryByText('prior question A')).not.toBeInTheDocument()
    expect(screen.getByTestId('search-probe')).toHaveTextContent('blueprint=stewie')

    fireEvent.click(screen.getByRole('link', { name: 'Go Codey' }))
    expect(await screen.findByText('prior question A')).toBeInTheDocument()
    expect(screen.queryByText('prior question B')).not.toBeInTheDocument()

    const threadCalls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.includes('/chat/thread/'))
    expect(threadCalls.some((url) => url.includes('agent=codey'))).toBe(true)
    expect(threadCalls.some((url) => url.includes('agent=stewie'))).toBe(true)
  })
})

describe('ChatPage selected session persist (#794)', () => {
  const owner = 'c'.repeat(48)
  beforeEach(() => {
    __resetRailPreviewScopeForTests(owner)
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          const cid = new URL(url, 'http://localhost').searchParams.get('conversation_id')
          if (cid === 'sess-wrong') {
            return { ok: true, status: 200, json: async () => ({
              agent_id: 'codey', conversation_id: 'different-session', messages: [],
            }) } as Response
          }
          if (cid === 'sess-notes') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent_id: 'codey',
                conversation_id: 'sess-notes',
                rail_cache_scope: owner,
                session_title: 'Notes',
                messages: [
                  { role: 'user', content: 'notes from A' },
                  { role: 'assistant', content: 'reply A' },
                ],
              }),
            } as Response
          }
          if (cid === 'sess-old') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent_id: 'codey',
                conversation_id: 'sess-old',
                messages: [
                  { role: 'user', content: 'older session' },
                  { role: 'assistant', content: 'old reply' },
                ],
              }),
            } as Response
          }
          if (cid === 'sess-gone' || cid === 'cli-cli_agent-gone') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent_id: cid?.startsWith('cli-') ? 'cli_agent' : 'codey',
                conversation_id: cid,
                session_missing: true,
                messages: [],
              }),
            } as Response
          }
          if (cid === 'cli-cli_agent-abc') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                agent_id: 'cli_agent',
                conversation_id: 'cli-cli_agent-abc',
                rail_cache_scope: owner,
                messages: [
                  { role: 'status', content: 'Switched to grok session sid-1.' },
                  { role: 'user', content: 'from cli A' },
                ],
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ agent_id: 'codey', conversation_id: cid, messages: [] }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'codey', name: 'Codey', description: 'Code assistant' },
              { id: 'cli_agent', name: 'CLI Agent', description: 'CLI' },
            ],
          }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    __resetRailPreviewScopeForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('holds the socket when selected history returns a different conversation', async () => {
    renderChat('/chat?blueprint=codey&session=sess-wrong')
    expect(await screen.findAllByText('Could not verify this session’s history. Select it again to retry.')).not.toHaveLength(0)
    await act(async () => { MockWebSocket.instances[0]?.open() })
    const frames = MockWebSocket.instances.flatMap(ws => ws.send.mock.calls.map(([value]) => JSON.parse(String(value))))
    expect(frames.some(frame => frame.kind === 'subscribe' && frame.conversationId === 'sess-wrong')).toBe(false)
  })

  it('rehydrates the selected Django session after unmount without ?session=', async () => {
    const { setConversationIdForAgent } = await import('../../lib/agentChat')
    setConversationIdForAgent('codey', 'sess-old')
    const first = renderChat('/chat?blueprint=codey&session=sess-notes')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByText('notes from A')).toBeInTheDocument()
    expect(screen.queryByText('older session')).not.toBeInTheDocument()
    first.unmount()

    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })
    expect(await screen.findByText('notes from A')).toBeInTheDocument()
    expect(screen.queryByText('older session')).not.toBeInTheDocument()
    const threadCalls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.includes('/chat/thread/'))
    expect(threadCalls.some((url) => url.includes('conversation_id=sess-notes'))).toBe(true)
  })

  it('rehydrates the selected CLI conversation after unmount without ?session=', async () => {
    const { setConversationIdForAgent } = await import('../../lib/agentChat')
    setConversationIdForAgent('cli_agent', 'cli-cli_agent-abc')
    const first = renderChat('/chat?blueprint=cli_agent&session=cli-cli_agent-abc')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByText('from cli A')).toBeInTheDocument()
    first.unmount()

    renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })
    expect(await screen.findByText('from cli A')).toBeInTheDocument()
  })

  it('shows honest status when the stored session is gone — no older transcript', async () => {
    const { setConversationIdForAgent } = await import('../../lib/agentChat')
    setConversationIdForAgent('codey', 'sess-gone')
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByTestId('chat-status')).toHaveTextContent(
      'Stored session is gone',
    )
    expect(screen.queryByText('older session')).not.toBeInTheDocument()
    expect(screen.queryByText('notes from A')).not.toBeInTheDocument()
  })
})

describe('ChatPage Primary default URL (REQ-5c #322)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('canonicalizes a missing blueprint onto Primary without clobbering ?team=', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/chat']}>
            <SearchProbe />
            <Routes>
              <Route path="/chat" element={<ChatPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('search-probe')).toHaveTextContent('blueprint=support')
    })
    expect(await screen.findByRole('heading', { name: 'OS Bot' })).toBeInTheDocument()
  })
})

describe('ChatPage Compact empty/failure toasts (REQ-37 #365)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  it('toasts Nothing to compact yet on an empty thread', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Context window usage' }))
    const compact = await screen.findByRole('button', { name: 'Compact' })
    await act(async () => { fireEvent.click(compact) })
    expect(await screen.findByText('Nothing to compact yet.')).toBeInTheDocument()
  })

  it('toasts Compact failed when POST /chat/compact/ errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/compact/') && init?.method === 'POST') {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: 'boom' }),
          } as Response
        }
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'codey',
              conversation_id: 'c-fail',
              messages: [
                { role: 'user', content: 'prior question' },
                { role: 'assistant', content: 'prior answer' },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByText('prior question')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Context window usage' }))
    const compact = await screen.findByRole('button', { name: 'Compact' })
    await act(async () => { fireEvent.click(compact) })
    expect(await screen.findByText('Compact failed')).toBeInTheDocument()
    expect(screen.getByText(/boom/i)).toBeInTheDocument()
  })

  it('drops the token meter after Compact replaces raw turns with a short summary', async () => {
    const compactPayload = {
      usage: {
        type: 'context_usage',
        conversation_id: 'c-meter',
        agent_id: 'codey',
        tokens: 600,
        window: 128000,
        pct: 1,
        estimate: true,
        breakdown: { messages: 0, summaries: 400, system: 200, tools: 0 },
      },
      summary: {
        id: 1,
        conversation_id: 'c-meter',
        span: { start: 0, end: 1 },
        parent_summary_id: null,
        body: 'short',
        created_at: '2026-09-03T00:00:00Z',
        replaced_count: 2,
      },
      summaries: [
        {
          id: 1,
          conversation_id: 'c-meter',
          span: { start: 0, end: 1 },
          parent_summary_id: null,
          body: 'short',
          created_at: '2026-09-03T00:00:00Z',
          replaced_count: 2,
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/compact/') && init?.method === 'POST') {
          return {
            ok: true,
            status: 200,
            json: async () => compactPayload,
          } as Response
        }
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'codey',
              conversation_id: 'c-meter',
              messages: [
                { role: 'user', content: 'aaaaaaaaaaaaaaaa' },
                { role: 'assistant', content: 'bbbbbbbbbbbbbbbb' },
              ],
              summaries: [],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=codey&session=c-meter')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByText('aaaaaaaaaaaaaaaa')).toBeInTheDocument()
    // #776: usage arrives as the server-reported badge (WS frame), not a
    // client-side navbar estimate meter.
    await act(async () => {
      MockWebSocket.instances[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'context_usage',
            conversation_id: 'c-meter',
            agent_id: 'codey',
            tokens: 12000,
            window: 128000,
            pct: 9,
            estimate: true,
            breakdown: { messages: 8000, summaries: 2000, system: 1500, tools: 500 },
          }),
        }),
      )
    })
    const badge = screen.getByTestId('context-usage-badge')
    expect(badge).toHaveTextContent('12k / 128k tok')

    fireEvent.click(screen.getByRole('button', { name: 'Context window usage' }))
    const compact = await screen.findByRole('button', { name: 'Compact' })
    await act(async () => { fireEvent.click(compact) })
    await screen.findByTestId('chat-summary')
    expect(screen.getByTestId('context-usage-badge')).toHaveTextContent('600 / 128k tok')
  })

  it('hover Compress to here posts a span ending at that message', async () => {
    const compactPayload = {
      summary: {
        id: 1,
        conversation_id: 'c-here',
        span: { start: 0, end: 1 },
        parent_summary_id: null,
        body: 'early digest',
        created_at: '2026-09-03T00:00:00Z',
        replaced_count: 2,
      },
      summaries: [
        {
          id: 1,
          conversation_id: 'c-here',
          span: { start: 0, end: 1 },
          parent_summary_id: null,
          body: 'early digest',
          created_at: '2026-09-03T00:00:00Z',
          replaced_count: 2,
        },
      ],
    }
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/chat/compact/') && init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => compactPayload,
        } as Response
      }
      if (url.includes('/chat/thread/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            agent_id: 'codey',
            conversation_id: 'c-here',
            messages: [
              { role: 'user', content: 'first question' },
              { role: 'assistant', content: 'first answer' },
              { role: 'user', content: 'later stays raw' },
            ],
            summaries: [],
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByText('first answer')).toBeInTheDocument()
    const buttons = screen.getAllByRole('button', { name: 'Compress to here' })
    expect(buttons.length).toBeGreaterThan(0)
    await act(async () => {
      fireEvent.click(buttons[1])
    })
    await screen.findByTestId('chat-summary')
    const compactCall = fetchMock.mock.calls.find(
      (entry) => String(entry[0]).includes('/chat/compact/') && entry[1]?.method === 'POST',
    )
    expect(compactCall).toBeTruthy()
    const posted = JSON.parse(String(compactCall?.[1]?.body || '{}'))
    expect(posted.span_start).toBe(0)
    expect(posted.span_end).toBe(1)
    expect(screen.getByText('later stays raw')).toBeInTheDocument()
  })

  it('opens session token diagnostics popup when clicking the context badge (REQ-115, #776)', async () => {
    vi.stubGlobal('fetch', vi.fn(verifiedThreadFetch))
    renderChat('/chat?blueprint=support&session=c1')
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1))
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    // The badge only renders once usage is known — push a server frame.
    await act(async () => {
      MockWebSocket.instances[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'context_usage',
            conversation_id: 'c1',
            agent_id: 'support',
            tokens: 12300,
            window: null,
            pct: null,
            estimate: true,
            breakdown: { messages: 8000, summaries: 2000, system: 1500, tools: 800 },
          }),
        }),
      )
    })
    const badge = screen.getByTestId('context-usage-badge')
    expect(badge).toBeInTheDocument()

    fireEvent.click(badge)

    expect(await screen.findByTestId('token-diagnostics-modal')).toBeInTheDocument()
    expect(screen.getByText('Session Token Diagnostics')).toBeInTheDocument()
  })

  it('renders the context badge for API agents and not for CLI or remote agents (#776)', async () => {
    vi.stubGlobal('fetch', vi.fn(verifiedThreadFetch))
    const { unmount: unmountApi } = renderChat('/chat?blueprint=support&session=c1')
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1))
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await act(async () => {
      MockWebSocket.instances[0]?.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'context_usage',
            conversation_id: 'c1',
            agent_id: 'support',
            tokens: 12300,
            window: null,
            pct: null,
            estimate: true,
            breakdown: { messages: 8000, summaries: 2000, system: 1500, tools: 800 },
          }),
        }),
      )
    })
    expect(screen.getByTestId('context-usage-badge')).toBeInTheDocument()
    unmountApi()

    MockWebSocket.instances = []
    const { unmount: unmountCli } = renderChat('/chat?blueprint=cli_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(screen.queryByTestId('context-usage-badge')).toBeNull()
    unmountCli()

    MockWebSocket.instances = []
    const { unmount: unmountGrok } = renderChat('/chat?blueprint=grok')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(screen.queryByTestId('context-usage-badge')).toBeNull()
    unmountGrok()

    MockWebSocket.instances = []
    const { unmount: unmountRemote } = renderChat('/chat?remote=hermes')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(screen.queryByTestId('context-usage-badge')).toBeNull()
    unmountRemote()
  })
})

const REMOTE_ROSTER = {
  object: 'list',
  data: [
    {
      id: 'harness-team',
      object: 'team_roster',
      name: 'Harness Team',
      description: 'Remotes as Team members',
      members: [
        { id: 'hermes', name: 'Hermes', kind: 'remote', role: 'default' },
        { id: 'omb', name: 'OpenMousBot', kind: 'remote', role: 'default' },
        { id: 'rakazo', name: 'Rakazo', kind: 'remote', role: 'default' },
      ],
    },
  ],
}

describe('ChatPage remote members (PR #318 / REQ-23)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => REMOTE_ROSTER,
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('lists configured remotes as kind=remote in the unlabeled member dropdown', async () => {
    renderChat('/chat?team=harness-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    // #755: roster rows live in the composer picker's palette.
    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    await screen.findByTestId('os-model-search-palette')
    const options = ['all', 'hermes', 'omb', 'rakazo'].map((id) =>
      screen.getByTestId(`os-model-row-${id}`).textContent,
    )
    expect(options[0]).toContain('All members')
    expect(options[1]).toContain('Hermes (remote/default)')
    expect(options[2]).toContain('OpenMousBot (remote/default)')
    expect(options[3]).toContain('Rakazo (remote/default)')
    expect(screen.getByRole('heading', { name: 'Harness Team' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeInTheDocument()
  })

  it('sends params {team, target} for a remote member', async () => {
    renderChat('/chat?team=harness-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-row-hermes'))
    fireEvent.change(composer, { target: { value: 'ping hermes' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const ws = MockWebSocket.instances[0]!
    await waitFor(() => {
      expect(ws.send).toHaveBeenCalled()
    })
    expect(chatSendPayload(ws)).toEqual({
      message: 'ping hermes',
      params: { team: 'harness-team', target: 'hermes', enabled_tools: [] },
    })
  })
})

describe('ChatPage voice input stub (PR #322 / REQ-77)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubVoiceRecorder() {
    vi.stubGlobal('navigator', {
      ...navigator,
      mediaDevices: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
    })
    vi.stubGlobal(
      'MediaRecorder',
      class {
        mimeType = 'audio/webm'
        state = 'recording'
        ondataavailable: ((event: { data: Blob }) => void) | null = null
        onstop: (() => void) | null = null
        onerror: (() => void) | null = null
        start() {
          this.ondataavailable?.({ data: new Blob(['abcd'], { type: 'audio/webm' }) })
        }
        stop() {
          this.state = 'inactive'
          this.onstop?.()
        }
      },
    )
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:voice-note')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  }

  async function recordUntilOffer() {
    // #1322: hold-to-record starts the voice-note session; a short click is STT.
    const mic = screen.getByRole('button', { name: 'Voice input' })
    fireEvent.pointerDown(mic, { button: 0, pointerId: 1 })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, VOICE_NOTE_HOLD_MS + 50))
    })
    const stop = await screen.findByRole('button', { name: 'Stop recording' })
    fireEvent.pointerUp(stop, { button: 0, pointerId: 1 })
    expect(await screen.findByTestId('voice-note-offer')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send voice note' })).toBeInTheDocument()
  }

  it('#1322 toasts when the microphone is missing — no live mic / LAN', async () => {
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Voice input' }))
    expect(await screen.findByText(/Microphone capture is not available/i)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeInTheDocument()
    // #1070: idle send stays mounted, disabled.
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it('#1322 system STT cannot transcribe a recorded note: says so, keeps the note, sends nothing', async () => {
    class FakeRec {
      onresult: ((event: { results: Array<Array<{ transcript: string }>> }) => void) | null = null
      onend: (() => void) | null = null
      start() {
        queueMicrotask(() => {
          this.onresult?.({ results: [[{ transcript: 'hello from mic' }]] })
          this.onend?.()
        })
      }
      stop() {
        this.onend?.()
      }
    }
    vi.stubGlobal('SpeechRecognition', FakeRec)
    stubVoiceRecorder()
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await recordUntilOffer()
    fireEvent.click(screen.getByTestId('voice-note-transcribe'))
    expect(await screen.findByText(/System speech recognition cannot transcribe this recording/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send voice note' })).toBeInTheDocument()
    const ws = MockWebSocket.instances[0]!
    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('"kind":"subscribe"'))).toHaveLength(0)
  })

  it('#1322 choosing transcription without STT does not send the recording', async () => {
    stubVoiceRecorder()
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await recordUntilOffer()
    fireEvent.click(screen.getByTestId('voice-note-transcribe'))
    expect(await screen.findByText(/Speech recognition is not available/i)).toBeInTheDocument()
    const ws = MockWebSocket.instances[0]!
    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('"kind":"subscribe"'))).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Send voice note' })).toBeInTheDocument()
  })
})

describe('ChatPage Safety tool popups (REQ-55)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    window.localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 'codey', name: 'Codey' }] }),
      } as Response),
    )
  })

  afterEach(() => {
    resetAgentAttention()
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  async function openAndStart() {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-tool1" class="assistant-message"></div></div>',
        }),
      )
    })
    return ws
  }

  it('shows blue running, green done, and red denied badges', async () => {
    const ws = await openAndStart()
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'tool_status',
            id: 'c1',
            name: 'read_file',
            status: 'running',
          }),
        }),
      )
    })
    expect(screen.getByTestId('tool-status-badge')).toHaveAttribute('data-status', 'running')
    expect(screen.getByText('read_file')).toBeInTheDocument()

    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'tool_status',
            id: 'c1',
            name: 'read_file',
            status: 'done',
          }),
        }),
      )
    })
    expect(screen.getByTestId('tool-status-badge')).toHaveAttribute('data-status', 'done')

    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'tool_status',
            id: 'c2',
            name: 'wipe',
            status: 'denied',
          }),
        }),
      )
    })
    const badges = screen.getAllByTestId('tool-status-badge')
    expect(badges.some((el) => el.getAttribute('data-status') === 'denied')).toBe(true)
  })

  it('prompts on concern and Always allow skips the next prompt for that tool', async () => {
    const ws = await openAndStart()
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'tool_approval',
            id: 'ap1',
            name: 'write_file',
            agent_id: 'codey',
          }),
        }),
      )
    })
    expect(screen.getByRole('dialog', { name: 'Safety approval' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }))
    expect(chatSendPayload(ws)).toEqual({
      type: 'tool_decision',
      id: 'ap1',
      decision: 'always',
    })
    expect(screen.queryByRole('dialog', { name: 'Safety approval' })).not.toBeInTheDocument()

    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'tool_approval',
            id: 'ap2',
            name: 'write_file',
            agent_id: 'codey',
          }),
        }),
      )
    })
    expect(screen.queryByRole('dialog', { name: 'Safety approval' })).not.toBeInTheDocument()
    expect(chatSendPayload(ws)).toEqual({
      type: 'tool_decision',
      id: 'ap2',
      decision: 'always',
    })
  })

  it('flags the waiting agent on the rail until the decision resolves (#446)', async () => {
    const ws = await openAndStart()
    expect(peekApprovalWait('codey')).toBe(false)

    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'tool_approval',
            id: 'att1',
            name: 'write_file',
            agent_id: 'codey',
          }),
        }),
      )
    })
    expect(peekApprovalWait('codey')).toBe(true)
    expect(peekApprovalWait('stewie')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(peekApprovalWait('codey')).toBe(false)
  })
})

describe('ChatPage ask_user question cards (issue #221)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    window.localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 'chatbot', name: 'Chatbot', kind: 'api' }] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  async function openChat() {
    renderChat('/chat?blueprint=chatbot')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-q1" class="assistant-message"></div></div>',
        }),
      )
    })
    return ws
  }

  it('renders a blocking card and sends question_answer', async () => {
    const ws = await openChat()
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'user_question',
            id: 'deploy-profile',
            ask: 'Which profile should I deploy?',
            choices: ['staging', 'canary', 'prod'],
            other: 'Custom profile',
            agent_id: 'chatbot',
          }),
        }),
      )
    })
    expect(screen.getByTestId('question-card')).toHaveAttribute(
      'data-question-id',
      'deploy-profile',
    )
    fireEvent.click(screen.getByRole('radio', { name: 'staging' }))
    expect(chatSendPayload(ws)).toEqual({
      type: 'question_answer',
      id: 'deploy-profile',
      answer: 'staging',
    })
    expect(screen.getByRole('radio', { name: 'staging' })).toBeDisabled()
  })

  it('disables the question card while a Safety gate is pending', async () => {
    const ws = await openChat()
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'user_question',
            id: 'deploy-profile',
            ask: 'Which profile should I deploy?',
            choices: ['staging', 'canary', 'prod'],
            other: 'Custom profile',
          }),
        }),
      )
    })
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'tool_approval',
            id: 'ap1',
            name: 'write_file',
            agent_id: 'chatbot',
          }),
        }),
      )
    })
    expect(screen.getByRole('dialog', { name: 'Safety approval' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'canary' })).toBeDisabled()
  })
})

function mockChatFetches(options: {
  blueprint: string
  name: string
  kind?: 'api' | 'cli' | 'remote'
  messages: { role: 'user' | 'assistant'; content: string; edited?: boolean }[]
}) {
  const kind = options.kind ?? 'api'
  return vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/chat/thread/') && (init?.method === 'PATCH' || init?.method === 'patch')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      const messages = options.messages.map((message, index) =>
        index === body.index
          ? { ...message, content: body.content, edited: true }
          : message,
      )
      return {
        ok: true,
        status: 200,
        json: async () => ({
          agent_id: options.blueprint,
          conversation_id: body.conversation_id || `agt-1-${options.blueprint}`,
          kind,
          editable: kind === 'api',
          messages,
        }),
      } as Response
    }
    if (url.includes('/chat/thread/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          agent_id: options.blueprint,
          conversation_id: `agt-1-${options.blueprint}`,
          kind,
          editable: kind === 'api',
          messages: options.messages,
        }),
      } as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [{ id: options.blueprint, name: options.name, description: options.name }],
      }),
    } as Response
  })
}

describe('ChatPage REQ-49 message edit (API vs CLI/remote)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  it('API fixture chat shows edit on user and assistant; save is what the next send includes', async () => {
    const fetchMock = mockChatFetches({
      blueprint: 'jeeves',
      name: 'Jeeves',
      kind: 'api',
      messages: [
        { role: 'user', content: 'prior question' },
        { role: 'assistant', content: 'prior answer' },
      ],
    })
    vi.stubGlobal('fetch', fetchMock)

    renderChat('/chat?blueprint=jeeves')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByText('prior question')).toBeInTheDocument()
    expect(screen.getByText('prior answer')).toBeInTheDocument()
    expect(screen.getByRole('log', { name: 'Conversation' })).toHaveAttribute(
      'data-agent-kind',
      'api',
    )
    expect(screen.getByRole('log', { name: 'Conversation' })).toHaveAttribute(
      'data-messages-editable',
      'true',
    )

    const actionRows = screen.getAllByTestId('os-message-row-actions')
    expect(actionRows).toHaveLength(2)
    for (const row of actionRows) {
      const edit = within(row).getByRole('button', { name: 'Edit message' })
      const copy = within(row).getByRole('button', { name: 'Copy message' })
      expect(edit.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    const editButtons = screen.getAllByRole('button', { name: 'Edit message' })
    expect(editButtons).toHaveLength(2)

    fireEvent.click(editButtons[0])
    const editor = await screen.findByRole('textbox', { name: 'Edit message' })
    fireEvent.change(editor, { target: { value: 'engineered question' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(screen.getByText('engineered question')).toBeInTheDocument()
    })
    expect(await screen.findByTestId('edited-hint')).toBeInTheDocument()

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(
        (call) =>
          String(call[0]).includes('/chat/thread/') &&
          String(call[1]?.method || '').toUpperCase() === 'PATCH',
      )
      expect(patchCall).toBeTruthy()
      expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual(
        expect.objectContaining({ index: 0, content: 'engineered question' }),
      )
    })

    const ws = MockWebSocket.instances[0]!
    expect(chatSendPayload(ws)).toEqual({})

    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'follow up' } })
    fireEvent.submit(composer.closest('form')!)
    expect(chatSendPayload(ws)).toEqual({
      message: 'follow up',
      blueprint: 'jeeves',
      params: { enabled_tools: [] },
    })
  })

  it('keeps a non-default bubble theme on the send frame', async () => {
    saveBubbleTheme('irc')
    vi.stubGlobal(
      'fetch',
      mockChatFetches({
        blueprint: 'jeeves',
        name: 'Jeeves',
        kind: 'api',
        messages: [
          { role: 'user', content: 'prior question' },
          { role: 'assistant', content: 'prior answer' },
        ],
      }),
    )
    renderChat('/chat?blueprint=jeeves')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByText('prior question')).toBeInTheDocument()
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'follow up' } })
    fireEvent.submit(composer.closest('form')!)
    const ws = MockWebSocket.instances[0]!
    expect(chatSendPayload(ws)).toEqual({
      message: 'follow up',
      blueprint: 'jeeves',
      params: { enabled_tools: [], bubble_theme: 'irc' },
    })
  })

  it('clicking an API bubble does not enter edit; Edit in the action row does (REQ-867 / REQ-869)', async () => {
    vi.stubGlobal(
      'fetch',
      mockChatFetches({
        blueprint: 'jeeves',
        name: 'Jeeves',
        messages: [
          { role: 'user', content: 'click me' },
          { role: 'assistant', content: 'assistant bubble' },
        ],
      }),
    )

    renderChat('/chat?blueprint=jeeves')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByText('assistant bubble')).toBeInTheDocument()
    const bubbles = screen.getAllByTestId('chat-bubble')
    fireEvent.click(bubbles[1])
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument()

    const rows = screen.getAllByTestId('os-message-row-actions')
    expect(rows).toHaveLength(2)
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Edit message' }))
    expect(await screen.findByRole('textbox', { name: 'Edit message' })).toHaveValue(
      'assistant bubble',
    )
  })

  it('CLI fixture chat has no edit control and no click-to-edit', async () => {
    vi.stubGlobal(
      'fetch',
      mockChatFetches({
        blueprint: 'cli:grok',
        name: 'Grok CLI',
        kind: 'cli',
        messages: [
          { role: 'user', content: 'cli user' },
          { role: 'assistant', content: 'cli assistant' },
        ],
      }),
    )

    renderChat('/chat?blueprint=cli:grok')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByText('cli user')).toBeInTheDocument()
    expect(screen.getByRole('log', { name: 'Conversation' })).toHaveAttribute(
      'data-agent-kind',
      'cli',
    )
    expect(screen.getByRole('log', { name: 'Conversation' })).toHaveAttribute(
      'data-messages-editable',
      'false',
    )
    expect(screen.queryByRole('button', { name: 'Edit message' })).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByTestId('chat-bubble')[0])
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  })

  it('remote fixture chat has no edit control and no click-to-edit', async () => {
    vi.stubGlobal(
      'fetch',
      mockChatFetches({
        blueprint: 'remote:acp',
        name: 'Remote ACP',
        kind: 'remote',
        messages: [
          { role: 'user', content: 'remote user' },
          { role: 'assistant', content: 'remote assistant' },
        ],
      }),
    )

    renderChat('/chat?blueprint=remote:acp')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByText('remote user')).toBeInTheDocument()
    expect(screen.getByRole('log', { name: 'Conversation' })).toHaveAttribute(
      'data-agent-kind',
      'remote',
    )
    expect(screen.queryByRole('button', { name: 'Edit message' })).not.toBeInTheDocument()
    fireEvent.click(screen.getAllByTestId('chat-bubble')[1])
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument()
  })
})

describe('ChatPage dropdown status lines (REQ-46)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  function stubWithThreadStore(store: { messages: { role: string; content: string }[] }) {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          if (init?.method === 'POST') {
            const body = JSON.parse(String(init.body || '{}')) as {
              message?: { role?: string; content?: string }
            }
            if (body.message?.role && body.message.content) {
              store.messages.push({
                role: body.message.role,
                content: body.message.content,
              })
            }
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'team-demo-team',
              conversation_id: 'team-demo-team',
              messages: store.messages,
            }),
          } as Response
        }
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => DEMO_ROSTER,
          } as Response
        }
        if (url.includes('/v1/cli-sessions/hop')) {
          const body = JSON.parse(String(init?.body || '{}')) as {
            from_cli?: string
            to_cli?: string
            preference_phase?: string
          }
          if (body.preference_phase === 'preview') return {
            ok: true, status: 200, json: async () => ({proof: 'fixture-proof', tokens: 12, token_budget: 4000}),
          } as Response
          const fromCli = body.from_cli || 'antigravity'
          const toCli = body.to_cli || 'grok'
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'cli_session_hop',
              ...(body.preference_phase === 'confirm' ? {event_id: 'fixture-switch'} : {}),
              agent_id: 'cli_agent',
              conversation_id: 'thread-1',
              from_cli: fromCli,
              to_cli: toCli,
              kind: 'cli',
              cli_session_id: null,
              mode: 'summary',
              tokens: 12,
              token_budget: 4000,
              omitted: ['secrets', 'tool_noise'],
              empty: false,
              status: `Started a new ${toCli} session (${fromCli} → ${toCli}). Carried summary context (12 tokens).`,
              export_warning: null,
              import: 'swarm',
              injection: { text: 'seed', mode: 'summary', tokens: 12, empty: false },
            }),
          } as Response
        }
        if (url.includes('/v1/cli-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              clis: ['antigravity', 'grok'],
              configured: ['antigravity', 'grok'],
              discovered: ['grok'],
            }),
          } as Response
        }
        if (url.includes('/v1/models')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [
                { id: 'gpt-4', object: 'model', created: 0, owned_by: 'openai' },
                { id: 'grok-4', object: 'model', created: 0, owned_by: 'xai' },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'cli_agent', name: 'CLI agent', description: 'CLI' }],
          }),
        } as Response
      }),
    )
  }

  it('appends one team-target status event that is not a bubble and survives reload', async () => {
    const store = { messages: [] as { role: string; content: string }[] }
    stubWithThreadStore(store)

    const first = renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    // #755: the member pick rides the composer routing picker.
    fireEvent.click(await screen.findByTestId('routing-pill-agent'))
    fireEvent.click(await screen.findByTestId('os-model-row-stewie'))

    const status = await screen.findByTestId('chat-status')
    expect(status).toHaveTextContent('Rig target: Codey (agent/coder) → Codey, Stewie')
    expect(status).toHaveClass('os-chat-status')
    expect(status.className).not.toMatch(/chat-start|chat-end/)
    expect(status.querySelector('.chat-bubble')).toBeNull()
    expect(screen.getAllByTestId('chat-status')).toHaveLength(1)
    expect(store.messages).toHaveLength(1)
    expect(store.messages[0]).toEqual({
      role: 'status',
      content: 'Rig target: Codey (agent/coder) → Codey, Stewie',
    })

    first.unmount()
    renderChat('/chat?team=demo-team')
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })

    const restored = await screen.findByTestId('chat-status')
    expect(restored).toHaveTextContent('Rig target: Codey (agent/coder) → Codey, Stewie')
    expect(restored.className).not.toMatch(/chat-start|chat-end/)
    expect(screen.getAllByTestId('chat-status')).toHaveLength(1)
  })

  it('emits one consolidated hop status on CLI change (REQ-866)', async () => {
    const store = { messages: [] as { role: string; content: string }[] }
    stubWithThreadStore(store)

    renderChat('/chat?blueprint=cli_agent&mode=cli&cli=antigravity')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    const provider = await screen.findByLabelText('CLI provider')
    const original = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = true },
    })
    try {
      fireEvent.change(provider, {target:{value:'grok'}})
      const confirmation = await screen.findByRole('dialog', {name:'Switch CLI provider'}) as HTMLDialogElement
      expect(screen.queryByTestId('chat-status')).not.toBeInTheDocument()
      confirmation.returnValue = 'direct'
      fireEvent(confirmation, new Event('close'))
    } finally {
      if (original) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', original)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
    }

    const status = await screen.findByRole('note')
    expect(status).toHaveTextContent(
      'Started a new grok session (antigravity → grok). Carried summary context (12 tokens).',
    )
    expect(status.querySelector('.chat-bubble')).toBeNull()
    expect(screen.queryByText(/CLI: antigravity → grok/)).not.toBeInTheDocument()
    expect(screen.getAllByRole('note')).toHaveLength(1)
    expect(store.messages).toHaveLength(0)
  })

  it('renders one CLI routing picker and hides API and Remotes controls (REQ-133 / REQ-200)', async () => {
    const store = { messages: [] as { role: string; content: string }[] }
    stubWithThreadStore(store)

    renderChat('/chat?blueprint=cli_agent&mode=cli&cli=antigravity')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    expect(await screen.findByLabelText('CLI provider')).toHaveValue('antigravity')
    expect(screen.queryByTestId('navbar-routing-picker')).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'API' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Remote' })).not.toBeInTheDocument()
  })

  it('does not render mystery API/Model dropdowns on API agents in navbar (REQ-186)', async () => {
    const store = { messages: [] as { role: string; content: string }[] }
    stubWithThreadStore(store)

    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(screen.queryByRole('combobox', { name: 'API' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Model' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'CLI' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Remote' })).not.toBeInTheDocument()
  })
})

describe('ChatPage per-agent dropdown persist (REQ-180)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  function stubCliChat() {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/cli-agents/') && url.includes('/models')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ cli: 'antigravity', models: ['default', 'grok-4'] }),
          } as Response
        }
        if (url.includes('/v1/cli-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              clis: ['grok', 'antigravity'],
              installed: ['grok', 'antigravity'],
              configured: ['grok', 'antigravity'],
            }),
          } as Response
        }
        if (url.includes('/v1/preferences')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              empty: true,
              favourites: [],
              hidden_agents: [],
              hostname_override: '',
              values: {},
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'cli_agent', name: 'CLI agent', description: 'CLI' }],
            messages: [],
          }),
        } as Response
      }),
    )
  }

  it('keeps CLI + model after reload and uses them on the next send', async () => {
    stubCliChat()

    // #1812: the model is bound on the seat (agent config), not the composer —
    // the composer control is the provider (CLI) select.
    const first = renderChat('/chat?blueprint=cli_agent&mode=cli&cli=grok&model=grok-4')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    expect(await screen.findByLabelText('Model')).toHaveValue('grok-4')

    first.unmount()
    // A previously explicit dropdown choice is persisted by the routing control.
    // Dropping query parameters alone is not a saved choice, and must never
    // infer Grok merely because it is installed.
    saveLocalAgentDropdown('cli_agent', { cli: 'grok', model: 'grok-4' })
    renderChat('/chat?blueprint=cli_agent&mode=cli')
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })

    expect(await screen.findByLabelText('Model')).toHaveValue('grok-4')

    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'run with saved pin' } })
    fireEvent.submit(composer.closest('form')!)
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!
    const sent = JSON.parse(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string as string)
    expect(sent.message).toBe('run with saved pin')
    expect(sent.blueprint).toBe('cli_agent')
    expect(sent.params).toMatchObject({ cli: 'grok', model: 'grok-4' })
  })
})

describe('ChatPage cascading navbar picker (REQ-200)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  it('shows three pills and records an effort-only status line', async () => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    const store = { messages: [] as { role: string; content: string }[] }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          if (url.includes('?') === false && store.messages.length) {
            /* keep */
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'cli_agent',
              conversation_id: 'cli_agent',
              messages: store.messages,
            }),
          } as Response
        }
        if (url.includes('/v1/cli-agents/') && url.includes('/models')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              cli: 'agy',
              models: ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'claude-sonnet-4-6'],
            }),
          } as Response
        }
        if (url.includes('/v1/cli-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              clis: ['agy', 'grok'],
              installed: ['agy', 'grok'],
              configured: ['agy', 'grok'],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'cli_agent', name: 'CLI agent', description: 'CLI' }],
            messages: [],
          }),
        } as Response
      }),
    )

    renderChat('/chat?blueprint=cli_agent&mode=cli&cli=agy&model=gemini-3.8-flash-medium')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    const dialog = await screen.findByLabelText('Model')
    expect(dialog).toHaveValue('gemini-3.8-flash-medium')
    expect(within(dialog).getByText('gemini-3.8-flash-high')).toBeTruthy()
    expect(within(dialog).getByText('gemini-3.8-flash-medium')).toBeTruthy()
  })
})
describe('ChatPage seat state survives navigation (#229)', () => {
  /** #229 helpers: same wire shape the queued tests use. */
  function startStreaming(ws: MockWebSocket, id = 'message-response-abc123') {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message"></div></div>`,
      }),
    )
  }

  function finishStreaming(ws: MockWebSocket, id = 'message-response-abc123', reply = 'done') {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: `<div id="${id}" class="assistant-message" hx-swap-oob="true">${reply}</div>`,
      }),
    )
  }

  function renderSoloChat(initialEntry = '/chat?blueprint=codey') {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    return render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={[initialEntry]}>
            <SearchProbe />
            <Routes>
              <Route path="/chat" element={<ChatPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
  }

  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    resetConversationThreads()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ agent_id: 'codey', conversation_id: '', messages: [] }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }],
          }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('shows the completed reply after detach/return mid-turn (snapshot re-sync, no TrueForge loss)', async () => {
    const { unmount } = renderSoloChat('/chat?blueprint=codey')
    const ws = await act(async () => {
      MockWebSocket.instances[0]?.open()
      return MockWebSocket.instances[0]!
    })

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'question before detach' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    // Detach mid-turn: user navigates away while the reply is streaming.
    await act(async () => {
      startStreaming(ws, 'message-response-detach1')
    })
    unmount()

    // Turn completes server-side while detached; disconnect already saved the
    // partial turn, and the final content lands in the persisted thread.
    ;(fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              agent_id: 'codey',
              conversation_id: '',
              messages: [
                { role: 'user', content: 'question before detach' },
                { role: 'assistant', content: 'full reply after detach' },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }],
          }),
        } as Response
      },
    )

    // Remount: snapshot-on-mount shows the full reply, not a blank/missing turn.
    renderSoloChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
    })
    expect(await screen.findByText('full reply after detach')).toBeInTheDocument()
    expect(screen.getByText('question before detach')).toBeInTheDocument()
  })

  it('keeps the rail working animation honest: per-seat start/stop while switching', async () => {
    renderSoloChat('/chat?blueprint=codey')
    const ws = await act(async () => {
      MockWebSocket.instances[0]?.open()
      return MockWebSocket.instances[0]!
    })

    const runStates: Array<{ agentId: string; running: boolean }> = []
    const onRunState = (event: Event) => {
      const detail = cliRunStateFromEvent(event)
      if (detail) runStates.push(detail)
    }
    window.addEventListener(CLI_RUN_STATE_EVENT, onRunState)

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'work the seat' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(runStates.some((s) => s.agentId === 'codey' && s.running === true)).toBe(true)

    // Stream starts, then the turn completes → the seat's working state clears.
    await act(async () => {
      startStreaming(ws, 'message-response-mock1')
    })
    await act(async () => {
      finishStreaming(ws, 'message-response-mock1', 'reply done')
    })
    await waitFor(() => {
      expect(runStates.some((s) => s.agentId === 'codey' && s.running === false)).toBe(true)
    })
    window.removeEventListener(CLI_RUN_STATE_EVENT, onRunState)
  })

  it('stops a departed seat working state on switch-away (no stale rail animation)', async () => {
    const { unmount } = renderSoloChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'detach while working' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const runStates: Array<{ agentId: string; running: boolean }> = []
    const onRunState = (event: Event) => {
      const detail = cliRunStateFromEvent(event)
      if (detail) runStates.push(detail)
    }
    window.addEventListener(CLI_RUN_STATE_EVENT, onRunState)

    // Seat switch: the component unmounts (new route) — the cleanup must
    // publish running=false for the departed seat immediately.
    unmount()
    expect(runStates.some((s) => s.agentId === 'codey' && s.running === false)).toBe(true)
    window.removeEventListener(CLI_RUN_STATE_EVENT, onRunState)
  })
})

describe('ChatPage generations panel (#224)', () => {
  function renderSoloChat(initialEntry = '/chat?blueprint=codey') {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    return render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={[initialEntry]}>
            <SearchProbe />
            <Routes>
              <Route path="/chat" element={<ChatPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
  }

  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    resetConversationThreads()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/chat/thread/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ agent_id: 'codey', conversation_id: '', messages: [] }),
          } as Response
        }
        if (url.includes('/chat/raw-context/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              conversation_id: '',
              context: [{ role: 'user', content: 'the raw turn' }],
              summaries_included: [],
              summaries_excluded: [],
              cull_offset: 0,
              raw_turn_count: 1,
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'codey', name: 'Codey', description: 'Code assistant' }],
          }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('header avatar opens the panel with the seat tool calls and raw context', async () => {
    renderSoloChat('/chat?blueprint=codey')
    const ws = await act(async () => {
      MockWebSocket.instances[0]?.open()
      return MockWebSocket.instances[0]!
    })

    // Idle: no panel.
    expect(screen.queryByTestId('generations-panel')).toBeNull()

    // Generate a turn with a tool event so the seat has one call on record.
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'use a tool' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-gen1" class="assistant-message"></div></div>',
        }),
      )
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'tool_status',
            id: 'gen-tool-1',
            name: 'read_file',
            status: 'done',
            agent_id: 'codey',
          }),
        }),
      )
    })

    // #1354: the diagnostics entry moved to Settings — the sheet dispatches
    // this event, which the mounted chat header turns into an open panel.
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_GENERATIONS_EVENT))
    })
    const panel = await screen.findByTestId('generations-panel')
    expect(panel).toBeTruthy()
    expect(screen.getByTestId('generations-tool')).toHaveTextContent('read_file')

    // #1354: Raw is expanded by default — no toggle click required.
    expect(await screen.findByTestId('generations-raw-view')).toHaveTextContent(
      'the raw turn',
    )

    fireEvent.click(screen.getByTestId('generations-close'))
    expect(screen.queryByTestId('generations-panel')).toBeNull()
  })
})

const API_PALETTE_PROFILES = {
  object: 'llm_profiles',
  profiles: [
    {
      id: 'orchestration',
      connection_id:'orchestration',enabled:true,model_type:'chat',base_url:'https://test.invalid',
      object: 'llm_profile',
      source: 'test',
      owned_by: 'test',
      name: 'Orchestration',
      model: 'gpt-4o',
    },
    {
      id: 'orchestration-mini',
      object: 'llm_profile',
      source: 'test',
      owned_by: 'test',
      name: 'Orchestration Mini',
    },
    {
      id: 'claude-work',
      object: 'llm_profile',
      connection_id:'claude-work',enabled:true,model_type:'chat',base_url:'https://test.invalid',
      source: 'test',
      owned_by: 'test',
      name: 'Claude Work',
      model: 'anthropic/claude-3-5-sonnet',
    },
  ],
  default_llm_profile: 'orchestration',
  default_is_auto: false,
  override_per_task: false,
  task_llm_profiles: {},
  auto_picks: {},
  aliases_used: [],
  warnings: [],
  routes: {},
  task_classes: ['orchestration', 'auxiliary', 'delegation'],
}

describe('ChatPage API model palette (#281)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/llm-profiles')) {
          return { ok: true, status: 200, json: async () => API_PALETTE_PROFILES } as Response
        }
        if (url.includes('/v1/cli-agents/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              clis: [],
              known: [],
              configured: [],
              discovered: [],
              installed: [],
              suggestions: {},
              default_cli: '',
              native_consensus: {},
              catalog: {},
              list_models: {},
              rail: [
                {
                  id: 'api_agent',
                  object: 'cli.agent',
                  name: 'api_agent',
                  cli: '',
                  kind: 'api',
                  description: 'LiteLLM',
                  installed: true,
                },
              ],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'api_agent', name: 'API agent', description: 'LiteLLM' }],
            messages: [],
          }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  it('the API pill opens the gateway picker on this seat’s LLM profiles', async () => {
    renderChat('/chat?blueprint=api_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const dialog = await screen.findByLabelText('Model')
    expect(within(dialog).getByText('gpt-4o')).toBeTruthy()
    expect(within(dialog).getByText('anthropic/claude-3-5-sonnet')).toBeTruthy()
    expect(within(dialog).queryByText('Claude Work')).toBeNull()
    expect(dialog).toHaveValue('orchestration')
  })

  it.each(['', '&model=default'])('keeps an incomplete custom model draft local (%s)', async profile => {
    renderChat('/chat?blueprint=api_agent&custom_model=hidden-precise' + profile)
    await act(async () => { MockWebSocket.instances[0]?.open() })
    const draft = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(draft, { target: { value: 'Must not use another model' } })
    fireEvent.keyDown(draft, { key: 'Enter' })
    expect(draft).toHaveValue('Must not use another model')
    const frames = MockWebSocket.instances.flatMap(ws => ws.send.mock.calls)
    expect(frames.some(([wire]) => String(wire).includes('Must not use another model'))).toBe(false)
  })

  it('accepting the gateway default applies the declared profile', async () => {
    renderChat('/chat?blueprint=api_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const model = await screen.findByLabelText('Model')
    fireEvent.change(model,{target:{value:'orchestration'}})
    expect(model).toHaveValue('orchestration')
  })

  it('offers keyboard accessible API profile selection', async () => {
    renderChat('/chat?blueprint=api_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const model = await screen.findByRole('combobox',{name:'Model'})
    model.focus()
    expect(model).toHaveFocus()
    fireEvent.change(model,{target:{value:'orchestration'}})
    expect(model).toHaveValue('orchestration')
  })

  it('opens provider settings independently of the model field', async () => {
    const opened: Array<{ section?: string }> = []
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent<{ section?: string }>).detail ?? {})
    }
    window.addEventListener('swarm:open-settings', onOpen)
    renderChat('/chat?blueprint=api_agent&settings=providers')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await waitFor(() => expect(opened).toContainEqual({ section:'providers' }))
    window.removeEventListener('swarm:open-settings', onOpen)
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).not.toBeInTheDocument()
    })
    // #836: the manage footer lands on the unified Providers hub.
    expect(opened).toEqual([{ section: 'providers' }])
  })

  it('renders navbar avatar matching the remote agent id when remote is in URL', async () => {
    renderChat('/chat?remote=trueforge')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const headerAvatar = screen.getByTestId('header-avatar-generations')
    expect(headerAvatar.querySelector('[data-agent-id="trueforge"]')).toBeTruthy()
  })
})

describe('ChatPage remote ask_user card (#221 / TrueForge)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    window.localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (info: RequestInfo | URL) => {
        const url = String(info)
        if (url.includes('/api/remotes/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [
                {
                  id: 'trueforge',
                  name: 'TrueForge',
                  kind: 'remote',
                  base_url: 'http://127.0.0.1:9',
                },
              ],
            }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  async function openRemoteChat() {
    renderChat('/chat?remote=trueforge')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-remoteq1" class="assistant-message"></div></div>',
        }),
      )
    })
    return ws
  }

  it('submits the chosen answer for a blocked remote ask-user card', async () => {
    const ws = await openRemoteChat()
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'user_question',
            id: 'chatcmpl-tool-tf1',
            ask: 'Which deployment profile should I use?',
            choices: ['staging', 'canary', 'prod'],
            other: 'Other',
            agent_id: 'remote_harness',
          }),
        }),
      )
    })
    expect(screen.getByTestId('question-card')).toHaveAttribute(
      'data-question-id',
      'chatcmpl-tool-tf1',
    )
    fireEvent.click(screen.getByRole('radio', { name: 'canary' }))
    expect(chatSendPayload(ws)).toEqual({
      type: 'question_answer',
      id: 'chatcmpl-tool-tf1',
      answer: 'canary',
    })
    expect(screen.getByRole('radio', { name: 'canary' })).toBeDisabled()
  })

  it('renders a free-text-only remote question and sends the exact answer', async () => {
    const ws = await openRemoteChat()
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'user_question',
            id: 'q-empty',
            ask: 'Free text only?',
            choices: [],
            other: 'Other',
          }),
        }),
      )
    })
    const card = screen.getByTestId('question-card')
    expect(card).toHaveTextContent('Free text only?')
    expect(within(card).queryAllByRole('radio')).toHaveLength(0)
    const input = within(card).getByRole('textbox', { name: 'Other' })
    fireEvent.change(input, { target: { value: 'A real answer' } })
    fireEvent.click(within(card).getByRole('button', { name: 'Send' }))
    expect(chatSendPayload(ws)).toEqual({ type: 'question_answer', id: 'q-empty', answer: 'A real answer' })
    expect(input).toBeDisabled()
  })
})

describe('native history read-only continuation', () => {
  it.each(['qwen', 'gemini', 'omp'])('keeps an imported %s draft out of dispatch', async provider => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const data = url.pathname === '/chat/thread/' ? {
        agent_id: url.searchParams.get('agent'),
        conversation_id: url.searchParams.get('conversation_id'),
        turns: [{ role: 'user', content: 'Imported question' }],
        ui_events: [{ role: 'status', kind: 'native_history_readonly', content: 'Imported native history' }],
      } : { data: [{ id: 'cli_agent', name: 'CLI Agent', description: 'CLI' }] }
      return { ok: true, status: 200, json: async () => data } as Response
    }))
    try {
      renderChat('/chat?blueprint=cli_agent&cli=' + provider)
      await act(async () => { MockWebSocket.instances[0]?.open() })
      expect(await screen.findByTestId('chat-native-history-readonly')).toBeInTheDocument()
      const draft = screen.getByRole('textbox', { name: 'Chat message' })
      fireEvent.change(draft, { target: { value: 'Keep this draft' } })
      const send = screen.getByRole('button', { name: /^Send$/ })
      expect(send).toBeDisabled()
      fireEvent.keyDown(draft, { key: 'Enter' })
      expect(draft).toHaveValue('Keep this draft')
      expect(MockWebSocket.instances.flatMap(ws => ws.send.mock.calls).some(([frame]) =>
        String(frame).includes('Keep this draft'))).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
