/**
 * A new chat is named after the seat it opens, and every surface says so.
 *
 * The action used to read the literal "New session" in the rail context menu
 * and in the session picker's footer. That string named the MECHANISM and not
 * its subject: every seat in the rail offered the identical string, so from
 * either surface the operator could not tell which seat they were about to
 * open a chat with — which is the only thing the menu's position did not
 * already say.
 *
 * These are the properties that make the rename a fix rather than a
 * preference:
 *
 *   1. the label is BUILT from the seat name, and a seat the caller cannot
 *      name falls back to something honest rather than to an empty
 *      interpolation (" chat" claims to name something and does not);
 *   2. the two surfaces build it from ONE function, so a second hand-written
 *      string cannot appear and drift — the reason it lives in `railChatRows`
 *      rather than inline in each component;
 *   3. the ACCESSIBLE NAME equals the visible text. The rail menu item has no
 *      separate `aria-label`, so its name is its text content; the picker
 *      button is named by its text. If either grew a label of its own, these
 *      assertions would be the ones that noticed.
 *   4. a chat row's menu names its SEAT, not the chat. The action started from
 *      a chat row means another chat with the same agent, so a label built
 *      from the chat's own title would read as a seat called "Thread 3". The
 *      unwrapping happens in the sidebar, so this one is asserted against the
 *      rendered rail rather than against the helper.
 *
 * The second half of the file is the other half of "name it": a chat row's
 * NAME comes from Django, not from the local cache the row was filed in.
 *
 * FAIL-BEFORE: `newChatLabel` did not exist and both surfaces rendered the
 * literal, so 1, 2 and 4 have no answer that could have been produced. The
 * cached-title cases fail too — there was no canonical lookup, so the row
 * showed whatever the cache was last written with.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

import AgentSidebar from '../AgentSidebar'
import SessionPicker from '../SessionPicker'
import { osSessionListState } from '../../lib/agentSessions'
import {
  addRailChatRow,
  NEW_CHAT_LABEL,
  newChatLabel,
  railChatRowId,
} from '../../lib/railChatRows'
import { railMenuItems } from '../../lib/railContextMenu'
import { upsertAgentSession } from '../../lib/scaleOutSessions'

describe('newChatLabel names the seat it opens', () => {
  it('builds the label from the seat name', () => {
    expect(newChatLabel('grok')).toBe('grok chat')
    expect(newChatLabel('Chief of Staff')).toBe('Chief of Staff chat')
  })

  it('trims the name and falls back when there is none to use', () => {
    // An empty interpolation renders a leading space and the word "chat" —
    // worse than a generic label, because it claims to name something.
    for (const blank of ['', '   ', null, undefined]) {
      expect(newChatLabel(blank)).toBe(NEW_CHAT_LABEL)
      expect(newChatLabel(blank).startsWith(' ')).toBe(false)
    }
  })

  it('is the one place both surfaces read their label from', () => {
    // The rail menu spec and the picker's button text are the two answers an
    // operator sees. Same function, same seat ⇒ same string, by construction
    // rather than by two edits staying in step.
    const seat = 'Alpha'
    const spec = railMenuItems({
      kind: 'api',
      pinned: false,
      hidden: false,
      unread: false,
      seatName: seat,
      hasNewSession: true,
    }).find((item) => item.id === 'new-session')
    expect(spec?.label).toBe(newChatLabel(seat))

    render(
      <SessionPicker
        open
        agentName={seat}
        sessions={[]}
        listState={osSessionListState({ rows: [] })}
        onClose={() => undefined}
        onSelect={() => undefined}
        onNewSession={() => undefined}
      />,
    )
    const button = screen.getByRole('button', { name: newChatLabel(seat) })
    expect(button.textContent).toBe(newChatLabel(seat))
  })
})

/* ------------------------------------------------------------------ */
/* The rendered rail                                                    */
/* ------------------------------------------------------------------ */

function blueprint(id: string, name: string, description: string) {
  return {
    id,
    object: 'blueprint' as const,
    name,
    description,
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    rail: true,
  }
}

const blueprints = [
  blueprint('alpha', 'Alpha', 'First seat'),
  blueprint('bravo', 'Bravo', 'Second seat'),
]

function listResponse(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ object: 'list', data }) } as Response
}

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.includes('/v1/preferences')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'user_preferences',
          principal: 'session:test',
          guest: true,
          empty: true,
          favourites: [],
          hidden_agents: [],
        }),
      } as Response
    }
    // The chat-session create endpoint — the action under test goes through it.
    if (url.includes('/sessions/') && method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'sess-new',
          conversation_id: 'sess-new',
          agent_id: 'alpha',
          title: 'Fresh thread',
          snippet: '',
          created_at: '2026-09-29T10:00:00Z',
          updated_at: '2026-09-29T10:00:00Z',
          labels: [],
          cli_session_id: null,
          status: 'finished',
        }),
      } as Response
    }
    if (url.includes('/blueprint')) {
      return listResponse(
        blueprints.map((b) => ({
          ...b,
          agent_id: b.id,
          specialty: 'engineer',
          color: '#6366f1',
          icon: '',
          type: 'specialist',
          kind: 'api',
          agent_type: 'api',
          avatarSrc: '',
        })),
      )
    }
    return listResponse([])
  })
}

function renderRail() {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat?blueprint=alpha']}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function railRow(list: HTMLElement, railId: string): Promise<HTMLElement> {
  return waitFor(() => {
    const row = list.querySelector<HTMLElement>(
      `.os-agent-row[data-agent-id="${railId}"]`,
    )
    expect(row, `rail row ${railId}`).not.toBeNull()
    return row as HTMLElement
  })
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the rail menu on a chat row names the seat, not the chat', () => {
  it('offers the seat-named action from both rows', async () => {
    vi.stubGlobal('fetch', mockFetch())
    renderRail()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })

    fireEvent.contextMenu(await railRow(list, 'alpha'))
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Alpha chat$/i }))

    const chatRowId = (await waitFor(() => {
      const row = list.querySelector<HTMLElement>('.os-agent-row[data-agent-id^="chat:alpha:"]')
      expect(row).not.toBeNull()
      return (row as HTMLElement).getAttribute('data-agent-id') as string
    }))
    // Whatever the chat row calls itself, its menu action is the SEAT's: the
    // action starts another chat with the agent underneath.
    expect(await railRow(list, chatRowId).then((r) => r.textContent ?? '')).not.toContain(
      'Alpha chat',
    )

    fireEvent.contextMenu(await railRow(list, chatRowId))
    expect(await screen.findByRole('menuitem', { name: /^Alpha chat$/i })).toBeInTheDocument()
  })

  it('keeps the visible text and the accessible name the same string', async () => {
    vi.stubGlobal('fetch', mockFetch())
    renderRail()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    fireEvent.contextMenu(await railRow(list, 'alpha'))

    const item = await screen.findByRole('menuitem', { name: /^Alpha chat$/i })
    // The rail menu item carries no `aria-label` of its own, so a label that
    // drifted from the visible text would leave the two disagreeing here.
    expect(item.getAttribute('aria-label')).toBeNull()
    expect(item.textContent).toContain('Alpha chat')
  })
})

describe('a chat row shows the name Django gave it', () => {
  it('prefers the canonical session title over the cached one', async () => {
    // `railChatRows` is a local cache written once, when the chat is created
    // and the session has no title yet. The retitle that names a chat after
    // its first exchange therefore never arrives, and the row would read
    // "New chat" for the life of the thread.
    vi.stubGlobal('fetch', mockFetch())
    upsertAgentSession({
      id: 'sess-1',
      agentId: 'alpha',
      title: 'Billing integration',
      snippet: '',
      status: 'finished',
      startedAt: 1,
      updatedAt: 2,
    })
    addRailChatRow({
      id: railChatRowId('alpha', 'sess-1'),
      agentId: 'alpha',
      sessionId: 'sess-1',
      title: 'New chat',
      createdAt: 3,
    })
    renderRail()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const chatRow = await railRow(list, 'chat:alpha:sess-1')
    expect(chatRow.textContent ?? '').toContain('Billing integration')
    expect(chatRow.textContent ?? '').not.toContain('New chat')
  })

  it('keeps the cached title when the session list has no row for it', async () => {
    // A stale cache must never BLANK a row — only ever fail to improve it.
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow({
      id: railChatRowId('alpha', 'unknown-session'),
      agentId: 'alpha',
      sessionId: 'unknown-session',
      title: 'Cached title',
      createdAt: 3,
    })
    renderRail()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const chatRow = await railRow(list, 'chat:alpha:unknown-session')
    expect(chatRow.textContent ?? '').toContain('Cached title')
  })
})