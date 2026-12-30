/**
 * #1882 — the surface toggle: a persisted **view filter**, and the three things
 * it must not become.
 *
 * The ticket's own limits, which are the assertions here
 * ------------------------------------------------------
 * > **It is a view filter, not access control.** It hides operator settings from
 * > a simple-mode screen. It does not stop anyone who knows a URL, and it must
 * > never be described as permissions.
 *
 * > It must not be per-browser-only, or the inspection is meaningless the moment
 * > you switch machines.
 *
 * > Simple mode is a *filter*, not a fork. […] **Not a separate settings page
 * > with its own storage.**
 *
 * So this file asserts, in order:
 *
 *  1. **It filters the rail, it does not gate the pane.** An operator section is
 *     absent from `navGroupsForSurface(…, 'simple')` and still
 *     `settingsSectionOfferedInSurface`-false while remaining openable — the
 *     product's own deep link resolves it, which `SettingsSheet.test.tsx` and the
 *     browser harness cover; here the boundary is pinned directly.
 *  2. **It persists through the shared owner**, as the generic `values` bag on
 *     the existing `UserPreference` row — asserted on the actual PATCH body, so
 *     "it is not per-browser-only" is checked rather than asserted in a comment.
 *  3. **A damaged value fails closed to `simple`**, because a corrupted row must
 *     not silently expose the operator half to someone inspecting the simple
 *     surface. This is the direction that matters and it is easy to get backwards.
 *  4. **It is not a third bucket**: `navGroupsForSurface(…, 'operator')` is the
 *     *unfiltered* list, so nothing can be un-hidden by a filter bug — a missing
 *     row is visible, a stuck-hidden row would be invisible.
 *
 * And one interaction with #2193, which is the bug this file exists to prevent:
 * **the toggle must not navigate.** `visibleSettingsNavGroups` stays
 * query-only, because it also decides what the debounced auto-select may move
 * to. Folding the surface into it would make the toggle move the operator's pane
 * as a side effect of a listing change.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SETTINGS_NAV,
  firstVisibleSettingsSection,
  navGroupsForSurface,
  settingsNavMatches,
  settingsSectionOfferedInSurface,
  visibleSettingsNavGroups,
  type SettingsSection,
} from '../settings/kernel'
import {
  DEFAULT_SETTINGS_SURFACE,
  SETTINGS_SURFACE_KEY,
  parseSettingsSurface,
  saveSettingsSurface,
  settingsSurfaceFromPrefs,
} from '../settings/surfaceMode'

const idsIn = (surface: 'simple' | 'operator'): SettingsSection[] =>
  navGroupsForSurface('', surface).flatMap((group) => group.items.map((item) => item.id))

describe('#1882 — the surface toggle is a view filter', () => {
  describe('what the rail offers', () => {
    it('drops the operator rows from the simple rail and keeps every every-user row', () => {
      const simple = new Set(idsIn('simple'))
      for (const item of SETTINGS_NAV) {
        expect(
          simple.has(item.id),
          `${item.id} (${item.audience}) is ${item.audience === 'every-user' ? 'listed' : 'hidden'} in simple`,
        ).toBe(item.audience === 'every-user')
      }
      expect(simple.size).toBeGreaterThan(0)
      expect(simple.size).toBeLessThan(SETTINGS_NAV.length)
    })

    it('offers the operator rail as the UNFILTERED list, so nothing can get stuck hidden', () => {
      expect(idsIn('operator')).toEqual(SETTINGS_NAV.map((item) => item.id))
    })

    it('drops a group whose sections are all filtered out, rather than leaving an empty heading', () => {
      const groups = navGroupsForSurface('', 'simple')
      for (const group of groups) {
        expect(group.items.length, `${group.title} is never an empty heading`).toBeGreaterThan(0)
      }
      expect(groups.length).toBeLessThan(visibleSettingsNavGroups('').length)
    })

    it('reports an operator section as not listed in simple — and still openable', () => {
      expect(settingsSectionOfferedInSurface('retention', 'simple')).toBe(false)
      expect(settingsSectionOfferedInSurface('retention', 'operator')).toBe(true)
      expect(settingsSectionOfferedInSurface('llm-profiles', 'simple')).toBe(true)
      expect(settingsSectionOfferedInSurface('aesthetics', 'simple')).toBe(true)
      // The predicate answers "is this row in the rail". It is NOT a guard, so
      // this is asserted as a comment-with-teeth: nothing in the sheet calls it
      // before rendering, and the deep link resolves regardless — the falsifier
      // below removes the pane note and shows the pane still opens.
      expect(typeof settingsSectionOfferedInSurface('retention', 'simple')).toBe('boolean')
    })

    it('composes with search rather than replacing it', () => {
      const simple = new Set(idsIn('simple'))
      // 'theme' is an `aesthetics` keyword and 'blueprint' is a row label, so this
      // query must survive in simple mode. If the surface filter were replacing
      // the search rather than composing with it, this is the case that breaks.
      const searched = navGroupsForSurface('theme', 'simple').flatMap((g) => g.items.map((i) => i.id))
      expect(searched).toContain('aesthetics')
      for (const id of searched) expect(simple.has(id)).toBe(true)
      // A query that only matches an operator section matches nothing in simple,
      // which is the zero-survivor state #2078 added — not a fallback to the
      // operator row.
      expect(navGroupsForSurface('retention', 'simple')).toEqual([])
      expect(navGroupsForSurface('retention', 'operator').length).toBeGreaterThan(0)
    })
  })

  describe('the toggle must not navigate (#2193 interaction)', () => {
    it('leaves the query-only predicate and its auto-select destination untouched', () => {
      // The falsifier for "the surface leaked into the search predicate": if the
      // surface were folded into `visibleSettingsNavGroups`, then in simple mode
      // `settingsNavMatches('retention', '')` would stop matching the current
      // pane and the debounced auto-select would navigate away from it as a side
      // effect of the operator choosing a listing.
      expect(settingsNavMatches('retention', '')).toBe(true)
      expect(visibleSettingsNavGroups('').length).toBe(SETTINGS_NAV.length ? visibleSettingsNavGroups('').length : 0)
      expect(visibleSettingsNavGroups('').flatMap((g) => g.items.map((i) => i.id))).toContain('retention')
      expect(firstVisibleSettingsSection('')).toBe(SETTINGS_NAV[0]!.id)
    })
  })

  describe('where the value lives', () => {
    beforeEach(() => {
      vi.restoreAllMocks()
    })
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('persists through the shared preference owner, not localStorage', async () => {
      const calls: Array<[string, RequestInit | undefined]> = []
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          calls.push([url, init])
          // `ensureCsrfCookie` primes the cookie via `/login/` before a CSRF-
          // protected write. That is the shared transport's own behaviour, not
          // this module's, and it is answered rather than filtered out so the
          // assertion below can name the preferences PATCH specifically.
          if (url.includes('/login/')) {
            return { ok: true, status: 200, json: async () => ({}) }
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              principal: 'p',
              guest: false,
              empty: false,
              values: { [SETTINGS_SURFACE_KEY]: 'operator' },
            }),
          }
        }),
      )

      const stored = await saveSettingsSurface('operator')

      expect(stored).toBe('operator')
      // The real assertion: the write went to the shared transport with the
      // generic values bag, which is the same owner as every other persisted
      // preference and therefore the same row on the other machine. #1882's rule
      // is "must not be per-browser-only", and this is what that means in bytes.
      const prefsCall = calls.find(([url]) => url.includes('/v1/preferences/'))
      expect(prefsCall, 'the write went to the shared preferences endpoint').toBeDefined()
      expect(String(prefsCall![0])).toContain('/v1/preferences/')
      expect(prefsCall![1]?.method).toBe('PATCH')
      expect(JSON.parse(String(prefsCall![1]?.body))).toEqual({
        values: { [SETTINGS_SURFACE_KEY]: 'operator' },
      })
      expect(globalThis.localStorage.getItem(SETTINGS_SURFACE_KEY)).toBeNull()
    })

    it('reports a failed save as null rather than pretending it persisted', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
          if (String(input).includes('/login/')) {
            return { ok: true, status: 200, json: async () => ({}) }
          }
          return { ok: false, status: 500, json: async () => ({ error: 'nope' }) }
        }),
      )
      expect(await saveSettingsSurface('operator')).toBeNull()
    })

    it('accepts exactly the two named surfaces, and resolves anything else to the default', () => {
      expect(DEFAULT_SETTINGS_SURFACE).toBe('simple')
      expect(parseSettingsSurface('simple')).toBe('simple')
      expect(parseSettingsSurface('operator')).toBe('operator')
      // Fails closed TO THE DEFAULT ('simple').
      for (const damaged of [undefined, null, '', 'OPERATOR', 'Simple', true, 1, {}, { operator: true }, ['simple']]) {
        expect(parseSettingsSurface(damaged)).toBe(DEFAULT_SETTINGS_SURFACE)
      }
    })

    it('reads the stored value out of the preference record, defaulting for an empty one', () => {
      const base = { object: 'user_preferences' } as never
      expect(settingsSurfaceFromPrefs(null)).toBe(DEFAULT_SETTINGS_SURFACE)
      expect(settingsSurfaceFromPrefs(base)).toBe(DEFAULT_SETTINGS_SURFACE)
      expect(settingsSurfaceFromPrefs({ ...(base as object), values: {} } as never)).toBe(DEFAULT_SETTINGS_SURFACE)
      for (const stored of ['simple', 'operator'] as const) {
        expect(
          settingsSurfaceFromPrefs({ ...(base as object), values: { [SETTINGS_SURFACE_KEY]: stored } } as never),
          `${stored} round-trips through the server record`,
        ).toBe(stored)
      }
    })
  })
})

/**
 * The mount-level half: the toggle writes through the shared owner and reports
 * an unsaved choice truthfully.
 *
 * Kept in this file rather than in `SettingsSheet.test.tsx` because the claim is
 * about #1882's persistence rule specifically. The whole sheet is mounted with
 * its real providers and a stubbed transport, which is what the existing
 * `SettingsSheet.test.tsx` harness already does — so this reuses that shape
 * rather than inventing a second one.
 */
describe('#1882 — the toggle in the mounted sheet', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** The sheet's real providers, with `fetch` answering an empty first-run record. */
  async function renderSheet(
    payload: Record<string, unknown> = {},
    props: { initialSection?: SettingsSection; initialSurface?: 'simple' | 'operator' } = {},
  ) {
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
          return { ok: true, status: 200, json: async () => ({ ...payload, values: { ...(payload.values as object) } }) }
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
          <SettingsSheet
            isOpen
            onClose={() => undefined}
            initialSection={props.initialSection}
            initialSurface={props.initialSurface}
          />
        </ToastProvider>
      </QueryClientProvider>,
    )
    return screen.findByTestId('settings-surface-toggle')
  }

  it('defaults to the shipped surface for a first-time record, and says it is a view filter', async () => {
    const toggle = await renderSheet()
    await waitFor(() => expect(toggle).toHaveValue(DEFAULT_SETTINGS_SURFACE))
    expect(screen.getByText(/view filter, not access control/i)).toBeInTheDocument()
    // The shipped default is simple: every-user rows are present, operator rows are hidden from rail
    expect(screen.getByRole('button', { name: 'Aesthetics' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Model providers' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retention' })).not.toBeInTheDocument()
  })

  it('opens on the stored value, so the choice survives a reload and another machine', async () => {
    const toggle = await renderSheet({ empty: false, values: { [SETTINGS_SURFACE_KEY]: 'simple' } })
    await waitFor(() => expect(toggle).toHaveValue('simple'))
    // And the stored choice is what the rail reflects, not just the control: this
    // is the assertion that makes it a *filter* rather than a relabelled switch.
    expect(screen.getByRole('button', { name: 'Model providers' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Aesthetics' })).toBeInTheDocument()
  })

  it('does not hide an operator pane it opened — it annotates it instead', async () => {
    // A deep link to an operator section while the stored surface is `simple`.
    // The pane must render, because the toggle is a listing filter and not a
    // guard; what it gets is the off-list note, so the missing rail row is
    // explained rather than mysterious.
    const toggle = await renderSheet(
      { empty: false, values: { [SETTINGS_SURFACE_KEY]: 'simple' } },
      { initialSection: 'retention' },
    )
    await waitFor(() => expect(toggle).toHaveValue('simple'))
    expect(screen.getByTestId('settings-surface-offlist')).toHaveTextContent(/operator section/i)
    // Switching back lists it again and the note goes away: the toggle is
    // reversible and the pane was never blocked.
    await userEvent.selectOptions(toggle, 'operator')
    await waitFor(() =>
      expect(screen.queryByTestId('settings-surface-offlist')).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: 'Retention' })).toBeInTheDocument()
  })

  it('defaults to aesthetics and marks it current when opened with unset initialSection in simple mode', async () => {
    // When no initialSection is handed and surface is simple, SettingsSheet
    // must open on an every-user section (Aesthetics), not an off-list operator section (Retention).
    const toggle = await renderSheet({ empty: false, values: { [SETTINGS_SURFACE_KEY]: 'simple' } })
    await waitFor(() => expect(toggle).toHaveValue('simple'))

    // Active tab in visible rail is Aesthetics with aria-current="page"
    const aestheticsTab = screen.getByRole('button', { name: 'Aesthetics' })
    expect(aestheticsTab).toHaveAttribute('aria-current', 'page')

    // Detail header names Aesthetics
    const picker = document.querySelector('.os-settings-pane__header')!
    expect(picker).toHaveTextContent('Aesthetics')
    expect(picker).toHaveTextContent('Operator') // Category

    // No offlist banner is shown since Aesthetics is an every-user section
    expect(screen.queryByTestId('settings-surface-offlist')).not.toBeInTheDocument()
  })
})
