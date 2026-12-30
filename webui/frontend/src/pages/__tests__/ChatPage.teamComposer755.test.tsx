/**
 * #755 — team member routing lives in the composer's routing picker, not a
 * legacy navbar `<select>`.
 *
 * The picker mounts with seatKind=team; the palette lists All members, the
 * roster (name + kind/role), and Manage Team as the footer action. Picks
 * write the same URL contract the select wrote (#288: members=all for the
 * All members choice, session=<id> for a member) and the send target follows.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useSearchParams } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { clearAllQueuedSends } from '../../lib/chatQueue'
import { rememberProfile, resetAgentProfileCache } from '../../lib/agentProfile'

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

function SearchProbe() {
  const [params] = useSearchParams()
  return <div data-testid="search-probe">{params.toString()}</div>
}

function renderTeamChat(initialEntry = '/chat?team=demo-team') {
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

function stubTeamFetch(rosters = DEMO_ROSTER, blueprints: unknown[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('team_rosters') || url.includes('team-rosters')) {
        return {
          ok: true,
          status: 200,
          json: async () => rosters,
        } as Response
      }
      if (url.includes('/v1/blueprints')) {
        return { ok: true, status: 200, json: async () => ({ data: blueprints }) } as Response
      }
      if (url.includes('/chat/thread/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            agent_id: 'team-demo-team',
            conversation_id: 'team-demo-team',
            messages: [],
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
}

async function openSocket() {
  await act(async () => {
    MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
  })
  return MockWebSocket.instances[MockWebSocket.instances.length - 1]!
}

async function openPalette() {
  fireEvent.click(await screen.findByTestId('routing-pill-agent'))
  return screen.findByTestId('os-model-search-palette')
}

describe('#755 team routing in the composer picker', () => {
  beforeEach(() => {
    resetAgentProfileCache()
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    window.localStorage.clear()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    stubTeamFetch()
  })

  afterEach(() => {
    resetAgentProfileCache()
    vi.unstubAllGlobals()
    clearAllQueuedSends()
    resetConversationThreads()
    window.localStorage.clear()
  })

  it('mounts the team picker in the composer and retires the navbar select', async () => {
    renderTeamChat()
    await openSocket()

    const picker = await screen.findByTestId('navbar-routing-picker')
    expect(picker).toHaveAttribute('data-seat-kind', 'team')
    // The legacy navbar dropdown is gone.
    expect(screen.queryByRole('combobox', { name: 'Team members' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Demo Team' })).toBeInTheDocument()
  })

  it('lists All members, the roster with kind/role, and Manage Team as the footer action', async () => {
    renderTeamChat()
    await openSocket()
    await openPalette()

    expect(await screen.findByTestId('os-model-row-all')).toBeInTheDocument()
    expect(screen.getByTestId('os-model-row-codey')).toHaveTextContent('Codey (agent/coder)')
    expect(screen.getByTestId('os-model-row-stewie')).toHaveTextContent('Stewie (agent/ops)')
    // Manage Team is the palette's footer action, not a roster row.
    expect(screen.getByTestId('os-model-manage-api')).toHaveTextContent('Manage teams')
  })

  it('picks a member and writes session=<id>; All members writes members=all', async () => {
    renderTeamChat()
    await openSocket()
    await openPalette()

    fireEvent.click(await screen.findByTestId('os-model-row-codey'))
    await waitFor(() => {
      expect(screen.getByTestId('search-probe')).toHaveTextContent('session=codey')
    })
    expect(screen.getByTestId('search-probe').textContent).not.toContain('members=')

    await openPalette()
    fireEvent.click(await screen.findByTestId('os-model-row-all'))
    await waitFor(() => {
      expect(screen.getByTestId('search-probe')).toHaveTextContent('members=all')
    })
    expect(screen.getByTestId('search-probe').textContent).not.toContain('session=')
  })

  it('tints the actual page target without replacing the team thread or draft', async () => {
    rememberProfile('codey', { avatar_color: '#f59e0b' })
    rememberProfile('stewie', { avatar_color: '#10b981' })
    rememberProfile('team:demo-team', { avatar_color: '#3b82f6' })
    renderTeamChat('/chat?team=demo-team&session=codey')
    const ws = await openSocket()
    const original = await screen.findByRole('textbox', { name: 'Chat message' }) as HTMLTextAreaElement
    await act(async () => {
      original.closest('.os-composer')?.setAttribute('style', 'background-color: rgb(38, 38, 38)')
    })
    await waitFor(() => expect(original.style.color).not.toBe(''))
    const firstColour = original.style.color
    fireEvent.change(original, { target: { value: 'Keep this unsent team draft' } })
    const threadRequests = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/chat/thread/')).length
    await waitFor(() => expect(threadRequests()).toBeGreaterThan(0))

    await openPalette()
    fireEvent.click(await screen.findByTestId('os-model-row-stewie'))
    await waitFor(() => {
      // The default seat stays selected: a second row joins the subset.
      // There is no single seat colour for a pair, so the tint clears.
      expect(screen.getByTestId('search-probe')).toHaveTextContent('session=codey%2Cstewie')
      const current = screen.getByRole('textbox', { name: 'Chat message' }) as HTMLTextAreaElement
      expect(current).toBe(original)
      expect(current.value).toBe('Keep this unsent team draft')
      expect(current.style.color).toBe('')
      expect(current.style.color).not.toBe(firstColour)
      expect(current.style.caretColor).toBe('')
    })

    await openPalette()
    fireEvent.click(await screen.findByTestId('os-model-row-all'))
    await waitFor(() => {
      expect(screen.getByTestId('search-probe')).toHaveTextContent('members=all')
      const current = screen.getByRole('textbox', { name: 'Chat message' }) as HTMLTextAreaElement
      expect(current).toBe(original)
      expect(current.value).toBe('Keep this unsent team draft')
      expect(current.style.color).toBe('')
      expect(current.style.caretColor).toBe('')
    })
    // History owners may re-read the same thread; routing must never select
    // a member-specific conversation or replace this team's draft.
    for (const [request] of vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/chat/thread/'))) {
      const params = new URL(String(request), window.location.origin).searchParams
      expect(params.get('agent')).toBe('team-demo-team')
      expect(params.get('conversation_id')).toBe('team-demo-team')
    }
    expect(ws.send.mock.calls.filter(([frame]) => !String(frame).includes('"kind":"subscribe"'))).toHaveLength(0)
  })

  it.each([true, false])('renders only saved channel members with an assigned blueprint (has member %s)', async (hasMember) => {
    const roster = { ...DEMO_ROSTER.data[0], blueprint_id: 'legacy_blueprint',
      members: hasMember ? [{ id: 'fresh', name: 'New member', kind: 'agent', role: 'coder' }] : [] }
    stubTeamFetch({ data: [roster], object: 'list' }, [{
      id: 'legacy_blueprint', name: 'Legacy', installed: true, compiled: true, rail: true,
      persona_count: 1, personas: [{ name: 'Unbound persona' }],
    }])
    renderTeamChat()
    const channel = await screen.findByRole('group', { name: 'Channel: Demo Team' })
    expect(channel).not.toHaveTextContent('Unbound persona')
    if (hasMember) expect(screen.getByRole('button', { name: 'Inspect New member' })).toBeVisible()
    else expect(screen.queryByTestId('header-team-member-pill')).toBeNull()
  })

  it('keeps the draft and route when the addressed member has left', async () => {
    renderTeamChat('/chat?team=demo-team&session=departed')
    const ws = await openSocket()
    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'Keep this draft' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(composer).toHaveValue('Keep this draft')
    expect(screen.getByTestId('search-probe')).toHaveTextContent('session=departed')
    expect(ws.send.mock.calls.filter(([frame]) => !String(frame).includes('"kind":"subscribe"'))).toHaveLength(0)
  })

  it('inspects another channel member without retargeting the draft', async () => {
    renderTeamChat('/chat?team=demo-team&session=codey')
    await openSocket()
    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'Still for Codey' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect Stewie' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Collapse agent panel' })).toBeVisible())
    expect(screen.getByTestId('search-probe')).toHaveTextContent('session=codey')
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toHaveValue('Still for Codey')
  })

  it('sends to the picked member as target', async () => {
    renderTeamChat()
    const ws = await openSocket()
    await openPalette()

    // The chat defaults to the first member. Clicking another adds them.
    fireEvent.click(await screen.findByTestId('os-model-row-stewie'))
    await waitFor(() => {
      expect(screen.getByTestId('search-probe')).toHaveTextContent('session=codey%2Cstewie')
    })

    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'ping both' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    await waitFor(() => {
      expect(ws.send).toHaveBeenCalled()
    })
    const raw = String(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')))
    const { kind: _k, conversationId: _c, ...inner } = JSON.parse(raw) as Record<string, unknown>
    expect(inner).toEqual({
      message: 'ping both',
      params: { team: 'demo-team', target: 'codey,stewie', enabled_tools: [] },
    })
  })

  it('addresses one member after All members, and will not uncheck the last one into everyone', async () => {
    renderTeamChat('/chat?team=demo-team&session=stewie')
    await openSocket()
    await openPalette()

    fireEvent.click(await screen.findByTestId('os-model-row-stewie'))
    expect(screen.getByTestId('search-probe')).toHaveTextContent('session=stewie')
    expect(screen.getByTestId('search-probe').textContent).not.toContain('members=')
    expect(screen.getByTestId('os-model-row-stewie')).toHaveAttribute('data-current', 'true')

    fireEvent.click(await screen.findByTestId('os-model-row-all'))
    await waitFor(() => {
      expect(screen.getByTestId('search-probe')).toHaveTextContent('members=all')
    })
    fireEvent.click(await screen.findByTestId('os-model-row-codey'))
    await waitFor(() => {
      expect(screen.getByTestId('search-probe')).toHaveTextContent('session=codey')
    })
    expect(screen.getByTestId('search-probe').textContent).not.toContain('members=')
  })

  it('Manage Team navigates to /teams/#team_id and never sends', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })

    renderTeamChat()
    const ws = await openSocket()
    await openPalette()

    fireEvent.click(screen.getByTestId('os-model-manage-api'))
    expect(assign).toHaveBeenCalledWith('/teams/#demo-team')
    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(0)
  })
})
