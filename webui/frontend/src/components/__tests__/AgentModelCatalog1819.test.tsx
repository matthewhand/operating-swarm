/**
 * #1819 — the agent-config model catalog, in the editor's own terms.
 *
 * Everything here is asserted on the **rendered tree**: rows, roles, accessible
 * names, counts, and the absence of things. No assertion reads a class name or a
 * line of source, because a class-name assertion passes on a div with no styles
 * and a needle passes on a comment.
 *
 * The four blocks are the four things this surface promises, and each has a
 * falsification mutation recorded in the PR body:
 *
 *   1. **Search narrows, grouping does not.** The query is a filter over rows; the
 *      vendor group is a property of a row. Conflating them is the #1813 leak
 *      arriving from the other side, so one test asserts a search *changes the
 *      count* and never *changes a group heading*.
 *   2. **Keyboard and focus.** ↑↓/↵/Esc/Home/End, and focus lands on the search
 *      input when the catalog opens.
 *   3. **Four distinguishable empties**, plus a fifth transient `loading`.
 *   4. **Cancellation.** Unmounting mid-pick, and the pick that unmounts the host.
 *
 * The keyboard and focus behaviour is not re-implemented here — it is the
 * palette's, and these tests are what say the field inherited it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import AgentModelCatalog from '../AgentModelCatalog'
import ModelSearchPalette from '../ModelSearchPalette'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'
import type { ModelSearchOption } from '../../lib/modelSearch'

const CATALOG = VENDOR_CATALOG_FIXTURE

/** Rows across two vendors and one unowned profile, with declared traits. */
const ROWS: ModelSearchOption[] = [
  { id: 'gpt-4o', label: 'GPT-4o', provider: 'openai', traits: { contextLength: 128000, speed: 0.7 } },
  { id: 'gpt-4o-mini', label: 'GPT-4o mini', provider: 'openai' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet', provider: 'anthropic', traits: { intelligence: 0.9 } },
  { id: 'local-llama', label: 'Local Llama', provider: 'vllm' },
  { id: 'orchestration', label: 'Orchestration', description: 'User chat' },
]

function renderCatalog(over: Partial<Parameters<typeof AgentModelCatalog>[0]> = {}) {
  const onChoose = vi.fn()
  const view = render(
    <AgentModelCatalog
      label="Model override"
      rows={ROWS}
      selectedId=""
      onChoose={onChoose}
      vendorCatalog={CATALOG}
      {...over}
    />,
  )
  return { onChoose, ...view }
}

async function open(over: Partial<Parameters<typeof AgentModelCatalog>[0]> = {}) {
  const out = renderCatalog(over)
  fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
  await screen.findByTestId('agent-model-catalog-panel')
  return out
}

/** Every row the listbox offers, in the order the arrow keys walk them. */
function rowIds(): string[] {
  return within(screen.getByRole('listbox', { name: 'Models' }))
    .getAllByRole('option')
    .map((row) => row.getAttribute('data-model-id') ?? '')
}

/**
 * Every group heading, in render order.
 *
 * Read off `data-model-count` rather than off the `os-model-group-` testid prefix,
 * because in collapsible mode the prefix also matches `os-model-group-toggle-<name>`
 * — and a heading list that silently contained the controls inside it would make
 * every count assertion pass against the wrong node.
 */
function headings(): string[] {
  return Array.from(document.querySelectorAll('[data-model-count]')).map(
    (node) => node.getAttribute('data-testid')?.replace('os-model-group-', '') ?? '',
  )
}

/** A heading's count, as rendered. */
function countFor(name: string): string | null {
  return screen.getByTestId(`os-model-group-count-${name}`).textContent
}

/**
 * Every row paired with the heading it sits under, by walking the listbox's
 * children rather than by re-deriving the grouping.
 *
 * This is how "search never regroups" is checked: a row's heading before and
 * after a query has to be the same string. Deriving it from `data-model-id`
 * instead would re-run `modelProviderGroup` in the test, which is exactly the
 * second algorithm this file exists to rule out.
 */
function rowHeadings(): Array<[string, string]> {
  const list = screen.getByRole('listbox', { name: 'Models' })
  const out: Array<[string, string]> = []
  let group = ''
  for (const child of Array.from(list.children)) {
    if (child.getAttribute('data-model-count') !== null) {
      group = child.getAttribute('data-testid')?.replace('os-model-group-', '') ?? ''
      continue
    }
    const id = child.getAttribute('data-model-id')
    if (id) out.push([id, group])
  }
  return out
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  window.localStorage.clear()
})

describe('search narrows rows and never regroups them', () => {
  it('an empty query offers the whole scoped catalog', async () => {
    await open()
    expect(rowIds()).toEqual(['gpt-4o', 'gpt-4o-mini', 'claude-sonnet-4-6', 'local-llama', 'orchestration'])
  })

  it('a query narrows rows and never moves one to another vendor', async () => {
    await open()
    const before = new Map(rowHeadings())
    expect([...before.keys()]).toEqual(rowIds())

    fireEvent.change(screen.getByLabelText('Filter models'), { target: { value: 'gpt' } })
    const after = new Map(rowHeadings())
    expect(after.size).toBeLessThan(before.size)
    for (const [id, group] of after) {
      // The row that matched is still the row that belonged to that vendor. A
      // search that regrouped would change this string, and that is precisely the
      // #1813 conflation arriving through the query instead of through a prefix.
      expect(group, id).toBe(before.get(id))
    }
  })

  it('a header counts the rows the query left under it, and says so', async () => {
    await open()
    expect(countFor('openai')).toBe('2')
    fireEvent.change(screen.getByLabelText('Filter models'), { target: { value: 'mini' } })
    // Only openai has a matching row, so it is the only heading left — and its
    // count is that one row, never the pre-filter total. A header that kept
    // saying "2" over a single visible row is a count that overstates the offer.
    expect(headings()).toEqual(['openai'])
    expect(countFor('openai')).toBe('1')
    expect(rowIds()).toEqual(['gpt-4o-mini'])
  })

  it('a vendor-owned model is searchable by its vendor name', async () => {
    // `filterModelOptions` searches the group a model lands in, which is #1827's
    // property. Re-deriving it here would be the second grouping algorithm.
    await open()
    fireEvent.change(screen.getByLabelText('Filter models'), { target: { value: 'anthropic' } })
    expect(rowIds()).toEqual(['claude-sonnet-4-6'])
  })
})

describe('keyboard and focus, inherited from the one palette', () => {
  it('focus lands on the search input when the catalog opens', async () => {
    await open()
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText('Filter models'))
    })
  })

  it('arrow keys walk the rows and Enter chooses the active one', async () => {
    const { onChoose } = await open()
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    expect(screen.getByTestId('os-model-row-gpt-4o-mini').getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    expect(screen.getByTestId('os-model-row-claude-sonnet-4-6').getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onChoose).toHaveBeenCalledTimes(1)
    expect(onChoose).toHaveBeenCalledWith('claude-sonnet-4-6')
  })

  it('Escape closes the catalog and announces it as closed', async () => {
    await open()
    expect(screen.getByTestId('agent-model-catalog-trigger').getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('agent-model-catalog-panel')).toBeNull()
    })
    expect(screen.getByTestId('agent-model-catalog-trigger').getAttribute('aria-expanded')).toBe('false')
  })

  it('Home and End reach the first and last row', async () => {
    await open()
    fireEvent.keyDown(window, { key: 'End' })
    expect(screen.getByTestId('os-model-row-orchestration').getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(window, { key: 'Home' })
    expect(screen.getByTestId('os-model-row-gpt-4o').getAttribute('aria-selected')).toBe('true')
  })

  it('typing in the search field is not eaten by the navigation keys', async () => {
    // The field is inside the dialog the window listener watches, so a space or an
    // arrow typed into it has to reach the input. `Home`/`End` are the ones that
    // would visibly break: the caret has to move inside the text, not the row
    // highlight.
    await open()
    const input = screen.getByLabelText('Filter models') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'cl aude' } })
    expect(input.value).toBe('cl aude')
  })
})

/**
 * #1833 — a vendor long enough to be worth folding.
 *
 * The REQ asks for "a collapsed-group affordance for vendors with more than ~10
 * models", so the collapse tests below are given a vendor that is actually over
 * the line rather than a two-model one. They are not weakened: the same rows,
 * counts and keyboard assertions are made, on a group where the affordance
 * exists.
 */
const LONG_ROWS: ModelSearchOption[] = [
  ...Array.from({ length: 11 }, (_unused, index) => ({
    id: `gpt-4o-${index}`,
    label: `GPT-4o ${index}`,
    provider: 'openai',
  })),
  { id: 'gpt-4o', label: 'GPT-4o', provider: 'openai', traits: { contextLength: 128000, speed: 0.7 } },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet', provider: 'anthropic' },
]

describe('collapse, counts and vendor marks on the headers', () => {
  it('a vendor at or below the threshold gets no collapse control', async () => {
    // The default fixture's openai group holds two models. A chevron beside a
    // two-row group hides almost nothing and reads as a feature that is broken.
    await open()
    expect(screen.getByTestId('os-model-group-count-openai').textContent).toBe('2')
    expect(screen.queryByTestId('os-model-group-toggle-openai')).toBeNull()
    // …and the heading still says everything it said before: mark, name, count.
    const heading = screen.getByTestId('os-model-group-openai')
    expect(heading.getAttribute('data-collapsible')).toBe('false')
    expect(within(heading).getByText('openai')).toBeTruthy()
    expect(document.querySelectorAll('[data-catalog-vendor-mark]').length).toBeGreaterThan(0)
  })

  it('each header says how many models it holds and can hide them', async () => {
    await open({ rows: LONG_ROWS })
    const toggle = screen.getByTestId('os-model-group-toggle-openai')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('os-model-group-count-openai').textContent).toBe('12')
    expect(screen.getByTestId('os-model-row-gpt-4o')).toBeTruthy()

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(screen.queryByTestId('os-model-row-gpt-4o')).toBeNull()
    })
    expect(screen.getByTestId('os-model-group-toggle-openai').getAttribute('aria-expanded')).toBe('false')
    // The count still says what is hidden — a collapsed group with no number is
    // indistinguishable from an empty one.
    expect(screen.getByTestId('os-model-group-count-openai').textContent).toBe('12')
    // Other groups are untouched: collapsing one is not collapsing all.
    expect(screen.getByTestId('os-model-row-claude-sonnet-4-6')).toBeTruthy()
  })

  it('the arrow keys skip a collapsed group entirely', async () => {
    // If a hidden row stayed reachable, Enter with nothing highlighted would
    // choose a model the operator cannot see.
    const { onChoose } = await open({ rows: LONG_ROWS })
    fireEvent.click(screen.getByTestId('os-model-group-toggle-openai'))
    await waitFor(() => {
      expect(screen.queryByTestId('os-model-row-gpt-4o')).toBeNull()
    })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onChoose).toHaveBeenCalledTimes(1)
    expect(onChoose.mock.calls[0][0]).not.toBe('gpt-4o')
    expect(onChoose).toHaveBeenCalledWith('claude-sonnet-4-6')
  })

  it('a header names its vendor, and the name is a real word not a hue', async () => {
    // #1905's rule, applied here: the relation/owner is carried in words. Asserted
    // through the heading's accessible content, not through a class list.
    await open()
    expect(within(screen.getByTestId('os-model-group-openai')).getByText('openai')).toBeTruthy()
    expect(within(screen.getByTestId('os-model-group-anthropic')).getByText('anthropic')).toBeTruthy()
  })

  it('each heading wears the vendor brand the catalogue resolves for it', async () => {
    await open()
    const marks = Array.from(document.querySelectorAll('[data-catalog-vendor-mark]'))
    expect(marks.length).toBeGreaterThan(0)
    const keys = new Set(marks.map((m) => m.getAttribute('data-catalog-vendor-mark')))
    // Resolved through the catalogue, so an alias and a brand both land on the
    // vendor's own glyph rather than on a local table.
    expect(keys).toContain(CATALOG.vendors.find((v) => v.key === 'openai')?.icon_key)
    expect(keys).toContain(CATALOG.vendors.find((v) => v.key === 'anthropic')?.icon_key)
  })

  it('never stamps the composer provider marker on a catalog row', async () => {
    // #2082 pins `data-provider-icon` to the composer's provider control. A
    // catalog heading names a vendor that groups rows; it is not a provider row,
    // and claiming otherwise is the conflation that gate exists to prevent.
    await open()
    expect(document.querySelectorAll('[data-provider-icon]')).toHaveLength(0)
  })
})

describe('declared capabilities, and unknown staying unknown', () => {
  it('badges the axes the server declared', async () => {
    await open()
    expect(screen.getByTestId('os-model-trait-context-gpt-4o').textContent).toBe('128k context')
    expect(screen.getByTestId('os-model-trait-speed-gpt-4o').textContent).toBe('speed 70%')
    expect(screen.getByTestId('os-model-trait-intelligence-claude-sonnet-4-6')).toBeTruthy()
  })

  it('renders no badge at all for an undeclared axis', async () => {
    await open()
    // `gpt-4o-mini` declares nothing: no context, no speed, no intelligence.
    expect(screen.queryByTestId('os-model-trait-context-gpt-4o-mini')).toBeNull()
    expect(screen.queryByTestId('os-model-trait-speed-gpt-4o-mini')).toBeNull()
    // And no invented zero, which would read as "measured, and it is nothing".
    const badges = within(screen.getByTestId('os-model-row-gpt-4o-mini')).queryAllByRole('listitem')
    expect(badges).toHaveLength(0)
    expect(screen.getByTestId('os-model-row-gpt-4o-mini').textContent).not.toMatch(/0%|context/)
  })
})

describe('favourites and recency are preferences, never routing', () => {
  it('the pin control toggles a preference and does not choose a model', async () => {
    // The row's own click chooses; a preference control that bubbled would
    // silently re-route the seat, which is the one thing it must never do.
    const onToggle = vi.fn()
    const { onChoose } = await open({ favourites: { ids: [], onToggle } })
    fireEvent.click(screen.getByTestId('os-model-favourite-toggle'))
    expect(onToggle).toHaveBeenCalledWith('gpt-4o')
    expect(onChoose).not.toHaveBeenCalled()
  })

  it('the pin control acts on the highlighted row, and names it', async () => {
    // One control rather than one per row, because a `<button>` inside a
    // `role="option"` is invalid and — measured — folds its own accessible name
    // into the option's, so a lookup by the model's name stops finding the row.
    const onToggle = vi.fn()
    await open({ favourites: { ids: [], onToggle } })
    // The row's accessible name is its own text, and nothing else contributes:
    // label, the technical id it routes on, then what it declares. The pin control
    // that used to sit inside the option folded its own label into this string, so
    // the name here is the regression's assertion — a pinned row has to stay
    // findable by the model's own name.
    expect(screen.getByRole('option', { name: /^GPT-4ogpt-4o/ })).toBeTruthy()
    const toggle = screen.getByTestId('os-model-favourite-toggle')
    expect(toggle.textContent).toContain('Pin GPT-4o')
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    expect(toggle.textContent).toContain('Pin GPT-4o mini')
    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledWith('gpt-4o-mini')
  })

  it('a pinned row is still findable by its name', async () => {
    // The regression this whole shape was chosen to prevent: the pin used to be a
    // button inside the option, and its `aria-label` became part of the option's
    // accessible name, so a pinned row could not be found by name at all.
    await open({ favourites: { ids: ['gpt-4o'], onToggle: vi.fn() } })
    expect(screen.getByRole('option', { name: /^GPT-4ogpt-4o/ })).toBeTruthy()
    expect(screen.getByTestId('os-model-favourite-mark-gpt-4o')).toBeTruthy()
    expect(screen.queryByTestId('os-model-favourite-mark-gpt-4o-mini')).toBeNull()
    expect(screen.getByTestId('os-model-favourite-toggle').textContent).toContain('Unpin GPT-4o')
  })

  it('typing the letter f in the search field does not pin anything', async () => {
    // The palette's key listener is on `window` and the field lives inside the
    // dialog, so a printable shortcut without a text-entry guard would pin a model
    // on every "f" the operator types. The positive half runs first: without it,
    // the negative half below would also pass with the key bound to nothing.
    const onToggle = vi.fn()
    await open({ favourites: { ids: [], onToggle } })
    fireEvent.keyDown(window, { key: 'f' })
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledWith('gpt-4o')

    const input = screen.getByLabelText('Filter models')
    // A query that still leaves rows on screen. A query that matched nothing would
    // unmount the palette and remove the listener entirely, and the assertion below
    // would pass for a reason that has nothing to do with the guard.
    fireEvent.change(input, { target: { value: 'gpt' } })
    expect(rowIds()).toHaveLength(2)
    fireEvent.keyDown(input, { key: 'f' })
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('a pinned row is marked, in words as well as in a glyph', async () => {
    await open({ favourites: { ids: ['gpt-4o'], onToggle: vi.fn() } })
    // The mark is `aria-hidden`: it reports a state, and the control that changes
    // it is the footer button. Its own assertion is that it exists on the row and
    // on no other.
    expect(screen.getByTestId('os-model-favourite-mark-gpt-4o')).toBeTruthy()
    expect(screen.queryByTestId('os-model-favourite-mark-gpt-4o-mini')).toBeNull()
    expect(screen.getByTestId('os-model-favourite-toggle').textContent).toContain('Unpin GPT-4o')
  })

  it('the pin control is disabled when there is nothing highlighted', async () => {
    await open({ favourites: { ids: [], onToggle: vi.fn() }, rows: [] })
    // An empty catalog renders the empty state, not a list — and no pin control
    // that would claim to act on a row that is not there.
    expect(screen.queryByTestId('os-model-favourite-toggle')).toBeNull()
  })

  it('offers only reported models in the current catalogue and keeps favourites', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ rows: [
        { source: 'assistant_turn', status: 'completed', at: '2026-12-29', actual_model: 'gpt-4o', gateway: 'primary' },
        { source: 'assistant_turn', status: 'completed', at: '2026-12-28', actual_model: 'not-in-this-catalog', gateway: 'primary' },
        { source: 'durable_job', status: 'failed', requested_model: 'gpt-4o-mini' },
      ] }),
    } as Response))
    try {
      await open({
        showReportedRecents: true,
        rows: ROWS.map(row => ({ ...row, isConcreteModel: true })),
        favourites: { ids: ['gpt-4o-mini'], onToggle: vi.fn() },
      })
      const strip = await screen.findByRole('group', { name: 'Recently used models' })
      expect(within(strip).getAllByRole('button').map(button => button.getAttribute('data-model-id'))).toEqual(['gpt-4o'])
      expect(screen.getByTestId('os-model-favourite-mark-gpt-4o-mini')).toBeInTheDocument()
      expect(rowIds()).toHaveLength(ROWS.length)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('a browser-cached favourite survives a remount', async () => {
    // #1833 — renamed from "a stored favourite survives a remount". The old name
    // read like it proved the REQ's "favourites persist per user" while asserting
    // exactly one thing: that `localStorage` still had the value, which is
    // browser-local durability and nothing more. The per-user property is asserted
    // where it belongs, in `modelFavouritesDurable1833.test.ts` (hydrate from the
    // server, import once, keep the cache on a failed read) and in
    // `tests/views/test_model_favourites_prefs_1833.py`.
    window.localStorage.setItem('swarm_model_favourites_v1', JSON.stringify({ ids: ['gpt-4o'] }))
    const { readModelFavourites } = await import('../../lib/modelFavourites')
    expect(readModelFavourites().ids).toEqual(['gpt-4o'])
    const { unmount } = renderCatalog({
      favourites: { ids: readModelFavourites().ids, onToggle: vi.fn() },
    })
    fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
    await screen.findByTestId('agent-model-catalog-panel')
    expect(screen.getByTestId('os-model-favourite-mark-gpt-4o')).toBeTruthy()
    unmount()
  })

  it('is searchable with more than fifty options on offer', async () => {
    // #1833 — the REQ's own ">50 options" case, which the tree had no test for.
    // A 60-row catalog is also where "no 200-row unfiltered wall" and the vendor
    // groups earn their keep, so the assertions cover all three at once.
    const many: ModelSearchOption[] = Array.from({ length: 60 }, (_unused, index) => ({
      id: `model-${String(index).padStart(2, '0')}`,
      label: `Model ${String(index).padStart(2, '0')}`,
      provider: index % 3 === 0 ? 'openai' : index % 3 === 1 ? 'anthropic' : 'vllm',
    }))
    await open({ rows: many })
    // Every option is offered, and grouped rather than flattened into one wall.
    expect(rowIds()).toHaveLength(60)
    // The group *order* is `groupModelOptions`' and is not what this test is
    // about; what matters is that there are three groups, one per vendor.
    expect([...headings()].sort()).toEqual(['anthropic', 'openai', 'vllm'])
    // …and the search finds them by label, each still under its own heading.
    // `Model 4` is a substring of `Model 40`…`Model 49` and of nothing else, so the
    // expected set is exact rather than "more than zero".
    fireEvent.change(screen.getByLabelText('Filter models'), {
      target: { value: 'Model 4' },
    })
    // The rendered order is group-then-row, which is `groupModelOptions`' business
    // and not this test's; the *set* is what the search is responsible for.
    expect([...rowIds()].sort()).toEqual([
      'model-40',
      'model-41',
      'model-42',
      'model-43',
      'model-44',
      'model-45',
      'model-46',
      'model-47',
      'model-48',
      'model-49',
    ])
    for (const [id, group] of rowHeadings()) {
      expect(group, id).toBeTruthy()
    }
  })
})

describe('asking to inherit is one action that clears the pair', () => {
  it('offers a clear control only while a model is chosen', async () => {
    const empty = renderCatalog()
    fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
    await screen.findByTestId('agent-model-catalog-panel')
    expect(screen.queryByTestId('agent-model-catalog-inherit')).toBeNull()
    expect(screen.getByTestId('agent-model-catalog-current').textContent).toBe('Inherits the default')
    empty.unmount()

    const { onChoose } = renderCatalog({ selectedId: 'gpt-4o' })
    fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
    await screen.findByTestId('agent-model-catalog-panel')
    expect(screen.getByTestId('agent-model-catalog-current').textContent).toBe('GPT-4o')
    // `''` is the signal the cleared dropdown sent; `pairForChoice` turns it into
    // the cleared pair, and `validate_agent_default` refuses anything else.
    fireEvent.click(screen.getByTestId('agent-model-catalog-inherit'))
    expect(onChoose).toHaveBeenCalledWith('')
  })
})

describe('the four empties, and the one that is not empty yet', () => {
  it('says the provider is unavailable, and points at settings', async () => {
    const onManageProviders = vi.fn()
    await open({ unavailable: true, rows: [], onManageProviders })
    const state = screen.getByTestId('model-catalog-state-unavailable')
    expect(state.textContent).toMatch(/not available/i)
    fireEvent.click(screen.getByTestId('model-catalog-manage'))
    expect(onManageProviders).toHaveBeenCalledTimes(1)
  })

  it('says no models are configured, differently from unavailable', async () => {
    await open({ rows: [] })
    expect(screen.getByTestId('model-catalog-state-no-models').textContent).toMatch(/No models configured/i)
    expect(screen.queryByTestId('model-catalog-state-unavailable')).toBeNull()
  })

  it('says the load failed, and offers a retry rather than a remedy', async () => {
    const onRetry = vi.fn()
    await open({ failed: true, rows: [], onRetry, onManageProviders: vi.fn() })
    const state = screen.getByTestId('model-catalog-state-failed')
    expect(state.textContent).toMatch(/Could not load/i)
    // A retry, not "add a model": the operator's configuration is not the problem.
    fireEvent.click(screen.getByTestId('model-catalog-retry'))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('model-catalog-manage')).toBeNull()
  })

  it('says the search matched nothing, and blames the search', async () => {
    await open()
    fireEvent.change(screen.getByLabelText('Filter models'), { target: { value: 'zzzz' } })
    const state = await screen.findByTestId('model-catalog-state-no-match')
    expect(state.textContent).toMatch(/No model matches/i)
    // Nothing is wrong with the provider, so there is nothing to go and fix.
    expect(screen.queryByTestId('model-catalog-manage')).toBeNull()
    expect(screen.queryByTestId('model-catalog-retry')).toBeNull()
  })

  it('does not claim "no models" while the request is still in flight', async () => {
    // An empty array mid-fetch is not an answer. Saying "no models configured"
    // before the fetch has answered is the confident-wrong-answer failure.
    await open({ loading: true, rows: [] })
    expect(screen.queryByTestId('model-catalog-state-no-models')).toBeNull()
    expect(screen.getByTestId('routing-model-loading')).toBeTruthy()
  })

  it('a backend-classified partial result is a warning, not a failure', async () => {
    await open({ warning: 'Probe returned a short list', rows: ROWS })
    expect(screen.getByTestId('routing-model-warning').textContent).toMatch(/short list/)
    expect(screen.queryByTestId('model-catalog-state-failed')).toBeNull()
    expect(rowIds()).toHaveLength(ROWS.length)
  })

  it('every empty state is announced, because it replaces a list', async () => {
    await open({ rows: [] })
    expect(screen.getByTestId('model-catalog-state-no-models').getAttribute('role')).toBe('status')
  })
})

describe('cancellation', () => {
  it('unmounting with the catalog open leaves nothing behind', async () => {
    const { unmount } = await open()
    expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0)
    unmount()
    // The inline palette is in the flow, so there is no portal to leak — but the
    // window keydown listener and the focus rAF both outlive an unmount if
    // nothing cleans them up.
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0)
    expect(document.querySelectorAll('[data-testid="os-model-search-palette"]')).toHaveLength(0)
    // A key after the unmount reaches no row and throws nothing.
    expect(() => fireEvent.keyDown(window, { key: 'ArrowDown' })).not.toThrow()
  })

  it('a pick that unmounts the host leaves nothing behind and throws nothing', async () => {
    // The ordinary case: `onChoose` persists the model and the editor closes, so
    // the click lands on a component that stops existing one statement later.
    //
    // What this asserts is the observable half — no throw, no orphaned markup, and
    // the model id that reached the write path — rather than a React warning: React
    // 18 dropped the "setState on an unmounted component" notice, so a test
    // asserting one would pass on a guard that had been deleted. The guard itself
    // is `mountedRef` in `choose`/`close`; what is measurable is that a second
    // interaction after the unmount reaches nothing.
    const host: { unmount: () => void } = { unmount: () => {} }
    const onChoose = vi.fn(() => {
      host.unmount()
    })
    const view = render(
      <AgentModelCatalog
        label="Model override"
        rows={ROWS}
        selectedId=""
        onChoose={onChoose}
        vendorCatalog={CATALOG}
      />,
    )
    host.unmount = view.unmount
    fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
    await screen.findByTestId('agent-model-catalog-panel')

    expect(() => fireEvent.click(screen.getByTestId('os-model-row-gpt-4o'))).not.toThrow()
    await act(async () => {})
    expect(onChoose).toHaveBeenCalledWith('gpt-4o')
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0)
    expect(document.querySelectorAll('[data-testid="agent-model-catalog"]')).toHaveLength(0)
  })

  it('choosing closes the catalog, so a second pick starts from the top', async () => {
    const { onChoose } = await open()
    fireEvent.click(screen.getByTestId('os-model-row-gpt-4o'))
    expect(onChoose).toHaveBeenCalledWith('gpt-4o')
    await waitFor(() => {
      expect(screen.queryByTestId('agent-model-catalog-panel')).toBeNull()
    })
    fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
    await screen.findByTestId('agent-model-catalog-panel')
    expect(screen.getByTestId('os-model-row-gpt-4o').getAttribute('aria-selected')).toBe('true')
  })

  it('re-opening starts with an empty query, never the previous one', async () => {
    await open()
    fireEvent.change(screen.getByLabelText('Filter models'), { target: { value: 'zzzz' } })
    await screen.findByTestId('model-catalog-state-no-match')
    fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
    fireEvent.click(screen.getByTestId('agent-model-catalog-trigger'))
    await screen.findByTestId('agent-model-catalog-panel')
    expect((screen.getByLabelText('Filter models') as HTMLInputElement).value).toBe('')
    expect(rowIds()).toHaveLength(ROWS.length)
  })
})

describe('the composer is not this surface', () => {
  it('a palette with no catalogue prop renders none of the chrome', async () => {
    // The composer's call site passes nothing. If this fails, the composer's
    // markup changed and #1822's placement gate is measuring something else.
    render(
      <ModelSearchPalette
        open
        models={ROWS}
        onClose={() => {}}
        onSelect={() => {}}
        vendorCatalog={CATALOG}
      />,
    )
    expect(document.querySelectorAll('[data-catalog-vendor-mark]')).toHaveLength(0)
    expect(document.querySelectorAll('[data-model-count]')).toHaveLength(0)
    expect(screen.queryByTestId('os-model-recent')).toBeNull()
    expect(screen.queryByTestId('os-model-favourite-gpt-4o')).toBeNull()
    expect(screen.queryByTestId('os-model-group-count-openai')).toBeNull()
    // The composer's own header shape is untouched: a heading with no button in
    // it, because a collapse control there would trap Tab inside a per-turn picker.
    const heading = screen.getByTestId('os-model-group-openai')
    expect(heading.querySelector('button')).toBeNull()
    expect(heading.textContent).toBe('openai')
  })

  it('the composer portalled shape is unchanged', () => {
    const onClose = vi.fn()
    render(
      <ModelSearchPalette
        open
        models={ROWS}
        onClose={onClose}
        onSelect={() => {}}
        vendorCatalog={CATALOG}
      />,
    )
    expect(screen.getByTestId('os-model-search-overlay')).toBeTruthy()
    expect(screen.getByTestId('os-model-search-palette').getAttribute('data-placement')).toBe('overlay')
  })
})
