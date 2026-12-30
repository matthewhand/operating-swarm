/**
 * The rail's three header controls must read in the same order at every width
 * where they are all present in the same row.
 *
 * At the one-pin detent the collapse control was hoisted to first position by a
 * `order: -1` that existed to stop it orphaning onto a row of its own *while the
 * row wrapped*. The rule's own comment recorded that nothing wraps at 118px --
 * 116px of controls against a 117px content box -- but the bound was written as
 * a ceiling (`max-width: 118px`) rather than a range, so it matched AT the detent
 * too. The pane's three primary controls were therefore in a different order at
 * the width a single pin produces than at every other width, for no benefit.
 *
 * Narrowing it to `(min-width: 89px) and (max-width: 117px)` was correct at the
 * CEILING in intent and wrong in UNITS, which is what this file now exists to
 * catch. A container query's width feature is the query container's content box,
 * and `.os-agent-sidebar` carries `border-right: 1px`, so a condition written as
 * if it named the rail's own width is a pixel out at BOTH ends:
 *
 *   - the floor excluded rail 89..117's lower half, i.e. every width from the
 *     first dead-zone width through 88 -- where the reorder is most load-bearing,
 *     because under 79px not even two 2.25rem controls fit on one line;
 *   - the ceiling still admitted rail 118, the detent itself, which is the half
 *     this file was written for.
 *
 * So `orderForWidth` below takes a RAIL width and converts it to the pane's
 * content box using the border read out of the sheet. Feeding it a rail width
 * straight into the condition -- which is what this file used to do -- is the
 * mistake, and it is invisible in the test: the numbers it asserts are the same
 * numbers, just attached to the wrong axis.
 *
 * These assertions read the built stylesheet rather than a source substring,
 * because the defect IS a stylesheet rule and a needle over `index.css` could
 * not tell this rule from any other `order` declaration in a ~6,400-line file.
 * jsdom applies no CSS, so a rendered-DOM assertion cannot see it either -- the
 * container query's resolution is the thing under test, and the stylesheet is
 * where it lives.
 */
import { describe, expect, it } from 'vitest'
import {
  AVATAR_ONLY_THRESHOLD,
  MAX_RAIL_WIDTH,
  ONE_COL_RAIL_WIDTH,
  TWO_COL_RAIL_WIDTH,
  railWidthForColumns,
} from '../../lib/railResize'
import {
  readCssSource,
  ruleBodies,
  ruleBlocks,
  declarations,
} from '../../lib/__tests__/helpers/cssRules'

/**
 * The three-control row: the geometric fact that identifies the one-column band.
 * At the ultra-compact tier the collapse control is hoisted out of the row, so this
 * never matches there.
 */
const TRIO_ROW = '.os-agent-sidebar .os-rail-search-row:has(> :nth-child(3))'

/**
 * The pane's inline-axis border, read from the sheet rather than assumed.
 *
 * This is the number that decides whether the band above is right, so a test that
 * hardcoded `1` would keep passing after the border changed and the band became a
 * pixel out again. Read off the rule that also declares the container type,
 * because that is the rule a container query resolves against.
 */
function paneBorderPx(css: string): number {
  const rules = ruleBlocks(css, '.os-agent-sidebar').filter(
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

/**
 * The widest RAIL width at which the three-control row still wraps.
 *
 * This is the boundary the reorder band exists to track, and it is a property of
 * the ROW — three controls, two gaps, and the side padding — rather than of the
 * one-column detent. The two coincided while the trio was 2.25rem; #2005 sizes it
 * at 2rem, so the boundary and the detent are now different widths, and this is
 * what the two sweeps in the tests below are measured against.
 *
 * Every term is read out of the sheet. A copy of these numbers here would be a
 * second source of truth for a stylesheet fact, and a band expressed as an offset
 * from the detent is exactly the mistake that costs a day when the ladder moves.
 */
function lastWrappingRail(css: string): number {
  const row = ruleBlocks(css, TRIO_ROW).find(
    (r) => declarations(r.body)['flex-direction'] === 'row',
  )
  expect(row, `${TRIO_ROW} no longer sets flex-direction: row`).toBeDefined()
  const decls = declarations(row!.body)
  const rem = (v: string | undefined): number => {
    const m = /^([\d.]+)rem$/.exec((v ?? '').trim())
    expect(m, `expected a rem length, got ${JSON.stringify(v)}`).not.toBeNull()
    return Number(m![1]) * 16
  }
  // Three controls and the two gaps between them. The side padding is NOT in the
  // budget: the row wraps when its CONTENT box is short of the budget, and the
  // content box already has the padding subtracted.
  const budget = 3 * rem(decls['--os-rail-onetrio-control']) + 2 * rem(decls.gap)
  // The row's border box is the container's inline size, which is `rail - border`;
  // the content box is that less the side padding. The row wraps when its content
  // box is STRICTLY short of the budget, so the widest rail that wraps is one less
  // than `budget + 2 * padding + border`. At 2rem controls that is 100 + 4 + 1 - 1
  // = 104px, and the band is `max-width: 103px` in container units — the same
  // boundary written in the other vocabulary.
  return budget + 2 * rem(decls['padding-left']) + paneBorderPx(css) - 1
}

/** Every container query in the sheet, as `at-rule -> body`. */
function containerBlocks(css: string): Array<{ query: string; body: string }> {
  const out: Array<{ query: string; body: string }> = []
  const re = /@container\s*([^{]+)\{/g
  let match: RegExpExecArray | null
  while ((match = re.exec(css)) !== null) {
    let depth = 1
    let i = re.lastIndex
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') depth -= 1
      i += 1
    }
    out.push({ query: match[1].trim(), body: css.slice(re.lastIndex, i - 1) })
    re.lastIndex = i
  }
  return out
}

/**
 * The `order` value the collapse control resolves to at a given RAIL width.
 *
 * The width is converted to the pane's content box first, because that is what a
 * container query condition is evaluated against. Passing a rail width straight
 * in is not a simplification -- it is the off-by-one this file exists to catch.
 */
function orderForWidth(css: string, railWidth: number): string {
  const width = railWidth - paneBorderPx(css)
  const blocks = containerBlocks(css)
  // Later rules win at equal specificity, so walk the sheet in source order and
  // let a matching block overwrite the answer.
  let resolved = '0'
  for (const { query, body } of blocks) {
    const only = query.match(/^\(\s*(min-width|max-width)\s*:\s*(\d+)px\s*\)$/)
    const range = query.match(/\(\s*min-width\s*:\s*(\d+)px\s*\)\s*and\s*\(\s*max-width\s*:\s*(\d+)px\s*\)/)
    let matches = false
    if (only) {
      matches = only[1] === 'min-width' ? width >= Number(only[2]) : width <= Number(only[2])
    } else if (range) {
      matches = width >= Number(range[1]) && width <= Number(range[2])
    }
    if (!matches) continue
    const bodies = ruleBodies(body, '.os-rail-conceal')
    for (const b of bodies) {
      const decls = declarations(b)
      if (Object.prototype.hasOwnProperty.call(decls, 'order')) {
        resolved = String(decls.order)
      }
    }
  }
  return resolved
}

describe('the rail header control order does not change at the one-pin detent', () => {
  const css = readCssSource()

  it('resolves the collapse control to source order at the one-pin detent', () => {
    // Source order is search, Add, collapse -- so "no reorder" is the default.
    expect(orderForWidth(css, ONE_COL_RAIL_WIDTH)).toBe('0')
  })

  it('resolves identically at every wider detent', () => {
    const atTwoPin = orderForWidth(css, TWO_COL_RAIL_WIDTH)
    expect(atTwoPin).toBe(orderForWidth(css, ONE_COL_RAIL_WIDTH))
    for (const width of [302, 394, 420]) {
      expect(orderForWidth(css, width)).toBe(atTwoPin)
    }
  })

  it('hoists the collapse control at EVERY width at which the trio wraps', () => {
    // The whole point of the reorder: where the trio does not fit on one line, the
    // collapse control has to lead or it orphans onto a band of its own. This is
    // the part of #1711 that has to survive -- and "every", because the previous
    // floor left 71..89 without it.
    //
    // Swept rather than sampled, at every whole pixel, for the same reason the
    // measure harness sweeps: the boundaries are where the defect lives.
    //
    // The boundary is the width at which the row STOPS fitting, and that is a fact
    // about the row, not about the detent. #2005 sizes the one-column trio at 2rem,
    // so the budget fell from 116px to 100px and the last wrapping width moved from
    // 116px of rail to 104px -- seven below the narrowed 112px detent. At 105..111
    // the row now fits on one line, so requiring the reorder there would require
    // the stylesheet to move three controls where nothing wraps, which is the
    // defect this band's own comment says its ceiling exists to prevent.
    //
    // The old version of this test swept the same range and compared against
    // `ONE_COL_RAIL_WIDTH`. That was a PROXY for this rule, and the two are the
    // same only while the wrap boundary happens to sit at the detent. The boundary
    // is now derived from the row's own budget, read out of the sheet, so a control
    // size, gap or padding that drifted moves this assertion -- which the old one
    // could not have caught, because it did not know the boundary existed.
    for (let rail = 1; rail <= lastWrappingRail(css); rail += 1) {
      expect(orderForWidth(css, rail), `${rail}px of rail`).toBe('-1')
    }
    // …and the sweep really did reach the widths this file exists to cover, so a
    // boundary that collapsed to nothing would not pass as a vacuous sweep.
    expect(lastWrappingRail(css)).toBeGreaterThan(AVATAR_ONLY_THRESHOLD)
  })

  it('resolves to source order at EVERY width from the boundary up', () => {
    // The complement of the band, stated as a sweep too: a ceiling that is a pixel
    // too high reads as correct at every width it is sampled at except the one it
    // excludes. The boundary is the same one as above, so the two halves of the
    // contract cannot drift apart.
    const boundary = lastWrappingRail(css)
    for (const rail of [
      boundary + 1,
      ONE_COL_RAIL_WIDTH,
      TWO_COL_RAIL_WIDTH,
      railWidthForColumns(3),
      railWidthForColumns(4),
      MAX_RAIL_WIDTH,
    ]) {
      expect(orderForWidth(css, rail), `${rail}px of rail`).toBe('0')
    }
    // …and swept across the whole rest of the range, not just sampled.
    for (let rail = boundary + 1; rail <= MAX_RAIL_WIDTH; rail += 1) {
      expect(orderForWidth(css, rail), `${rail}px of rail`).toBe('0')
    }
  })

  it('confines itself to a row that actually carries three controls', () => {
    // At the collapsed and ultra-compact tiers the collapse control is not in the
    // search row at all -- it is hoisted into `.os-rail-top-toggle` -- so there is
    // no row order to change and no `order` value that could change the wrong
    // thing. That is the COMPONENT's decision, not the stylesheet's, so the only
    // half a stylesheet assertion can own is that the rule is scoped to a row
    // that has a third child: a floorless band is only safe because of it.
    // Located by the `order` DECLARATION rather than by selector alone: #2005
    // added a second rule for the same element in the same band — the one that
    // sizes the trio's three controls — so a selector-only lookup now finds two
    // rules. "The rule that reorders" is a claim about the declaration.
    const hooks = ruleBlocks(css, '.os-rail-conceal').filter(
      (r) => Object.prototype.hasOwnProperty.call(declarations(r.body), 'order'),
    )
    expect(hooks).toHaveLength(1)
    expect(hooks[0].prelude).toContain(':has(> :nth-child(3))')
    expect(hooks[0].prelude).not.toContain('--avatar-only')
    expect(hooks[0].prelude).not.toContain('--ultra-compact')
  })
})
