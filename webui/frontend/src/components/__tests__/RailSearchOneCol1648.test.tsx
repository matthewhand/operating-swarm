import { describe, it, expect } from 'vitest'
import {
  atRuleBlocks,
  declarations,
  innermostBlock,
  readCssSource,
  ruleBlocks,
  widthRange,
} from '../../lib/__tests__/helpers/cssRules'
import {
  FAV_GRID_MARGIN_PX,
  FAV_TILE_TRACK_PX,
  ONE_COL_RAIL_WIDTH,
  RAIL_CHROME_PX,
  TWO_COL_RAIL_WIDTH,
} from '../../lib/railResize'

/**
 * #1648 — circular Search at the one-column pinned-grid detent.
 *
 * The rail is `container-type: inline-size`, so the one-col chrome is keyed
 * on a container query rather than a class toggle. These are CSS-contract
 * assertions: the container block must mirror the ultra-compact circle rules, and
 * its ceiling must sit below the two-column detent so a drag-detent change cannot
 * silently desync the chrome.
 *
 * #2005 rewrote the lookups, and it is worth saying why this file needed it. It
 * found its band by matching the source text
 * `/@container \(max-width: 118px\) \{([\s\S]*?)\n\}/`, which is the shape of
 * assertion this repo already documents as its worst one: it passes on a comment,
 * it breaks on a reformat, and — the failure that actually bit — when the band is
 * re-tuned the OLD text often survives on a NEIGHBOURING band, so `match` returns
 * a real offset and the assertions that follow quietly grade a neighbour's
 * declarations. Narrowing the rail moved this band's ceiling, which is exactly the
 * event that produces that state.
 *
 * So the band is now found by CONTAINMENT (`innermostBlock` over parsed
 * `@container` blocks) and read with `declarations`, and the ceiling is compared
 * against the geometry as a RELATION. The claim is unchanged; what it rests on is
 * the structure of the sheet rather than its spelling.
 */
describe('#1648 one-column circular Search chrome', () => {
  const css = readCssSource()

  /**
   * The search rule that the one-column band turns into a circle.
   *
   * Selected by CONTAINMENT, which is the property the file is actually about: the
   * rule has to live inside a container query for the chrome to follow the rail's
   * width. `border-radius: 999px` was tried first and is not a discriminator —
   * three rules in the sheet give the search control a round shape, two of them
   * outside any band — so it is used as a corroborating declaration rather than as
   * the key.
   */
  const circleRule = () => {
    const containers = atRuleBlocks(css, '@container')
    const banded = ruleBlocks(css, '.os-rail-search')
      .filter((r) => innermostBlock(containers, r.start) !== undefined)
      // …and among the banded ones, the one that actually sets the circle.
      .filter((r) => declarations(r.body)['border-radius'] === '999px')
    expect(
      banded,
      'no .os-rail-search rule inside a @container makes it a 999px circle, so the ' +
        'one-column chrome is not keyed on the rail width at all',
    ).toHaveLength(1)
    return banded[0]
  }

  /** The container band that carries the one-column circle chrome. */
  const oneColBand = () => {
    const band = innermostBlock(atRuleBlocks(css, '@container'), circleRule().start)
    expect(band).toBeDefined()
    return band!
  }

  it('mirrors the ultra-compact circle rules in a 1-col container query', () => {
    const band = oneColBand()

    // The band's search rule: padding collapses and the pill becomes a circle of
    // the ultra-compact diameter. Read as declarations, so a reformatted value is
    // not a failure while a different value is.
    const decls = declarations(circleRule().body)
    expect(decls.padding).toBe('0')
    expect(decls.width).toBe('2.25rem')
    // `declarations` normalises property names to lower case, so the key is the
    // kebab-case one — `minWidth` reads as `undefined` and would have made this a
    // test that passes only because it asserts nothing.
    expect(decls['min-width']).toBe('2.25rem')
    expect(decls.height).toBe('2.25rem')
    expect(decls['border-radius']).toBe('999px')

    // The placeholder and the kbd hint are hidden at one column, or the 2.25rem
    // circle shows a word and a slash.
    //
    // They are hidden by ONE GROUPED rule, and it is looked up through the LAST
    // member of the group — `ruleBlocks` requires the selector to be a whole
    // compound at the end of the prelude, which is true of the group's last member
    // and false of its first. Looking the first member up finds nothing at all, so
    // the check is on the GROUP's prelude naming the other member rather than on a
    // second lookup.
    const grouped = ruleBlocks(css, '.os-rail-search__kbd').filter(
      (r) => declarations(r.body).display === 'none',
    )
    // Two rules in the sheet hide it — one in the ultra-compact tier's own
    // top-level rule, one in this band — so the one this test means is selected by
    // BAND MEMBERSHIP rather than by position. Taking `[0]` would pick whichever
    // the sheet happens to declare first and then assert about the wrong band.
    const inBand = grouped.filter(
      (r) => innermostBlock(atRuleBlocks(css, '@container'), r.start)?.prelude === band.prelude,
    )
    expect(
      inBand.length,
      'the one-column band must hide the kbd hint, or the 2.25rem circle shows a slash',
    ).toBe(1)
    expect(
      inBand[0].prelude,
      'the placeholder and the kbd hint are hidden by one grouped rule; a band that ' +
        'hid only the kbd would leave the word "Search" inside a 2.25rem circle',
    ).toContain('.os-rail-search__input')
  })

  it('keeps the expanded search row intact at two or more columns', () => {
    // The band's ceiling must sit below the two-column detent's container inline
    // size, or a 2-col rail would collapse the row too. A RELATION, so the ladder
    // can be re-tuned without this becoming a second copy of it.
    const ceiling = widthRange(oneColBand().prelude).max
    expect(ceiling).toBeGreaterThan(0)
    expect(ceiling).toBeLessThan(TWO_COL_RAIL_WIDTH)
  })

  it('band ceiling is above the one-column detent, because it tracks the pill', () => {
    // #2005: the obvious move — move this band's ceiling with the detent — is
    // wrong, and only a sweep could show it. This band's job is "the expanded
    // text-field pill does not fit here", and the pill's requirement is a
    // different quantity from the pinned grid's. Measured in real Chromium
    // against the built stylesheet, sweeping every whole pixel, the widest
    // overflowing pill is 121px of rail; the 2.25rem-search band that used to
    // admit the 118px detent is what the pill needed, and moving it down to the
    // narrowed 112px detent pushed rail widths 113..119 out of the circle form
    // and into the pill, widening a pre-existing 2px overflow hole into an 8px
    // one.
    //
    // So the ceiling is asserted to be ABOVE the detent — the relation that
    // distinguishes "bounded by the pill" from "bounded by the detent", and the
    // mistake this file would otherwise have repeated on the next re-tune.
    const ceiling = widthRange(oneColBand().prelude).max!
    expect(ceiling).toBeGreaterThan(ONE_COL_RAIL_WIDTH)
  })

  it('guards the geometry chain the ceiling and the detent are both derived from', () => {
    // The four terms of `railWidthForColumns`, as the exported constants — so a
    // change to any of them is visible here rather than silently moving every
    // width in the ladder. The margin is 18 rather than the 24 it was before
    // #2005, which took the 6px out of THIS term and not out of the tile track.
    expect(FAV_TILE_TRACK_PX).toBe(84)
    expect(FAV_GRID_MARGIN_PX).toBe(18)
    expect(RAIL_CHROME_PX).toBe(10)
    expect(ONE_COL_RAIL_WIDTH).toBe(FAV_TILE_TRACK_PX + FAV_GRID_MARGIN_PX + RAIL_CHROME_PX)
  })
})
