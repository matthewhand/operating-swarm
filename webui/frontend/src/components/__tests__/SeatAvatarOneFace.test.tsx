/**
 * One seat face on every surface — the #1692 recovery, and the remaining part
 * of the finding the closure audit (#1708) left open.
 *
 * `lib/seatAvatar.ts` owns ONE precedence for a seat's identity face
 * (`avatarSrc → avatar_path → avatar → src`) precisely because "several
 * components each resolve who is this agent by their own path, and the paths
 * disagree" is how the same agent came to wear two faces. Its own docstring
 * then says what a call site must NOT do: copy one field into a narrower prop
 * of its own and lose the rest. Four call sites did exactly that:
 *
 *   * `AgentSidebar` hidden-rail rows      → `avatarPath: agent.avatar_path`
 *   * `AgentSidebar` Add-bot menu rows     → `avatarSrc: agent.avatar_path`
 *   * `SearchPalette` recipe/blueprint rows→ `avatarPath: agent.avatar_path`
 *   * `toSidebarDynamic` subagent rows     → `avatar_path: subagent.avatar_path`
 *
 * The rail row itself already resolved through `seatAvatarSrc`, so the
 * divergence is precisely "the rail shows a face, the menu/list/palette next
 * door does not".
 *
 * WHAT THIS DOES NOT CLAIM. Every assertion drives a SYNTHETIC row: one whose
 * face is under a spelling the current producers do not emit. On current `main`
 * the API type publishes `avatar_path` only, and both dynamic-subagent
 * registration paths copy `avatar_path` explicitly, so no shipped producer was
 * found putting a face under the other three names. The property proved here is
 * therefore the CONTRACT, not a shipped crash: a seat surface must render the
 * resolver's answer, whatever spelling the row happens to carry, so the next
 * producer that normalizes a face cannot make two panes disagree. The rows are
 * fixtures and are labelled as such; no claim is made about a live seat.
 *
 * The falsifier is the revert: restoring `agent.avatar_path` at any of the four
 * sites turns the matching case below red (see the branch's report).
 */
import { useEffect, useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import SearchPalette, {
  OPEN_SEARCH_EVENT,
  type SearchPaletteOptions,
} from '../SearchPalette'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { seatAvatarSrc, SEAT_AVATAR_SRC_FIELDS } from '../../lib/seatAvatar'
import { toSidebarDynamic } from '../../features/sidebar/rows'

/** A synthetic blueprint row carrying its face under exactly one spelling. */
function seat(id: string, name: string, faceField: string) {
  return {
    id,
    object: 'blueprint' as const,
    name,
    description: `${name} seat`,
    abbreviation: null,
    required_mcp_servers: [] as never[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    rail: true,
    [faceField]: `/faces/${id}.png`,
  }
}

// One seat per documented spelling, so a case fails for its own field only.
const NORMALIZED = seat('normy', 'Normy', 'avatarSrc')
const ROSTER_SPELLED = seat('rosterly', 'Rosterly', 'avatar')
const LOOSE_SPELLED = seat('loosie', 'Loosie', 'src')
const CANONICAL = seat('pathy', 'Pathy', 'avatar_path')
const blueprints = [NORMALIZED, ROSTER_SPELLED, LOOSE_SPELLED, CANONICAL]

function mockFetch(rows: unknown[] = blueprints) {
  return vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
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
    if (url.includes('team_rosters') || url.includes('team-rosters')) {
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }
    if (url.includes('/v1/cli-sessions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'cli_session_list',
          agent_id: 'cli_agent',
          cli: 'grok',
          can_list: false,
          sessions: [],
          recent: [],
          empty_reason: "This CLI can't list sessions",
          activity_sot: 'swarm',
        }),
      } as Response
    }
    if (url.includes('/v1/cli-agents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ clis: ['grok'], native_consensus: {}, catalog: {}, rail: [] }),
      } as Response
    }
    if (url.includes('/v1/agents/designs')) {
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }
    if (method === 'POST' && url.includes('/sessions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'agent_session', id: 's', labels: [], empty: true }),
      } as Response
    }
    if (url.includes('/sessions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'agent_session_list', agent_id: 'normy', sessions: [] }),
      } as Response
    }
    if (url.includes('/v1/herdr-agents')) {
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }
    if (url.includes('/v1/blueprints/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: rows }),
      } as Response
    }
    if (url.includes('/v1/remotes/')) {
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }
    // Anything else is an empty list rather than the seat fixtures: the rail
    // and the palette read several feeds, and a blanket fallback would leak
    // these rows into the remote/herdr/roster queries too.
    return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
  })
}

/** Hidden Agents opens the Search palette, which renders the hidden rows. */
function HiddenSearchHost() {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<SearchPaletteOptions | undefined>()
  useEffect(() => {
    const onOpen = (event: Event) => {
      setOptions((event as CustomEvent<SearchPaletteOptions>).detail)
      setOpen(true)
    }
    window.addEventListener(OPEN_SEARCH_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_SEARCH_EVENT, onOpen)
  }, [])
  return (
    <SearchPalette
      open={open}
      options={options}
      onClose={() => {
        setOpen(false)
        setOptions(undefined)
      }}
    />
  )
}

function renderSidebar() {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
        <HiddenSearchHost />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function renderPalette() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SearchPalette open onClose={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** The rendered `<img>` of a face, or the themed default's marker instead. */
function renderedFace(container: Element | null): string | null {
  const img = container?.querySelector('img')
  if (img) return img.getAttribute('src')
  const fallback = container?.querySelector('[data-agent-avatar]')
  return fallback?.getAttribute('data-agent-avatar') === 'default' ? null : 'no-face-element'
}

describe('a seat row renders one face on every surface that shows it', () => {
  beforeEach(() => {
    localStorage.clear()
    // An empty favourites list is a user preference: it stops the first-run
    // re-seed from moving rows out from under these assertions.
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('renders the resolver answer in the rail row, the Add-bot menu and the Hidden list', async () => {
    // `loosie` is hidden, so it cannot also appear in the rail or the menu and
    // each assertion below belongs to exactly one surface.
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify(['loosie']))
    renderSidebar()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const railRow = await within(list).findByRole('link', { name: /Rosterly/ })
    // The rail already resolved: this is the reference the other two must match.
    expect(renderedFace(railRow)).toBe('/faces/rosterly.png')
    expect(renderedFace(railRow)).toBe(seatAvatarSrc(ROSTER_SPELLED))

    fireEvent.click(await screen.findByTestId('add-bot-menu-trigger'))
    const menuRow = await screen.findByTestId('os-add-bot-menu-agent-normy')
    expect(renderedFace(menuRow)).toBe('/faces/normy.png')
    expect(renderedFace(menuRow)).toBe(seatAvatarSrc(NORMALIZED))

    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    fireEvent.click(screen.getByRole('button', { name: /Hidden Agents 1/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Search' })
    const hiddenRow = await within(dialog).findByRole('option', { name: /Loosie/ })
    expect(renderedFace(hiddenRow)).toBe('/faces/loosie.png')
    expect(renderedFace(hiddenRow)).toBe(seatAvatarSrc(LOOSE_SPELLED))
  })

  it('renders the resolver answer for the palette rows it builds itself', async () => {
    renderPalette()
    // Recipe seats live on the Agents tab; the All tab is messages-first.
    fireEvent.click(await screen.findByRole('tab', { name: 'Agents' }))
    for (const row of [NORMALIZED, ROSTER_SPELLED, LOOSE_SPELLED, CANONICAL]) {
      const option = await screen.findByRole('option', { name: new RegExp(row.name) })
      expect(renderedFace(option)).toBe(`/faces/${row.id}.png`)
      expect(renderedFace(option)).toBe(seatAvatarSrc(row))
    }
  })

  it('keeps a dynamic subagent face whatever spelling its spawn event carried', () => {
    // `DynamicSubagent` is an open bag built from a spawn event, so this is the
    // producer most likely to receive a normalized `avatarSrc`.
    for (const field of SEAT_AVATAR_SRC_FIELDS) {
      const subagent = { id: `sub-${field}`, name: `Sub ${field}`, [field]: `/faces/sub-${field}.png` }
      expect(toSidebarDynamic(subagent).avatar_path).toBe(`/faces/sub-${field}.png`)
    }
  })

  it('falls through to the themed default when no spelling carries a face', async () => {
    const blank = { ...CANONICAL, avatar_path: '   ' }
    expect(seatAvatarSrc(blank)).toBeNull()
    vi.stubGlobal('fetch', mockFetch([blank]))
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const row = await within(list).findByRole('link', { name: /Pathy/ })
    // No broken image, and no invented empty `src`.
    expect(renderedFace(row)).toBeNull()
    expect(row.querySelector('[data-agent-avatar]')).toHaveAttribute('data-agent-avatar', 'default')
  })
})