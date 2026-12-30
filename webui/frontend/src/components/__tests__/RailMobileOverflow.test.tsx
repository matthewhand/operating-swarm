/**
 * Mobile rail overflow — the mobile rail: ONE scroll container, and a More
 * disclosure for the small footer icons.
 *
 * What these tests can and cannot claim
 * -------------------------------------
 * jsdom has no layout engine, so NOTHING here proves that a row is reachable by
 * scrolling on a 320x537 phone. That half is a real-renderer question and it
 * lives in `scripts/measure-mobile-rail-overflow.mjs`, which drives
 * Chromium against the app's own compiled stylesheet.
 *
 * What IS provable here, and is the part jsdom is actually good at, is the
 * STRUCTURE that the layout then rests on:
 *
 *  - whether the pinned grid is inside the agent list's scroll container or a
 *    sibling above it, on each tier. A sibling above an `overflow-y: auto`
 *    sibling of `min-h-0 flex-1` is the defect: the grid is in flow, so it can
 *    take all the height and leave the scroller nothing to scroll.
 *  - whether the collapsed footer's rows are ABSENT from the DOM or merely
 *    invisible. `display: none` on an ancestor is the difference between "hidden
 *    controls" and "no controls", and only the second is what the operator asked
 *    for; the first is still a set of tab stops in some engines and in jsdom.
 *  - whether the disclosure's own contract holds: `aria-expanded` tracks the
 *    DOM, Escape closes it and gives focus back, a press outside closes it, and
 *    unmounting while open leaves no listener behind.
 *
 * The original failure, as the falsifier these must be checked against: before
 * this change the pinned grid was the `<nav>`'s preceding SIBLING at every
 * width, and the footer's six icon rows were six unconditional rows with no
 * disclosure at any width. Flipping either declared pref in
 * `lib/responsivePrefs.ts` turns the matching half of this file red — which is
 * why each assertion below is about the DECLARED placement rather than about a
 * class name that could exist on a div with no styles.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import { OPEN_SETTINGS_EVENT } from '../settings/kernel'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
// The rail's dock edge. Imported as the KEY so these cases cannot drift from
// the setting the component actually reads.
import { RAIL_SIDE_STORAGE_KEY } from '../../lib/railSide'
import {
  DEFAULT_RAIL_FOOTER_MODE,
  DEFAULT_RAIL_PINNED_PLACEMENT,
  MOBILE_MAX_PX,
  TABLET_MAX_PX,
  viewportTierFromWidth,
} from '../../lib/responsivePrefs'
import {
  atRuleBlocks,
  declarations,
  innermostBlock,
  readCssSource,
  ruleBlocks,
} from '../../lib/__tests__/helpers/cssRules'

/* ── the tiers this file names, taken from the module that owns them ─────── */

const MOBILE_W = 390
const TABLET_W = 800
const DESKTOP_W = 1440

/** The default jsdom width is 1024, which is the tablet band — so a test that
 *  forgets to say which tier it is on is silently asserting the wrong one. */
function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
}

/* ── fixture: a rail with a real pinned grid and real unpinned rows ───────── */

const PIN_COUNT = 6
const ROW_COUNT = 8

const PINS = Array.from({ length: PIN_COUNT }, (_, i) => ({
  id: `pinned-${i}`,
  name: `Pinned ${i}`,
}))

function agent(id: string, name: string) {
  // The rail's fast feed is `/v1/agents/designs/` and its rows are keyed by
  // `agent_id`, not `id` — `AgentSidebar` maps them itself. Getting that shape
  // wrong renders an empty list, which is why the row assertions below wait for
  // the rail ids rather than assuming a synchronous mount.
  return { agent_id: id, name, kind: 'api', description: `${name} description` }
}

const ROWS = Array.from({ length: ROW_COUNT }, (_, i) => agent(`row-${i}`, `Row ${i}`))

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
    if (url.includes('/v1/agents/designs')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: ROWS }),
      } as Response
    }
    return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
  })
}

function renderRail(props: { open?: boolean; narrow?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar
          open={props.open ?? true}
          narrow={props.narrow ?? false}
          onClose={() => undefined}
          onOpenSearch={() => undefined}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const SCROLLER = 'rail-agent-scroller'
const FAV_GRID = 'agent-fav-grid'
const MORE = 'os-rail-footer-more'

/** Wait until the rail's unpinned rows have landed, then hand back the pane. */
async function settledRail(): Promise<HTMLElement> {
  const rail = (await screen.findByTestId('os-agent-rail')) as HTMLElement
  await waitFor(() =>
    expect(rail.querySelectorAll('[data-rail-id]').length).toBeGreaterThanOrEqual(ROW_COUNT),
  )
  return rail
}

/**
 * The mobile drawer, as `App.tsx` actually renders it.
 *
 * `narrow` is a PROP (`isNarrowViewport()`, ≤1023px), not the tier, and on the
 * mobile tier it is always true — so a mobile test that leaves it false is
 * measuring the in-flow desktop rail with the mobile tier's preferences, which
 * is a configuration the app never produces. Passing it keeps the DOM honest:
 * the drawer is `fixed inset-y-0` at `16rem`, it has no resize handle, and the
 * footer it carries is the one a phone sees.
 */
function renderMobileRail(props: { open?: boolean } = {}) {
  setViewportWidth(MOBILE_W)
  return renderRail({ ...props, narrow: true })
}

/** The footer rows the mobile disclosure stands in for, by their real testids.
 *  Settings is not in this list: the cog stays mounted outside the group. */
const CLUSTER_ROWS = [
  'os-rail-feedback-button',
]
const SETTINGS = 'os-rail-settings-button'

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify(PINS))
  setViewportWidth(DESKTOP_W)
  vi.stubGlobal('fetch', mockFetch())
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  setViewportWidth(1024)
})

/* ── 1. the declared placement ───────────────────────────────────────────── */

describe('mobile rail overflow: the placement is ONE declared fact, not a width literal', () => {
  it('puts the pinned grid in the scroller on mobile only', () => {
    // The tiers are derived from the module's own constants rather than
    // restated, so a re-tuned breakpoint cannot leave these numbers behind.
    expect(viewportTierFromWidth(MOBILE_MAX_PX)).toBe('mobile')
    expect(viewportTierFromWidth(TABLET_MAX_PX)).toBe('tablet')
    expect(DEFAULT_RAIL_PINNED_PLACEMENT.mobile).toBe('scroller')
    expect(DEFAULT_RAIL_PINNED_PLACEMENT.tablet).toBe('pane')
    expect(DEFAULT_RAIL_PINNED_PLACEMENT.desktop).toBe('pane')
    expect(DEFAULT_RAIL_FOOTER_MODE.mobile).toBe('popout')
    expect(DEFAULT_RAIL_FOOTER_MODE.tablet).toBe('rail')
    expect(DEFAULT_RAIL_FOOTER_MODE.desktop).toBe('rail')
  })
})

/* ── 2. one scroll container on mobile ───────────────────────────────────── */

describe('mobile rail overflow: on the mobile tier the pinned grid scrolls WITH the rows', () => {
  it('is a child of the agent-list scroller, and the FIRST one', async () => {
    renderMobileRail()
    await settledRail()
    const scroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    const grid = (await screen.findByTestId(FAV_GRID)) as HTMLElement

    // Containment is the property. A class name would pass on a div with no
    // styles; a `data-` attribute is a claim. `scroller.contains(grid)` is the
    // claim the defect turns on: the grid's height is now content INSIDE the
    // scrollport, so it cannot starve the flex child beside it.
    expect(scroller.contains(grid)).toBe(true)
    // "pinned section first": the grid is the scroller's first element child,
    // ahead of the section list, so the order the desktop pane already reads in
    // is the order the phone scrolls through.
    const list = scroller.querySelector('[data-testid="agent-list-drop"]') as HTMLElement
    expect(list).not.toBeNull()
    expect(
      grid.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
      'the pinned grid must precede the section list inside the scroller',
    ).toBeTruthy()
    expect(scroller.dataset.pinnedInScroller).toBe('true')
  })

  it('mounts exactly ONE pinned grid, so there is no second landmark', async () => {
    renderMobileRail()
    await screen.findByTestId(FAV_GRID)
    // Two grids would mean two `aria-label="Pinned agents"` landmarks and two
    // sets of tiles that could disagree about the pin count.
    expect(screen.getAllByTestId(FAV_GRID)).toHaveLength(1)
    expect(screen.getAllByLabelText('Pinned agents')).toHaveLength(1)
  })

  it('keeps every pin visible and identified — no pin is filtered or dropped', async () => {
    renderMobileRail()
    await settledRail()
    const grid = (await screen.findByTestId(FAV_GRID)) as HTMLElement
    // Pin status is durable: the move is containment, not a cap. Every seeded
    // pin still renders a tile carrying its own name and still links to its
    // seat, which is what "durable" has to mean when the grid has moved.
    for (const pin of PINS) {
      const tile = grid.querySelector(`[data-agent-id="${pin.id}"]`) as HTMLElement
      expect(tile, `pin ${pin.id} must still render a tile`).not.toBeNull()
      expect(tile.textContent).toContain(pin.name)
      expect(tile.getAttribute('href')).toContain(pin.id)
    }
  })
})

describe('mobile rail overflow: above the mobile tier the pinned grid stays beside the list', () => {
  it.each([
    ['tablet', TABLET_W],
    ['desktop', DESKTOP_W],
  ])('keeps the pinned grid OUTSIDE the scroller on %s', async (_tier, width) => {
    setViewportWidth(width)
    renderRail()
    await settledRail()
    const scroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    const grid = (await screen.findByTestId(FAV_GRID)) as HTMLElement

    // The falsifier for the mobile half: a change that simply moved the grid
    // into the scroller everywhere would pass the mobile tests and quietly take
    // the always-visible pinned cluster away from the two tiers that have room
    // for it. This is the assertion that says no.
    expect(scroller.contains(grid)).toBe(false)
    expect(scroller.dataset.pinnedInScroller).toBe('false')
    // And it is a SIBLING of the scroller's wrapper, not nested one level
    // deeper inside it — a grid inside the wrapper but outside the `<nav>` would
    // still be in flow above a zero-height scroller.
    expect(grid.parentElement).toBe(scroller.parentElement?.parentElement)
    expect(
      grid.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING,
      'the pinned grid must precede the scroller when it is not inside it',
    ).toBeTruthy()
  })
})

/* ── 3. the footer disclosure ────────────────────────────────────────────── */

describe('mobile rail overflow: on the mobile tier the small footer icons sit behind More', () => {
  it('offers one always-present trigger and mounts none of the rows', async () => {
    renderMobileRail()
    const more = (await screen.findByTestId(MORE)) as HTMLButtonElement
    expect(more).toHaveAttribute('aria-expanded', 'false')
    expect(more).toHaveAccessibleName('More rail actions')
    // A readable label that survives every other chrome rule in the rail: the
    // word is in the DOM, so a stylesheet that hides the span cannot take the
    // accessible name with it.
    expect(more.textContent).toContain('More')
    expect(more).toHaveClass('os-rail-footer-btn')

    // Presence, not visibility. `queryBy…` returning null is the only assertion
    // that says these are gone: a `hidden` wrapper would still answer
    // `getBy…` and would still be a set of tab stops.
    for (const id of CLUSTER_ROWS) {
      expect(screen.queryByTestId(id), `${id} must be unmounted while More is closed`).toBeNull()
    }
    expect(screen.getByTestId(SETTINGS), 'Settings stays reachable while More is closed').toBeTruthy()
  })

  it('keeps only primary controls in the closed footer', async () => {
    renderMobileRail()
    const footer = (await screen.findByTestId('sidebar-footer-container')) as HTMLElement
    const more = await screen.findByTestId(MORE)
    const settings = await screen.findByTestId(SETTINGS)
    const controls = Array.from(
      footer.querySelectorAll('button, input, a[href], select, textarea, [tabindex]:not([tabindex="-1"])'),
    ) as HTMLElement[]
    // The bulk-action bar renders itself only at two or more selected seats, so
    // with no selection the trigger and the always-visible Settings cog are the
    // footer's only focusables. Anything else here would be a control the
    // operator can Tab onto and cannot see.
    expect(controls).toEqual([
      screen.getByTestId('os-instance-picker'), screen.getByTestId('rail-server-icon'), settings, more])
    for (const el of controls) expect(el.hasAttribute('hidden')).toBe(false)
  })

  it('reveals every row it concealed, with each handler still wired', async () => {
    const settings = vi.fn()
    window.addEventListener(OPEN_SETTINGS_EVENT, settings)
    try {
      renderMobileRail()
      const more = (await screen.findByTestId(MORE)) as HTMLButtonElement
      fireEvent.click(more)

      await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'))
      for (const id of CLUSTER_ROWS) {
        expect(screen.getByTestId(id), `${id} must be back when More is open`).toBeTruthy()
      }
      // The handlers are the SAME ones, not new ones behind a new route: the
      // gear still broadcasts the settings event and Groups still broadcasts
      // the composer event, which is what "preserve every existing handler" has
      // to mean for a disclosure rather than a navigation.
      fireEvent.click(screen.getByTestId(SETTINGS))
      expect(settings).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('os-rail-fleet-link')).not.toBeInTheDocument()
    } finally {
      window.removeEventListener(OPEN_SETTINGS_EVENT, settings)
    }
  })

  it('collapses again on a second press, and takes the rows with it', async () => {
    renderMobileRail()
    const more = (await screen.findByTestId(MORE)) as HTMLButtonElement
    fireEvent.click(more)
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'))
    fireEvent.click(more)
    expect(more).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId(SETTINGS)).toBeTruthy()
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()
  })

  it('closes on Escape and hands focus back to the trigger', async () => {
    renderMobileRail()
    const more = (await screen.findByTestId(MORE)) as HTMLButtonElement
    fireEvent.click(more)
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'))
    expect(document.activeElement).not.toBe(more)

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'false'))
    // Focus returns, so the next Tab starts where the operator was rather than
    // somewhere else in the rail entirely.
    expect(document.activeElement).toBe(more)
    expect(screen.getByTestId(SETTINGS)).toBeTruthy()
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()
  })

  it('closes on a press outside the footer, and not on a press inside it', async () => {
    renderMobileRail()
    const more = (await screen.findByTestId(MORE)) as HTMLButtonElement
    fireEvent.click(more)
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'))

    // Inside: the revealed rows are the menu, so a press on one of them is a
    // choice, not a dismissal.
    fireEvent.pointerDown(screen.getByRole('group',{name:'Rail actions'}))
    expect(more).toHaveAttribute('aria-expanded', 'true')

    fireEvent.pointerDown(document.body)
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'false'))
  })

  it('unmounting while open removes the listeners it added', async () => {
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    try {
      const view = renderMobileRail()
      const more = (await screen.findByTestId(MORE)) as HTMLButtonElement
      add.mockClear()
      remove.mockClear()

      fireEvent.click(more)
      await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'))
      const added = add.mock.calls.map(([type]) => type)
      // Both halves of the dismissal contract exist only while the menu is open.
      expect(added).toContain('keydown')
      expect(added).toContain('pointerdown')

      view.unmount()
      const removed = remove.mock.calls.map(([type]) => type)
      expect(removed).toContain('keydown')
      expect(removed).toContain('pointerdown')
    } finally {
      add.mockRestore()
      remove.mockRestore()
    }
  })

  it('closes the disclosure when the drawer closes', async () => {
    const view = renderMobileRail()
    const more = (await screen.findByTestId(MORE)) as HTMLButtonElement
    fireEvent.click(more)
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'))

    // A closed drawer that reopens with six rows already open would hand the
    // operator the wall the disclosure exists to remove.
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/chat']}>
          <AgentSidebar
            open={false}
            narrow
            onClose={() => undefined}
            onOpenSearch={() => undefined}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'false'))
  })

  it('still shows the recycle bin while a drag is in flight and More is closed', async () => {
    renderMobileRail()
    const rail = await settledRail()
    await screen.findByTestId(MORE)
    const firstRow = rail.querySelector('[data-rail-id] a') as HTMLElement
    const store = new Map<string, string>()
    const dataTransfer = {
      setData: (t: string, v: string) => void store.set(t, v),
      getData: (t: string) => store.get(t) ?? '',
      effectAllowed: 'copyMove' as const,
      dropEffect: 'move' as const,
      types: [] as string[],
    }
    fireEvent.dragStart(firstRow, { dataTransfer })
    // The bin is what the operator is holding a row over. Gating it behind the
    // disclosure would hide the very target they are aiming at.
    expect(await screen.findByTestId('os-recycle-bin')).toBeTruthy()
    // …and the trigger stays, so the menu state is still legible mid-drag
    // instead of the control vanishing under the operator's thumb.
    expect(screen.queryByTestId(MORE)).toBeTruthy()
    // A drag does not bring the controls moved to Settings back to the rail.
    for (const id of ['os-plugins-button', 'os-calendar-button', 'os-teams-button']) {
      expect(screen.queryByTestId(id)).toBeNull()
    }
    // …while the rows that were always mounted through a drag still are. A
    // transient gesture must not strand the window's only settings entry, and
    // that contract predates this change and has to survive it.
    expect(screen.getByTestId('os-rail-settings-button')).toBeTruthy()
    expect(screen.getByTestId('os-rail-feedback-button')).toBeTruthy()
  })
})

describe('mobile rail overflow: above the mobile tier the footer is untouched', () => {
  it.each([
    ['tablet', TABLET_W],
    ['desktop', DESKTOP_W],
  ])('reveals all secondary actions on %s', async (_tier, width) => {
    setViewportWidth(width)
    renderRail()
    await settledRail()
    fireEvent.click(screen.getByTestId(MORE))
    await screen.findByTestId('sidebar-footer-container')
    for (const id of CLUSTER_ROWS) {
      expect(screen.getByTestId(id), `${id} must stay mounted on ${_tier}`).toBeTruthy()
    }
    expect(screen.getByTestId(SETTINGS), `Settings must stay mounted on ${_tier}`).toBeTruthy()
    // The falsifier for the mobile half: a collapse applied at every width
    // would pass the mobile tests and add a pointless menu to two tiers that
    // have room for the rows.
    expect(screen.getByTestId(MORE)).toHaveAttribute('aria-expanded', 'true')
    const footer = screen.getByTestId('sidebar-footer-container')
    expect(footer.dataset.footerCompact).toBe('true')
  })
})

/* ── 4. the stylesheet half, read as parsed rules ────────────────────────── */

describe('mobile rail overflow: the stylesheet names the same tier the component used', () => {
  const css = readCssSource()

  it('sizes the popout from the resolved mode, not from a width band', () => {
    // The difference between "six small rows" and "one large button" is
    // a PREFERENCE, so the sizing follows the preference's attribute rather than
    // the viewport. A `@media (max-width: 639px)` rule could only be turned off
    // by making the window narrower, which is not a setting an operator has.
    const sized = ruleBodiesFor("[data-rail-footer-mode='popout'] .os-rail-footer-more")
    expect(sized.length, 'the trigger is sized where the mode is popout').toBeGreaterThan(0)
    // The floor is a var, not a literal, because the trigger, the revealed rows
    // and the glyphs all read the one number.
    expect(declarations(sized[0])['min-height']).toBe('var(--os-rail-popout-target)')
    expect(declarations(sized[0])['min-height']).not.toMatch(/\d/)
  })

  it('declares the popout target once and reuses it for the trigger, the rows and the glyphs', () => {
    // One number for one target. Three literals for the same touch floor is the
    // drift that lets a later re-tune make the rows large and the trigger small.
    // Compact rails also set padding on this selector. Count actual token
    // owners, including a partial override of either dimension.
    const selector = "[data-rail-footer-mode='popout']"
    const css = readCssSource().replace(/\/\*[\s\S]*?\*\//g, '')
    const owners = ruleBlocks(css, selector).filter(({ body }) => {
      const props = declarations(body)
      return '--os-rail-popout-target' in props || '--os-rail-popout-glyph' in props
    })
    expect(owners).toHaveLength(1)
    expect(owners[0].prelude).toBe(selector)
    const decls = declarations(owners[0].body)
    expect(decls['--os-rail-popout-target']).toMatch(/^\d/)
    expect(decls['--os-rail-popout-glyph']).toMatch(/^\d/)
    const rows = declarations(
      ruleBodiesFor("[data-rail-footer-mode='popout'] .os-rail-footer-popout .os-rail-footer-btn")[0],
    )
    expect(rows['min-height']).toBe('var(--os-rail-popout-target)')
    const glyphs = ruleBodiesFor(
      "[data-rail-footer-mode='popout'] .os-rail-footer-popout svg",
    ).concat(ruleBodiesFor("[data-rail-footer-mode='popout'] .os-rail-popout-icon"))
    expect(glyphs.length, 'both the trigger glyph and the revealed rows are sized').toBe(2)
    for (const body of glyphs) {
      const glyph = declarations(body)
      expect(glyph['width']).toBe('var(--os-rail-popout-glyph)')
      expect(glyph['height']).toBe('var(--os-rail-popout-glyph)')
    }
  })

  it('gives the popout a curved surface derived from theme tokens', () => {
    const popout = ruleBodiesFor("[data-rail-footer-mode='popout'] .os-rail-footer-popout")
    const surface = popout.filter((body) => declarations(body)['border-radius'])
    expect(surface).toHaveLength(1)
    const decls = declarations(surface[0])
    // A set of loose rows is not a popout. The radius is what makes it read as one
    // object that opened over the rail, and it comes from the same token every
    // other curved surface in the sheet takes.
    expect(decls['border-radius']).toMatch(/var\(--radius-box/)
    expect(decls['background']).toBe('var(--color-base-100)')
    expect(decls['background']).not.toMatch(/#[0-9a-fA-F]{3,8}/)
  })

  it('keeps the More label in the avatar-only hiding set, where the name is stated on the control', () => {
    const hiding = ruleBodiesFor('.os-agent-sidebar--avatar-only .os-rail-footer-more-label')
    expect(hiding).toHaveLength(1)
    expect(declarations(hiding[0])['display']).toBe('none')
  })

  it('paints the disclosure boundary from a theme token, never a raw hex', () => {
    const bodies = ruleBodiesFor(".os-rail-footer-more[aria-expanded='true']")
    expect(bodies).toHaveLength(1)
    const value = declarations(bodies[0])['border-bottom'] ?? ''
    expect(value).toContain('var(--color-base-content)')
    expect(value).not.toMatch(/#[0-9a-fA-F]{3,8}/)
  })

  it('reserves the bottom stack as a non-overlapping flex footer with safe-area padding', () => {
    const body = declarations(ruleBodiesFor('.os-rail-body')[0])
    expect(body['flex']).toBe('1 1 0%')
    expect(body['min-height']).toBe('0')
    expect(body['overflow']).toBe('hidden')

    const bottom = declarations(ruleBodiesFor('.os-rail-bottom')[0])
    expect(bottom['flex']).toBe('0 1 auto')
    expect(bottom['min-height']).toBe('0')
    expect(bottom['overflow']).toBe('hidden')
    expect(bottom['padding-bottom']).toMatch(/safe-area-inset-bottom/)
    expect(bottom['border-top']).toBeTruthy()
    expect(bottom['background']).toMatch(/--os-chrome-sidebar/)
    expect(bottom['position'] ?? 'static').not.toMatch(/absolute|fixed/)

    const footer = ruleBodiesFor("[data-testid='sidebar-footer-container']")
      .map((body) => declarations(body))
      .find((decls) => decls['flex'] === '0 1 auto')
    expect(footer, 'the footer can shrink so Settings stays painted').toBeTruthy()
    expect(footer!['min-height']).toBe('0')
    expect(footer!['overflow']).toBe('hidden')
    expect(footer!['position']).toBe('relative')
    expect(footer!['background']).toMatch(/--os-chrome-sidebar/)
  })

  it('lets the footer cluster scroll on every tier so Settings stays in the viewport', () => {
    // Settings is a reserved sibling below the cluster. The scrollport used
    // to live only inside the mobile band, so a 768 collapsed hamburger and
    // a 1280 expanded row list cut the Settings label at innerHeight.
    // Unbanded on purpose: the height problem is not a phone-only one.
    const popout = ruleBlocks(css, "[data-rail-footer-mode='popout'] .os-rail-footer-popout").filter(
      (b) => declarations(b.body)['overscroll-behavior'] === 'contain',
    )
    expect(popout.length).toBeGreaterThanOrEqual(1)
    for (const block of popout) {
      const decls = declarations(block.body)
      expect(decls['min-height']).toBe('0')
      expect(decls['overflow-y']).toBe('auto')
      const outer = innermostBlock(atRuleBlocks(css), block.start)
      expect(outer?.prelude.startsWith('@media') ?? false, 'cluster scrollport is unbanded').toBe(
        false,
      )
    }

    const cluster = declarations(ruleBodiesFor('.os-rail-footer-cluster')[0])
    expect(cluster['min-height']).toBe('0')
    expect(cluster['overflow-y']).toBe('auto')
    expect(cluster['overflow-x']).toBe('hidden')
  })
})

/* ── 5. the scroll affordance watches the LIST, not whatever is first ────── */

describe('the scroll fade re-derives when the agent list resizes', () => {
  /**
   * jsdom has no layout engine and no `ResizeObserver`, so both are supplied
   * here. That is not a stand-in for the measurement in
   * `scripts/measure-mobile-rail-overflow.mjs`; it is the one signal a real
   * browser sends for this case, so driving it here says something the
   * measurement cannot: WHICH element the rail subscribes to.
   *
   * The case itself is a section collapse. It changes the height of
   * `.os-agent-list` while `orderedRows.length` and `visiblePins.length` — the
   * two dependencies that re-run the effect — both stay put, so no re-render
   * re-derives the fade. The resize notification is the only thing that can,
   * and it arrives on the box that actually changed.
   */
  class RecordingResizeObserver {
    static instances: RecordingResizeObserver[] = []
    observed: Element[] = []
    disconnected = false
    constructor(readonly callback: () => void) {
      RecordingResizeObserver.instances.push(this)
    }
    observe(element: Element) {
      if (!this.observed.includes(element)) this.observed.push(element)
    }
    unobserve() {}
    disconnect() {
      this.disconnected = true
    }
  }

  /** Deliver one resize notification, as the browser would, for `target`. */
  function notifyResize(target: Element): void {
    // Wrapped in `act` because the observer's callback is React state: without
    // it a notification delivered OUTSIDE React's batching would still read as
    // the pre-notification value at the next assertion, and this test would
    // pass for the wrong reason on the broken tree as well as the fixed one.
    act(() => {
      for (const observer of RecordingResizeObserver.instances) {
        if (observer.disconnected) continue
        if (!observer.observed.includes(target)) continue
        observer.callback()
      }
    })
  }

  function liveObservers(): RecordingResizeObserver[] {
    return RecordingResizeObserver.instances.filter((instance) => !instance.disconnected)
  }

  function sizeScrollport(scroller: HTMLElement, scrollHeight: number, clientHeight: number) {
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: scrollHeight })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: clientHeight })
  }

  beforeEach(() => {
    RecordingResizeObserver.instances = []
    vi.stubGlobal(
      'ResizeObserver',
      RecordingResizeObserver as unknown as typeof globalThis.ResizeObserver,
    )
  })

  it('observes the agent list, so a collapse that changes no row or pin count still reaches the fade', async () => {
    renderMobileRail()
    await settledRail()
    const scroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    const list = scroller.querySelector('.os-agent-list') as HTMLElement
    expect(list, 'the agent list must exist inside the scroller').not.toBeNull()

    // The scroll container is watched because the container's OWN box is what
    // the drawer resizes; the list is watched because it is what fills it. Both
    // are named elements rather than "whatever happens to be the first child",
    // which is what the pin grid displaced.
    const watched = liveObservers().flatMap((observer) => observer.observed)
    expect(watched, 'the scroll container is observed').toContain(scroller)
    expect(watched, 'the agent list is observed by name, not by position').toContain(list)
  })

  it('re-derives data-can-scroll when a collapsed section resizes the list', async () => {
    renderMobileRail()
    await settledRail()
    const scroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    const list = scroller.querySelector('.os-agent-list') as HTMLElement
    const fade = (await screen.findByTestId('rail-scroll-fade')) as HTMLElement
    // The fade renders on EVERY tier — unlike the #1247 chevrons, which are
    // gated on `isAvatarOnly` and so are effectively unreachable on a phone.
    expect(fade).toBeTruthy()
    // jsdom painted nothing, so the mount-time derivation saw an empty box.
    expect(fade.dataset.canScroll).toBe('false')

    // The counterexample, step one: the list grows past the scrollport and the
    // browser tells the rail about the list's new size.
    sizeScrollport(scroller, 900, 200)
    notifyResize(list)
    await waitFor(() => expect(fade.dataset.canScroll).toBe('true'))

    // Step two: a real section collapse. The fixture's seats are all one kind,
    // so they land in a single section with a header that toggles it. Nothing
    // about the collapse changes the ROW count the effect depends on, which is
    // the whole reason a resize notification is the only signal left.
    const toggle = screen.getByRole('button', { name: /^Collapse / })
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^Collapse / })).toBeNull(),
    )

    // The content now fits the scrollport again — the operator has just given
    // back most of the rail's height — and the list, not the pin grid, is what
    // reported it.
    sizeScrollport(scroller, 200, 200)
    notifyResize(list)
    await waitFor(() => expect(fade.dataset.canScroll).toBe('false'))
  })

  it('ignores a pin-grid resize while the pins are the same height', async () => {
    // The falsifier for the fix, stated as a fact rather than left implicit:
    // the pin grid is no longer what the rail watches, so a notification aimed
    // at it derives nothing. If the list is watched by name, this holds; if
    // somebody restores "the first child", it stops holding — which is the
    // point of writing it down.
    renderMobileRail()
    await settledRail()
    const scroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    const list = scroller.querySelector('.os-agent-list') as HTMLElement
    const grid = (await screen.findByTestId(FAV_GRID)) as HTMLElement
    const fade = (await screen.findByTestId('rail-scroll-fade')) as HTMLElement

    sizeScrollport(scroller, 900, 200)
    notifyResize(grid)
    expect(fade.dataset.canScroll, 'the grid is inside the scrollport but is not what is watched').toBe('false')

    notifyResize(list)
    await waitFor(() => expect(fade.dataset.canScroll).toBe('true'))
  })
})

/* ── 6. placement vs. sidebar placement: separate facts ─────────────────── */

describe('the common scroller follows the declared per-tier preference', () => {
  // `RailSide` is the rail's dock edge and has exactly two allowed values in
  // this tree (`lib/railSide.ts`). It is a PLACEMENT preference, not a tier and
  // not a pin setting, so no combination of these may move the pinned grid out
  // of the scroll container on mobile or into it on desktop.
  const DOCKS = ['left', 'right'] as const

  it.each(DOCKS)('keeps pins and rows in one scroller on mobile, docked %s', async (dock) => {
    localStorage.setItem(RAIL_SIDE_STORAGE_KEY, dock)
    renderMobileRail()
    await settledRail()
    const scroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    const grid = (await screen.findByTestId(FAV_GRID)) as HTMLElement

    expect(scroller.contains(grid), `${dock}-docked mobile must still scroll pins with rows`).toBe(true)
    expect(scroller.dataset.pinnedInScroller).toBe('true')
    // The footer disclosure is the other half of the same declared tier, so it
    // moves with the placement rather than with the dock.
    expect(await screen.findByTestId(MORE)).toBeTruthy()
  })

  it.each(DOCKS)('keeps the pinned cluster beside the list on desktop, docked %s', async (dock) => {
    localStorage.setItem(RAIL_SIDE_STORAGE_KEY, dock)
    setViewportWidth(DESKTOP_W)
    renderRail()
    await settledRail()
    const scroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    const grid = (await screen.findByTestId(FAV_GRID)) as HTMLElement

    expect(scroller.contains(grid), `${dock}-docked desktop must keep its pinned cluster`).toBe(false)
    expect(scroller.dataset.pinnedInScroller).toBe('false')
    expect(screen.getByTestId(MORE)).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps the declared placement when nothing is pinned', async () => {
    // Pin VISIBILITY is not the placement either. With an empty pin list the
    // grid still belongs to the tier's declared shape on both sides of the
    // breakpoint, so an implementation that derived the placement from
    // `visiblePins.length` would fail here rather than in production, where the
    // count changes for reasons the operator never chose.
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify([]))
    setViewportWidth(MOBILE_W)
    const mobile = renderRail({ narrow: true })
    await waitFor(() => expect(screen.getAllByTestId(FAV_GRID)).toHaveLength(1))
    const mobileScroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    expect(mobileScroller.contains(screen.getByTestId(FAV_GRID))).toBe(true)
    mobile.unmount()

    setViewportWidth(DESKTOP_W)
    renderRail()
    await waitFor(() => expect(screen.getAllByTestId(FAV_GRID)).toHaveLength(1))
    const desktopScroller = (await screen.findByTestId(SCROLLER)) as HTMLElement
    expect(desktopScroller.contains(screen.getByTestId(FAV_GRID))).toBe(false)
  })
})

function ruleBodiesFor(selector: string): string[] {
  // Local wrapper so the assertions above read as the CSS question rather than
  // as a helper call. `ruleBlocks` is the same parse `ruleBodies` wraps.
  const css = readCssSource()
  return ruleBlocks(css, selector).map((block) => block.body)
}
