/**
 * #1921 — a rail agent label is ONE line box, at every tier the rail rests at.
 *
 * ## What the report said, and what is actually there
 *
 * The report — "OpenMousBot wraps as OpenMousBo + t" — was real, on the sheet
 * as it stood when the issue was filed, and it is already fixed on `main`.
 *
 * Measured in real Chromium against the built stylesheet as it stood at that
 * moment (the pinned tile, `.os-fav-tile__name`, still on `word-break:
 * break-word` inside a `-webkit-line-clamp: 2` box), the pinned tile's name at
 * the 118px one-column detent rendered as `"OpenMousB" + "ot"`, and a 34
 * character token with no whitespace in it as `"supercalifrag" +
 * "ilisticexpialid" + "ocious"`. Both mechanisms were removed when the tile took
 * the rail row's cut, and that landed after the report was filed.
 *
 * Measured today, at every width the resizer can rest at: one line box, every
 * name, on all three rail label surfaces. There is nothing left to fix here, so
 * this file and `scripts/measure-rail-label-lines-1921.mjs` are the durable
 * half. **This is a guard, not a fix** — every assertion in it passes both
 * before and after any change made now, and the fail-before evidence in the PR
 * is the harness run against the reverted stylesheet.
 *
 * ## What jsdom can and cannot add
 *
 * jsdom has no layout engine, so it cannot count line boxes; the harness does
 * that. What it CAN prove is the DOM half of the same claim, and it is the half
 * a stylesheet edit cannot touch: that each of the three surfaces is a single
 * text node with no markup-level break in it, that each renders in the rail
 * regardless of the seat kind behind it, and that the third surface — the
 * section header's name, which had no guard at all until now — is in fact
 * rendered by the component rather than being a class nothing uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

import AgentSidebar from '../AgentSidebar'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { RAIL_SECTIONS_STORAGE_KEY } from '../../lib/railSections'
import { declaration, declarations, readCssSource, ruleBodies } from '../../lib/__tests__/helpers/cssRules'

/** The reported name, and a token with no whitespace anywhere in it. */
const REPORTED_NAME = 'OpenMousBot'
const UNBREAKABLE_NAME = 'BartholomewWolfeschlegelsteinRearden'
const SEATS = ['alpha', 'bravo', 'charlie', 'delta']

/** Every rail surface that paints a name, and the selector that owns its cut. */
const SURFACES = [
  { selector: '.os-rail-row-name', surface: 'row name' },
  { selector: '.os-fav-tile__name', surface: 'pinned tile name' },
  { selector: '.os-rail-section-name', surface: 'section header name' },
]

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

const blueprints = [
  blueprint('alpha', REPORTED_NAME),
  blueprint('bravo', UNBREAKABLE_NAME),
  blueprint('charlie', 'Charlie'),
  blueprint('delta', 'Delta'),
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
    if (url.includes('blueprint')) return listResponse(blueprints)
    if (url.includes('team_rosters') || url.includes('team-rosters')) return listResponse([])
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

async function rail() {
  vi.stubGlobal('fetch', mockFetch())
  renderRail()
  const list = await screen.findByRole('navigation', { name: 'Agent list' })
  await waitFor(() => {
    if (list.querySelectorAll('.os-agent-row[data-agent-id]').length < 2) {
      throw new Error('rail rows not rendered yet')
    }
  })
}

/* ── 1. the stylesheet, read through the parsed helpers ───────────────── */

describe('#1921 every rail label surface carries the one-line cut', () => {
  it.each(SURFACES)('truncates $surface on one line', ({ selector }) => {
    // Not a substring needle: `index.css` is ~7,100 lines and declares
    // `white-space`, `text-overflow` and `overflow` in many unrelated rules.
    const css = readCssSource()
    expect(declaration(css, selector, 'white-space')).toBe('nowrap')
    expect(declaration(css, selector, 'overflow')).toBe('hidden')
    expect(declaration(css, selector, 'text-overflow')).toBe('ellipsis')
  })

  it.each(SURFACES)('lets no rule at any tier re-wrap $surface', ({ selector }) => {
    // `ruleBodies` brace-matches, so a rule nested in an `@container` /
    // `@media` block is read whole — and a tier query is exactly the shape a
    // future "squeeze the name at the narrow rail" tweak takes:
    // `@container (max-width: 100px) { .os-rail-row-name { white-space: normal } }`.
    const css = readCssSource()
    const bodies = ruleBodies(css, selector)
    expect(bodies.length).toBeGreaterThan(0)
    for (const body of bodies) {
      const decls = declarations(body)
      // `declarations()` strips comments, so these rules naming the properties
      // they retired in prose cannot satisfy or break the assertion. An absent
      // property is the normal case, so it is asserted as absent rather than
      // pattern-matched.
      expect(decls['white-space'] ?? 'nowrap').not.toMatch(
        /^(normal|pre-wrap|pre-line|break-spaces)$/,
      )
      expect(decls['word-break'] ?? 'normal').not.toMatch(/^break/)
      expect(decls['overflow-wrap'] ?? 'normal').not.toMatch(/^(anywhere|break-word)$/)
      expect(decls['-webkit-line-clamp']).toBeUndefined()
      expect(decls['-webkit-box-orient']).toBeUndefined()
      expect(decls['display']).not.toBe('-webkit-box')
    }
  })

  it('drops every label at the ultra-compact tier, so the narrowest tier cannot wrap', () => {
    // `width <= AVATAR_ONLY_THRESHOLD` (70): the label column is display:none and
    // the pinned tile's label with it. The row is then one fixed 2.25rem band, so
    // no name — however long — can add a line, grow the row, or move the avatar
    // column out of alignment. That is what makes the tier safe rather than lucky.
    const css = readCssSource()
    expect(declaration(css, '.os-agent-sidebar--avatar-only .os-agent-row__label-col', 'display')).toBe(
      'none',
    )
    expect(declaration(css, '.os-agent-sidebar--avatar-only .os-agent-row', 'height')).toBe('2.25rem')
  })
})

/* ── 2. the DOM half, which a stylesheet edit cannot touch ───────────── */

describe('#1921 a rail label is one unbroken text node', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
    localStorage.setItem(RAIL_SECTIONS_STORAGE_KEY, '[]')
    vi.stubGlobal('fetch', mockFetch())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('renders each row name as a single text node with no markup-level break', async () => {
    await rail()
    const names = screen.getAllByTestId('rail-agent-name')
    const texts = names.map((el) => el.textContent)
    // The reported name and a token with no whitespace anywhere in it are both
    // on a rendered row, so the loop below is a claim about them and not about
    // whatever short names happened to be there.
    expect(texts).toContain(REPORTED_NAME)
    expect(texts).toContain(UNBREAKABLE_NAME)
    for (const el of names) {
      // A `<br>` or a `<wbr>` is a wrap the stylesheet cannot prevent: it is in
      // the markup, and `white-space: nowrap` suppresses neither.
      expect(el.childNodes).toHaveLength(1)
      expect(el.querySelector('br, wbr')).toBeNull()
    }
  })

  it('renders the pinned tile name the same way, on the same contract', async () => {
    // A pin moves a name out of the rows and onto a tile, and the tile's cut is
    // a separate rule against a separate surface. It is also the surface the
    // report was about.
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify(['alpha']))
    await rail()
    // The tile's label is a sibling of the face inside `.os-fav-tile`, and the
    // pinned name left the rows, so the tile is the only element titled with it.
    const tile = screen.getAllByTitle(REPORTED_NAME).find(
      (el) => el.className.split(/\s+/).includes('os-fav-tile__name'),
    )
    expect(tile).toBeDefined()
    expect(tile?.textContent).toBe(REPORTED_NAME)
    expect(tile?.childNodes).toHaveLength(1)
    expect(tile?.querySelector('br, wbr')).toBeNull()
    // The pin's name left the rows, so the two surfaces cannot both claim it.
    expect(screen.queryAllByTestId('rail-agent-name').map((el) => el.textContent)).not.toContain(
      REPORTED_NAME,
    )
  })

  it('keeps the whole name in the accessibility tree, ellipsis or not', async () => {
    await rail()
    // A CSS clip cannot remove a name, and neither may any future
    // "shorten the label" change: the truncation is a painting decision only.
    for (const el of screen.getAllByTestId('rail-agent-name')) {
      expect(el).toHaveAccessibleName(el.textContent || '')
    }
    const name = screen.getAllByTestId('rail-agent-name').find(
      (el) => el.textContent === REPORTED_NAME,
    )
    expect(name?.getAttribute('title')).toBe(REPORTED_NAME)
  })

  it('renders the third surface too — the section header name is not a dead class', async () => {
    await rail()
    // `.os-rail-section-name` is the surface #1880 and #1898 never covered: it
    // has the same shape (a name in a narrow rail box) and, until this guard, no
    // assertion at all. If the component stopped rendering it, the class would
    // keep its rule and the guard would keep passing — so assert the element.
    const sectionName = await screen.findByTestId('rail-section-name')
    expect(sectionName.className.split(/\s+/)).toContain('os-rail-section-name')
    expect(sectionName.childNodes).toHaveLength(1)
    expect(sectionName.textContent?.trim()).toBeTruthy()
  })

  it('uses one rule for every seat kind, so the contract cannot drift between them', async () => {
    await rail()
    // The agent, team and remote rows all render `.os-rail-row-name`; if a kind
    // grew its own label element it would arrive without a cut.
    const names = screen.getAllByTestId('rail-agent-name')
    expect(names.length).toBeGreaterThanOrEqual(SEATS.length)
    for (const el of names) {
      expect(el.className).toBe('os-rail-row-name')
    }
  })
})
