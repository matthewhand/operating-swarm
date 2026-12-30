/* eslint-disable testing-library/no-node-access --
   The property under test is the shape of the rendered nav: which element is a
   group heading, what text it carries, and what sits under it. No role or
   accessible name expresses "this <li> introduces the rows that follow it", so
   the DOM is read directly. Same reasoning, and the same file-local helper, as
   settingsNavStaging1820. */
/**
 * The settings nav's four group headings, pinned as they are rendered.
 *
 * Why this file exists when `settingsNavStaging1820.test.tsx` already renders
 * the rail as four groups. Two reasons, both about what that file compares:
 *
 *   1. **It generates its expectation from the same list the renderer reads.**
 *      `renders the rail as the four groups` asserts the rendered headings equal
 *      `SETTINGS_NAV_GROUPS.map(group => group.title)`. The literal titles are
 *      pinned, but transitively — through `REQUIRED_STAGING`'s keys — so the
 *      DOM is never compared against a string a reader can point at. Here the
 *      expected headings are literals in this file, and the declared categories
 *      are checked against those literals in both directions, so a rename has to
 *      be made in two places on purpose.
 *   2. **It reads the mobile tier only through the chooser button.** The chooser
 *      label is asserted, and correctly so, but the nav list the chooser opens
 *      is asserted only in the desktop-shaped render. Nothing here or there
 *      states that the four headings are in the mobile list too.
 *
 * What is deliberately NOT re-decided: which section belongs to which group.
 * `REQUIRED_STAGING` owns that, and a second membership table would be a second
 * place to update every regrouping.
 *
 * `#1882`'s Simple view is not a conflict with any of this. Simple filters
 * *sections* by audience; a group whose sections are all filtered out loses its
 * heading, which is the same "no heading over nothing" rule the search already
 * relies on and which `drops a group whose every section was filtered out`
 * already pins. The full-view assertions here are therefore about the Full nav,
 * which is what both this file and the suites that stub the view mount.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import { SETTINGS_NAV_CATEGORIES, type SettingsSection } from '../settings/kernel'

/**
 * The four headings, written out.
 *
 * Not derived from `SETTINGS_NAV_CATEGORIES`: a test that builds its expectation
 * out of the declaration it is checking cannot disagree with it, so it can only
 * ever report that the renderer and the registry still agree — which is the
 * question `settingsNavStaging1820` already asks. The point of a pinned heading
 * is that deleting or renaming one is a *visible* failure, and that takes a
 * literal.
 */
const PINNED_GROUP_HEADINGS = [
  { category: 'operator', heading: 'Operator' },
  { category: 'seats', heading: 'Models & seats' },
  { category: 'host', heading: 'Host & tools' },
  { category: 'advanced', heading: 'Advanced' },
] as const

function renderSheet(
  initialSection: SettingsSection | null = null,
  initialSurface: 'simple' | 'operator' = 'operator',
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: [], profiles: [] }),
    } as Response),
  )
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsSheet
          isOpen
          onClose={vi.fn()}
          initialSection={initialSection}
          initialSurface={initialSurface}
        />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/**
 * The nav's group headings as elements, in rendered order.
 *
 * Read as elements rather than as a text list, because the assertion that matters
 * is that a heading is a *heading* — a distinct row that introduces what follows
 * — and a text extraction would lose that.
 */
function renderedHeadings(): HTMLElement[] {
  const list = document.querySelector('.os-settings-nav__list')
  expect(list, 'the settings nav renders its section list').not.toBeNull()
  return Array.from(list!.querySelectorAll<HTMLElement>('li.menu-title'))
}

function headingTitle(el: HTMLElement): string {
  return (el.querySelector('span')?.textContent ?? el.textContent ?? '').trim()
}

function rowLabel(button: HTMLElement): string {
  return (
    button.querySelector('span')?.textContent ??
    button.getAttribute('aria-label') ??
    button.textContent ??
    ''
  ).trim()
}

/** The rows between one heading and the next, by their button label. */
function rowsUnder(heading: HTMLElement): string[] {
  const siblings = Array.from(heading.parentElement!.children) as HTMLElement[]
  // Start *after* this heading rather than at the top of the list: a heading
  // that is not first would otherwise be cut short by the heading above it.
  const rows: string[] = []
  for (const li of siblings.slice(siblings.indexOf(heading) + 1)) {
    if (li.classList.contains('menu-title')) break
    const button = li.querySelector('button')
    if (button) rows.push(rowLabel(button))
  }
  return rows
}

/** Every nav row button currently rendered, in order. */
function renderedRowLabels(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>('.os-settings-nav__list button'),
  ).map((button) => rowLabel(button))
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('the declared settings categories and the rendered headings are the same four', () => {
  it('declares exactly the pinned headings, in the pinned order', () => {
    expect(SETTINGS_NAV_CATEGORIES.map((category) => category.id)).toEqual(
      PINNED_GROUP_HEADINGS.map((group) => group.category),
    )
    expect(SETTINGS_NAV_CATEGORIES.map((category) => category.title)).toEqual(
      PINNED_GROUP_HEADINGS.map((group) => group.heading),
    )
  })

  it('renders all four headings into the nav, in the declared order', () => {
    renderSheet('general')
    expect(renderedHeadings().map(headingTitle)).toEqual(
      PINNED_GROUP_HEADINGS.map((group) => group.heading),
    )
  })

  it('gives every heading rows of its own, so none is a heading over nothing', () => {
    renderSheet('general')
    const empty = renderedHeadings()
      .filter((heading) => rowsUnder(heading).length === 0)
      .map(headingTitle)
    expect(empty).toEqual([])
  })
})

describe('the mobile nav carries the same headings the desktop rail does', () => {
  // The phone tier collapses the rail to a chooser button and a scroll region the
  // button opens (`data-open` on `.os-settings-nav__scroll`). Nothing about the
  // headings may depend on that: a group that existed only at the wide tier would
  // be a grouping the one device that cannot widen the window never gets.
  // jsdom cannot measure the tier, so this asserts the markup both tiers share and
  // the chooser label separately — the built-browser half of this property is
  // `measure-settings.mjs`, which #1882 extends.
  it('renders the four headings into the scroll region the chooser opens', () => {
    renderSheet('backend-audit')
    const scroll = document.querySelector('.os-settings-nav__scroll')
    expect(scroll).not.toBeNull()
    expect(within(scroll as HTMLElement).getAllByRole('listitem').length).toBeGreaterThan(0)
    expect(renderedHeadings().map(headingTitle)).toEqual(
      PINNED_GROUP_HEADINGS.map((group) => group.heading),
    )
  })

  it('names a pinned heading on the detail page for a section in each of two groups', () => {
    // Two different groups, because a chooser that showed one heading regardless
    // of the selection would satisfy a single-case assertion.
    renderSheet('backend-audit')
    const picker = document.querySelector('.os-settings-pane__header')!
    expect(picker).toHaveTextContent('Advanced')
    fireEvent.click(screen.getByTestId('settings-breadcrumb-back'))
    fireEvent.click(screen.getByRole('button', { name: 'Connection overview' }))
    expect(picker).toHaveTextContent('Models & seats')
  })
})

describe('the search result count is a live region that exists before the search', () => {
  // A status message has to live in a region that is already in the document when
  // its text changes. This one was mounted together with its text, so the first
  // result of a search — the only result the operator is waiting for — arrived as
  // a new element carrying its text rather than as a change inside an existing
  // live region.
  it('mounts the region on first render, before any query exists', () => {
    renderSheet('general')
    // Asked by role, not by the test id this change adds: the property is that a
    // status region exists to be filled in, and a query for a marker the fix
    // introduces would pass even if the region were still mounted too late.
    const nav = document.querySelector('.os-settings-nav__scroll') as HTMLElement
    expect(within(nav).getAllByRole('status')).toHaveLength(1)
    const status = screen.getByTestId('settings-nav-count')
    expect(status).toHaveAttribute('role', 'status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent('')
  })

  it('keeps the same element and fills it in as the query narrows the rail', async () => {
    renderSheet('general')
    const before = screen.getByTestId('settings-nav-count')
    fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: 'doctor' } })
    const after = screen.getByTestId('settings-nav-count')
    // Identity, not just presence: a re-created region is the defect again.
    expect(after).toBe(before)
    // #2193 — the rail is filtered by the debounced value, so the count fills in
    // after the debounce. The region element itself must already exist, which is
    // the property this test is about; that it is still empty on this tick is the
    // debounce, and the `before`/`after` identity check above is unaffected.
    await waitFor(() => expect(after).toHaveTextContent('1 section found'))
    // …and the number agrees with the rows actually rendered under the headings.
    expect(renderedRowLabels()).toHaveLength(1)
  })

  it('pluralises, and empties again when the query is cleared', async () => {
    renderSheet('general')
    fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: 'a' } })
    // The count is read off the rows rather than hardcoded, because the corpus it
    // counts is the keyword index and that grows on purpose; what is under test is
    // that the announced number and the rendered rail cannot drift apart.
    // #2193 — after the debounce. Waiting on the *announcement* rather than on
    // the row count, because the unfiltered rail already has more than one row:
    // that condition is true before the query is applied at all, so waiting on it
    // would pass without the filter ever running.
    await waitFor(() =>
      expect(screen.getByTestId('settings-nav-count').textContent).toMatch(
        /^\d+ sections found$/,
      ),
    )
    const rows = renderedRowLabels()
    expect(screen.getByTestId('settings-nav-count').textContent).toBe(
      `${rows.length} sections found`,
    )
    fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: '' } })
    await waitFor(() =>
      expect(screen.getByTestId('settings-nav-count')).toHaveTextContent(''),
    )
  })
})