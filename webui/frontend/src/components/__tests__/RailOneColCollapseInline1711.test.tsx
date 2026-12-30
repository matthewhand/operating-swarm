/**
 * #1711 — the collapse control stays welded to Search in the band where the row
 * actually wraps, and is out of the way at every other width.
 *
 * What the dogfood report (#1711) caught, and what this file locks down
 * ---------------------------------------------------------------------
 * Collapsing the rail to one pinned-grid column (118px) turns Search and `+`
 * into 2.25rem circles. The collapse control is a third 2.25rem circle, and it
 * was the one control the row had no room for: 36 + 36 + 36 + two 6px gaps +
 * the row's 24px padding is 144px. Below the detent the row wraps, and — through
 * #1683's two-row grid and, before that, a one-control-per-row stack — the
 * collapse control landed in a vertical slot of its own, under `+`. The issue's
 * acceptance: where the trio cannot fit, the collapse control must stay in the
 * same strip as Search rather than orphaning into a third circle.
 *
 * Two facts make that true, and both are asserted here:
 *  1. the three-control row is ONE wrapping row, not a column stack and not a
 *     two-row grid, with its gap and side padding squeezed to 0.125rem;
 *  2. the collapse control is ordered ahead of `+` inside the band where that
 *     wrap happens, so it keeps Search's band.
 *
 * The band, and the units it has to be written in
 * ----------------------------------------------
 * This used to be read as a ceiling, `@container (max-width: 118px)`, by copying
 * that text and slicing to the brace. A later change narrowed it to
 * `(min-width: 89px) and (max-width: 117px)`: a container query measures the
 * pane's CONTENT box, so the 118px detent leaves 117px, and at 118px the row
 * does not wrap at all — 116px of controls against that 117px box. A ceiling
 * therefore matched *at* the detent and reordered the pane's three primary
 * controls away from source order for no benefit, while every wider detent
 * (210 / 302 / 394 / 420) kept source order.
 *
 * That narrowing had the right idea in the wrong UNITS, and it stayed red on
 * `main` for a day because of it. The two bounds are declared against the rail's
 * own width while a container query is evaluated against the pane's CONTENT box,
 * and `.os-agent-sidebar` carries `border-right: 1px` — so the condition was a
 * pixel out at both ends at once:
 *
 *   - the FLOOR excluded 71..88 of rail, which is where the reorder is most
 *     load-bearing: under 79px not even two 2.25rem controls fit on one line, so
 *     `+` alone on a band is forced and the only free choice left is whether the
 *     collapse control is welded to Search or parked underneath it;
 *   - the CEILING still admitted the 118px detent — the exact half this file was
 *     written for — and the assertion below said so in its own numbers.
 *
 * Hence the two bounds asserted here, both stated as RELATIONS against
 * `railResize` and the pane's border rather than as values:
 *
 *   - the ceiling is strictly below the 1-col detent's content box, so the detent
 *     itself keeps source order;
 *   - it is not below that by more than a pixel, so the band is not needlessly
 *     narrow and the last wrapping width is not left out;
 *   - there is NO floor, because the row scopes itself: `:has(> :nth-child(3))`
 *     matches only when the row actually carries three children, and at the
 *     ultra-compact tiers the control is hoisted out of the row entirely, so the
 *     row carries two and a floorless band cannot match however narrow the rail
 *     gets. A floor would be a second copy of that fact, and the copy that was a
 *     pixel out is what cost the day.
 *
 * Stating bounds instead of the condition is the point. A copied condition rots
 * silently: when the band moved, the OLD text still existed on the neighbouring
 * `@container (max-width: 118px)` band that carries the row's own shape rules, so
 * `indexOf` returned a real offset and this file asserted against a neighbour's
 * declarations without saying anything was wrong. Bounds derived from
 * `railResize` cannot do that — a re-tuned band fails with the number to look at.
 *
 * jsdom has no layout engine, so these are the source-level contract
 * assertions (repo pattern). The rendered geometry — that the trio really does
 * land on one 56px band at 118px, and that nothing overflows the rail at any
 * width — is measured in a real renderer (Chrome, built CSS) by
 * `scripts/measure-rail-chrome.mjs`, which is the acceptance gate.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import {
  ONE_COL_RAIL_WIDTH,
  TWO_COL_RAIL_WIDTH,
  ULTRACOMPACT_RAIL_WIDTH,
} from '../../lib/railResize'
import {
  atRuleBlocks,
  declarations,
  innermostBlock,
  readCssSource,
  ruleBlocks,
  widthRange,
} from '../../lib/__tests__/helpers/cssRules'

const INDEX_CSS = readCssSource()

/** The hook: the reorder rule, named by its full selector. */
const CONCEAL_SELECTOR =
  '.os-agent-sidebar .os-rail-search-row:has(> :nth-child(3)) > .os-rail-conceal'

/**
 * The three-control row itself — the rule that holds the budget the band above
 * switches at. Read for its `gap`, its side padding and its control size rather
 * than having any of them written down, so the arithmetic below measures the row
 * that exists instead of a copy of one that used to.
 */
const TRIO_ROW = '.os-agent-sidebar .os-rail-search-row:has(> :nth-child(3))'

/** A rem length in px at the 16px root this stylesheet assumes. */
const rem = (value: string): number => {
  const m = /^([\d.]+)rem$/.exec(value.trim())
  expect(m, `${value} is not a rem length, so its size with text is unknown`).not.toBeNull()
  return Number(m![1]) * 16
}

/** The one rule that reorders the collapse control. Fails loudly if absent. */
function concealHook() {
  // Located by what it DECLARES, not by its selector alone. #2005 added a second
  // rule for the same element in the same band — the one that sizes the trio's
  // three controls — so a selector-only lookup now finds two rules and would have
  // graded whichever came first. "The rule that reorders" is a claim about the
  // declaration, so that is what is looked up; a reordering rule that stops
  // declaring `order` stops being found here and the count assertion fires.
  const hooks = ruleBlocks(INDEX_CSS, '.os-rail-conceal').filter(
    (r) => declarations(r.body).order !== undefined,
  )
  expect(hooks).toHaveLength(1)
  expect(hooks[0].prelude).toBe(CONCEAL_SELECTOR)
  return hooks[0]
}

/**
 * The pane's inline-axis border, read from the sheet rather than assumed.
 *
 * Read off the rule that also declares `container-type`, because that is the rule
 * a container query resolves against. If the border is ever removed or thickened,
 * the band is wrong by that much and the assertions below fail with the numbers —
 * which is the whole reason they are relations and not copied values.
 */
function paneBorderWidth(): number {
  const rules = ruleBlocks(INDEX_CSS, '.os-agent-sidebar').filter(
    (r) => declarations(r.body)['container-type'] === 'inline-size',
  )
  expect(rules.length).toBeGreaterThan(0)
  const widths = new Set<string>()
  for (const rule of rules) {
    const decls = declarations(rule.body)
    const raw =
      decls['border-right-width'] ??
      (decls['border-right'] ?? '').split(' ').find((p) => /^[\d.]+(px|rem)$/.test(p))
    if (raw) widths.add(raw)
  }
  expect([...widths]).toHaveLength(1)
  const raw = [...widths][0]
  const match = /^([\d.]+)(px|rem)$/.exec(raw)
  expect(match, `border-right-width: ${raw} is not an absolute length`).not.toBeNull()
  return Number(match![1]) * (match![2] === 'rem' ? 16 : 1)
}

/** The width bounds of the container band that encloses the hook. */
function hookBand() {
  const band = innermostBlock(atRuleBlocks(INDEX_CSS, '@container'), concealHook().start)
  expect(band).toBeDefined()
  return widthRange(band!.prelude)
}

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/v1/preferences')) {
      return {
        ok: true,
        json: async () => ({ object: 'user_preferences', favourites: [], hidden_agents: [] }),
      } as Response
    }
    return { ok: true, json: async () => ({ object: 'list', data: [], results: [] }) } as Response
  })
}

function renderRail() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar open />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('#1711 the collapse control leads the wrap band', () => {
  it('breaks the wrap AFTER collapse, so it welds to Search at every width', () => {
    // The wrap is a single, unconditional `order` rather than a width test. A
    // conditional order would need a bound within ~1px of the true fit threshold
    // (116px of content against the 117px the detent leaves), and any drift in
    // the pane border, gap or padding would silently flip the detent into the
    // wrap regime. One order, one regime, no cliff.
    const hook = concealHook()
    expect(declarations(hook.body).order).toBe('-1')
    // Unconditional: no nested at-rule inside the rule that could re-narrow it.
    expect(hook.body).not.toContain('@')

    // …and it is scoped to the three-control row, never to the whole rail: at
    // ultra-compact the row carries two controls and keeps its column stack.
    for (const rule of ruleBlocks(INDEX_CSS, '.os-rail-conceal')) {
      expect(rule.prelude).not.toContain('--avatar-only')
      expect(rule.prelude).not.toContain('--ultra-compact')
    }
  })

  it('bounds the band at the width the trio stops fitting, and keeps the detent out', () => {
    // The detents this file's arithmetic is written against. Pinned so a change
    // to the column ladder cannot quietly invalidate every number below it.
    expect(ONE_COL_RAIL_WIDTH).toBe(112)
    expect(ONE_COL_RAIL_WIDTH).toBeLessThan(TWO_COL_RAIL_WIDTH)

    const band = hookBand()
    // The pane's own border, read out of the sheet: a container query's width
    // feature is the query container's content box, and this file's whole subject
    // is the difference between that and the rail width. Hardcoding the 1px here
    // would let the assertion below go stale in exactly the way it did.
    const paneBorderPx = paneBorderWidth()
    const oneColContentBox = ONE_COL_RAIL_WIDTH - paneBorderPx

    // The ceiling is where the row STOPS fitting on one line, and that is a fact
    // about the row, not about the detent.
    //
    // It used to be pinned within a pixel of the detent
    // (`toBeGreaterThanOrEqual(ONE_COL_RAIL_WIDTH - 1 - border)`), which was
    // equivalent only while the trio was 2.25rem and the last wrapping width
    // happened to be 116px of rail — one under the 118px detent. #2005 sizes the
    // one-column trio at 2rem, so the budget is 100px and the last wrapping width
    // is 104px of rail: seven under the 112px detent. The detent and the wrap
    // boundary are now DIFFERENT widths, and the band belongs to the wrap.
    //
    // So the boundary is derived from the row's own budget, read out of the sheet
    // rather than typed. That is TIGHTER than what it replaces: the old assertion
    // admitted a two-pixel window around the boundary, this admits none, and it
    // moves with the control size, gap and padding instead of needing a hand edit
    // when any of them changes.
    const row = declarations(ruleBlocks(INDEX_CSS, TRIO_ROW)[0].body)
    const control = rem(row['--os-rail-onetrio-control'])
    const gap = rem(row['gap'])
    const pad = rem(row['padding-left'])
    // The row wraps when its content box is one pixel short of the budget, and its
    // content box is the container's minus the side padding, so the last rail width
    // that wraps is `budget + 2*padding` and the last container inline size is one
    // less than that.
    const budget = 3 * control + 2 * gap
    const lastWrappingContainerSize = budget + 2 * pad - 1
    expect(band.max).toBe(lastWrappingContainerSize)
    expect(band.max).toBeLessThan(oneColContentBox)
    expect(band.max).toBeLessThan(TWO_COL_RAIL_WIDTH)

    // NO FLOOR, and this is the assertion that replaces one which read
    // `expect(band.min).toBeGreaterThan(ULTRACOMPACT_RAIL_WIDTH)`. That one
    // required a floor, and a floor is a second copy of a fact the selector
    // already states: at the ultra-compact tier the collapse control is hoisted
    // out of the row into `.os-rail-top-toggle`, the row carries two children, and
    // `:has(> :nth-child(3))` cannot match — so the band needs no lower bound and
    // a lower bound expressed in container units is a threshold that can be a
    // pixel out of the rail widths it is trying to name.
    expect(band.min).toBeUndefined()

    // Which only holds because the rule is scoped to a row with a third child.
    expect(concealHook().prelude).toContain(':has(> :nth-child(3))')
    // The floor's intent, kept as what is actually true: the rule never mentions a
    // tier modifier, so it cannot reach into the tiers where the control is absent.
    for (const rule of ruleBlocks(INDEX_CSS, '.os-rail-conceal')) {
      expect(rule.prelude).not.toContain('--avatar-only')
      expect(rule.prelude).not.toContain('--ultra-compact')
    }
    // The tier line itself, so a change to it is visible here rather than silently
    // moving the dead zone the geometry harness sweeps.
    expect(ULTRACOMPACT_RAIL_WIDTH).toBeLessThan(ONE_COL_RAIL_WIDTH)

    // The hook must live in exactly ONE rule, and that rule must be inside the
    // band — `concealHook` already asserts the count and the exact selector, so
    // what is left is that the band is a real container query rather than a
    // top-level rule that happens to match the same text.
    const bandBlock = innermostBlock(
      atRuleBlocks(INDEX_CSS, '@container'),
      concealHook().start,
    )!
    expect(bandBlock.prelude).toMatch(/^@container \(/)
    expect(bandBlock.body).toContain('.os-rail-conceal')
  })

  it('measures the trio as fitting the one-column detent, with slack to spare', () => {
    // The whole change rests on this arithmetic, so it is asserted rather than
    // left in a comment. Every term is read out of the sheet, because that is what
    // the real row is made of: the control size is the one-column band's
    // `--os-rail-onetrio-control`, and the gutter is the row's own `gap` and side
    // padding. Hardcoding 36 and 2 would make this a copy of the geometry rather
    // than a check on it, and it was: it restated 116px while the row's real
    // budget after #2005 is 100px.
    const row = declarations(ruleBlocks(INDEX_CSS, TRIO_ROW)[0].body)
    const control = rem(row['--os-rail-onetrio-control'])
    const gap = rem(row['gap'])
    const pad = rem(row['padding-left'])
    const contentBox = ONE_COL_RAIL_WIDTH - paneBorderWidth()
    const budget = 3 * control + 2 * gap + 2 * pad
    // The trio fits, and it fits with room — which the 2.25rem era did not
    // (116px of controls against a 117px box is zero slack, and that is why
    // #1919 had to gate the inline inset at a 2px floor).
    // 3 x 32 + 2 x 2 + 2 x 2 = 104 against a 111px content box.
    expect(budget).toBe(104)
    expect(budget).toBeLessThanOrEqual(contentBox)
    // One step looser on both axes — the 0.25rem rhythm the row used to carry —
    // overflows, so the gap and the padding are budget-bound rather than decorative.
    expect(3 * control + 4 * 2 + 4 * 2).toBeGreaterThan(contentBox)
    // And the hit targets stay well clear of the 24px floor.
    expect(control).toBeGreaterThanOrEqual(24)
  })
})

describe('#1711 the rail really renders the trio the 1-col rule keys on', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
    vi.stubGlobal('fetch', mockFetch())
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
  })

  afterEach(() => {
    cleanup()
    // Storage first: `vi.unstubAllGlobals()` only removes globals registered via
    // `vi.stubGlobal`, so `fetch` goes and jsdom's `localStorage` stays — but a
    // future test that stubs `localStorage` itself would take it with it, and
    // the clear below would then throw a ReferenceError that reads like a test
    // bug rather than a teardown-order one.
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it(`carries Search, + and collapse in one row at the ${ONE_COL_RAIL_WIDTH}px detent`, async () => {
    localStorage.setItem('swarm_rail_width', String(ONE_COL_RAIL_WIDTH))
    renderRail()

    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'false')
    const row = document.querySelector('.os-rail-search-row')!
    // eslint-disable-next-line testing-library/no-node-access -- child count is the assertion
    expect(row.children.length).toBe(3)

    const collapse = screen.getByTestId('sidebar-conceal')
    // THE regression: the CSS that reorders the trio keys on this class, so a
    // rename of `SidebarConcealButton`'s className would silently orphan the
    // control back onto its own band at every 1-col width.
    expect(collapse).toHaveClass('os-rail-conceal')
    // It is still the row's last DOM child, so DOM/tab order is untouched —
    // only the 1-col visual order moves. `RailConcealInSearchRow1246` pins the
    // trailing placement; this pins that the hook did not cost it.
    expect(row.children[2]).toBe(collapse)
  })

  it('does not hand the 1-col hook to the hoisted expand controls', async () => {
    localStorage.setItem('swarm_rail_width', String(ULTRACOMPACT_RAIL_WIDTH))
    renderRail()

    await screen.findByTestId('os-agent-rail')
    // At ultra-compact the collapse control is hoisted into `.os-rail-top-toggle`
    // and the row reverts to its two-control column stack. Styling it as part of
    // the 1-col group would be wrong there — and the hook must not follow it
    // out of the row, or the 1-col `:has(> :nth-child(3))` key stops matching.
    expect(screen.getByTestId('rail-top-toggle')).toBeInTheDocument()
    expect(screen.getByTestId('sidebar-expand')).not.toHaveClass('os-rail-conceal')
  })
})
