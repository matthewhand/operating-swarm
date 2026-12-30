/**
 * #1730 claim H — a later rule can win unnoticed.
 *
 * What the claim named
 * --------------------
 * "These read the right rule today but pin values a later rule overrides." The
 * five selectors it listed were `.os-fav-grid`, `.os-fav-tile`,
 * `.os-rail-update-chrome`, `.os-agent-row` and `.os-remote-face`, with the
 * instruction that a lookup should assert the **selector list** contains the
 * specific variant rather than a bare substring.
 *
 * What was true when this was measured
 * -----------------------------------
 * The claim's specific failure mode is real, and it is a *value* failure rather
 * than a lookup failure. `RailPolish805to829.test.ts` pins the existence of the
 * narrow band with `/@container \(max-width: 200px\)/`, and
 * `RailDetentByPinCount1683.test.ts` pins the band's absence of effect by never
 * reading it. Between them, the band's `gap` was pinned by neither. Measured in
 * this tree, on `src/index.css` at sha256 `f5b20aaf…`:
 *
 *     narrow-guard gap 0.35rem -> 0.21rem    61 passed, exit 0    <-- vacuous
 *     the whole band deleted                  60 passed, 1 failed  <-- only the
 *       AssertionError: expected '@import "tailwindcss";…' to match
 *         /@container \(max-width: 200px\)/
 *
 * So a wholesale deletion is noticed and a **value change is not**. That is the
 * whole of claim H: a shadowing rule exists, is reasoned, and is unpinned.
 *
 * What this file does
 * -------------------
 * It turns the inventory into the assertion. Every rule block whose prelude ends
 * with one of these selectors, minus the unconditional base, contributes a row
 * for each property the base also declares. The computed rows must EQUAL the
 * `INVENTORY` below, which means:
 *
 *   - a NEW shadowing rule fails, and the failure names the guard, the selector
 *     and the property rather than saying "something changed";
 *   - a DELETED shadowing rule fails, so the inventory cannot quietly rot into a
 *     list of things that stopped existing;
 *   - each row's value is pinned, and the row must name the specific variant
 *     compound, so `.os-fav-grid` can never be satisfied by `.os-fav-grid--active`.
 *
 * No threshold is moved and no existing assertion is relaxed. Nothing is skipped,
 * xfailed or deleted. This only ADDS an owner for values that had none.
 *
 * Parsed, not grepped
 * -------------------
 * Every read goes through `helpers/cssRules`, which brace-matches and carries
 * source offsets, so "which at-rule encloses this rule" is answered by structure
 * (`innermostBlock` over `atRuleBlocks`) rather than by how far into the file the
 * band text happens to sit. `indexOf` over a ~9,500-line sheet cannot tell a
 * renamed rule from an absent one, which is the defect class this file exists to
 * stop.
 *
 * Stated limits, so the next reader is not misled
 * ------------------------------------------------
 *   - **Pseudo-state rules are out of scope.** `helpers/cssRules` matches a
 *     prelude that *ends with* the selector, so `.os-fav-tile:hover` is not a row
 *     here. A `:hover`/`:focus-visible` override is a different question — it
 *     changes what a control looks like while it is held, not what a rail tier
 *     computes — and pretending one inventory covers both would be a weaker
 *     claim than the one being made.
 *   - **Cascade order between two rows is not asserted.** Every row is pinned
 *     separately; which of two equally-specific rules wins is left to the sheet,
 *     as it is in the browser.
 *   - **`.os-remote-face` has no rule in this sheet.** The claim listed two; a
 *     grep returns zero occurrences in `src/index.css`. It is asserted absent
 *     below, so the claim's own list is itself checked rather than assumed.
 */
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  declarations,
  innermostBlock,
  readCssSource,
  ruleBlocks,
  unconditionalRule,
  widthRange,
} from './helpers/cssRules'

interface Override {
  /** The at-rule prelude that encloses the overriding rule, '' when unconditional. */
  guard: string
  /** The last compound of the overriding selector list — which element it is about. */
  compound: string
  prop: string
  value: string
}

const sheet = (): string => readCssSource()

/** Comments out, whitespace collapsed. A prelude carries the comment above it. */
const bare = (prelude: string): string =>
  prelude
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** The final compound of a possibly-grouped selector list. */
const lastCompound = (selectorList: string): string => {
  const parts = selectorList.split(',').map((part) => part.trim()).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

const key = (row: Override): string => `${row.guard} :: ${row.compound} :: ${row.prop}`

/**
 * Every rule that redeclares a property `selector`'s own base rule declares.
 *
 * The base is the FIRST unconditional block whose selector list is exactly
 * `selector` — not simply "the first unconditional block", because a tier
 * override like `.os-agent-sidebar--avatar-only .os-fav-grid` is unconditional
 * too and is precisely the row this is looking for.
 */
function overrides(selector: string, css = sheet()): Override[] {
  const guards = atRuleBlocks(css)
  const baseProps = Object.keys(declarations(unconditionalRule(css, selector)))
  if (baseProps.length === 0) return []
  const basePropsSet = new Set(baseProps)
  const rows: Override[] = []
  let baseSeen = false
  for (const block of ruleBlocks(css, selector)) {
    const selectorList = bare(block.prelude)
    const guard = innermostBlock(guards, block.start)
    if (!baseSeen && guard === undefined && selectorList === selector) {
      baseSeen = true
      continue
    }
    const body = declarations(block.body)
    for (const prop of Object.keys(body).sort()) {
      if (!basePropsSet.has(prop)) continue
      rows.push({
        guard: guard ? bare(guard.prelude) : '',
        compound: lastCompound(selectorList),
        prop,
        value: body[prop],
      })
    }
  }
  return rows
}

/**
 * The inventory, measured rather than remembered.
 *
 * Produced by enumerating this sheet with the same code path the assertions use
 * (`enumerate-1730-h.mts` in this lane's receipts), then read back and given a
 * reason per row. `why` is not decoration: a shadowing rule with no stated reason
 * is the thing this file exists to make impossible to add silently.
 */
interface Row extends Override {
  /** A compound that must appear in the overriding selector list. */
  variant: string
  why: string
}

const INVENTORY: Record<string, Row[]> = {
  '.os-fav-grid': [
    {
      guard: '@container (max-width: 200px)',
      compound: '.os-fav-grid',
      variant: '.os-fav-grid',
      prop: 'gap',
      value: '0.35rem',
      why:
        'REQ-206: the fixed auto-fill tracks own the column count, so the narrow guard ' +
        'only tightens the gap — 8px to 5.6px, which is the amount a two-track grid ' +
        'overflows a 200px container by. This value was previously pinned by nothing.',
    },
    {
      guard: '@container (max-width: 200px)',
      compound: '.os-fav-grid',
      variant: '.os-fav-grid',
      prop: 'grid-template-columns',
      value: 'repeat(auto-fill, 5.25rem)',
      why:
        'Restated in the narrow band on purpose. `auto-fill` keeps empty tracks, so the ' +
        'column count does not depend on this, and the sheet says so; restating it makes ' +
        'the band self-contained if the base track is ever re-tuned.',
    },
    {
      guard: '@container (min-width: 320px)',
      compound: '.os-fav-grid',
      variant: '.os-fav-grid',
      prop: 'grid-template-columns',
      value: 'repeat(auto-fill, 5.25rem)',
      why: 'Same track, restated above the wide end of the rail. Adds, never shadows.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--collapsed .os-fav-grid',
      variant: '.os-agent-sidebar--collapsed .os-fav-grid',
      prop: 'display',
      value: 'none !important',
      why:
        'A collapsed rail has no room for a pinned grid. One member of a grouped selector, ' +
        'which is why the row names the variant rather than the bare compound.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-fav-grid',
      variant: '.os-agent-sidebar--avatar-only .os-fav-grid',
      prop: 'grid-template-columns',
      value: '1fr',
      why:
        '#1194: with labels hidden the pinned grid is one column across the rail, not a ' +
        'fixed-track auto-fill. The rail maths assumes the fixed tracks, so this is the ' +
        'override that most needs to be visible rather than inferred.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-fav-grid',
      variant: '.os-agent-sidebar--avatar-only .os-fav-grid',
      prop: 'justify-content',
      value: 'center',
      why: 'Same tier: one centred column instead of `start`-anchored tracks.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-fav-grid',
      variant: '.os-agent-sidebar--avatar-only .os-fav-grid',
      prop: 'min-height',
      value: 'auto',
      why:
        '#1194: the 4.75rem floor is label-era sizing; with the labels hidden it stretched ' +
        'every row to 76px around a ~59px tile.',
    },
  ],
  '.os-fav-tile': [
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-fav-tile',
      variant: '.os-agent-sidebar--avatar-only .os-fav-tile',
      prop: 'min-height',
      value: 'auto',
      why:
        '#1194: the tile is exactly the #1146 row rhythm, content-driven, so the base ' +
        "5.25rem floor cannot apply in this tier. The base rule's own comment calls it a " +
        'FLOOR, which is exactly the word that makes the override load-bearing.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-fav-tile',
      variant: '.os-agent-sidebar--avatar-only .os-fav-tile',
      prop: 'width',
      value: 'auto',
      why: '#1074: the rail is 68px here, so the 5.25rem square overflowed it on both sides.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-fav-tile',
      variant: '.os-agent-sidebar--avatar-only .os-fav-tile',
      prop: 'padding',
      value: '0',
      why: 'Same tier: no block padding once the tile is content-sized.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-fav-tile',
      variant: '.os-agent-sidebar--avatar-only .os-fav-tile',
      prop: 'justify-content',
      value: 'center',
      why: 'Same tier: contents centred in the content-driven box.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-fav-tile',
      variant: '.os-agent-sidebar--avatar-only .os-fav-tile',
      prop: 'background',
      value: 'transparent',
      why:
        'Restates the base value. Listed because an inventory that skipped no-op ' +
        'restatements would not notice this one becoming a shadow.',
    },
  ],
  '.os-agent-row': [
    {
      guard: '@container (max-width: 160px)',
      compound: '.os-agent-row',
      variant: '.os-agent-row',
      prop: 'gap',
      value: '0.375rem',
      why:
        'A 160px container cannot carry a 0.65rem gap beside an avatar and a name; this is ' +
        'the narrowest band the rail has and the value was unpinned.',
    },
    {
      guard: '@container (max-width: 160px)',
      compound: '.os-agent-row',
      variant: '.os-agent-row',
      prop: 'padding',
      value: '0.375rem',
      why: 'Same band: the row padding tightens with the gap so the two stay in proportion.',
    },
    {
      guard: '',
      compound: '.os-agent-sidebar--avatar-only .os-agent-row',
      variant: '.os-agent-sidebar--avatar-only .os-agent-row',
      prop: 'align-items',
      value: 'center',
      why:
        'REQ-196: a Support-role unpinned row is vertically centred with its peers in the ' +
        'collapsed sidepane, where the base `flex-start` would misalign it.',
    },
  ],
  // The responsive band for this selector ADDS declarations and shadows none of
  // the base's. Asserted empty on purpose: "no override" is a claim worth making,
  // and it is the state a future shadowing rule would break.
  '.os-rail-update-chrome': [],
}

describe('#1730 claim H — every shadowing rule on the rail tier selectors is inventoried', () => {
  it('computes exactly the inventory, so a new shadowing rule fails and a deleted one fails', () => {
    for (const [selector, rows] of Object.entries(INVENTORY)) {
      const computed = overrides(selector)
        .map(key)
        .sort()
      const declared = rows.map(key).sort()
      expect(
        computed,
        `${selector}: the sheet now shadows declarations this inventory does not list. ` +
          `Add the row with a reason, or remove the rule — do not leave it unpinned. ` +
          `Computed: ${JSON.stringify(computed)}`,
      ).toEqual(declared)
    }
  })

  it('names the specific variant each row is about, so a sibling class cannot satisfy it', () => {
    for (const [selector, rows] of Object.entries(INVENTORY)) {
      for (const row of rows) {
        const matches = ruleBlocks(sheet(), row.compound).filter((block) => {
          const list = bare(block.prelude)
          return (
            list.split(',').map((part) => part.trim()).includes(row.variant) &&
            declarations(block.body)[row.prop] === row.value
          )
        })
        expect(
          matches.length,
          `${selector}: no rule whose selector list contains \`${row.variant}\` declares ` +
            `\`${row.prop}: ${row.value}\`. ${row.why}`,
        ).toBeGreaterThan(0)
      }
    }
  })

  it('states the narrow-detent gap, which is the value the rail maths does NOT use', () => {
    // `railResize.ts`'s `FAV_GRID_GAP_PX` is 8px, read from the base `0.5rem`.
    // Below the 200px container the rendered gap is 5.6px. Both numbers are
    // correct in their own domain; the sheet is where the boundary lives, so the
    // boundary is asserted here with the band's own measured width rather than
    // with the band text.
    const rows = overrides('.os-fav-grid').filter((row) => row.prop === 'gap')
    expect(rows).toHaveLength(1)
    const [narrow] = rows
    expect(narrow.guard).toBe('@container (max-width: 200px)')
    expect(widthRange(narrow.guard)).toEqual({ max: 200 })
    expect(narrow.value).toBe('0.35rem')
    // The base is wider, so the override is a tightening and not a restatement.
    const base = declarations(unconditionalRule(sheet(), '.os-fav-grid'))
    expect(base.gap).toBe('0.5rem')
    const px = (value: string): number => Number.parseFloat(value) * 16
    expect(px(narrow.value)).toBeLessThan(px(base.gap))
    expect(px(base.gap) - px(narrow.value)).toBeCloseTo(2.4, 5)
  })

  it('keeps the avatar-only tile override stated, because the base calls its floor a floor', () => {
    const base = declarations(unconditionalRule(sheet(), '.os-fav-tile'))
    expect(base['min-height']).toBe('5.25rem')
    const rows = overrides('.os-fav-tile').filter((row) => row.prop === 'min-height')
    expect(rows).toHaveLength(1)
    expect(rows[0].value).toBe('auto')
    // And the height the tier actually lands on is declared alongside it, so a
    // reader is not left with `auto` and no number.
    const tier = ruleBlocks(sheet(), '.os-fav-tile').find((block) =>
      bare(block.prelude).includes('.os-agent-sidebar--avatar-only .os-fav-tile'),
    )
    expect(tier).toBeDefined()
    expect(declarations(tier!.body)['height']).toBe('2.25rem')
  })

  it('agrees with the claim about `.os-remote-face`: this sheet declares no such rule', () => {
    // The claim listed two occurrences. Checked rather than assumed, so the
    // claim's own inventory is under the same discipline as the sheet's.
    expect(ruleBlocks(sheet(), '.os-remote-face')).toHaveLength(0)
    expect(sheet()).not.toContain('.os-remote-face')
  })
})
