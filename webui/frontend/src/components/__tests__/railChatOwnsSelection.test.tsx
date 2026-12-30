/**
 * A chat row and its seat must never both be the rail's current row.
 *
 * #1726 gave a new chat its own rail row and said, in the comment beside
 * `renderAgentRow`, that "the seat row stands down — the URL names a seat, but
 * the operator is in a chat". The comment described an intent the branch never
 * implemented: `chatOwnsUrl` gates the CHAT row's active state, but a seat row
 * reads `activeRail === agent.id` and `?blueprint=` is still the seat, so both
 * lit up. The operator saw it: start a new session on a seat and the agent and
 * its new chat are both highlighted, with no way to tell which one has focus.
 *
 * **Selection is mutually exclusive, by operator decision.** A chat row is a
 * PEER of its seat for selection, not a subordinate of it: the operator ruled
 * that a chat is treated as an agent in terms of UI, so selecting one must not
 * also select the other. This is not an oversight and not a "the seat stays
 * highlighted as the seat you are in" affordance — do not restore the second
 * highlight. "Treated as an agent" is about the SELECTED state only. A chat
 * row remains derived: it creates no config of its own, is not a fifth seat
 * kind, and `roles/registry.py` still refuses a role write onto a `chat:` id.
 *
 * These are the rail's own answers, not a preference:
 *
 *   1. a URL naming one of a seat's chats selects EXACTLY that chat row;
 *   2. exactly one row in the whole rail is current — a count, not a spot check,
 *      because "the twin is fixed" and "the other seats are untouched" are
 *      different properties and one test can only be one of them;
 *   3. the seat row is still REACHABLE and still goes to the seat itself — it
 *      stands down as the current page, it does not vanish or get repointed;
 *   4. `aria-current` agrees with the class: assistive tech and the eye must
 *      not be told two different things;
 *   5. the chat row's own link is untouched — it is the row the pane loads, and
 *      that is what makes it the answer rather than the seat;
 *   6. the seat's identity is carried by the CHAT row's second line instead,
 *      which is why the seat needs no second, weaker emphasis — a rail row
 *      with any highlight at all is a rail row an operator must decode, and
 *      decoding two of them is the bug being fixed.
 *
 * FAIL-BEFORE: cases 1 and 2 fail — both rows carry `aria-current="page"` and
 * `os-agent-row--active`, so the rail counts two current rows. Case 3's class
 * half fails for the same reason. Cases 3's href half, 4, 5 and 6 pass before
 * and are here so a fix that "resolved" the conflict by deleting the seat row,
 * repointing it, or breaking one of the two selection surfaces could not report
 * itself green.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

import AgentSidebar from '../AgentSidebar'
import { addRailChatRow, railChatRowId, type RailChatRow } from '../../lib/railChatRows'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { RAIL_SECTIONS_STORAGE_KEY } from '../../lib/railSections'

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
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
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

function renderRail(entry: string) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function railRows(): Promise<HTMLElement[]> {
  const list = await screen.findByRole('navigation', { name: 'Agent list' })
  await waitFor(() => {
    if (list.querySelectorAll('.os-agent-row[data-agent-id]').length < 2) {
      throw new Error('rail rows not rendered yet')
    }
  })
  return Array.from(list.querySelectorAll<HTMLElement>('.os-agent-row[data-agent-id]'))
}

function rowById(rows: HTMLElement[], id: string): HTMLElement {
  const found = rows.find((row) => row.getAttribute('data-agent-id') === id)
  expect(found, `rail row ${id}`).toBeTruthy()
  return found as HTMLElement
}

/** The rows the rail says are current, by id. */
function currentRowIds(rows: HTMLElement[]): string[] {
  return rows
    .filter((row) => row.getAttribute('aria-current') === 'page')
    .map((row) => row.getAttribute('data-agent-id') ?? '')
}

function chat(seatId: string, sessionId: string, createdAt: number): RailChatRow {
  return {
    id: railChatRowId(seatId, sessionId),
    agentId: seatId,
    sessionId,
    title: `thread ${sessionId}`,
    createdAt,
  }
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
  localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
  localStorage.setItem(RAIL_SECTIONS_STORAGE_KEY, JSON.stringify([]))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a chat row supersedes its seat as the rail current row', () => {
  it('selects only the chat the URL names', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail('/chat?blueprint=alpha&session=s2')
    const rows = await railRows()

    expect(currentRowIds(rows)).toEqual(['chat:alpha:s2'])
    expect(rowById(rows, 'chat:alpha:s2').getAttribute('aria-current')).toBe('page')
    expect(rowById(rows, 'alpha').getAttribute('aria-current')).toBeNull()
  })

  it('leaves exactly one current row in the whole rail, whatever the shape', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    addRailChatRow(chat('bravo', 'b1', 500))
    renderRail('/chat?blueprint=alpha&session=s2')
    const rows = await railRows()

    expect(rows.filter((row) => row.getAttribute('aria-current') === 'page')).toHaveLength(1)
  })

  it('keeps the seat row present and linked — it stands down, it does not vanish', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    renderRail('/chat?blueprint=alpha&session=s1')
    const rows = await railRows()

    const seat = rowById(rows, 'alpha')
    expect(seat).toBeTruthy()
    // Its selection styling is gone with its currency…
    expect(seat.classList.contains('os-agent-row--active')).toBe(false)
    // …but the row still says which seat it is, so an operator in a chat can
    // still see whose chat they are in without opening the chat row.
    expect(seat.textContent ?? '').toContain('Alpha')
  })

  it('agrees with its own active class on both rows', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    renderRail('/chat?blueprint=alpha&session=s1')
    const rows = await railRows()

    const seat = rowById(rows, 'alpha')
    const chatRow = rowById(rows, 'chat:alpha:s1')
    expect(Boolean(chatRow.classList.contains('os-agent-row--active'))).toBe(
      chatRow.getAttribute('aria-current') === 'page',
    )
    expect(Boolean(seat.classList.contains('os-agent-row--active'))).toBe(
      seat.getAttribute('aria-current') === 'page',
    )
  })

  it('leaves the chat row pointing at its own session, not at the seat', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    renderRail('/chat?blueprint=alpha&session=s1')
    const rows = await railRows()

    const chatHref = rowById(rows, 'chat:alpha:s1').getAttribute('href') ?? ''
    expect(chatHref).toContain('session=s1')
    expect(chatHref).toContain('blueprint=alpha')
  })
})

describe('the seat row stays usable while selection is exclusive', () => {
  it('still navigates to the seat itself, with no session in the URL', async () => {
    // Exclusivity is about the HIGHLIGHT. Deleting the seat row, or repointing
    // it at whatever chat happens to be open, would take away the one control
    // that gets an operator back to "the seat itself" — and would make the
    // rail unable to express that state at all.
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    renderRail('/chat?blueprint=alpha&session=s1')
    const rows = await railRows()

    const href = rowById(rows, 'alpha').getAttribute('href') ?? ''
    expect(href).toContain('blueprint=alpha')
    expect(href).not.toContain('session=')
  })

  it('states the seat ON the chat row while the seat row stands down', async () => {
    // This is the answer to "which seat am I in?", and it is why the seat row
    // needs no second, weaker emphasis of its own. A rail row carrying any
    // highlight at all is a rail row an operator has to decode, and decoding
    // two of them is the exact bug being fixed. The chat row already NAMES its
    // seat on its second line, so nothing is lost by the seat going quiet —
    // and the "which seat has chats" question is answered three other ways
    // already (chats filed directly under the seat, the seat's stacked session
    // faces, and the per-seat discussion index).
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    renderRail('/chat?blueprint=alpha&session=s1')
    const rows = await railRows()

    const chatRow = rowById(rows, 'chat:alpha:s1')
    expect(chatRow.textContent ?? '').toContain('Alpha')
  })

  it('draws no selected state on the seat that could be read as one', async () => {
    // A row with SOME emphasis is still a row the operator has to decode. The
    // seat's own emphasis state and its active class must both be absent, so
    // there is nothing in the DOM for the eye to mistake for selection.
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    renderRail('/chat?blueprint=alpha&session=s1')
    const rows = await railRows()

    const seat = rowById(rows, 'alpha')
    expect(seat.getAttribute('aria-current')).toBeNull()
    expect(seat.classList.contains('os-agent-row--active')).toBe(false)
    expect(seat.hasAttribute('aria-selected')).toBe(false)
    expect(seat.getAttribute('aria-pressed')).toBeNull()
  })
})

describe('a seat URL with no session still selects the seat', () => {
  it('leaves the seat current and no chat row', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    renderRail('/chat?blueprint=alpha')
    const rows = await railRows()

    expect(currentRowIds(rows)).toEqual(['alpha'])
  })

  it('treats a session the rail does not know as no chat row at all', async () => {
    // A stale/foreign `?session=` must not blank the seat's own currency: the
    // seat row is what the pane loads, and "the rail has no row for this
    // session" is not the same statement as "no seat is selected".
    //
    // The seat HAS chats here, deliberately. A resolver that matched on the
    // seat alone would hand the seat's currency to whichever chat came first —
    // a second row the operator did not ask for, which is the same bug under a
    // different row.
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail('/chat?blueprint=alpha&session=unknown')
    const rows = await railRows()

    expect(currentRowIds(rows)).toEqual(['alpha'])
    expect(rowById(rows, 'chat:alpha:s1').getAttribute('aria-current')).toBeNull()
    expect(rowById(rows, 'chat:alpha:s2').getAttribute('aria-current')).toBeNull()
  })

  it('matches on BOTH halves of the chat id, not the seat alone', async () => {
    // The same property, isolated so a whole-rail count cannot hide it: two
    // chats on one seat, and the URL names the second.
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail('/chat?blueprint=alpha&session=s2')
    const rows = await railRows()

    expect(currentRowIds(rows)).toEqual(['chat:alpha:s2'])
  })
})