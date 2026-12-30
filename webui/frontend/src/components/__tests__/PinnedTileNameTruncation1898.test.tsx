/**
 * #1898 — a pinned tile's name truncates like a rail row's: ONE line ending in a
 * visible ellipsis, with the whole name still reachable.
 *
 * ## Why this file exists
 *
 * #1880 made `.os-rail-row-name` end in an ellipsis and explicitly left the
 * pinned tile (`.os-fav-tile__name`) on its own contract — a deliberate
 * `-webkit-line-clamp: 2` — and guarded that decision instead of changing it.
 * The feature shipped half-built: the operator reports pinned tiles still wrap,
 * against the deployed build. See the PR for the design argument; the short
 * version is that the clamp's original constraint (a 4.5rem tile that clipped
 * every name at ~5 characters) was relieved by the tile being widened to
 * 5.25rem in the same change, while its cost was not — a `min-height` FLOOR
 * means a two-line name grows the tile past its fixed-width track, so the
 * pinned grid stops being a row of squares and the same agent reads two lines
 * pinned and one line plus `…` unpinned.
 *
 * ## Why these assertions are DOM, not stylesheet
 *
 * `index.css` is ~7,100 lines and declares `text-overflow` in several
 * unrelated rules, so the stylesheet is read through the parsed helpers and
 * asserted in `tests/unit/test_pinned_tile_name_truncation_1898.py` — jsdom
 * never applies `index.css`, so a frontend test alone cannot catch a
 * stylesheet edit. What IS observable here, and is the half a stylesheet
 * assertion cannot reach, is the rendered contract: the cut must be *visual
 * only*. The name the tile paints, its `title`, and its accessible name all
 * stay whole, because truncation that also shortens the text would take the
 * name out of reach rather than out of space.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

import AgentSidebar from '../AgentSidebar'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'

/**
 * 63 characters, three words and a 24-character unbreakable token — the two
 * shapes the tile has to survive at once: a name longer than one line holds,
 * and a single token with nowhere to break.
 */
const LONG_NAME = 'Bartholomew Wolfeschlegelstein-Rearden the Third of Nimbusfjord'
const SHORT_NAME = 'Codey'

function blueprint(id: string, name: string) {
  return {
    id,
    object: 'blueprint' as const,
    name,
    description: `${name} seat`,
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    rail: true,
  }
}

// `alpha` is PINNED (so its tile renders) and `bravo` carries the identical
// long name UNPINNED (so its row renders). A pin is a move, not a copy, so the
// two names cannot be on screen at once unless they belong to two seats — which
// is what makes the cross-surface comparison below possible at all.
const blueprints = [
  blueprint('alpha', LONG_NAME),
  blueprint('bravo', LONG_NAME),
  blueprint('charlie', SHORT_NAME),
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
    if (url.includes('/sessions')) return listResponse([])
    if (url.includes('/v1/agents/designs')) return listResponse([])
    if (url.includes('team_rosters') || url.includes('team-rosters')) return listResponse([])
    if (url.includes('blueprint')) return listResponse(blueprints)
    return listResponse([])
  })
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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

/** Render the rail with `alpha` pinned and wait for both surfaces to exist. */
async function pinnedTile(): Promise<HTMLElement> {
  renderRail()
  const grid = await screen.findByLabelText('Pinned agents')
  await waitFor(() => {
    if (!grid.querySelector('.os-fav-tile__name')) {
      throw new Error('pinned tile not rendered yet')
    }
  })
  return grid.querySelector<HTMLElement>('.os-fav-tile') as HTMLElement
}

function tileName(tile: HTMLElement): HTMLElement {
  const name = tile.querySelector<HTMLElement>('.os-fav-tile__name')
  expect(name, 'the pinned tile renders a name element').not.toBeNull()
  return name as HTMLElement
}

beforeEach(() => {
  localStorage.clear()
  // One pin, carrying the long name. The pinned store reads this key when it
  // is present at all, so seeding it is what puts a tile on screen.
  localStorage.setItem(
    PINNED_AGENTS_STORAGE_KEY,
    JSON.stringify([{ id: 'alpha', name: LONG_NAME }]),
  )
  vi.stubGlobal('fetch', mockFetch())
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('#1898 the pinned tile cuts its name, it does not shorten it', () => {
  it('keeps the whole name as the label text, so the cut is purely visual', async () => {
    const tile = await pinnedTile()
    const name = tileName(tile)
    // The whole point of `text-overflow` over a JS label shortener: the tile
    // PAINTS less and still carries the name. A fade, a clip and an ellipsis
    // all leave this text intact — a `shorten()` call would not.
    expect(name.textContent).toBe(LONG_NAME)
    // One text node, and no markup-level line break. `white-space: nowrap` is a
    // CSS constraint; a <br> would put a second line in the DOM where the
    // stylesheet cannot reach it.
    expect(name.childNodes).toHaveLength(1)
    expect(name.querySelector('br, wbr')).toBeNull()
  })

  it('puts the full name in the label title, so hovering the text reveals it', async () => {
    const tile = await pinnedTile()
    // Before #1898 the cut was invisible to the pointer: the tile carried a
    // title, but the label the operator is actually looking at — and the part
    // a 5.25rem square clips — carried none. The inner title wins on hover,
    // and it is the only place a cut character can be recovered from.
    expect(tileName(tile)).toHaveAttribute('title', LONG_NAME)
  })

  it('keeps the tile accessible name and title whole', async () => {
    const tile = await pinnedTile()
    expect(tile).toHaveAttribute('title', LONG_NAME)
    expect(tile).toHaveAttribute('aria-label', LONG_NAME)
    // The tile is a link whose accessible name is its aria-label, so the cut
    // never reaches what a screen reader announces.
    expect(tile).toHaveAccessibleName(LONG_NAME)
    // And the name element is still readable on its own.
    expect(tileName(tile)).toHaveAccessibleName(LONG_NAME)
  })

  it('leaves the face ahead of the label, so a cut name cannot reflow the avatar', async () => {
    const tile = await pinnedTile()
    const face = tile.querySelector<HTMLElement>('.os-fav-tile__face')
    const name = tileName(tile)
    expect(face, 'the tile renders its face').not.toBeNull()
    // DOM order is the flex order (.os-fav-tile is a column). A label that can
    // only ever take ONE line cannot push the face around, because the face is
    // laid out first and the label takes what is left.
    expect(
      (face as HTMLElement).compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(face?.querySelector('.os-agent-avatar--lg, .os-blob-avatar')).not.toBeNull()
  })
})

describe('#1898 a pinned tile and a rail row say the same thing', () => {
  it('both surfaces carry the identical whole name', async () => {
    const tile = await pinnedTile()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await waitFor(() => {
      if (!list.querySelector('.os-agent-row[data-agent-id="bravo"]')) {
        throw new Error('the unpinned row for bravo not rendered yet')
      }
    })
    const row = list.querySelector<HTMLElement>('.os-agent-row[data-agent-id="bravo"]') as HTMLElement
    const rowName = row.querySelector<HTMLElement>('.os-rail-row-name') as HTMLElement

    // The acceptance criterion, in the form a regression would break: the same
    // agent is pinned on one surface and listed on the other, and the two
    // surfaces agree on the text, on the title, and on what is announced.
    expect(tileName(tile).textContent).toBe(rowName.textContent)
    expect(tileName(tile).getAttribute('title')).toBe(rowName.getAttribute('title'))
    // The tile's accessible name is its aria-label, so it is exactly the name.
    expect(tile).toHaveAccessibleName(LONG_NAME)
    // The row's is its contents, which carry more than the name (a seat
    // description), so it matches rather than equals — the same idiom
    // RailRowNameTruncation1880 uses for the row.
    expect(row).toHaveAccessibleName(new RegExp(escapeRe(LONG_NAME)))
    // …and both are whole, not prefixes of each other.
    expect(rowName.textContent).toBe(LONG_NAME)
  })

  it('the pinned tile is a link the rail can still navigate to', async () => {
    const tile = await pinnedTile()
    // A cut label must not cost the tile its role or its href — the operator
    // clicks the thing they cannot fully read.
    expect(tile.tagName).toBe('A')
    expect(tile).toHaveAttribute('href')
    expect(within(tile).getByText(LONG_NAME)).toBeInTheDocument()
  })
})
