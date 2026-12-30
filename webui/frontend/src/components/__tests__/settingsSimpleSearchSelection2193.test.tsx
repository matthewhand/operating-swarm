/**
 * #2193 × #1882 — the search box must not walk the simple surface out of itself.
 *
 * The defect this file exists for
 * -------------------------------
 * Two halves of the rail are computed by two different functions, and only one of
 * them knows about the surface:
 *
 *  - the **rail** is `navGroupsForSurface(debouncedQuery, surface)` — query *and*
 *    surface;
 *  - the **auto-select destination** is `firstVisibleSettingsSection(debouncedQuery)`
 *    — query only.
 *
 * #2193's acceptance is "auto-selects the first surviving item when the current one
 * is filtered out". The item that survives is the one the operator can still see in
 * the rail. So in `simple` mode — #1882's entire premise — typing a query that
 * matches only operator rows computed an auto-select destination the simple rail
 * does not list, and the sheet navigated into it:
 *
 *     rail says   "No settings section matches “retention”"
 *     pane shows  Retention
 *
 * A search box that navigates past the surface filter is the filter leaking, and it
 * is visible from inside simple mode with no URL and no deep link.
 *
 * Why the fix is not "put the surface into `settingsNavMatches`"
 * ------------------------------------------------------------
 * Because that predicate also decides whether the **current** section still matches,
 * and folding the surface in would make the toggle itself a navigation: an operator
 * sitting on an operator-only pane flips to `simple` and is walked away from a pane
 * they opened deliberately. That is not a search result and not a choice they made.
 * `visibleSettingsNavGroups` therefore stays query-only (pinned by
 * `settingsSurfaceMode1882.test.tsx`), and the *selection* is what gains the surface.
 *
 * The direction that matters is in both halves below: **offered ⇒ reachable.**
 *  - Level 1, kernel: the survivor is a row the surface lists, or `null`.
 *  - Level 2, mounted sheet: with a real transport behind it, typing an
 *    operator-only query in `simple` leaves the pane alone and shows the zero-results
 *    state #2078 added.
 *
 * And the invariant that must survive the fix, asserted here so it cannot be traded
 * away: with no query the operator's *own* pane is never navigated away from by the
 * toggle, and a deep-linked operator pane still renders (it is a listing filter, not
 * a guard).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  SETTINGS_NAV,
  SETTINGS_SECTION_NAMES,
  firstVisibleSettingsSection,
  navGroupsForSurface,
  settingsSectionOfferedInSurface,
  type SettingsSection,
} from '../settings/kernel'
import { SETTINGS_SURFACE_KEY } from '../settings/surfaceMode'

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** The nav row's accessible name, from the registry's own derived label map. */
const settingsNavLabel = (id: SettingsSection): string => SETTINGS_SECTION_NAMES[id]
/** The pane heading `SettingsSheet` renders for a section. */
const settingsHeading = (id: SettingsSection): RegExp =>
  new RegExp(`^${escapeRe(SETTINGS_SECTION_NAMES[id])} settings$`, 'i')

/**
 * A query whose only survivor is one operator row, chosen from the registry rather
 * than hard-coded. Two conditions, because a weaker choice makes the assertions
 * vacuous rather than wrong:
 *
 *  - in `operator` it matches **exactly one** row, and that row is the section
 *    itself — so "the operator surface still navigates" is a real move and not a
 *    pane that happened to already be open;
 *  - it is not `retention`, which is the section the sheet opens on, so both
 *    directions are provable starting from somewhere else.
 *
 * `retention` would fail the first condition anyway (`Hostname` shares the word),
 * which is the point of asking the registry instead of hard-coding a string: a
 * rename that changes the keyword corpus must fail this module loudly.
 */
const OPERATOR_ONLY_QUERY = (() => {
  const ids = SETTINGS_NAV.map((item) => item.id)
  const idsIn = (query: string, surface: 'simple' | 'operator') =>
    navGroupsForSurface(query, surface).flatMap((group) => group.items.map((item) => item.id))
  const probe = ids.find((id) => {
    if (id === 'retention') return false
    if (settingsSectionOfferedInSurface(id, 'simple')) return false
    const inOperator = idsIn(id, 'operator')
    return inOperator.length === 1 && inOperator[0] === id && idsIn(id, 'simple').length === 0
  })
  if (!probe) throw new Error('no operator-only section is searchable by its own id')
  return probe
})()

/** An offered section whose own id both survives in `simple` and narrows the rail. */
const EVERY_USER_QUERY_PROBE = (() => {
  const offered = SETTINGS_NAV.map((item) => item.id).filter((id) =>
    settingsSectionOfferedInSurface(id, 'simple'),
  )
  const id = offered.find((candidate) => {
    const survivors = navGroupsForSurface(candidate, 'simple')
    return survivors.length > 0 && survivors.length < navGroupsForSurface('', 'simple').length
  })
  if (!id) throw new Error('no every-user section both survives and narrows its own query')
  return id
})()

describe('#2193 × #1882 — the auto-select destination is the OFFERED survivor', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('the survivor search (level 1: the registry, no DOM)', () => {
    it('has no destination when the query only matches rows the simple rail drops', () => {
      // The rail is empty for this query in simple — that is the zero-results state,
      // and it is not a licence to navigate to the row the rail just hid.
      expect(navGroupsForSurface(OPERATOR_ONLY_QUERY, 'simple')).toEqual([])
      expect(navGroupsForSurface(OPERATOR_ONLY_QUERY, 'operator').length).toBeGreaterThan(0)
      expect(firstVisibleSettingsSection(OPERATOR_ONLY_QUERY, 'simple')).toBeNull()
      // Same query, unfiltered surface: the operator rail still lists it, so the
      // operator surface must still navigate to it. Otherwise the fix would have
      // broken search for the surface that is the shipped default.
      expect(firstVisibleSettingsSection(OPERATOR_ONLY_QUERY, 'operator')).toBe(OPERATOR_ONLY_QUERY)
    })

    it('returns a row the simple rail actually lists, when one survives', () => {
      const destination = firstVisibleSettingsSection(EVERY_USER_QUERY_PROBE, 'simple')
      expect(destination).not.toBeNull()
      expect(
        settingsSectionOfferedInSurface(destination as SettingsSection, 'simple'),
        `${destination} was auto-selected but is not in the simple rail`,
      ).toBe(true)
      // And it is the *first* survivor in nav order, not merely some offered row.
      expect(destination).toBe(navGroupsForSurface(EVERY_USER_QUERY_PROBE, 'simple')[0]!.items[0]!.id)
    })

    it('defaults to the unfiltered list, so no existing caller changes by accident', () => {
      // Every current caller passes one argument. If the default ever becomes
      // `simple`, the sheet's operator mode would silently stop searching — a
      // search box that finds nothing is a much quieter failure than one that
      // navigates somewhere surprising, and this assertion is what says so.
      expect(firstVisibleSettingsSection(OPERATOR_ONLY_QUERY)).toBe(OPERATOR_ONLY_QUERY)
      expect(firstVisibleSettingsSection('')).toBe(navGroupsForSurface('', 'operator')[0]!.items[0]!.id)
    })

    it('never lets the surface move an operator off their own pane with no query', () => {
      // The toggle must remain a listing change. With an empty query every section
      // matches, so `firstVisibleSettingsSection('', surface)` is the first *offered*
      // row — and the sheet's trigger (`settingsNavMatches(section, '')`) is true, so
      // it never proposes a move at all. Pinned because the fix touched exactly this
      // function.
      expect(firstVisibleSettingsSection('', 'simple')).not.toBe(OPERATOR_ONLY_QUERY)
      expect(settingsSectionOfferedInSurface(firstVisibleSettingsSection('', 'simple')!, 'simple')).toBe(true)
    })
  })

  describe('the mounted sheet (level 2: real transport, real DOM)', () => {
    /** The sheet with its real providers and a stubbed preference transport. */
    async function renderSheet(payload: Record<string, unknown>) {
      const { default: SettingsSheet } = await import('../SettingsSheet')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const { ToastProvider } = await import('../DaisyUI')
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).includes('/login/')) {
            return { ok: true, status: 200, json: async () => ({}) }
          }
          const method = (init?.method || 'GET').toUpperCase()
          if (method === 'PATCH') {
            return {
              ok: true,
              status: 200,
              json: async () => ({ ...payload, values: { ...(payload.values as object) } }),
            }
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              principal: 'p',
              guest: false,
              empty: true,
              ...payload,
            }),
          }
        }),
      )
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={client}>
          <ToastProvider>
            <SettingsSheet isOpen onClose={() => undefined} />
          </ToastProvider>
        </QueryClientProvider>,
      )
      return screen.findByTestId('settings-surface-toggle')
    }

    it('stays on its pane when the search finds only rows the simple rail drops', async () => {
      const toggle = await renderSheet({ empty: false, values: { [SETTINGS_SURFACE_KEY]: 'simple' } })
      await waitFor(() => expect(toggle).toHaveValue('simple'))

      // Start from an offered pane, so the assertion is about the search and not
      // about the deep-link case the off-list note already covers. The sheet opens
      // on `retention`, which simple does not list.
      await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))
      await waitFor(() => expect(screen.getByRole('heading', { name: /Aesthetics settings/ })).toBeInTheDocument())

      fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: OPERATOR_ONLY_QUERY } })
      await waitFor(() => expect(screen.getByLabelText('Search settings')).toHaveValue(OPERATOR_ONLY_QUERY))

      // The rail says nothing matched. The pane must still be the one it was on:
      // "0 sections found" and the operator pane's heading in the same render is
      // the defect.
      await waitFor(() => expect(screen.getByTestId('settings-nav-empty')).toBeInTheDocument())
      await waitFor(() =>
        expect(screen.getByTestId('settings-nav-count')).toHaveTextContent(/0 sections found/),
      )
      expect(screen.queryByRole('heading', { name: settingsHeading(OPERATOR_ONLY_QUERY) })).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: /Aesthetics settings/ })).toBeInTheDocument()
      // The surface filter held all the way through: no operator row appeared.
      expect(
        screen.queryByRole('button', { name: settingsNavLabel(OPERATOR_ONLY_QUERY) }),
      ).not.toBeInTheDocument()
    })

    it('finds Model providers in Simple settings and prefers it in All', async () => {
      const toggle = await renderSheet({ empty: false, values: { [SETTINGS_SURFACE_KEY]: 'simple' } })
      await waitFor(() => expect(toggle).toHaveValue('simple'))
      await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))
      fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: 'provider' } })
      expect(await screen.findByRole('heading', { name: 'Model providers settings' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Model providers' })).toBeInTheDocument()
      expect(firstVisibleSettingsSection('provider', 'operator')).toBe('llm-profiles')
      expect(firstVisibleSettingsSection('Connection overview', 'operator')).toBe('providers')
    })

    it('still navigates on the same query once the operator surface is chosen', async () => {
      // The falsifier for "fix the simple leak by breaking search": the same
      // keystrokes in `operator` must still move the pane, because `operator` is
      // the shipped default and is the surface that lists the row.
      const toggle = await renderSheet({
        empty: false,
        values: { [SETTINGS_SURFACE_KEY]: 'operator' },
      })
      await waitFor(() => expect(toggle).toHaveValue('operator'))
      await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))
      await waitFor(() => expect(screen.getByRole('heading', { name: /Aesthetics settings/ })).toBeInTheDocument())

      fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: OPERATOR_ONLY_QUERY } })
      await waitFor(() =>
        expect(
          screen.getByRole('heading', { name: settingsHeading(OPERATOR_ONLY_QUERY) }),
        ).toBeInTheDocument(),
      )
      expect(screen.queryByTestId('settings-nav-empty')).not.toBeInTheDocument()
    })
  })
})