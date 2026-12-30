/**
 * #2047 — the rail row states which of a seat's discussions it is.
 *
 * #1902 landed the transcript half and named the rail as not-done. A chat is
 * its own rail row (`railChatRows.ts`), so two discussions with one agent are
 * two adjacent rows with the same `agentId`, the same face, and — until now —
 * nothing to tell them apart. `lib/seatInstances` already owns the DECISION
 * (which row is secondary, what its index is, which cases refuse to be
 * numbered) and `components/SeatInstanceBadge` already owns the MARKER; this
 * file asserts that the rail row CONSUMES both rather than re-deriving either.
 *
 * The cases below are the decisions, not examples of them:
 *
 *   1. a seat with one chat draws **no index** (a marker on every row marks
 *      nothing);
 *   2. the **first** chat is plain and later ones are numbered;
 *   3. three chats are `#2` and `#3` — distinct, not four identical marks;
 *   4. the index **replaces** the #1726 chat glyph rather than stacking with it,
 *      because they want the same corner and a numbered row is a chat row by
 *      construction, so the glyph's answer is already inside the number;
 *   5. the numeral is `aria-hidden` decoration and the row's own accessible
 *      NAME carries the sentence — not colour, not a glyph a reader has to
 *      decode, and not a new tab stop;
 *   6. the rail reads the chat-row store **live**: starting a second chat
 *      numbers the new row with no reload, and closing the first renumbers the
 *      rest — the ceiling `lib/seatInstances` documents, asserted here so it is
 *      behaviour rather than a surprise;
 *   7. the face is still the row's own resolved seat face — the overlay adds no
 *      second avatar lookup, and the drawn `<img>` is what `seatAvatarSrc`
 *      resolves for every row of that seat, numbered or not.
 *
 * FAIL-BEFORE: no rail row read `seatInstances`, so cases 2, 3, 4, 5, 6 and 7
 * fail on the pre-change tree — there is no `[data-seat-instance]` element at
 * all, every chat row still draws the glyph, and no row's accessible name
 * mentions a discussion. Cases 1 and 7's "no marker" halves pass before too,
 * and they are here so a suite that drew a marker unconditionally could not
 * report itself green.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

import AgentSidebar from '../AgentSidebar'
import {
  addRailChatRow,
  railChatRowId,
  removeRailChatRow,
  type RailChatRow,
} from '../../lib/railChatRows'
import { seatAvatarSrc } from '../../lib/seatAvatar'
import {
  SEAT_INSTANCE_BADGE_TESTID,
  SEAT_INSTANCE_LABEL_TESTID,
} from '../SeatInstanceBadge'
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

/** Two seats, so a count taken over the whole rail is distinguishable from one
 *  taken over one seat — the bug that would put `#3` on a lone chat. */
const blueprints = [blueprint('alpha', 'Alpha', 'First seat'), blueprint('bravo', 'Bravo', 'Second seat')]

/** An uploaded face on `alpha`, so a second avatar lookup on this surface would
 *  have somewhere to disagree with `seatAvatarSrc`. */
const ALPHA_FACE = '/media/alpha-face.png'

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
          avatarSrc: b.id === 'alpha' ? ALPHA_FACE : '',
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
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** Wait until both seats have rendered, then hand back every rail row. */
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

function chat(seatId: string, sessionId: string, createdAt: number): RailChatRow {
  return {
    id: railChatRowId(seatId, sessionId),
    agentId: seatId,
    sessionId,
    title: `thread ${sessionId}`,
    createdAt,
  }
}

/** The overlay's visible numeral inside one row, or `null`. */
function indexGlyph(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>(`[data-testid="${SEAT_INSTANCE_BADGE_TESTID}"]`)
}

/** The overlay's clipped sentence inside one row, or `null`. */
function indexLabel(row: HTMLElement): string | null {
  return row.querySelector(`[data-testid="${SEAT_INSTANCE_LABEL_TESTID}"]`)?.textContent ?? null
}

/** Every `data-seat-instance` in the rail, row by row, in DOM order. */
function drawnIndexes(rows: HTMLElement[]): Array<string | null> {
  return rows.map((row) => indexGlyph(row)?.getAttribute('data-seat-instance') ?? null)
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

describe("#2047 a rail row says which of its seat's discussions it is", () => {
  it('numbers the second chat of a seat and leaves the seat row and the first chat plain', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail()
    const rows = await railRows()

    const seat = rowById(rows, 'alpha')
    const first = rowById(rows, 'chat:alpha:s1')
    const second = rowById(rows, 'chat:alpha:s2')

    // The seat row is never numbered: it is not a conversation, so there is no
    // index to state however many chats hang off it.
    expect(indexGlyph(seat)).toBeNull()
    expect(indexLabel(seat)).toBeNull()
    // Neither is the FIRST chat. A marker on every row marks nothing.
    expect(indexGlyph(first)).toBeNull()
    expect(indexLabel(first)).toBeNull()

    expect(indexGlyph(second)?.textContent).toBe('#2')
    expect(indexGlyph(second)?.getAttribute('data-seat-instance')).toBe('2')
    expect(indexGlyph(second)?.getAttribute('data-seat-instance-total')).toBe('2')
  })

  it('gives three chats of one seat two DISTINCT indexes, and leaves another seat alone', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    addRailChatRow(chat('alpha', 's3', 3000))
    // `bravo` has one chat. `alpha`'s three are not `bravo`'s business — a count
    // taken over the whole rail instead of over one seat is what would put a
    // number on a seat that has no second discussion.
    addRailChatRow(chat('bravo', 'b1', 500))
    renderRail()
    const rows = await railRows()

    const alphaChats = rows.filter((row) =>
      (row.getAttribute('data-agent-id') || '').startsWith('chat:alpha:'),
    )
    expect(alphaChats).toHaveLength(3)
    expect(
      alphaChats.map((row) => indexGlyph(row)?.textContent ?? null).sort(),
    ).toEqual([null, '#2', '#3'].sort())
    expect(indexGlyph(rowById(rows, 'chat:bravo:b1'))).toBeNull()
    expect(indexGlyph(rowById(rows, 'bravo'))).toBeNull()
    // Two numbers in the rail and no more: `#2` and `#3`, each on its own row.
    expect(drawnIndexes(rows).filter(Boolean).sort()).toEqual(['2', '3'])
    // Deliberately NOT ascending in DOM order. The index is the chat's position
    // in CREATION order, and the rail shows the newest chat first and lets the
    // operator drag rows anywhere — so display order says nothing about which
    // discussion is older. Asserted as a fact rather than sorted away, because
    // "the numbers run down the rail in order" is the reading a user will try,
    // and the module's documented ceiling is where the honest answer lives.
    expect(
      rows
        .filter((row) => (row.getAttribute('data-agent-id') || '').startsWith('chat:alpha:'))
        .map((row) => indexGlyph(row)?.getAttribute('data-seat-instance') ?? null),
    ).toEqual(['3', '2', null])
  })

  it('puts the index in the face slot, where the transcript puts it', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail()
    const rows = await railRows()
    const second = rowById(rows, 'chat:alpha:s2')

    const slot = second.querySelector<HTMLElement>('.os-agent-row__avatar-slot')
    expect(slot).not.toBeNull()
    // Inside the face slot — the same container, and therefore the same corner,
    // the transcript's overlay occupies. Not beside the name: the ultra-compact
    // tier drops the label column outright, so a mark there would vanish at
    // exactly the width where three chats of one seat need telling apart.
    expect(slot?.contains(indexGlyph(second) as Node)).toBe(true)
    const labelCol = second.querySelector<HTMLElement>('.os-agent-row__label-col')
    expect(labelCol?.contains(indexGlyph(second) as Node)).toBe(false)
    // The face is still in that slot, under the overlay. The index is drawn ON
    // the face, not instead of it.
    expect(slot?.querySelector('img, .os-agent-avatar')).not.toBeNull()
  })

  it('gives the index the corner the chat glyph already held, and yields the glyph to it', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail()
    const rows = await railRows()
    const first = rowById(rows, 'chat:alpha:s1')
    const second = rowById(rows, 'chat:alpha:s2')

    // #1726's contract is intact for the row it was written about: a chat that
    // is not numbered is still marked as a chat.
    expect(within(first).getByTestId('rail-chat-badge')).toBeInTheDocument()
    expect(within(rowById(rows, 'alpha')).queryByTestId('rail-chat-badge')).toBeNull()

    // A numbered row does NOT also carry the glyph. They want the same corner
    // of the same 32px face, and the number already says "this is a chat", so
    // drawing both would stack two marks on one avatar to state one fact twice.
    expect(within(second).queryByTestId('rail-chat-badge')).toBeNull()
    expect(indexGlyph(second)).not.toBeNull()

    // Both tenants live inside the face slot, so the precedence is about one
    // box rather than about a reflow somewhere further down the row.
    for (const row of [first, second]) {
      const slot = row.querySelector<HTMLElement>('.os-agent-row__avatar-slot')
      const marks = row.querySelectorAll('[data-testid="rail-chat-badge"], [data-seat-instance]')
      expect(marks).toHaveLength(1)
      expect(slot?.contains(marks[0])).toBe(true)
    }
  })

  it('states the discussion in the row name, and hides the numeral from the reader', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail()
    const rows = await railRows()
    const second = rowById(rows, 'chat:alpha:s2')

    // The glyph is decoration. A reader that announced "hash two" would be
    // reporting a glyph, not a discussion.
    expect(indexGlyph(second)?.getAttribute('aria-hidden')).toBe('true')
    // And the row — which sets its own accessible name, so it REPLACES the
    // clipped text inside it — has to carry the fact itself.
    expect(second).toHaveAccessibleName('Chat with Alpha: thread s2, discussion 2 of 2')
    // The seat's first chat is not numbered, so it says no such thing.
    expect(rowById(rows, 'chat:alpha:s1')).toHaveAccessibleName('Chat with Alpha: thread s1')
  })

  it('adds no focus stop: the overlay is decoration inside the row that is already the link', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail()
    const rows = await railRows()
    const second = rowById(rows, 'chat:alpha:s2')

    // The overlay must not become a second tab stop inside a rail where Tab
    // order IS the reading order. The row is itself the link, so the count that
    // matters is "focusable things inside it": zero.
    expect(second.tagName).toBe('A')
    expect(second).toHaveAttribute('href')
    const focusable = second.querySelectorAll('a[href], button, [tabindex]')
    expect(focusable).toHaveLength(0)
    // Nothing interactive is added either — no ARIA widget, no editable host.
    expect(second.querySelector('[role], [contenteditable]')).toBeNull()
  })

  it('numbers the row live when a second chat is started, and renumbers when the first closes', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    renderRail()
    const before = await railRows()
    expect(indexGlyph(rowById(before, 'chat:alpha:s1'))).toBeNull()

    // The store announces its own writes and the rail is already listening for
    // them. A number that only appeared on the next page load would be
    // decoration rather than state — and starting the second chat is the moment
    // it matters.
    act(() => {
      addRailChatRow(chat('alpha', 's2', 2000))
    })
    const during = await railRows()
    expect(indexGlyph(rowById(during, 'chat:alpha:s2'))?.textContent).toBe('#2')
    expect(indexGlyph(rowById(during, 'chat:alpha:s1'))).toBeNull()

    // The documented ceiling, asserted rather than hidden: the index is the
    // chat's position in creation order among the seat's LIVE chats, so closing
    // the first one renumbers the rest. A stable per-chat counter would need a
    // durable store and nothing links to this by number yet, so a renumbering is
    // a wrong "which one" answer rather than a wrong "how many" answer. The rail
    // must at least agree with the transcript about which it is.
    act(() => {
      removeRailChatRow(railChatRowId('alpha', 's1'))
    })
    const after = await railRows()
    expect(indexGlyph(rowById(after, 'chat:alpha:s2'))).toBeNull()
  })

  it('draws the seat face the resolver already resolved, on the numbered row too', async () => {
    vi.stubGlobal('fetch', mockFetch())
    addRailChatRow(chat('alpha', 's1', 1000))
    addRailChatRow(chat('alpha', 's2', 2000))
    renderRail()
    const rows = await railRows()

    // The face on the row is `seatAvatarSrc(seat)` and nothing else. Read off
    // the drawn image rather than asserted about an import, because a rail-local
    // lookup that disagreed would still import `seatAvatarSrc` and still pass a
    // check for the name.
    const seatFace = seatAvatarSrc({ avatarSrc: ALPHA_FACE })
    expect(seatFace).toBe(ALPHA_FACE)
    for (const id of ['alpha', 'chat:alpha:s1', 'chat:alpha:s2']) {
      const img = rowById(rows, id).querySelector<HTMLImageElement>('.os-agent-row__avatar-slot img')
      expect(img?.getAttribute('src'), `face on ${id}`).toBe(seatFace)
    }
    // And the overlay is a sibling of that face, not a second face: it carries
    // no image of its own and cannot have resolved one.
    const slot = rowById(rows, 'chat:alpha:s2').querySelector<HTMLElement>('.os-agent-row__avatar-slot')
    expect(slot?.querySelectorAll('img')).toHaveLength(1)
  })
})
