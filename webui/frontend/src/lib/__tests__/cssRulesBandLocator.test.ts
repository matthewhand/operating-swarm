/**
 * The band locator in `helpers/cssRules` — the one way a test finds a
 * responsive band.
 *
 * Why this exists
 * ---------------
 * Two rail tests each want "the rules at the one-column detent". One of them
 * found the band by copying its condition text and slicing to the brace:
 *
 * ```ts
 * const start = INDEX_CSS.indexOf('@container (max-width: 118px)')
 * ```
 *
 * When the band was re-tuned from that ceiling to the range
 * `(min-width: 89px) and (max-width: 117px)`, the *old text still existed* on a
 * neighbouring band, so `indexOf` returned a real offset pointing at the wrong
 * block. The test did not crash and did not read as missing — it asserted
 * against a neighbour's declarations. A locator that cannot fail loudly is the
 * defect these helpers exist to remove, so the locator gets its own test.
 *
 * The other failure mode is a band that is renamed or deleted outright:
 * `indexOf` returns -1 and `slice(-1, …)` yields a one-character "band" that no
 * assertion can distinguish from a real one.
 */
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  innermostBlock,
  ruleBlocks,
  widthRange,
} from './helpers/cssRules'

const SHEET = `
.a { color: red; }
.a:hover { color: pink; }
.a--wide { color: blue; }
/* @container (max-width: 999px) { .decoy { order: 9; } } */
@media (min-width: 320px) {
  .b { color: blue; }
  @supports (display: grid) {
    .c { color: green; }
  }
}
@container (max-width: 118px) {
  .d { color: teal; }
  .grouped, .e { color: navy; }
}
@container (min-width: 89px) and (max-width: 117px) {
  .f { order: -1; }
}
`

describe('atRuleBlocks', () => {
  it('brace-matches each at-rule body whole, including nested rules', () => {
    const media = atRuleBlocks(SHEET, '@media')[0]
    // `.c` lives two braces deep; a slice to the first `}` would lose it.
    expect(media.body).toContain('.c { color: green; }')
    expect(atRuleBlocks(SHEET, '@media')[0].prelude).toBe('@media (min-width: 320px)')
  })

  it('finds every container band, not just the first', () => {
    expect(atRuleBlocks(SHEET, '@container').map((b) => b.prelude)).toEqual([
      '@container (max-width: 118px)',
      '@container (min-width: 89px) and (max-width: 117px)',
    ])
  })

  it('skips an at-rule that only appears inside a comment', () => {
    // The decoy carries a plausible condition on the first line of its comment.
    // A substring locator would happily return it as a band.
    expect(atRuleBlocks(SHEET).some((b) => b.prelude.includes('999px'))).toBe(false)
  })

  it('restricts to one at-rule name when asked', () => {
    const names = atRuleBlocks(SHEET).map((b) => /^@[\w-]+/.exec(b.prelude)![0])
    expect(names).toContain('@media')
    expect(names).toContain('@container')
    expect(names).toContain('@supports')
    expect(atRuleBlocks(SHEET, '@supports')).toHaveLength(1)
  })
})

describe('ruleBlocks', () => {
  it('carries the offsets that make containment answerable', () => {
    const block = ruleBlocks(SHEET, '.f')[0]
    expect(block.prelude).toBe('.f')
    expect(block.body).toBe(' order: -1; ')
    expect(SHEET.slice(block.start, block.end)).toBe('.f { order: -1; }')
  })

  it('reads a grouped selector as one body per comma part', () => {
    const grouped = ruleBlocks(SHEET, '.grouped')
    expect(grouped).toHaveLength(1)
    expect(grouped[0].body).toBe(' color: navy; ')
  })

  it('rejects a selector that is only a prefix of a longer one', () => {
    // `.a` is a real rule here, and also a prefix of `.a:hover` and `.a--wide`.
    // A substring locator would return all three; a whole-compound read returns
    // exactly the one.
    expect(ruleBlocks(SHEET, '.a')).toHaveLength(1)
    expect(ruleBlocks(SHEET, '.a')[0].body).toBe(' color: red; ')
    // `.z` exists nowhere, which is what makes "not found" distinguishable
    // from "found a neighbour".
    expect(ruleBlocks(SHEET, '.z')).toHaveLength(0)
    expect(ruleBlocks(SHEET, '.b')).toHaveLength(1)
  })
})

describe('innermostBlock', () => {
  it('names the at-rule that encloses a rule', () => {
    const containers = atRuleBlocks(SHEET, '@container')
    const f = ruleBlocks(SHEET, '.f')[0]
    expect(innermostBlock(containers, f.start)?.prelude).toBe(
      '@container (min-width: 89px) and (max-width: 117px)',
    )
  })

  it('returns the tightest enclosure, not the outermost', () => {
    // `.c` sits inside @supports inside @media.
    const c = ruleBlocks(SHEET, '.c')[0]
    expect(innermostBlock(atRuleBlocks(SHEET), c.start)?.prelude).toBe('@supports (display: grid)')
  })

  it('returns undefined when the offset is outside every block', () => {
    expect(innermostBlock(atRuleBlocks(SHEET), 0)).toBeUndefined()
  })
})

describe('widthRange', () => {
  it('reads a ceiling', () => {
    expect(widthRange('@container (max-width: 118px)')).toEqual({ max: 118 })
  })

  it('reads a range', () => {
    expect(widthRange('@container (min-width: 89px) and (max-width: 117px)')).toEqual({
      min: 89,
      max: 117,
    })
  })

  it('resolves rem against the 16px root', () => {
    expect(widthRange('@container (max-width: 9rem)')).toEqual({ max: 144 })
    expect(widthRange('@container (min-width: 15rem)')).toEqual({ min: 240 })
  })

  it('is empty for a condition that bounds no width', () => {
    expect(widthRange('@media print')).toEqual({})
    expect(widthRange('@container (orientation: landscape)')).toEqual({})
  })
})