/** The workspace bot search and a remote provider roster use different entry points. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../../components/DaisyUI'
import ChatPage from '../ChatPage'

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []

  readyState: number = MockWebSocket.CONNECTING
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null

  send = vi.fn()
  close = vi.fn(() => {
    this.readyState = 3
  })

  constructor(public url: string) {
    MockWebSocket.instances.push(this)
  }
}

const BLUEPRINTS = [
  { id: 'gpt-5', name: 'GPT-5', description: 'api seat' },
  { id: 'claude-opus', name: 'Claude Opus', description: 'api seat' },
]
const CLI_AGENTS = {
  // `rail` is where the seat rows live; `data` carries none of them.
  rail: [
    { id: 'opencode-a', object: 'cli.agent', name: 'Opencode A', cli: 'opencode', kind: 'cli', description: '', installed: true },
    { id: 'codex-a', object: 'cli.agent', name: 'Codex A', cli: 'codex', kind: 'cli', description: '', installed: true },
  ],
  clis: ['opencode', 'codex'],
  // The kind base's published declarations — without them the CLI seat greys
  // the Agent picker out and the test measures a disabled button.
  seat_capabilities: { cli: { agents: { enabled: true, reason: '' } } },
}
const REMOTES = [
  // The declared `agents` flag is what makes this remote list its own roster
  // rather than the cross-kind palette.
  {
    id: 'hermes', title: 'Hermes', kind: 'hermes', source: 'config',
    capabilities: { agents: true, sessions: true, tasks: false },
  },
]
/** A remote seat's roster arrives over the remote transport, not a workspace query. */
const REMOTE_OPERATE = { data: { agents: [{ id: 'hermes-1', name: 'Hermes One' }, { id: 'hermes-2', name: 'Hermes Two' }] } }
/** Team rosters arrive from the roster URLs, never from the teams admin API. */
const TEAM_ROSTERS = {
  object: 'list',
  data: [
    {
      id: 'squad-a',
      object: 'team_roster',
      name: 'Squad A',
      description: 'Example multi-agent roster',
      members: [{ id: 'codey', name: 'Codey', kind: 'agent', role: 'coder' }],
    },
  ],
}
/**
 * The synthetic role seats (`support` / `gate` / `skeptic`) are injected into
 * the blueprint roster by `exampleRoleAgents`, so an API seat legitimately
 * offers them alongside the fetched blueprints. They are API seats like any
 * other; the assertion that matters is that no OTHER KIND is on the list.
 */

function SelectFixtureSession() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/chat?blueprint=gpt-5&session=picked-existing')}>
      Select fixture session
    </button>
  )
}

function renderChat(entry: string, showFixturePicker = false) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ChatPage />
          {showFixturePicker && <SelectFixtureSession />}
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  MockWebSocket.instances = []
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('WebSocket', MockWebSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      const request = new URL(url, 'http://localhost')
      if (request.pathname === '/chat/thread/' && request.searchParams.get('agent') === 'gpt-5'
        && request.searchParams.get('conversation_id') === 'picked-existing') {
        return { ok: true, status: 200, json: async () => ({
          agent_id: 'gpt-5', conversation_id: 'picked-existing', messages: [], summaries: [],
        }) } as Response
      }
      if (url.includes('team_rosters') || url.includes('team-rosters')) {
        return { ok: true, status: 200, json: async () => TEAM_ROSTERS } as Response
      }
      // Before the workspace `/v1/remotes` list — this path also contains it.
      if (url.includes('/operate/')) {
        return { ok: true, status: 200, json: async () => REMOTE_OPERATE } as Response
      }
      if (url.includes('/v1/blueprints')) {
        return { ok: true, status: 200, json: async () => ({ data: BLUEPRINTS }) } as Response
      }
      if (url.includes('/v1/cli-agents')) {
        return { ok: true, status: 200, json: async () => CLI_AGENTS } as Response
      }
      if (url.includes('/v1/remotes')) {
        return { ok: true, status: 200, json: async () => ({ data: REMOTES }) } as Response
      }
      return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
    }),
  )
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('navbar bot search and remote agent selection', () => {
  it.each([
    '/chat?blueprint=gpt-5&seatView=browse',
    '/chat?blueprint=cli_agent&cli=codex&seatView=browse',
    '/chat?remote=hermes&seatView=browse',
  ])('opens the seat without hydrating or minting a conversation for %s', async (entry) => {
    renderChat(entry)
    expect(await screen.findByText(/Choose a conversation from History|Session history is unavailable/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Chat message' })).not.toBeInTheDocument()
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/chat/thread/'))).toBe(false)
    expect(Object.keys(localStorage).some(key => key.startsWith('swarm_agent_chat:'))).toBe(false)
  })


  it('subscribes only to the conversation explicitly selected after browsing a seat', async () => {
    renderChat('/chat?blueprint=gpt-5&seatView=browse', true)
    await screen.findByText('Choose a conversation from History.')
    expect(MockWebSocket.instances).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Select fixture session' }))
    await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0))
    await act(async () => {
      for (const socket of MockWebSocket.instances) {
        socket.readyState = MockWebSocket.OPEN
        socket.onopen?.(new Event('open'))
      }
    })
    const subscriptions = MockWebSocket.instances.flatMap(socket =>
      socket.send.mock.calls.map(([wire]) => JSON.parse(wire as string))
        .filter(frame => frame.kind === 'subscribe'),
    )
    expect(subscriptions.map(frame => frame.conversationId)).toEqual(['picked-existing'])
  })

  it.each([
    '/chat?cli=codex',
    '/chat?blueprint=opencode-a',
    '/chat?blueprint=gpt-5',
    '/chat?team=squad-a',
    '/chat?team=%20squad-a%20',
    '/chat?team=ghost-team',
    '/chat?blueprint=no-such-seat',
    '/chat?blueprint=claude-opus',
  ])('omits a provider bot picker from %s', async (entry) => {
    renderChat(entry)
    await screen.findByTestId('selected-agent-header')
    expect(screen.queryByTestId('os-navbar-agent-picker')).not.toBeInTheDocument()
    expect(screen.queryByTestId('os-navbar-agent-picker-menu')).not.toBeInTheDocument()
  })

  it('does not present Hermes models or runs as selectable bots', async () => {
    renderChat('/chat?remote=hermes')
    await screen.findByTestId('selected-agent-header')
    expect(screen.queryByTestId('os-navbar-agent-picker')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Find a bot' })).not.toBeInTheDocument()
  })

})
