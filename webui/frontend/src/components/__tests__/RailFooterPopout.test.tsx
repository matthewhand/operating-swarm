/**
 * The collapsed rail footer: ONE large button, and a curved popout of large icons
 * — plus the Aesthetics override that decides which of the two presentations a
 * tier gets.
 *
 * What is falsified here, and how
 * --------------------------------
 * Two claims that are easy to make and easy to fake:
 *
 *   1. "The mobile sidepane's mini icons collapse into one large button that opens
 *      a curved popout of large icons." Half of that is geometry, which jsdom
 *      cannot see at all — it is measured in
 *      `scripts/measure-rail-footer-popout.mjs` against the built stylesheet. What
 *      jsdom CAN answer honestly is the half that is structure: that the small
 *      rows are UNMOUNTED while the popout is closed, that the trigger is a single
 *      control rather than a styled group, that the revealed rows are the SAME
 *      elements (so a large icon cannot drift from the mini icon it replaces), and
 *      that the popout is one wrapper rather than loose rows.
 *
 *   2. "Aesthetics can force the ordinary rail or the popout on any tier." The
 *      falsifier is the important half: the cases below drive the preference at a
 *      FIXED viewport width, so a rail that resolved the presentation from
 *      `window.innerWidth` would fail them. `desktop` gets the popout with a
 *      1440px window and `mobile` gets the ordinary rail with a 390px window, and
 *      neither may be re-derived from the width.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentSidebar from '../AgentSidebar'
import { RailFooterModeControl } from '../settings/panes/RailFooterModeControl'
import {
  RAIL_FOOTER_MODE_STORAGE_KEY,
  saveRailFooterMode,
} from '../../lib/responsivePrefs'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'

/* ── fixture ──────────────────────────────────────────────────────────────── */

const MOBILE_W = 390
const DESKTOP_W = 1440

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
}

const ROWS = Array.from({ length: 4 }, (_, i) => ({
  agent_id: `row-${i}`,
  name: `Row ${i}`,
  kind: 'api',
  description: `Row ${i} description`,
}))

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
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: ROWS }) } as Response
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

/**
 * The footer, as soon as the rail has mounted it.
 *
 * Deliberately NOT waiting for the seat rows: the footer's presentation does not
 * depend on how many seats the fixture has, and the row count differs by tier
 * (the avatar-only rail shows every section's rows, the expanded one collapses
 * them). Waiting for rows here would make the wide-viewport cases time out on a
 * fixture that is perfectly adequate for what they assert.
 */
async function settledFooter(): Promise<HTMLElement> {
  return (await screen.findByTestId('sidebar-footer-container')) as HTMLElement
}

const MORE = 'os-rail-footer-more'

/** The rows the popout reveals, by the testids the rail already gives them.
 *  Settings is not in this list: the cog lives only in the side pane and stays
 *  mounted outside the collapsible group. */
const POPOUT_ROWS = [
  'os-rail-feedback-button',
]
const SETTINGS = 'os-rail-settings-button'

beforeEach(() => {
  localStorage.clear()
  // Seeded BEFORE the first render, because the rail reads the pinned store in a
  // `useState` initializer. Nothing here asserts on pins; seeding them is what
  // puts the rail in the configuration a phone actually gets.
  localStorage.setItem(
    PINNED_AGENTS_STORAGE_KEY,
    JSON.stringify([{ id: 'pinned-0', name: 'Pinned 0' }]),
  )
  vi.stubGlobal('fetch', mockFetch())
  setViewportWidth(DESKTOP_W)
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  setViewportWidth(DESKTOP_W)
})

/* ── 1. the mobile presentation ────────────────────────────────────────────── */

describe('the mobile tier ships the popout by default', () => {
  it('collapses the mini rows behind ONE button, and unmounts them while it is closed', async () => {
    setViewportWidth(MOBILE_W)
    renderRail({ narrow: true })
    const footer = await settledFooter()
    expect(footer.dataset.railFooterMode).toBe('popout')

    // One control, not a styled group: exactly one element carries the trigger's
    // testid, and it is a real button with the disclosure contract.
    const triggers = screen.getAllByTestId(MORE)
    expect(triggers, 'a single large button, not one per collapsed icon').toHaveLength(1)
    expect(triggers[0].tagName).toBe('BUTTON')
    expect(triggers[0]).toHaveAttribute('aria-expanded', 'false')

    // UNMOUNTED, not `display: none`. A hidden ancestor can still leave its
    // buttons in the tab order in some engines and in jsdom, and a collapsed menu
    // whose entries you can still Tab onto is the defect this whole presentation
    // exists to remove.
    for (const id of POPOUT_ROWS) {
      expect(screen.queryByTestId(id), `${id} must not be in the DOM while closed`).toBeNull()
    }
    expect(screen.getByTestId(SETTINGS), 'Settings stays reachable while the group is closed').toBeTruthy()
  })

  it('reveals the SAME rows inside ONE curved popout, and takes them away again', async () => {
    setViewportWidth(MOBILE_W)
    renderRail({ narrow: true })
    const footer = await settledFooter()
    const more = (await screen.findByTestId(MORE)) as HTMLButtonElement

    fireEvent.click(more)
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'))

    const popouts = footer.querySelectorAll('.os-rail-footer-popout')
    expect(popouts.length, 'one surface, not a set of loose rows').toBe(1)

    // Same testids as the collapsed state, i.e. the SAME elements rather than a
    // second set of large twins. This is what makes "each large icon does the same
    // thing its mini icon did" true by construction instead of by two handlers
    // happening to agree today.
    for (const id of POPOUT_ROWS) {
      const el = screen.getByTestId(id)
      expect(popouts[0].contains(el), `${id} must be inside the popout`).toBe(true)
    }
    expect(
      popouts[0].contains(screen.getByTestId(SETTINGS)),
      'Settings stays outside the popout so the cog cannot scroll away',
    ).toBe(false)
    expect(footer.contains(screen.getByTestId(SETTINGS))).toBe(true)

    fireEvent.click(more)
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'false'))
    expect(screen.getByTestId(SETTINGS), 'Settings stays mounted after the group collapses').toBeTruthy()
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()
  })

  it('each revealed control still does what its name says', async () => {
    // Not "the popout exists" — that is a structural claim. This drives two of the
    // revealed controls to the handlers they own and watches the events the rest
    // of the app already listens for. A large icon wired to nothing, or to the
    // wrong destination, is the failure a re-implemented button set produces.
    setViewportWidth(MOBILE_W)
    renderRail({ narrow: true })
    await settledFooter()
    const more = (await screen.findByTestId(MORE)) as HTMLButtonElement
    fireEvent.click(more)
    await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'true'))

    const settings = vi.fn()
    window.addEventListener('swarm:open-settings', settings)
    try {
      fireEvent.click(screen.getByTestId('os-rail-settings-button'))
      expect(settings, 'Settings still opens the same sheet').toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('os-rail-fleet-link')).not.toBeInTheDocument()
      // A primary gear click dismisses the menu; reopen before the next action.
      if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more)
      fireEvent.click(screen.getByTestId('rail-server-icon'))
      expect(screen.getByTestId('remote-sessions-popup')).toBeInTheDocument()
      expect(more).toHaveAttribute('aria-expanded', 'false')
    } finally {
      window.removeEventListener('swarm:open-settings', settings)
    }
  })

  it('the trigger is the only way to the rows behind it, and says so', async () => {
    setViewportWidth(MOBILE_W)
    renderRail({ narrow: true })
    await settledFooter()
    const more = await screen.findByTestId(MORE)
    // `aria-controls` is deliberately NOT asserted: the rows it reveals are a run
    // of siblings, not one element, so naming a container would make the
    // relationship a claim rather than a fact.
    expect(more).not.toHaveAttribute('aria-controls')
    expect(more.getAttribute('aria-label')).toMatch(/more rail actions/i)
  })
})

/* ── 2. the Aesthetics override, independent of the measured viewport ──────── */

describe('the preference decides the presentation, and the viewport does not', () => {
  it('gives a DESKTOP the popout while the window is 1440px wide', async () => {
    // The falsifier for a rail that resolves this from `window.innerWidth`: at
    // 1440px nothing about the viewport asks for a popout, so this case passes
    // only if the preference is what is read.
    saveRailFooterMode({ mobile: 'popout', tablet: 'popout', desktop: 'popout' })
    setViewportWidth(DESKTOP_W)
    renderRail()
    const footer = await settledFooter()
    expect(footer.dataset.railFooterMode).toBe('popout')
    expect(screen.queryByTestId(MORE), 'the trigger is present on a wide window').toBeTruthy()
    for (const id of POPOUT_ROWS) {
      expect(screen.queryByTestId(id), `${id} is collapsed on a wide window too`).toBeNull()
    }
    expect(screen.getByTestId(SETTINGS)).toBeTruthy()
  })

  it('gives a MOBILE the ordinary rail while the window is 390px wide', async () => {
    // The mirror of the case above, and the one that catches the opposite bug:
    // a rail that collapsed because the window was narrow would fail here.
    saveRailFooterMode({ mobile: 'rail', tablet: 'rail', desktop: 'rail' })
    setViewportWidth(MOBILE_W)
    renderRail({ narrow: true })
    const footer = await settledFooter()
    expect(footer.dataset.railFooterMode).toBe('rail')
    expect(screen.getByTestId(MORE), 'Stats still belongs to the hamburger').toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('os-rail-stats')).toBeNull()
    for (const id of POPOUT_ROWS) {
      expect(screen.getByTestId(id), `${id} stays mounted`).toBeTruthy()
    }
    expect(screen.getByTestId(SETTINGS), 'Settings stays mounted on the ordinary rail').toBeTruthy()
    expect(footer.querySelector('.os-rail-footer-popout')).toBeNull()
  })

  it('resolves the tier per tier, so a desktop override leaves the phone alone', async () => {
    saveRailFooterMode({ mobile: 'popout', tablet: 'rail', desktop: 'popout' })
    setViewportWidth(DESKTOP_W)
    renderRail()
    const footer = await settledFooter()
    expect(footer.dataset.railFooterMode).toBe('popout')
    // …and the phone is unchanged, because the store holds one value per tier.
    expect(JSON.parse(localStorage.getItem(RAIL_FOOTER_MODE_STORAGE_KEY) ?? '{}')).toEqual({
      mobile: 'popout',
      tablet: 'rail',
      desktop: 'popout',
    })
  })

  it('re-reads a change made elsewhere, without a remount', async () => {
    setViewportWidth(DESKTOP_W)
    renderRail()
    const footer = await settledFooter()
    expect(footer.dataset.railFooterMode).toBe('rail')

    act(() => {
      saveRailFooterMode({ mobile: 'popout', tablet: 'popout', desktop: 'popout' })
    })
    // A rail that only read the store on mount would need a reload to follow a
    // preference the operator just flipped in Settings, which is the difference
    // between a setting and a constant.
    await waitFor(() => expect(footer.dataset.railFooterMode).toBe('popout'))
    expect(screen.queryByTestId(MORE)).toBeTruthy()
  })
})

/* ── 3. the control itself ─────────────────────────────────────────────────── */

describe('the Aesthetics control writes the preference the rail reads', () => {
  it('offers one radio per tier per mode, defaulting to the shipped behaviour', () => {
    render(<RailFooterModeControl />)
    // The cell that is already chosen says what the tier does today, so an
    // untouched pane is a readable description rather than a list of blanks.
    expect(screen.getByTestId('rail-footer-mode-mobile-popout')).toBeChecked()
    expect(screen.getByTestId('rail-footer-mode-tablet-rail')).toBeChecked()
    expect(screen.getByTestId('rail-footer-mode-desktop-rail')).toBeChecked()
  })

  it('writes the tier that was clicked and leaves the others alone', () => {
    render(<RailFooterModeControl />)
    fireEvent.click(screen.getByTestId('rail-footer-mode-desktop-popout'))
    expect(screen.getByTestId('rail-footer-mode-desktop-popout')).toBeChecked()
    expect(JSON.parse(localStorage.getItem(RAIL_FOOTER_MODE_STORAGE_KEY) ?? '{}')).toEqual({
      mobile: 'popout',
      tablet: 'rail',
      desktop: 'popout',
    })
  })

  it('names each tier on its control, so the choice is not positional', () => {
    render(<RailFooterModeControl />)
    expect(screen.getByLabelText('One button + popout on mobile')).toBeTruthy()
    expect(screen.getByLabelText('All rows on desktop')).toBeTruthy()
  })
})