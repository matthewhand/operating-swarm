import { setExperimentalFeatureLocal } from '../../lib/experimentalFeatures'
/**
 * A group rail row states how its members relate.
 *
 * The operator question is "is a send from this row answered by every member, or
 * by one at a time" and it is answered by the **relation** — the stored
 * `sequential` flag read through `relationForRoster`, the TypeScript mirror of
 * `relation_for_roster` in `src/swarm/core/grouping.py`. The rail already said
 * how MANY members a row stands for (`os-group-avatar`, `+N`, `data-member-count`)
 * and said nothing about how a send reaches them, so a relay and a fan-out were
 * the same picture.
 *
 * Four properties, and each is a property the row could fail:
 *
 * 1. **The relation is derived from the stored flag, not labelled.** Two rosters
 *    differing only in `sequential` differ on screen. Nothing here flips a
 *    `data-relation` by hand, so a row that reached the right answer for the
 *    wrong reason would still fail the `sequential: 'false'` case below.
 * 2. **The coercion is `normalize_sequential`'s, not JavaScript's.**
 *    `normalize_sequential('false')` is OFF; `Boolean('false')` is on. The string
 *    case is the whole point: it is the only input on which the two disagree, and
 *    a caption that drew a chain for a fan-out would be asserting an order
 *    `execute_roster` never reads.
 * 3. **The flag has to survive the rail's own parse.** `/team_rosters.json`
 *    serves `serialize_roster`, which publishes it, and `parseRoster` used to
 *    discard it — an absent field is indistinguishable from an absent answer, so
 *    nothing failed and every group read as a fan-out.
 * 4. **It is a word, not a hue, and it cannot take a second line box.** jsdom
 *    applies no stylesheet, so the declarations are read off the PARSED
 *    `index.css` (the same reason `GroupingRelationStyles1905.test.ts` reads its
 *    sheet) — a caption repainted as a role-coloured box, or one allowed to wrap
 *    into a second line box at a narrow tier, would pass every DOM assertion.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentSidebar from '../AgentSidebar'
import { RAIL_WIDTH_STORAGE_KEY } from '../../lib/railResize'
import { RELATION_DISPLAY } from '../../lib/groupingTaxonomy'
import { parseTeamRosters } from '../../lib/teamRosters'
import { parseComponentRules } from './cssRules'

const INDEX_CSS = resolve(__dirname, '../../index.css')
const CAPTION_CLASSES = ['os-rail-relation', 'os-rail-relation__name']

const blueprints = [
  {
    id: 'codey',
    object: 'blueprint' as const,
    name: 'Codey',
    description: 'Code assistant',
    abbreviation: null,
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    rail: true,
  },
]

/** `sequential` omitted entirely, the way a roster written before the toggle is. */
function rosterWith(sequential?: unknown) {
  return {
    data: [
      {
        id: 'demo',
        name: 'Demo',
        description: 'Demo team',
        members: [
          { id: 'codey', name: 'Codey', kind: 'blueprint', role: 'coder', started_at: 1000 },
          { id: 'stewie', name: 'Stewie', kind: 'blueprint', role: 'ops', started_at: 9000 },
          { id: 'ada', name: 'Ada', kind: 'blueprint', role: 'gate', started_at: 4000 },
        ],
        ...(sequential === undefined ? {} : { sequential }),
      },
    ],
  }
}

/** A roster of exactly one member: there is nothing to disambiguate. */
function soloRoster() {
  return {
    data: [
      {
        id: 'solo',
        name: 'Solo',
        description: 'One member',
        members: [{ id: 'codey', name: 'Codey', kind: 'blueprint', role: 'coder', started_at: 1000 }],
        sequential: true,
      },
    ],
  }
}

function stubFetch(rosterPayload: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('/v1/preferences')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'user_preferences',
            empty: true,
            favourites: [],
            hidden_agents: [],
          }),
        } as Response
      }
      if (url.includes('/v1/herdr-agents') || url.includes('/v1/cli-agents')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: [], rail: [] }),
        } as Response
      }
      if (url.includes('/v1/team-rosters') || url.includes('/team_rosters.json')) {
        return { ok: true, status: 200, json: async () => rosterPayload } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: blueprints }),
      } as Response
    }),
  )
}

function renderRail() {
  // Wide enough for the name line's slot to exist at all: `.os-rail-slot__badge`
  // is `display: none` below a 128px container and the caption rides it, so a
  // narrower fixture would measure the disclosure rather than the caption.
  localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, '210')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>
        <AgentSidebar open onClose={() => undefined} />
        <Routes>
          <Route path="/" element={<p>Home</p>} />
          <Route path="/chat" element={<p>Chat</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function rowInRail(name: string): Promise<HTMLElement> {
  const list = await screen.findByRole('navigation', { name: 'Agent list' })
  return within(list).findByRole('link', { name: new RegExp(name) })
}

describe('a group rail row names its relation', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('swarm_experimental_group_chats_in_rail', 'on')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('hides concurrent groups by default and reveals them when the setting changes', async () => {
    localStorage.removeItem('swarm_experimental_group_chats_in_rail')
    stubFetch(rosterWith(false))
    const view = renderRail()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      expect.stringMatching(/team_rosters|team-rosters/), expect.anything(),
    ))
    expect(within(list).queryByRole('link', { name: /Demo/ })).toBeNull()

    act(() => setExperimentalFeatureLocal('group_chats_in_rail', true))
    expect(await rowInRail('Demo')).toHaveAttribute('href', expect.stringContaining('team=demo'))

    view.unmount()
    renderRail()
    expect(await rowInRail('Demo')).toBeVisible()
  })

  it('names the relation the roster is stored with', async () => {
    stubFetch(rosterWith(true))
    renderRail()
    const row = await rowInRail('Demo')
    expect(row).toHaveAttribute('data-kind', 'team')
    expect(row).toHaveAttribute('data-relation', 'sequential')
    // The taxonomy owns this string, so the caption is a rename rather than a
    // second copy of a name that already exists.
    const caption = within(row).getByTestId('rail-group-relation')
    expect(caption).toHaveTextContent(RELATION_DISPLAY.sequential.name)
    expect(caption).toHaveAttribute('data-relation', 'sequential')
  })

  it('reads the string "false" as OFF, the way the executor does', async () => {
    // `normalize_sequential` accepts only {"1","true","yes","on","sequential"}.
    // JavaScript truthiness says `true` for the same value, so this is the one
    // input on which the two disagree — and the disagreement draws a chain for a
    // roster `execute_roster` fans out.
    stubFetch(rosterWith('false'))
    renderRail()
    const row = await rowInRail('Demo')
    expect(row).toHaveAttribute('data-relation', 'concurrent')
    expect(within(row).getByTestId('rail-group-relation')).toHaveTextContent(
      RELATION_DISPLAY.concurrent.name,
    )
    expect(within(row).queryByText(RELATION_DISPLAY.sequential.name)).not.toBeInTheDocument()
  })

  it('says Concurrent group when the flag is absent — a pre-toggle roster still fans out', async () => {
    stubFetch(rosterWith(undefined))
    renderRail()
    const row = await rowInRail('Demo')
    expect(row).toHaveAttribute('data-relation', 'concurrent')
    expect(within(row).getByTestId('rail-group-relation')).toHaveTextContent(
      RELATION_DISPLAY.concurrent.name,
    )
  })

  it('withholds the caption for a roster of one, and still carries the relation', async () => {
    // A one-member roster answers the same way whichever way it is scheduled, so
    // a caption on it is noise; the structural answer stays.
    stubFetch(soloRoster())
    renderRail()
    const row = await rowInRail('Solo')
    expect(row).toHaveAttribute('data-relation', 'sequential')
    expect(within(row).queryByTestId('rail-group-relation')).not.toBeInTheDocument()
  })

  it('carries the relation through the parse the rail actually uses', async () => {
    const [sequential] = parseTeamRosters(rosterWith(true))
    const [stringlyFalse] = parseTeamRosters(rosterWith('false'))
    const [absent] = parseTeamRosters(rosterWith(undefined))
    expect(sequential.sequential).toBe(true)
    // Forwarded uncoerced: the string reaches `relationForRoster` intact, so
    // `normalizeSequential` — not this module — decides what it means.
    expect(stringlyFalse.sequential).toBe('false')
    // Absent stays absent rather than becoming a stored `false`, which would make
    // "nobody chose" indistinguishable from "somebody chose off".
    expect('sequential' in absent).toBe(false)
  })

  it('never puts a relation on a row that is not a group', async () => {
    // The relation is a property of a grouping. An agent seat has none, so
    // stamping the attribute there would be the kind/type switch `AGENTS.md`
    // §3 forbids — a label that could disagree with the data behind it.
    stubFetch(rosterWith(true))
    renderRail()
    const agentRow = await rowInRail('Codey')
    // An agent seat carries no `data-kind` of its own — only team and remote rows
    // do — so the group rows are what this row must not be confused with.
    expect(agentRow).not.toHaveAttribute('data-kind', 'team')
    expect(agentRow.hasAttribute('data-relation')).toBe(false)
    expect(within(agentRow).queryByTestId('rail-group-relation')).not.toBeInTheDocument()
  })
})

/**
 * The caption's own declarations. jsdom never applies a stylesheet, so these are
 * read off the PARSED `index.css`; nothing in the DOM half above could notice a
 * caption that had been repainted as a role-coloured box, or one allowed to wrap
 * into a second line box at the narrow tiers.
 */
describe('the group-relation caption is a word on a rail row', () => {
  const { bySelector } = parseComponentRules(INDEX_CSS, CAPTION_CLASSES)

  function decl(selector: string, prop: string): string | undefined {
    return bySelector.get(selector)?.find((entry) => entry.prop === prop)?.value
  }

  it('declares both surfaces it renders', () => {
    for (const selector of ['.os-rail-relation', '.os-rail-relation__name']) {
      expect(bySelector.has(selector)).toBe(true)
    }
  })

  it('carries no background and no border — the row gains no painted box', () => {
    // The rule the role badge learned: a hue here would make the colour the
    // signal, and `AGENTS.md` §3 forbids role colour reaching a rail row at all.
    // `concurrent` and `sequential` are opposites, so one hue cannot say both.
    for (const selector of ['.os-rail-relation', '.os-rail-relation__name']) {
      for (const { prop } of bySelector.get(selector) ?? []) {
        expect(prop.startsWith('background')).toBe(false)
        expect(prop.startsWith('border')).toBe(false)
        expect(prop).not.toBe('box-shadow')
        expect(prop).not.toBe('outline')
      }
    }
  })

  it('resolves its colour through a theme token, never a literal', () => {
    const color = decl('.os-rail-relation__name', 'color') ?? ''
    expect(color).toContain('var(--color-')
    expect(color).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })

  it('can truncate inside its own box rather than push its row', () => {
    // Both boxes are flex items, and a flex item's default `min-width: auto`
    // refuses to shrink below its content — so without this the caption would
    // push the row's last-message preview off the end instead of ellipsising,
    // which is #1309's shape exactly. Mutation M16 deleted the wrapper's half of
    // this and left every other assertion in this file green; the renderer gate
    // caught it, this is the half that reads the cascade.
    for (const selector of ['.os-rail-relation', '.os-rail-relation__name']) {
      expect(decl(selector, 'min-width')).toBe('0')
    }
  })

  it('cannot occupy a second line box at any tier', () => {
    // #1921: the rail name is one line box at every width, and a caption that
    // wrapped would be the second — so a row's height would depend on whether
    // the seat happened to be a group.
    expect(decl('.os-rail-relation__name', 'white-space')).toBe('nowrap')
    expect(decl('.os-rail-relation__name', 'overflow')).toBe('hidden')
    expect(decl('.os-rail-relation__name', 'text-overflow')).toBe('ellipsis')
  })

  it('is legible at the size it claims', () => {
    expect(decl('.os-rail-relation__name', 'font-weight')).toBe('600')
    expect(Number.parseFloat(decl('.os-rail-relation__name', 'font-size') ?? '0')).toBeGreaterThanOrEqual(0.5)
  })
})