/**
 * The rail's Bubble theme submenu, per CHAT row.
 *
 * Driven through real events on real rail rows: a right-click, the real
 * submenu, real accessible names and `aria-checked`. Nothing here reads the
 * source, and the assertions are on which LEVEL the menu described and which
 * one it wrote — the two can disagree, and that is the defect this pins.
 *
 * The defect: the submenu wrote one key per SEAT, so two chat sessions of one
 * seat could not differ. A chat row's submenu now describes the session's own
 * choice and names the seat's choice as what it falls back to, so `Default` is
 * ticked for a chat that is merely inheriting and the label says what it would
 * fall back to rather than repeating the session's own value.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import {
  agentBubbleThemeOverrides,
  saveBubbleTheme,
  sessionBubbleThemeOverrides,
  setAgentBubbleTheme,
  setSessionBubbleTheme,
} from '../../lib/bubbleTheme'
import { railChatRowId, RAIL_CHAT_ROWS_STORAGE_KEY } from '../../lib/railChatRows'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { RAIL_SECTIONS_STORAGE_KEY } from '../../lib/railSections'

const SEAT = 'alpha'
const SESSION_A = 'sess-a'
const SESSION_B = 'sess-b'
const CHAT_A = railChatRowId(SEAT, SESSION_A)
const CHAT_B = railChatRowId(SEAT, SESSION_B)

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

const BLUEPRINTS = [
  blueprint(SEAT, 'Alpha', 'First seat'),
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
    if (url.includes('blueprint')) return listResponse(BLUEPRINTS)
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

async function railRow(rowId: string): Promise<HTMLElement> {
  const list = await screen.findByRole('navigation', { name: 'Agent list' })
  return waitFor(() => {
    const row = list.querySelector<HTMLElement>(`.os-agent-row[data-agent-id="${rowId}"]`)
    expect(row, `rail row ${rowId}`).not.toBeNull()
    return row as HTMLElement
  })
}

/** Right-click a row and open its Bubble theme submenu. */
async function openBubbleTheme(rowId: string) {
  const row = await railRow(rowId)
  fireEvent.contextMenu(row)
  await screen.findByRole('menu', { name: /Actions for/ })
  fireEvent.click(await screen.findByTestId('rail-menu-bubble-theme'))
  return screen.findByTestId('rail-menu-bubble-theme-submenu')
}

interface Entry {
  id: string
  label: string
  checked: boolean
}

function entries(submenu: HTMLElement): Entry[] {
  return within(submenu)
    .getAllByRole('menuitem')
    .map((node) => ({
      id: node.getAttribute('data-move-to') ?? '',
      label: (node.textContent ?? '').trim(),
      checked: node.getAttribute('aria-checked') === 'true',
    }))
}

/** Close the menu so the next right-click starts from a clean overlay. */
async function closeMenu() {
  const menu = screen.queryByRole('menu')
  if (menu) fireEvent.keyDown(menu, { key: 'Escape' })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
  localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
  localStorage.setItem(RAIL_SECTIONS_STORAGE_KEY, JSON.stringify([]))
  // Two chats under ONE seat — the case per-session keying exists for.
  localStorage.setItem(
    RAIL_CHAT_ROWS_STORAGE_KEY,
    JSON.stringify([
      { id: CHAT_A, agentId: SEAT, sessionId: SESSION_A, title: 'Chat A', createdAt: 1 },
      { id: CHAT_B, agentId: SEAT, sessionId: SESSION_B, title: 'Chat B', createdAt: 2 },
    ]),
  )
  saveBubbleTheme('speech')
  vi.stubGlobal('fetch', mockFetch())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('a seat row still writes the seat key', () => {
  it('choosing a theme on the seat row writes the SEAT map and no session', async () => {
    renderRail()
    const submenu = await openBubbleTheme(SEAT)
    const irc = within(submenu).getByRole('menuitem', { name: /^IRC$/i })
    fireEvent.click(irc)
    await waitFor(() => {
      expect(agentBubbleThemeOverrides()).toEqual({ [SEAT]: 'irc' })
    })
    expect(sessionBubbleThemeOverrides()).toEqual({})
  })

  it('ticks the seat own choice and offers the global default as the fallback', async () => {
    setAgentBubbleTheme(SEAT, 'irc')
    renderRail()
    const submenu = await openBubbleTheme(SEAT)
    const list = entries(submenu)
    expect(list.find((e) => e.id === 'irc')?.checked).toBe(true)
    const fallback = list.find((e) => e.id === '__default__')!
    expect(fallback.checked).toBe(false)
    expect(fallback.label).toContain('speech')
  })

  it('a seat with no choice of its own ticks Default', async () => {
    renderRail()
    const submenu = await openBubbleTheme(SEAT)
    const list = entries(submenu)
    expect(list.find((e) => e.id === '__default__')?.checked).toBe(true)
    expect(list.filter((e) => e.checked)).toHaveLength(1)
  })

  it('Default on a seat row clears only the seat', async () => {
    setAgentBubbleTheme(SEAT, 'irc')
    setSessionBubbleTheme(CHAT_A, 'simple')
    renderRail()
    const submenu = await openBubbleTheme(SEAT)
    fireEvent.click(within(submenu).getByRole('menuitem', { name: /Default/ }))
    await waitFor(() => expect(agentBubbleThemeOverrides()).toEqual({}))
    expect(sessionBubbleThemeOverrides()).toEqual({ [CHAT_A]: 'simple' })
  })
})

describe('a chat row writes the SESSION key', () => {
  it('choosing a theme on a chat row writes that session and no seat', async () => {
    renderRail()
    const submenu = await openBubbleTheme(CHAT_A)
    fireEvent.click(within(submenu).getByRole('menuitem', { name: /^IRC$/i }))
    await waitFor(() => {
      expect(sessionBubbleThemeOverrides()).toEqual({ [CHAT_A]: 'irc' })
    })
    expect(agentBubbleThemeOverrides()).toEqual({})
  })

  it('the sibling chat of the same seat is untouched', async () => {
    renderRail()
    const submenu = await openBubbleTheme(CHAT_A)
    fireEvent.click(within(submenu).getByRole('menuitem', { name: /^IRC$/i }))
    await waitFor(() => expect(sessionBubbleThemeOverrides()[CHAT_A]).toBe('irc'))
    expect(sessionBubbleThemeOverrides()[CHAT_B]).toBeUndefined()
  })

  it('two chats of one seat can be given different themes', async () => {
    renderRail()
    let submenu = await openBubbleTheme(CHAT_A)
    fireEvent.click(within(submenu).getByRole('menuitem', { name: /^IRC$/i }))
    await waitFor(() => expect(sessionBubbleThemeOverrides()[CHAT_A]).toBe('irc'))
    await closeMenu()

    submenu = await openBubbleTheme(CHAT_B)
    fireEvent.click(within(submenu).getByRole('menuitem', { name: /^Simple$/i }))
    await waitFor(() => {
      expect(sessionBubbleThemeOverrides()).toEqual({ [CHAT_A]: 'irc', [CHAT_B]: 'simple' })
    })
    expect(agentBubbleThemeOverrides()).toEqual({})
  })

  it('a chat override does not relabel or retick the seat row submenu', async () => {
    renderRail()
    const submenu = await openBubbleTheme(CHAT_A)
    fireEvent.click(within(submenu).getByRole('menuitem', { name: /^IRC$/i }))
    await waitFor(() => expect(sessionBubbleThemeOverrides()[CHAT_A]).toBe('irc'))
    await closeMenu()

    const seatSubmenu = await openBubbleTheme(SEAT)
    const list = entries(seatSubmenu)
    // The seat never chose anything, so its own menu must still say so.
    expect(list.find((e) => e.id === '__default__')?.checked).toBe(true)
    expect(list.filter((e) => e.checked)).toHaveLength(1)
  })
})

describe('the submenu is honest about which level is in effect', () => {
  it('a chat that merely follows its seat ticks Default, not the seat theme', async () => {
    setAgentBubbleTheme(SEAT, 'irc')
    renderRail()
    const submenu = await openBubbleTheme(CHAT_A)
    const list = entries(submenu)
    expect(list.find((e) => e.id === 'irc')?.checked).toBe(false)
    expect(list.find((e) => e.id === '__default__')?.checked).toBe(true)
    expect(list.filter((e) => e.checked)).toHaveLength(1)
  })

  it('Default on a chat names the SEAT it falls back to, not the session own value', async () => {
    setAgentBubbleTheme(SEAT, 'irc')
    setSessionBubbleTheme(CHAT_A, 'simple')
    renderRail()
    const submenu = await openBubbleTheme(CHAT_A)
    const list = entries(submenu)
    const fallback = list.find((e) => e.id === '__default__')!
    // The label must name what pressing it would give: the seat's `irc`.
    // Before this, Default repeated whatever the effective value was, so a
    // session override on `simple` produced `Default (simple)` — a row that
    // offers to go where it already is.
    expect(fallback.label).toContain('irc')
    expect(fallback.label).not.toContain('simple')
    expect(fallback.checked).toBe(false)
    expect(list.find((e) => e.id === 'simple')?.checked).toBe(true)
    expect(list.filter((e) => e.checked)).toHaveLength(1)
  })

  it('a chat inheriting the global default names the global default', async () => {
    renderRail()
    const submenu = await openBubbleTheme(CHAT_A)
    const fallback = entries(submenu).find((e) => e.id === '__default__')!
    expect(fallback.label).toContain('speech')
    expect(fallback.checked).toBe(true)
  })

  it('choosing Default on a chat hands the seat back, and the next open says so', async () => {
    setAgentBubbleTheme(SEAT, 'irc')
    setSessionBubbleTheme(CHAT_A, 'simple')
    renderRail()
    let submenu = await openBubbleTheme(CHAT_A)
    fireEvent.click(within(submenu).getByRole('menuitem', { name: /Default/ }))
    await waitFor(() => expect(sessionBubbleThemeOverrides()).toEqual({}))
    await closeMenu()

    submenu = await openBubbleTheme(CHAT_A)
    const list = entries(submenu)
    expect(list.find((e) => e.id === '__default__')?.checked).toBe(true)
    expect(list.find((e) => e.id === 'irc')?.checked).toBe(false)
  })
})