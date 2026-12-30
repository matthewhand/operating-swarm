/* eslint-disable testing-library/no-node-access, testing-library/no-container --
   The pane header and the nav rail are two independent renderings of the same
   registry row, and the property under test is that they agree — "the group the
   sidebar filed this section under" versus "the group named above the pane". No
   role or accessible name expresses that pairing, because it is a relationship
   between two elements rather than a property of either, so the DOM is read
   directly. Same reasoning as the sibling registry test, which walks the rail's
   child order for the same reason. */
/**
 * #1820 — the settings IA: four groups, staged the way Open WebUI stages
 * connections before the model catalogue.
 *
 * The registry in `settings/kernel.ts` was already the only place a section is
 * declared, and group membership was already the `category` field on a nav row.
 * So this issue is a change to a *declaration*, and the whole question is
 * whether the new declaration is worth making and whether anything downstream
 * had to be invented to carry it. These tests answer the second question by
 * pinning what the first one is allowed to contain.
 *
 * What was wrong with the six groups, in the shape's own terms rather than in
 * taste:
 *
 *   - `backend-audit` and `operator-activity` sat under a heading that said
 *     Models & Runtimes. Both panes read a log — one out of local storage, one
 *     off the server — and neither configures a model, a seat or a tool. The
 *     heading reached the operator from two directions, because the pane header
 *     prints the group title too.
 *   - `experimental` was a group AND a section id, over exactly one row: a
 *     heading wearing a single row's clothes, in a namespace where the two
 *     meanings of one string were held apart only by everyone remembering.
 *   - `grouping` sat under General & Appearance, where "how my seats are
 *     arranged into rigs" read as a theme control. Sections and team rosters
 *     are the two rig families, so it is a rig pane.
 *
 * What is deliberately NOT pinned: any section id. The map below renames no
 * section, so `?settings=<id>` and every `openSettingsSheet` caller keep
 * working, and the rename-survivor redirect table stays unimplemented because it
 * still has no user. The id set is pinned separately, precisely so that the next
 * person to rename one cannot do it by accident and inherit that decision
 * silently.
 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import {
  SETTINGS_NAV,
  SETTINGS_NAV_CATEGORIES,
  SETTINGS_NAV_GROUPS,
  SETTINGS_SECTIONS,
  // #2190 — the rename table and the resolver every section read now goes through.
  SETTINGS_SECTION_REDIRECTS,
  resolveSettingsSectionId,
  settingsDetailFromQuery,
  settingsNavItem,
  type SettingsSection,
} from '../settings/kernel'
import { parseSettingsHref } from '../../lib/settingsLinks'

/**
 * The staging map this issue asks for, keyed by group title so that a rename of
 * a group and a reshuffle of its members are both failures rather than one of
 * them being silently absorbed.
 *
 * Order inside a group is pinned too, because it is the order an operator meets
 * the panes: within Models & seats, what can run, then what is broken, then how
 * seats are arranged into rigs; within Advanced, the host's own data before the
 * read-only feeds and the flags that are off by default.
 */
const REQUIRED_STAGING: Readonly<Record<string, readonly SettingsSection[]>> = {
  Operator: ['workspace', 'general', 'aesthetics', 'about-me', 'rail', 'hostname'],
  'Models & seats': [
    'providers',
    'llm-profiles',
    'cli-agents',
    'remotes',
    'sandboxes',
    'usage-quotas',
    'desktop-pool',
    'seat-doctor',
    'grouping',
  ],
  'Host & tools': [
    'mcp',
    'plugins',
    'roles',
    'blueprint',
    'definition',
    'image-gen',
    'speech',
  ],
  Advanced: [
    'retention',
    'system',
    'backend-audit',
    'operator-activity',
    'experimental',
  ],
}

/**
 * The section ids, pinned.
 *
 * This is the whole reason the redirect table on #1832 stays unimplemented, and
 * it is what makes that a decision rather than an omission: an id is a URL. A
 * rename here breaks `?settings=<id>`, every `settings:<id>` href in agent
 * prose, and every `openSettingsSheet({ section })` caller, and it is the moment
 * a survivor table stops being a mechanism with no user.
 */
const PINNED_SECTION_IDS: readonly SettingsSection[] = [
  'workspace',
  'general',
  'aesthetics',
  'about-me',
  'rail',
  'hostname',
  'providers',
  'llm-profiles',
  'cli-agents',
  'remotes',
  'sandboxes',
  'usage-quotas',
  'desktop-pool',
  'seat-doctor',
  'grouping',
  'mcp',
  'plugins',
  'roles',
  'blueprint',
  'definition',
  'image-gen',
  'speech',
  'retention',
  'system',
  'backend-audit',
  'operator-activity',
  'experimental',
]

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
 * Let the sheet's prefetch settle.
 *
 * Its open effect writes state when the prefs response arrives, which lands
 * after a synchronous test body and reads as an unwrapped update. Draining it
 * here is what lets these loops assert 24 renders each without the act warnings
 * drowning the failure they are actually about.
 */
async function settled() {
  await act(async () => {
    await Promise.resolve()
  })
}

/** The group title the pane header prints above the open pane. */
function renderedPaneGroup(): string {
  const header = document.querySelector('.os-settings-pane__category')
  expect(header, 'the pane header names the section group').not.toBeNull()
  return (header?.textContent ?? '').trim()
}

/** The rail's headings, in rendered order, paired with the rows under each. */
function renderedGroups(): { heading: string; rows: string[] }[] {
  const list = document.querySelector('.os-settings-nav__list')
  expect(list).not.toBeNull()
  const out: { heading: string; rows: string[] }[] = []
  for (const li of Array.from(list!.children) as HTMLElement[]) {
    if (li.classList.contains('menu-title')) {
      out.push({
        heading: (li.querySelector('span')?.textContent ?? li.textContent ?? '').trim(),
        rows: [],
      })
      continue
    }
    const button = li.querySelector('button')
    if (button && out.length) {
      out[out.length - 1].rows.push(
        (button.querySelector('span')?.textContent ?? button.getAttribute('aria-label') ?? button.textContent ?? '').trim(),
      )
    }
  }
  return out
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('#1820 the staging map is exhaustive and is one group per section', () => {
  it('declares exactly the four groups, in the order an operator configures a system', () => {
    expect(SETTINGS_NAV_GROUPS.map((group) => group.title)).toEqual(
      Object.keys(REQUIRED_STAGING),
    )
    // And they are the declared categories, so no group is a rendering artifact
    // and no declared category is silently missing from the rail.
    expect(SETTINGS_NAV_GROUPS.map((group) => group.category)).toEqual(
      SETTINGS_NAV_CATEGORIES.map((category) => category.id),
    )
  })

  it('files every section under the group the requirement names, in that order', () => {
    for (const group of SETTINGS_NAV_GROUPS) {
      expect(
        group.items.map((item) => item.id),
        `${group.title} membership`,
      ).toEqual(REQUIRED_STAGING[group.title])
    }
  })

  it('puts every section in exactly one group, and omits none', () => {
    // The flattening is checked against the id list rather than against a count,
    // so a section added to a group AND left in another is a named failure rather
    // than an off-by-one somebody has to count.
    const assigned = SETTINGS_NAV_GROUPS.flatMap((group) => group.items.map((item) => item.id))
    const duplicated = assigned.filter((id, at) => assigned.indexOf(id) !== at)
    expect(duplicated, 'a section appears in more than one group').toEqual([])
    expect([...assigned].sort()).toEqual([...SETTINGS_SECTIONS].sort())
    expect(new Set(assigned).size).toBe(SETTINGS_NAV.length)
  })

  it('makes the registry order BE the group order, so the nav reads as four blocks', () => {
    // `SETTINGS_SECTIONS` is the registry in order and `SETTINGS_NAV_GROUPS` is
    // that registry folded by category. Those are two orders agreeing, which is
    // only true if the registry was written group by group — and it is what
    // makes `SETTINGS_SECTIONS` worth reading as a nav order.
    const grouped = SETTINGS_NAV_GROUPS.flatMap((group) => group.items.map((item) => item.id))
    expect([...SETTINGS_SECTIONS]).toEqual(grouped)
  })

  it('leaves no group a heading over one row', () => {
    // `experimental` was a category of exactly one section, which is a heading
    // that costs a heading's worth of vertical space to introduce one row. Two
    // rows is the floor below which a group stops paying for itself; this fails
    // on purpose, so promoting a single pane back into a group of its own has to
    // be a decision someone makes rather than an accident of the list.
    const tooSmall = SETTINGS_NAV_GROUPS.filter((group) => group.items.length < 2)
    expect(tooSmall.map((group) => `${group.title}:${group.items.length}`)).toEqual([])
  })
})

describe('#1820 the map is a declaration, and the two renderings of it agree', () => {
  it('renders the rail as the four groups, each heading over exactly its own rows', () => {
    renderSheet('general')
    expect(renderedGroups()).toEqual(
      SETTINGS_NAV_GROUPS.map((group) => ({
        heading: group.title,
        rows: group.items.map((item) => item.label),
      })),
    )
  })

  it('names the section group above the pane, for every section', async () => {
    // The pane header prints the group title too, so a group that says Models &
    // seats above a read-only audit log made the claim twice. Checking all
    // twenty-four in one loop is what makes the pane header a rendering OF the
    // row rather than a second, independently maintained answer.
    for (const item of SETTINGS_NAV) {
      const view = renderSheet(item.id)
      await settled()
      const group = SETTINGS_NAV_CATEGORIES.find(
        (category) => category.id === item.category,
      )!
      expect(renderedPaneGroup(), `pane header group for ${item.id}`).toBe(group.title)
      view.unmount()
    }
  })

  it('names the section group in the detail header', () => {
    renderSheet('backend-audit')
    const picker = document.querySelector('.os-settings-pane__header')!
    expect(picker).toHaveTextContent('Advanced')
    fireEvent.click(screen.getByTestId('settings-breadcrumb-back'))
    expect(picker).toHaveTextContent('Backend audit')
    // …and it follows the selection, so it is a reading of the registry rather
    // than a header that got stuck on the first pane opened.
    fireEvent.click(screen.getByRole('button', { name: 'Connection overview' }))
    expect(picker).toHaveTextContent('Models & seats')
    // #1829 renamed this row "Connection overview": the hub's job is to index
    // every backend, so "Providers" on a row whose neighbour is the provider
    // CRUD list is exactly the adjacent-pair collision the ticket names.
    expect(picker).toHaveTextContent('Connection overview')
  })

  it('keeps declared group order, not first-match order, when a query spans groups', () => {
    // `visibleSettingsNavGroups` folds the declared categories and drops the
    // empty ones. If it ever folded first-match order instead, searching would
    // silently reorder the rail under the operator's finger — the failure mode
    // is invisible in a screenshot because both orders look plausible.
    renderSheet('general')
    fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: 'e' } })
    const headings = renderedGroups().map((group) => group.heading)
    expect(headings.length).toBeGreaterThan(1)
    const declared = SETTINGS_NAV_GROUPS.map((group) => group.title)
    expect(headings).toEqual(declared.filter((title) => headings.includes(title)))
  })
})

describe('#1820 the audits are not filed as model configuration', () => {
  // Spelled as relationships rather than as titles, so the property survives a
  // rename of any group. What must not be true is that a read-only feed shares a
  // heading with the panes that configure what can run.

  const configuresWhatCanRun = (id: SettingsSection) =>
    (['providers', 'llm-profiles', 'cli-agents', 'remotes', 'sandboxes', 'desktop-pool'] as const).includes(
      id as never,
    )
  const readsAFeed = (id: SettingsSection) =>
    (['backend-audit', 'operator-activity'] as const).includes(id as never)
  const groupOf = (id: SettingsSection) => settingsNavItem(id).category

  it('keeps every read-only feed out of the group that configures runtimes', () => {
    for (const id of SETTINGS_SECTIONS.filter(readsAFeed)) {
      expect(
        SETTINGS_SECTIONS.filter(configuresWhatCanRun).map(groupOf),
        `${id} shares a group with a pane that configures what can run`,
      ).not.toContain(groupOf(id))
    }
  })

  it('keeps seat diagnosis with the seats, because that is what it repairs', () => {
    // The other half of the same decision, and the reason this is not "move all
    // diagnostics to Advanced": seat-doctor's output is a remediation for these
    // exact rows, so an operator who cannot reach it from the thing it is broken
    // has to know which group to look in.
    const seats = SETTINGS_SECTIONS.filter(configuresWhatCanRun).map(groupOf)
    expect(new Set(seats).size, 'the runtime-configuring panes span one group').toBe(1)
    expect(groupOf('seat-doctor')).toBe(seats[0])
  })

  it('keeps the grouping pane with the rigs it arranges', () => {
    // Sections and team rosters are the two rig families; this pane configures
    // both. It used to sit under General & Appearance, next to bubble themes.
    expect(groupOf('grouping')).toBe(groupOf('seat-doctor'))
    expect(groupOf('grouping')).not.toBe(groupOf('rail'))
    expect(groupOf('grouping')).not.toBe(groupOf('aesthetics'))
  })
})

describe('#1820 no section id moved, so no deep link broke', () => {
  it('renames no section', () => {
    expect([...SETTINGS_SECTIONS]).toEqual(PINNED_SECTION_IDS)
    // Sorted too, so this does not double as the order assertion: a rename and a
    // reshuffle are different mistakes and the failure should say which.
    expect([...SETTINGS_SECTIONS].sort()).toEqual([...PINNED_SECTION_IDS].sort())
  })

  it('resolves every pinned id through the real href parser and the query reader', () => {
    for (const id of PINNED_SECTION_IDS) {
      expect(parseSettingsHref(`/chat?settings=${id}`), `href for ${id}`).toBe(id)
      expect(parseSettingsHref(`settings:${id}`), `protocol href for ${id}`).toBe(id)
      expect(settingsDetailFromQuery(id), `?settings=${id}`).toEqual({ section: id })
      // #2190 — and through the rename table, which is the same resolver the live
      // `?settings-section=` reader uses. While every pinned id is still live this
      // is trivially true; it is written so that the FIRST rename makes it
      // meaningful rather than skipped.
      expect(resolveSettingsSectionId(id), `resolver for ${id}`).toBe(id)
    }
  })

  // #2190 — the pin that makes the redirect table mandatory rather than optional.
  //
  // #2088 said a section id may not be renamed without a redirect table, and this
  // file's `PINNED_SECTION_IDS` is what made that cheap to check. What was missing
  // is the other half: a *mechanism*. With `SETTINGS_SECTION_REDIRECTS` shipped and
  // a resolver in front of every section read, a rename becomes possible — and this
  // is the assertion that keeps it honest. A retired id must appear as a key, and
  // every key must resolve to something live, so "I renamed it and did not think
  // about the old bookmark" fails here instead of in a support answer six months
  // later.
  it('retires no pinned id without a redirect row that resolves', () => {
    for (const id of PINNED_SECTION_IDS) {
      const live = SETTINGS_SECTIONS.includes(id)
      const redirected = Object.prototype.hasOwnProperty.call(SETTINGS_SECTION_REDIRECTS, id)
      // Exactly one of the two. Both means a live id also carries a stale redirect;
      // neither means an old link to this id now bare-opens into whatever section
      // happens to be current.
      expect(live !== redirected, `${id}: live=${live} redirected=${redirected}`).toBe(true)
    }
    for (const [from, to] of Object.entries(SETTINGS_SECTION_REDIRECTS)) {
      expect(
        SETTINGS_SECTIONS.includes(to as SettingsSection),
        `redirect ${from} -> ${to} must name a live section`,
      ).toBe(true)
      expect(from, 'a redirect key must not also be a live id').not.toBe(to)
    }
  })

  it('opens each pinned id on its own pane, group intact', async () => {
    // The end-to-end half of "stable old links": a deep link that parses is not
    // the same as a deep link that opens. Iterating all of them is what would
    // catch a pane swap introduced alongside the regrouping.
    for (const id of PINNED_SECTION_IDS) {
      const view = renderSheet(id)
      await settled()
      expect(
        screen.getByRole('heading', { name: `${settingsNavItem(id).label} settings` }),
        `pane heading for ${id}`,
      ).toBeInTheDocument()
      const expected = SETTINGS_NAV_CATEGORIES.find(
        (category) => category.id === settingsNavItem(id).category,
      )!
      expect(renderedPaneGroup(), `group shown for ${id}`).toBe(expected.title)
      view.unmount()
    }
  })
})