/* eslint-disable testing-library/no-node-access, testing-library/no-container, jest/valid-expect --
   The nav rail's class hooks and its *DOM order* are the thing under test, so
   there is no role or accessible name that can express "the heading is
   immediately followed by its own rows and not another group's". The assertion
   that matters here — the exact rendered sequence — was originally written as
   "the heading appears before its first row", which is also true when every
   heading is stacked at the top above every row, so a mutation that broke the
   grouping passed it. Reading the child order is the only way to tell those two
   apart. Same reasoning as the sibling mobile-strip test, which does the same
   walk for the same reason.

   `jest/valid-expect` is disabled for the two-argument `expect(value, message)`
   form, which is what makes a per-section loop report WHICH section failed
   instead of which assertion. The form is already in use in this suite
   (SettingsSheet.test.tsx). */
/**
 * #1832 — the settings nav is a registry, and this is what holds it to that.
 *
 * Before this, a settings section's name and its searchable words lived in four
 * places, and two of them had already drifted: `SettingsSheet.tsx` restated a
 * keyword array on each of 24 rows, `SearchPalette.tsx` kept its own label map
 * that called two sections something other than what the nav called them, and
 * the `SettingsSection` union was hand-maintained next to a hand-maintained
 * array next to the keyword index. Nothing could fail when they disagreed.
 *
 * So these tests are mostly about *agreement*. They read the registry, the
 * derived projections, and the rendered DOM, and require all three to say the
 * same thing. The properties that are not about agreement — the keyword-count
 * ceiling, the zero-results state — are pinned here too, because both are
 * things that can only rot quietly.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import {
  MAX_KEYWORDS_PER_SECTION,
  SETTINGS_NAV,
  SETTINGS_NAV_CATEGORIES,
  SETTINGS_NAV_GROUPS,
  SETTINGS_SEARCH_CONTENT,
  SETTINGS_SECTION_NAMES,
  SETTINGS_SECTIONS,
  isSettingsSection,
  settingsDetailFromQuery,
  settingsNavItem,
  settingsNavMatches,
  visibleSettingsNavGroups,
  type SettingsSection,
} from '../settings/kernel'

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

/** The rail's rendered state: its headings, in order, and each group's buttons. */
function renderedNav(): { headings: string[]; tabs: { label: string; current: boolean }[] } {
  const list = document.querySelector('.os-settings-nav__list')
  expect(list).not.toBeNull()
  const items = Array.from(list!.children) as HTMLElement[]
  const headings: string[] = []
  const tabs: { label: string; current: boolean }[] = []
  for (const li of items) {
    if (li.classList.contains('menu-title')) {
      headings.push(li.querySelector('span')?.textContent ?? '')
      continue
    }
    const button = li.querySelector('button')
    if (!button) continue
    tabs.push({
      label: button.getAttribute('aria-label') ?? '',
      current: button.getAttribute('aria-current') === 'page',
    })
  }
  return { headings, tabs }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('#1832 the registry is the only declaration of a settings section', () => {
  it('derives the section list from the registry, in nav order', () => {
    expect(SETTINGS_NAV.length).toBeGreaterThan(0)
    expect([...SETTINGS_SECTIONS]).toEqual(SETTINGS_NAV.map((item) => item.id))
    // No duplicate id: `SETTINGS_SECTIONS` is the registry's keys, so a repeat
    // would silently give one section two rows and one label two owners.
    expect(new Set(SETTINGS_SECTIONS).size).toBe(SETTINGS_SECTIONS.length)
  })

  it('has one label per section, and that label is the one the nav renders', () => {
    // The drift this replaces: SearchPalette's own map said "LLM profiles" and
    // "Image gen" where the nav said "Show LLM profiles" and "Image generation".
    for (const item of SETTINGS_NAV) {
      expect(SETTINGS_SECTION_NAMES[item.id], `label for ${item.id}`).toBe(item.label)
    }
    expect(Object.keys(SETTINGS_SECTION_NAMES).sort()).toEqual([...SETTINGS_SECTIONS].sort())
    // Two sections sharing a name is the other half of the "which one did I
    // click" failure, and a registry is where that is now visible.
    const labels = SETTINGS_NAV.map((item) => item.label)
    expect(new Set(labels).size).toBe(labels.length)
  })

  it('projects the keyword index from the registry rather than restating it', () => {
    expect(Object.keys(SETTINGS_SEARCH_CONTENT).sort()).toEqual([...SETTINGS_SECTIONS].sort())
    for (const item of SETTINGS_NAV) {
      expect(SETTINGS_SEARCH_CONTENT[item.id], `keywords for ${item.id}`).toEqual([
        ...item.keywords,
      ])
    }
  })

  it('groups every section under a declared category, and leaves no category empty', () => {
    const declared = SETTINGS_NAV_CATEGORIES.map((c) => c.id)
    for (const item of SETTINGS_NAV) {
      expect(declared, `${item.id} names a declared category`).toContain(item.category)
    }
    // A declared category with no member is a heading over nothing, or a
    // heading an operator sees and cannot act on.
    for (const group of SETTINGS_NAV_GROUPS) {
      expect(group.items.length, `${group.category} is not empty`).toBeGreaterThan(0)
      expect(group.title.trim()).not.toBe('')
    }
    // Categories render in declared order, not first-match or alphabetical
    // order, so the rail does not reshuffle as the operator types.
    expect([...SETTINGS_NAV_GROUPS.map((g) => g.category)]).toEqual(declared)
    const titles = SETTINGS_NAV_GROUPS.map((g) => g.title)
    expect(new Set(titles).size).toBe(titles.length)
  })

  it('rejects an id that is not in the registry', () => {
    expect(isSettingsSection('seat-doctor')).toBe(true)
    expect(isSettingsSection('not-a-section')).toBe(false)
    expect(settingsDetailFromQuery('not-a-section')).toEqual({})
    expect(settingsDetailFromQuery('seat-doctor')).toEqual({ section: 'seat-doctor' })
    // And the lookup is total for a well-typed id rather than a silent miss.
    expect(settingsNavItem('seat-doctor').id).toBe('seat-doctor')
  })
})

describe('#1832 keyword coverage', () => {
  it('gives every section at least one non-blank keyword', () => {
    // An unsearchable section is a section an operator cannot find, and the old
    // shape allowed one to arrive silently.
    for (const item of SETTINGS_NAV) {
      expect(item.keywords.length, `${item.id} contributes searchable text`).toBeGreaterThan(0)
      for (const keyword of item.keywords) {
        expect(keyword.trim(), `${item.id} has a non-blank keyword`).not.toBe('')
      }
    }
  })

  it('caps each keyword list, so the index cannot become a dumping ground', () => {
    // The reference implementation this replaces carried 63 hand-curated
    // keywords on one tab. Adding a word can only make search find more, so
    // nothing pushes back; this is the thing that pushes back.
    const offenders = SETTINGS_NAV.filter((item) => item.keywords.length > MAX_KEYWORDS_PER_SECTION)
    expect(
      offenders.map((item) => `${item.id}:${item.keywords.length}`),
      'a settings keyword list has outgrown the curated set',
    ).toEqual([])
  })

  it('finds a section by a control label that only exists inside its pane', () => {
    // "Override per task" is rendered by the LLM profiles pane and nowhere
    // else, so this is the case a content index exists for.
    expect(settingsNavMatches('llm-profiles', 'Override per task')).toBe(true)
    expect(settingsNavMatches('seat-doctor', 'Run diagnosis')).toBe(true)
    expect(settingsNavMatches('retention', 'Cull trigger')).toBe(true)
    // …and it is still scoped: one section's control does not find another.
    expect(settingsNavMatches('seat-doctor', 'Override per task')).toBe(false)
  })

  it('finds a section by the id the code calls it, not only by its label', () => {
    // The label is for humans; the id is what a URL, a support answer and a
    // stack trace carry. Both have to land on the same pane.
    expect(settingsNavItem('llm-profiles').label).not.toContain('llm-profiles')
    expect(settingsNavMatches('llm-profiles', 'llm-profiles')).toBe(true)
    expect(settingsNavMatches('backend-audit', 'backend-audit')).toBe(true)
    expect(settingsNavMatches('image-gen', 'image-gen')).toBe(true)
  })

  it('finds a section by a synonym that is neither its label nor its id', () => {
    expect(settingsNavMatches('llm-profiles', 'litellm')).toBe(true)
    expect(settingsNavMatches('cli-agents', 'claude')).toBe(true)
    expect(settingsNavMatches('remotes', 'ssh')).toBe(true)
    expect(settingsNavMatches('grouping', 'handoff')).toBe(true)
  })

  it('matches everything for an empty query, so clearing the box restores the rail', () => {
    // One predicate, two states. If a blank query matched nothing, clearing the
    // box would empty the nav instead of restoring it.
    for (const id of SETTINGS_SECTIONS) {
      expect(settingsNavMatches(id, '')).toBe(true)
      expect(settingsNavMatches(id, '   ')).toBe(true)
    }
    expect(visibleSettingsNavGroups('').length).toBe(SETTINGS_NAV_GROUPS.length)
  })
})

describe('#1832 the nav renders from the registry', () => {
  it('renders one tab per section, labelled and grouped as the registry says', () => {
    renderSheet()
    const { headings, tabs } = renderedNav()

    expect(tabs.map((t) => t.label)).toEqual(SETTINGS_NAV.map((item) => item.label))
    expect(headings).toEqual(SETTINGS_NAV_GROUPS.map((g) => g.title))

    // The exact rendered sequence, asserted as a sequence: heading, then that
    // group's rows, then the next heading. An earlier version of this checked
    // only that a heading came *before* its first row, which is also true when
    // every heading is stacked at the top of the rail above every row — and
    // that mutation left the suite green, so the check was not load-bearing.
    // Walking the order is what tells the two apart.
    const list = document.querySelector('.os-settings-nav__list')!
    const rendered = Array.from(list.children) as HTMLElement[]
    const shape = rendered.map((li) => {
      const button = li.querySelector('button')
      return button ? `row:${button.getAttribute('aria-label')}` : `heading:${li.querySelector('span')?.textContent}`
    })
    const expectedShape = SETTINGS_NAV_GROUPS.flatMap((group) => [
      `heading:${group.title}`,
      ...group.items.map((item) => `row:${item.label}`),
    ])
    expect(shape).toEqual(expectedShape)
  })

  it('marks exactly one tab current, and it is the open pane', () => {
    renderSheet('seat-doctor')
    const { tabs } = renderedNav()
    expect(tabs.filter((t) => t.current).map((t) => t.label)).toEqual(['Seat doctor'])
    expect(screen.getByTestId('seat-doctor-pane')).toBeInTheDocument()
  })

  it('switches panes on a tab click, keeping the rail and the pane in step', () => {
    renderSheet('general')
    fireEvent.click(screen.getByRole('button', { name: 'Seat doctor' }))
    expect(screen.getByTestId('seat-doctor-pane')).toBeInTheDocument()
    expect(renderedNav().tabs.filter((t) => t.current).map((t) => t.label)).toEqual([
      'Seat doctor',
    ])
  })

  it('filters the nav, and never the pane it is already showing', async () => {
    // Search scopes the nav, not pane contents. Stated here because "search
    // settings" reading as full-text search is the natural wrong assumption, and
    // no pane may vanish or be *chosen* because the query happened to match (or
    // not match) the text inside it.
    //
    // The premise is narrowed by #2193, and the narrowing is the point: when the
    // current section is itself filtered out, the pane now follows the first
    // surviving section. So this test uses a query that matches NOTHING — the
    // case where there is no survivor to move to — and the pane must stay
    // exactly where it was. The auto-select half is asserted where it belongs, in
    // settingsNavigation2190.
    renderSheet('general')
    fireEvent.change(screen.getByLabelText('Search settings'), {
      target: { value: 'zzzznotasettingsword' },
    })
    // #2193 — after the debounce.
    await waitFor(() => expect(screen.getByTestId('settings-nav-empty')).toBeInTheDocument())
    expect(renderedNav().tabs).toEqual([])
    expect(screen.getByRole('heading', { name: 'General' })).toBeInTheDocument()
  })

  it('drops a group whose every section was filtered out', async () => {
    renderSheet('general')
    fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: 'doctor' } })
    // #2193 — after the debounce, as above.
    await waitFor(() => expect(renderedNav().headings).toHaveLength(1))
    const { headings } = renderedNav()
    // Which heading survives is a question about seat-doctor's group, not about
    // how that group happens to be spelled: restating the two titles here made
    // this test a second place to update every rename, and it was the only test
    // in the file that named a category. The group's own titles are pinned once,
    // as the IA requirement, in settingsNavStaging1820.
    const titleOf = (id: Parameters<typeof settingsNavItem>[0]) =>
      SETTINGS_NAV_CATEGORIES.find((category) => category.id === settingsNavItem(id).category)
        ?.title
    expect(headings).toEqual([titleOf('seat-doctor')])
    // …and the group that lost every member goes with it, heading included: a
    // heading over nothing is the thing `visibleSettingsNavGroups` filters out.
    expect(
      within(document.querySelector('.os-settings-nav__list') as HTMLElement).queryByText(
        titleOf('general') ?? '',
      ),
    ).not.toBeInTheDocument()
  })

  it('gives a zero-result search a real empty state that names what to try', async () => {
    // An empty rail reads as "Settings has no sections", which is the one thing
    // that is never true. The state has to say so and point somewhere.
    renderSheet('general')
    fireEvent.change(screen.getByLabelText('Search settings'), {
      target: { value: 'zzzznotasettingsword' },
    })
    // #2193 — after the debounce.
    await waitFor(() => expect(screen.getByTestId('settings-nav-empty')).toBeInTheDocument())
    const empty = screen.getByTestId('settings-nav-empty')
    expect(empty).toHaveTextContent('zzzznotasettingsword')
    expect(empty).toHaveTextContent(/section names/i)
    expect(empty).toHaveTextContent(/Override per task/)
    expect(renderedNav().tabs).toEqual([])
    // …and the pane is still there, so the search is a nav filter and not a
    // navigation that stranded the operator on a blank screen.
    expect(screen.getByRole('heading', { name: 'General' })).toBeInTheDocument()
  })

  it('restores the whole rail when the query is cleared', async () => {
    renderSheet('general')
    const search = screen.getByLabelText('Search settings')
    fireEvent.change(search, { target: { value: 'doctor' } })
    // #2193 — narrowing and restoring both go through the debounce; "clear the
    // box" is not a special case, it is an empty query like any other.
    await waitFor(() => expect(renderedNav().tabs).toHaveLength(1))
    fireEvent.change(search, { target: { value: '' } })
    await waitFor(() =>
      expect(renderedNav().tabs).toHaveLength(SETTINGS_SECTIONS.length),
    )
    expect(screen.queryByTestId('settings-nav-empty')).not.toBeInTheDocument()
  })

  it('keeps the search box reachable at every tier, and labels it for a screen reader', () => {
    // The reference implementation this replaces hid its settings search behind
    // `md:flex`, so it did not exist on a phone at all.
    renderSheet()
    const search = screen.getByLabelText('Search settings')
    expect(search).toBeInTheDocument()
    expect(search.tagName).toBe('INPUT')
    expect(search).toHaveAttribute('type', 'search')
    // No `hidden:`, `md:flex` or other tier-scoped visibility on the input or
    // the box that holds it, which is what made it vanish on the narrow tier.
    for (const node of [search, search.parentElement!, search.parentElement!.parentElement!]) {
      expect(node?.className ?? '').not.toMatch(/(^|\s)(hidden|md:flex|sm:flex|lg:flex)(\s|$)/)
    }
  })

  it('is a real nav landmark with the active row announced', () => {
    renderSheet('general')
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    const current = within(nav).getAllByRole('button').filter(
      (b) => b.getAttribute('aria-current') === 'page',
    )
    expect(current).toHaveLength(1)
    expect(current[0]).toHaveTextContent('General')
    // No roving tabindex: every row stays in the tab order, so the rail is
    // keyboard-operable without arrow-key handling of its own.
    for (const button of within(nav).getAllByRole('button')) {
      expect(button).not.toHaveAttribute('tabindex')
      expect(button).toHaveAttribute('type', 'button')
    }
  })
})
