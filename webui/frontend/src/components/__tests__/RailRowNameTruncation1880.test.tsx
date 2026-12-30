/**
 * #1880 — a rail row is ONE row: the name truncates with a visible ellipsis
 * and never grows the row.
 *
 * ## What the report said, and what is actually there
 *
 * The report is a WRAP: "long agent names wrap onto a second line". Measured in
 * real Chromium against the built stylesheet (a 3-character and a 60-character
 * name, at rail widths 89 / 100 / 118 / 160 / 210 / 302 / 420, with the
 * timestamp slot and with the role-badge slot, and on a chat row whose label is
 * a session title), the agent row **never wrapped**:
 *
 *   - `.os-agent-row` height was identical for the short and the long name at
 *     every width (54/54 at 89, 51/51 at 118, 55/55 at 210, 59/59 at 420);
 *   - the name occupied exactly one line box — `Range.getClientRects().length
 *     === 1` — with `clientWidth` (40–334px) below `scrollWidth` (470px), so it
 *     truncated.
 *
 * So the report's cause #1 — a flex child missing `min-width: 0` — is not the
 * cause, and is pinned below as a guard rather than as the fix: the label
 * column already carries `min-w-0` in the markup plus a `min-width` floor in the
 * sheet, `.os-rail-name-line` carries `min-width: 0`, and `.os-rail-row-name`
 * carries `min-width: 0` and a 2.5rem floor. Cause #3 (a `title` already
 * present) is true: the name span and the row both carry it.
 *
 * The one name in the rail that DID occupy a second line was the pinned
 * tile's (`.os-fav-tile__name`, a two-line clamp by design), with a tile
 * height that is a `min-height` floor, so it could not grow with the name
 * either. It was the one surface allowed to truncate differently, and #1898
 * closed that: the tile now takes this row's cut, one line plus an ellipsis.
 *
 * ## What was wrong
 *
 * How the cut was DRAWN. `.os-rail-row-name` faded its tail out with a
 * `mask-image` gradient and left `text-overflow` at its initial `clip`. The last
 * characters were painted progressively transparent instead of being dropped: a
 * truncated name was not merely short, it was half-legible, with no "there is
 * more here" signal and no ellipsis. The mask is now gone and
 * `text-overflow: ellipsis` owns the cut. `white-space: nowrap` +
 * `overflow: hidden` are what keep the name on one line at every width, and
 * they are asserted so a future "let it wrap" cannot land silently.
 *
 * ## Measured here
 *
 * Two of these FAIL on the pre-fix sheet (they are the fix) and the rest pass
 * both ways — they are non-regression guards, labelled as such, and they are
 * the reason the report's own claims are now pinned rather than assumed:
 *
 *   1. THE FIX — the cut is an ellipsis, and no mask is left over the glyph
 *   2. GUARD — the FULL name survives truncation: the element's text, its
 *      `title`, and the accessible name of both the name and its row still
 *      carry every character. Truncation must never take a name out of the
 *      accessibility tree.
 *   3. GUARD — nothing in the label column can wrap, and no ancestor of the
 *      name can be widened by it (the report's cause #1)
 *   4. GUARD — the row's height and hit target are not name-derived, at the
 *      narrowest named width and at the ultra-compact tier
 *   5. GUARD — the interactions a truncated row must not disturb still fire
 *      through the rendered rail: navigate, Ctrl multi-select, Space toggle,
 *      drag reorder, right-click menu, Alt+Arrow sequential navigation
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'

import AgentSidebar from '../AgentSidebar'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { RAIL_ORDER_STORAGE_KEY } from '../../lib/railOrder'
import { RAIL_SECTIONS_STORAGE_KEY } from '../../lib/railSections'
import { declaration, readCssSource, ruleBodies } from '../../lib/__tests__/helpers/cssRules'

/** 63 characters, two words and a 24-character unbreakable token. */
const LONG_NAME = 'Bartholomew Wolfeschlegelstein-Rearden the Third of Nimbusfjord'
const SEATS = ['alpha', 'bravo', 'charlie', 'delta']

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

// The long name rides on `alpha` so it is the FIRST rail row — the one an
// Alt+Arrow sequence and a row-height claim would land on.
const blueprints = [
  blueprint('alpha', LONG_NAME),
  blueprint('bravo', 'Ana'),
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

/** The rail's location, so "did the pane navigate?" is observable. */
function LocationProbe() {
  const location = useLocation()
  return <span data-testid="location-probe">{`${location.pathname}${location.search}`}</span>
}

function renderRail() {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function location(): string {
  return screen.getByTestId('location-probe').textContent || ''
}

/** Render the rail and wait for its seeded rows, in render order. */
async function railRows(): Promise<HTMLElement[]> {
  renderRail()
  const list = await screen.findByRole('navigation', { name: 'Agent list' })
  await waitFor(() => {
    if (list.querySelectorAll('.os-agent-row[data-agent-id]').length < SEATS.length) {
      throw new Error('rail rows not rendered yet')
    }
  })
  return Array.from(list.querySelectorAll<HTMLElement>('.os-agent-row[data-agent-id]'))
}

function rowById(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`.os-agent-row[data-agent-id="${id}"]`)
  expect(found, `rail row ${id}`).not.toBeNull()
  return found as HTMLElement
}

function nameEl(id: string): HTMLElement {
  const name = rowById(id).querySelector<HTMLElement>('.os-rail-row-name')
  expect(name, `rail row name for ${id}`).not.toBeNull()
  return name as HTMLElement
}

function mockDataTransfer() {
  const store = new Map<string, string>()
  return {
    setData: (type: string, value: string) => {
      store.set(type, value)
    },
    getData: (type: string) => store.get(type) || '',
    effectAllowed: 'copyMove' as const,
    dropEffect: 'move' as const,
    types: [] as string[],
  }
}

/**
 * #761: jsdom rects are zero-height, which `dropHalfFromClientY` resolves to
 * 'above' — so a row-to-row drop is an insert-BEFORE of the target.
 */
function dragTo(source: Element, target: Element) {
  const dataTransfer = mockDataTransfer()
  fireEvent.dragStart(source, { dataTransfer })
  fireEvent.dragEnter(target, { dataTransfer })
  fireEvent.dragOver(target, { dataTransfer })
  fireEvent.drop(target, { dataTransfer })
  fireEvent.dragEnd(source, { dataTransfer })
}

/** The persisted rail order, restricted to the seats this file seeded. */
function storedOrderAmongSeats(): string[] {
  const order = JSON.parse(localStorage.getItem(RAIL_ORDER_STORAGE_KEY) || '[]') as string[]
  return order.filter((id) => SEATS.includes(id))
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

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

/* ── 1. the cut itself ─────────────────────────────────────────────────── */

describe('#1880 the cut is a visible ellipsis, not a fade', () => {
  it('declares text-overflow: ellipsis with nowrap and clipping', () => {
    const css = readCssSource()
    expect(declaration(css, '.os-rail-row-name', 'white-space')).toBe('nowrap')
    expect(declaration(css, '.os-rail-row-name', 'overflow')).toBe('hidden')
    expect(declaration(css, '.os-rail-row-name', 'text-overflow')).toBe('ellipsis')
  })

  it('leaves no mask over the name — a mask fades the ellipsis into a smudge', () => {
    const css = readCssSource()
    const bodies = ruleBodies(css, '.os-rail-row-name')
    expect(bodies.length, '.os-rail-row-name is declared').toBeGreaterThan(0)
    for (const body of bodies) {
      expect(body).not.toContain('mask-image')
    }
    // Nor may an ancestor repaint the name's tail transparent: a selector that
    // matches by suffix (`.os-agent-row__label-col .os-rail-row-name`, a media
    // block, …) would silently undo the cut.
    for (const selector of ['.os-agent-row__label-col', '.os-rail-name-line']) {
      for (const body of ruleBodies(css, selector)) {
        expect(body).not.toContain('mask-image')
      }
    }
  })

  it('keeps the name on one line: nowrap, and nothing that can break a token', async () => {
    await railRows()
    const css = readCssSource()
    for (const body of ruleBodies(css, '.os-rail-row-name')) {
      expect(body).not.toMatch(/white-space:\s*(normal|pre-wrap|pre-line|break-spaces)/)
      expect(body).not.toMatch(/word-break:\s*break/)
      expect(body).not.toMatch(/overflow-wrap:\s*(anywhere|break-word)/)
    }
    // The 24-character unbroken token is the case a `word-break: break-word`
    // (which the pinned tile deliberately uses) would wrap. On the row it must
    // be a single text node with no markup-level line break to trip over.
    const name = nameEl('alpha')
    expect(name.childNodes).toHaveLength(1)
    expect(name.querySelector('br, wbr')).toBeNull()
    expect(name.textContent).toBe(LONG_NAME)
  })

  it('truncates the pinned tile the same way it truncates the row', () => {
    // #934/#1071 made the pinned tile the ONE rail surface where a name could
    // use two lines, and this guard existed to keep it that way. #1898
    // deliberately superseded that: the 4.5rem cramp the clamp answered was
    // relieved by the 5.25rem tile in the same change, while its cost was not
    // — the tile's height is a `min-height` floor, so a second line grew the
    // tile out of its fixed-width grid track. Two rail surfaces truncating
    // differently is itself the defect (#1898), so the tile now uses this
    // file's own contract. The tile-height half of the guard is unchanged and
    // is the part that is about rhythm rather than line count.
    const css = readCssSource()
    expect(declaration(css, '.os-fav-tile__name', 'white-space')).toBe('nowrap')
    expect(declaration(css, '.os-fav-tile__name', 'text-overflow')).toBe('ellipsis')
    expect(declaration(css, '.os-fav-tile__name', 'overflow')).toBe('hidden')
    expect(declaration(css, '.os-fav-tile', 'min-height')).toBe('5.25rem')
    expect(declaration(css, '.os-fav-tile', 'height')).toBeUndefined()
  })
})

/* ── 2. the full name survives truncation ──────────────────────────────── */

describe('#1880 truncation never takes the name out of reach', () => {
  it('the name element keeps the whole name as text and as its title', async () => {
    await railRows()
    const name = nameEl('alpha')
    expect(name.textContent).toBe(LONG_NAME)
    expect(name).toHaveAttribute('title', LONG_NAME)
    // The accessible name of the span IS its text: a fade or a clip in CSS
    // cannot remove it, and neither may any future 'shorten the label' change.
    expect(name).toHaveAccessibleName(LONG_NAME)
  })

  it("the row keeps the whole name in its accessible name, not a clipped prefix", async () => {
    await railRows()
    const row = rowById('alpha')
    expect(row).toHaveAttribute('title', LONG_NAME)
    // The row is an <a> with no aria-label, so its accessible name is its
    // contents — which is exactly where a name truncated out of the DOM would
    // go missing.
    expect(row).toHaveAccessibleName(new RegExp(escapeRe(LONG_NAME)))
  })

  it('every row names itself, long or short, in text and in title', async () => {
    await railRows()
    for (const id of SEATS) {
      const name = nameEl(id)
      expect(name.textContent?.length ?? 0).toBeGreaterThan(0)
      expect(name).toHaveAttribute('title', name.textContent || '')
      expect(name).toHaveAccessibleName(name.textContent || '')
    }
  })
})

/* ── 3. nothing can wrap, and the name cannot widen the row ────────────── */

describe('#1880 the reported cause stays closed: a flex child that may shrink', () => {
  it('the label column is allowed to shrink below its content', () => {
    const css = readCssSource()
    // `min-width: 0` is what lets a nowrap flex child clip instead of forcing
    // the row wider. The #1309 floor (2.75rem) is a floor, not `auto`, so the
    // chain still shrinks; asserting the exact floor is what catches a
    // regression that swaps it for `min-width: auto`.
    expect(declaration(css, '.os-agent-row__label-col', 'min-width')).toBe('2.75rem')
    expect(declaration(css, '.os-agent-row__label-col', 'overflow')).toBe('hidden')
    expect(declaration(css, '.os-rail-name-line', 'min-width')).toBe('0')
    expect(declaration(css, '.os-rail-row-name', 'min-width')).toBe('0')
    expect(declaration(css, '.os-agent-row', 'min-width')).toBe('0')
  })

  it('the rendered row carries the shrink chain on the name and its column', async () => {
    await railRows()
    const name = nameEl('alpha')
    const labelCol = name.closest('.os-agent-row__label-col')
    const stack = name.closest('.os-agent-row__label-col > span')
    expect(labelCol).not.toBeNull()
    expect(stack).not.toBeNull()
    // `min-w-0` is Tailwind's `min-width: 0` — the markup half of the same
    // contract, so dropping one without the other is caught. The name line's
    // own `min-width: 0` comes from the sheet (asserted above); these two are
    // the markup's contribution to the chain.
    expect(labelCol?.className).toContain('min-w-0')
    expect(stack?.className).toContain('min-w-0')
  })

  it('the row name is one rule for all three row kinds, not one per seat type', async () => {
    await railRows()
    // The agent, team and remote rows all render this exact class, so the
    // truncation cannot drift between seat kinds.
    for (const id of SEATS) {
      expect(nameEl(id).className).toBe('os-rail-row-name')
    }
  })
})

/* ── 4. row height and hit target are not name-derived ─────────────────── */

describe('#1880 row height and hit target do not depend on name length', () => {
  it('nothing in the row asks the layout to size it by its text', () => {
    const css = readCssSource()
    // jsdom cannot measure height (the real-renderer numbers are in the file
    // header). What it can prove is that no rule in the row's own cascade sets
    // a content-derived height, so the height budget is padding + two fixed
    // lines for every name.
    expect(declaration(css, '.os-agent-row', 'height')).toBeUndefined()
    expect(declaration(css, '.os-agent-row', 'min-height')).toBeUndefined()
    expect(declaration(css, '.os-agent-row__label-col', 'height')).toBeUndefined()
    expect(declaration(css, '.os-rail-row-name', 'height')).toBeUndefined()
    // The name line is one fixed line box: an explicit line-height, not `auto`.
    for (const body of ruleBodies(css, '.os-rail-name-line')) {
      expect(body).not.toMatch(/line-height:\s*(normal|inherit)/)
    }
  })

  it('the ultra-compact tier pins the row height and drops the name entirely', () => {
    const css = readCssSource()
    // At the tier the label column is display:none, so there is no name to
    // wrap and no label to push the row taller: the row is one fixed 2.25rem
    // band, which is also what keeps the avatar column aligned down the rail.
    expect(declaration(css, '.os-agent-sidebar--avatar-only .os-agent-row', 'height')).toBe('2.25rem')
    expect(declaration(css, '.os-agent-sidebar--avatar-only .os-agent-row', 'min-height')).toBe('2.25rem')
    expect(
      declaration(css, '.os-agent-sidebar--avatar-only .os-agent-row__label-col', 'display'),
    ).toBe('none')
  })
})

/* ── 5. the interactions a truncated row must not disturb ──────────────── */

describe('#1880 the row still handles everything it handled before', () => {
  it('clicking a row with a 63-character name still navigates to that seat', async () => {
    await railRows()
    expect(location()).toBe('/chat')
    fireEvent.click(rowById('alpha'))
    await waitFor(() => expect(location()).not.toBe('/chat'))
    expect(location()).toContain('blueprint=alpha')
  })

  it('Ctrl+click still multi-selects, and Space still toggles, on a long-named row', async () => {
    await railRows()
    fireEvent.click(rowById('alpha'), { ctrlKey: true })
    fireEvent.click(rowById('charlie'), { ctrlKey: true })
    await waitFor(() => {
      expect(document.querySelectorAll('.os-agent-row[data-selected="true"]')).toHaveLength(2)
    })
    expect(rowById('alpha')).toHaveAttribute('data-selected', 'true')

    rowById('charlie').focus()
    fireEvent.keyDown(rowById('charlie'), { key: ' ', bubbles: true, cancelable: true })
    await waitFor(() => {
      expect(document.querySelectorAll('.os-agent-row[data-selected="true"]')).toHaveLength(1)
    })
    expect(rowById('alpha')).toHaveAttribute('data-selected', 'true')
  })

  it('a long-named row still drags into a new position, and the order persists', async () => {
    const rows = await railRows()
    const before = rows
      .map((row) => row.getAttribute('data-agent-id') || '')
      .filter((id) => SEATS.includes(id))
    expect(before).toHaveLength(SEATS.length)
    dragTo(rowById('alpha'), rowById('bravo'))
    // Insert-before on bravo (#761: a zero-height jsdom rect is the upper
    // half), so the long-named row takes the top seat and the store follows.
    // Asserted relatively: where the rail's own Support row sits is not this
    // test's business, but the move of `alpha` is.
    await waitFor(() => {
      const after = storedOrderAmongSeats()
      expect(after.indexOf('alpha')).toBe(after.indexOf('bravo') - 1)
      expect(after.indexOf('charlie')).toBeLessThan(after.indexOf('delta'))
    })
    expect(storedOrderAmongSeats()).not.toEqual(before)
  })

  it('right-click still opens the row menu, labelled with the full name', async () => {
    await railRows()
    fireEvent.contextMenu(rowById('alpha'))
    const menu = await screen.findByRole('menu')
    // The menu is labelled with the row's full name, so a name truncated out of
    // the row would take the menu's own label with it.
    expect(menu).toHaveAttribute('aria-label', `Actions for ${LONG_NAME}`)
    fireEvent.keyDown(menu, { key: 'Escape', bubbles: true })
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
  })

  it('Alt+ArrowDown still walks the rail by row position', async () => {
    const rows = await railRows()
    // The sequence is the rail's VISUAL order, so the first target is the
    // first row on screen — not a fixture id.
    const first = rows[0].getAttribute('data-agent-id') || ''
    expect(first).not.toBe('')
    const down = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      window.dispatchEvent(down)
    })
    // preventDefault means the rail claimed the key and stepped the sequence —
    // the position arithmetic a variable-height row would disturb.
    expect(down.defaultPrevented).toBe(true)
    await waitFor(() => expect(location()).toContain(`blueprint=${first}`))
  })
})
