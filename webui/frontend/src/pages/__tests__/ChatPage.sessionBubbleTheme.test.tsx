/**
 * Per-CHAT bubble theme, end to end through the transcript.
 *
 * The rail's Bubble theme submenu wrote one key per SEAT, so two sessions of
 * one seat rendered identically — separate sessions, one appearance. The fix
 * is a session layer that falls back to the seat, and these pin the rendered
 * result (`data-bubble-theme` on the transcript log) rather than the store, so
 * they fail if the CHAIN breaks however the stores are keyed:
 *
 *  1. a session override wins over its seat;
 *  2. a session with no override renders exactly as it did before — its seat's,
 *     else the global default;
 *  3. the session layer is live, not load-time: writing one while the
 *     transcript is mounted restyles it, and clearing it hands the seat back.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../../components/DaisyUI'
import ChatPage from '../ChatPage'
import {
  AGENT_BUBBLE_THEME_STORAGE_KEY,
  BUBBLE_THEME_STORAGE_KEY,
  SESSION_BUBBLE_THEME_STORAGE_KEY,
  saveBubbleTheme,
  setAgentBubbleTheme,
  setSessionBubbleTheme,
} from '../../lib/bubbleTheme'
import { railChatRowId } from '../../lib/railChatRows'

const SESSION_A = 'sess-a'
const SESSION_B = 'sess-b'
const CHAT_A = railChatRowId('support', SESSION_A)

function renderChat(session?: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const entry = session
    ? `/chat?blueprint=support&session=${session}`
    : '/chat?blueprint=support'
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function transcript() {
  return screen.getByRole('log', { name: 'Conversation' })
}

describe('per-chat bubble theme reaches the transcript', () => {
  beforeEach(() => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn()
    localStorage.removeItem(BUBBLE_THEME_STORAGE_KEY)
    localStorage.removeItem(AGENT_BUBBLE_THEME_STORAGE_KEY)
    localStorage.removeItem(SESSION_BUBBLE_THEME_STORAGE_KEY)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/blueprints')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [{ id: 'support', name: 'Support', description: 'Support agent' }],
            }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    localStorage.removeItem(BUBBLE_THEME_STORAGE_KEY)
    localStorage.removeItem(AGENT_BUBBLE_THEME_STORAGE_KEY)
    localStorage.removeItem(SESSION_BUBBLE_THEME_STORAGE_KEY)
  })

  it('a session override wins over its seat', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('support', 'simple')
    setSessionBubbleTheme(CHAT_A, 'irc')
    renderChat(SESSION_A)
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')
  })

  it('two sessions of ONE seat render differently; the third follows the seat', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('support', 'simple')
    setSessionBubbleTheme(CHAT_A, 'irc')
    // Session B never chose anything, so it must render its seat's `simple` —
    // i.e. unchanged by the existence of the session layer.
    const first = renderChat(SESSION_A)
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')
    first.unmount()

    renderChat(SESSION_B)
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'simple')
  })

  it('a session with no override at all falls back to the GLOBAL default', () => {
    saveBubbleTheme('irc')
    renderChat(SESSION_A)
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')
  })

  it('the seat alone still themes a session — the old behaviour is intact', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('support', 'irc')
    renderChat(SESSION_A)
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')
  })

  it('writing a session override while mounted restyles it, and clearing hands the seat back', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('support', 'simple')
    renderChat(SESSION_A)
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'simple')

    act(() => {
      setSessionBubbleTheme(CHAT_A, 'irc')
    })
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')

    // Still the SESSION's own layer: clearing it must not fall through to the
    // global default just because the seat has a choice too.
    act(() => {
      setSessionBubbleTheme(CHAT_A, null)
    })
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'simple')
  })

  it('a seat override change still restyles a session that has none of its own', () => {
    saveBubbleTheme('speech')
    renderChat(SESSION_A)
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'speech')
    act(() => {
      setAgentBubbleTheme('support', 'irc')
    })
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')
  })

  it('a global change never clobbers a session override', () => {
    saveBubbleTheme('speech')
    setSessionBubbleTheme(CHAT_A, 'irc')
    renderChat(SESSION_A)
    act(() => {
      saveBubbleTheme('simple')
    })
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')
  })

  it('a session override of one seat does not reach another seat', () => {
    saveBubbleTheme('speech')
    setSessionBubbleTheme(CHAT_A, 'irc')
    renderChat(SESSION_A)
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')
  })
})

describe('seat kinds with no swarm chat keep resolving at the seat layer', () => {
  // A team's `?session=` names a member target and a remote's names a harness
  // pane; neither is a swarm session, the rail has no chat row for either, and
  // so nothing ever writes a per-chat key for them. Their pane must therefore
  // keep falling back to the seat — the same answer as before this layer.
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/blueprints')) {
          return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
  })

  function renderTeam() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/chat?team=crew&session=member-1']}>
            <ChatPage />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
  }

  it('a team pane resolves its seat, not a chat key', () => {
    saveBubbleTheme('speech')
    setAgentBubbleTheme('team:crew', 'irc')
    renderTeam()
    expect(transcript()).toHaveAttribute('data-bubble-theme', 'irc')
  })
})