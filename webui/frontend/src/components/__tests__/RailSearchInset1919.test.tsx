/**
 * #1919 — the rail header's search control keeps its leading air.
 *
 * What the screenshot showed
 * --------------------------
 * The rail header's search sat hard against the pane's top border and, at the
 * narrow bands, hard against its left one. The one-column detent is the LAPTOP DEFAULT
 * (`defaultRailWidth` floors at the one-column detent), so this is the resting
 * geometry of a rail the operator is looking at, not a mid-drag transient.
 *
 * Why the numbers are pinned here and not only in the harness
 * -----------------------------------------------------------
 * `getBoundingClientRect` returns a 0x0 box for everything under jsdom, so the
 * inset — the entire subject of the issue — is *invisible* to a vitest render:
 * an inset computed from it is 0 whether the real inset is 0 or 9.5px. So the
 * rendered geometry is gated by `scripts/measure-rail-search-inset-1919.mjs` in a
 * real renderer (Chrome, against the BUILT stylesheet, at 1x and 1.5x root text,
 * in both colour schemes).
 *
 * What this file does instead is pin the *contract that produced* the numbers,
 * parsed rather than grepped: `index.css` is ~7,100 lines and the values below
 * (0.5rem block padding, 0.125rem inline padding, a band whose ceiling is the
 * one-column detent's content box) each appear as text in several rules, so a
 * needle over the sheet would pass against a neighbour's declarations.
 *
 * The rule this keys on
 * ---------------------
 * `.os-agent-sidebar .os-rail-search-row:has(> :nth-child(3))` — the
 * THREE-control row, which is the geometric fact that identifies this band and
 * not the `isAvatarOnly` width threshold. At ultra-compact the collapse control
 * is hoisted out of the row, the row carries two controls, and this rule does
 * not match: the compact column keeps its own `padding-top: 0`, because there
 * the row is content-driven and `justify-content: center` has no free space to
 * distribute. Asserted below, so the two bands cannot converge on one answer by
 * accident.
 */
import { describe, expect, it } from 'vitest'
import {
  ONE_COL_RAIL_WIDTH,
  TWO_COL_RAIL_WIDTH,
  ULTRACOMPACT_RAIL_WIDTH,
} from '../../lib/railResize'
import {
  atRuleBlocks,
  customProperty,
  declarations,
  innermostBlock,
  readCssSource,
  ruleBlocks,
  widthRange,
} from '../../lib/__tests__/helpers/cssRules'

const INDEX_CSS = readCssSource()

/** The three-control row's own rule. Fails loudly if it is renamed or split. */
const TRIO_SELECTOR =
  '.os-agent-sidebar .os-rail-search-row:has(> :nth-child(3))'

function trioRule() {
  const hooks = ruleBlocks(INDEX_CSS, TRIO_SELECTOR)
  expect(hooks).toHaveLength(1)
  return hooks[0]
}

/** The container band that encloses a rule, as px bounds. */
function bandOf(block: { start: number }) {
  const band = innermostBlock(atRuleBlocks(INDEX_CSS, '@container'), block.start)
  expect(band).toBeDefined()
  expect(band!.prelude).toMatch(/^@container \(/)
  return widthRange(band!.prelude)
}

describe('#1919 the three-control search row has leading air', () => {
  it('gives the trio a non-zero, symmetric block inset', () => {
    const decls = declarations(trioRule().body)

    // The issue is "tight against top". A rule that only set `padding-top` would
    // fix the top and leave the band asymmetric against the chat header beside
    // it, so the contract is the SYMMETRY, not the presence of one property.
    const block = decls['padding-block']
    expect(block).toBeDefined()
    const [blockTop, blockBottom = blockTop] = block!.trim().split(/\s+/)
    expect(blockTop).toBe(blockBottom)

    // The threshold the harness gates at, in the units CSS is written in:
    // 0.5rem = 8px at a 16px root, and 12px at the 150% root the harness also
    // runs. Stating the rem rather than the px is what makes it scale with the
    // text-size preference — the `font_scale` device setting provably does not
    // reach web text, so a px padding would NOT have followed it.
    expect(blockTop).toBe('0.5rem')
    expect(Number.parseFloat(blockTop!) * 16).toBe(8)
    expect(Number.parseFloat(blockTop!) * 24).toBe(12)

    // And the row it overrides really does zero the block padding — otherwise
    // "the trio gets its air back" would be asserting against nothing.
    const base = ruleBlocks(
      INDEX_CSS,
      '.os-agent-sidebar .os-rail-search-row',
    ).find((b) => b.prelude === '.os-agent-sidebar .os-rail-search-row')
    expect(base).toBeDefined()
    expect(declarations(base!.body)['padding-top']).toBe('0')
  })

  it('leaves the ultra-compact stacked column on its own, tighter rhythm', () => {
    // The compact column is content-driven, so any leading padding there is
    // height, not air. If the trio's 0.5rem leaked into it the header would grow
    // by a rem per text scale for a control that is 48px below the pane's top
    // edge anyway.
    const compact = ruleBlocks(
      INDEX_CSS,
      '.os-agent-sidebar--avatar-only .os-rail-search-row',
    )
    expect(compact).toHaveLength(1)
    expect(declarations(compact[0].body)['padding-top']).toBe('0')

    // Nothing may reintroduce a vertical override scoped to the avatar rail.
    for (const at of atRuleBlocks(INDEX_CSS, '@container')) {
      expect(at.body).not.toMatch(
        /\.os-agent-sidebar--avatar-only[^{]*\.os-rail-search-row[^{]*\{[^}]*padding-top:/,
      )
    }
  })

  it('bounds the band below two columns, and above the one-column detent', () => {
    // Pinned so the arithmetic below cannot be silently invalidated by a change
    // to the column ladder.
    expect(ONE_COL_RAIL_WIDTH).toBe(112)
    expect(ONE_COL_RAIL_WIDTH).toBeLessThan(TWO_COL_RAIL_WIDTH)
    expect(ULTRACOMPACT_RAIL_WIDTH).toBeLessThan(ONE_COL_RAIL_WIDTH)

    const band = bandOf(trioRule())

    // A container query measures the pane's CONTENT box and the pane carries a
    // 1px border, so this band is stated in container units and its ceiling is
    // NOT the one-column detent.
    //
    // It used to be, and that was an approximation that happened to be about
    // right: the band's job is "the expanded text-field pill does not fit here",
    // and the pill's requirement is a different quantity from the pinned grid's.
    // Measured in real Chromium against the built stylesheet, sweeping every
    // whole pixel rather than sampling it, the widest overflowing pill is 121px
    // of rail.
    //
    // #2005 narrowed the detent 118 -> 112 and the obvious move was to pull this
    // bound down with it. That was WRONG in a way only the sweep could show: it
    // pushed rail widths 113..119 out of the circle form and into the pill, and
    // so widened a pre-existing 2px overflow hole (120..121) into an 8px one
    // (113..121). The band follows the pill; the pill did not change, so the band
    // did not move.
    //
    // So the two bounds are asserted as RELATIONS. Below the two-column detent, so
    // a 2-col rail never collapses into the circle chrome; above the one-column
    // detent, which is the relation that distinguishes "bounded by the pill" from
    // "bounded by the detent" and the mistake the next re-tune would otherwise
    // repeat.
    expect(band.max).toBeLessThan(TWO_COL_RAIL_WIDTH)
    expect(band.max).toBeGreaterThan(ONE_COL_RAIL_WIDTH)
    // The ceiling is a ceiling, not a range that happens to end here: the trio
    // exists at every width from the avatar-only line up to it, so a floor
    // narrowing this band would leave the wrapping widths with no leading air at
    // all — the 0px the harness measured there.
    expect(band.min).toBeUndefined()
  })

  it('cannot spend the inline budget the trio needs to fit on one line', () => {
    // The inline half of the issue, as arithmetic rather than as a hope.
    //
    // #2005 changed the shape of this arithmetic, so the supersession is stated
    // rather than left in a diff. At 2.25rem the trio was 116px of controls
    // against a 117px content box: 1px of slack to share between two sides, the
    // inline inset was 2px because that was all that was left, and the harness
    // gated it at a 2px FLOOR rather than a target — because buying a comfortable
    // inset means shrinking a hit target.
    //
    // #2005 sizes the one-column trio's controls at 2rem, so the budget is
    // 3 x 32 + 2 x 2 + 2 x 2 = 104px against a 111px content box: 7px of slack,
    // and ~3.5px of side padding as a consequence. The inline inset IMPROVED, and
    // the floor the harness gates is still a floor.
    //
    // The "one step looser overflows" property is not dropped — it moves to the
    // axis that is genuinely budget-bound, which is the CONTROL SIZE. One step up
    // is 116px against 111 and overflows, and that is exactly why the controls had
    // to shrink for the narrowing to work at all. This is a stronger claim than
    // the one it replaces: it names the constraint the change was forced by,
    // rather than a property that stopped being true the moment there was slack.
    const decls = declarations(trioRule().body)
    expect(decls.gap).toBe('0.125rem')
    expect(decls['padding-left']).toBe(decls['padding-right'])

    const rem = (v: string) => Number.parseFloat(v) * 16
    // Read from the row's own custom property, so the arithmetic is about the row
    // that exists rather than a copy of one that used to.
    const CONTROL = rem(decls['--os-rail-onetrio-control'])
    const GUTTER = rem(decls.gap!)
    const SIDE = rem(decls['padding-left']!)
    const contentBox = ONE_COL_RAIL_WIDTH - 1 // the pane's 1px border
    const used = CONTROL * 3 + GUTTER * 2 + SIDE * 2
    expect(used).toBe(104)
    expect(used).toBeLessThanOrEqual(contentBox)
    // The hit targets are still well clear of the 24px floor, which is the
    // constraint #1919's refusal was protecting.
    expect(CONTROL).toBeGreaterThanOrEqual(24)
    // One step up in the control size — the 2.25rem this band used to carry —
    // overflows: the control size is what the trio's budget is actually bound by.
    expect(rem('2.25rem') * 3 + GUTTER * 2 + SIDE * 2).toBeGreaterThan(contentBox)
    // …and the gap and the side padding are still narrow for the same reason:
    // loosening both at once overflows.
    expect(CONTROL * 3 + GUTTER * 4 + SIDE * 4).toBeGreaterThan(contentBox)
  })

  it('shares one chrome-band token with the chat header, and stays inside it', () => {
    // The inset must not be bought by growing the band: `--os-top-chrome-h` is
    // the same token the chat header is sized by, so a rail header taller than
    // the header beside it is a new misalignment. The harness gates the row
    // height against this token at every width where the band is the floor;
    // this asserts the token itself is still one token.
    const chrome = customProperty(INDEX_CSS, '--os-top-chrome-h', ':root')
    expect(chrome).toBe('3.5rem')
    // 3.5rem is the FLOOR the row centres one 2.25rem control inside; 0.5rem
    // of symmetric padding has to fit inside it or the band grows.
    expect(remOf('3.5rem')).toBeGreaterThanOrEqual(remOf('2.25rem') + 2 * remOf('0.5rem'))
  })
})

function remOf(v: string): number {
  return Number.parseFloat(v) * 16
}

describe('#1919 the rail header topmost control is not flush with the pane top', () => {
  it('gives the ultra-compact expand control at least 0.5rem of leading air', () => {
    // At ultra-compact the collapse control is hoisted out of the row into
    // `.os-rail-top-toggle`, so it — not the search — is the topmost thing in
    // the pane, and 0.4rem left it 6.39px from the top border at 100% text: the
    // tightest top inset anywhere in the rail header, on the detent that hides
    // every label in the rail.
    const toggles = ruleBlocks(INDEX_CSS, '.os-rail-top-toggle')
    expect(toggles).toHaveLength(1)
    const decls = declarations(toggles[0].body)

    // Shorthand form: 2 values are vertically symmetric by definition, which is
    // also the #1655 axis contract. 3–4 values would expose top/bottom
    // separately, so this reads them rather than assuming.
    const parts = decls.padding!.trim().split(/\s+/)
    expect(parts.length).toBeLessThanOrEqual(4)
    if (parts.length === 3 || parts.length === 4) expect(parts[0]).toBe(parts[2])

    const top = parts.length >= 2 ? parts[0] : parts[1]
    expect(remOf(top!)).toBeGreaterThanOrEqual(remOf('0.5rem'))
    // Still centred on the rail axis, and still a 1.6px-taller band rather than
    // a re-layout: the inline padding is unchanged.
    expect(decls['justify-content']).toBe('center')
    expect(parts[1]).toBe('0.35rem')
  })
})