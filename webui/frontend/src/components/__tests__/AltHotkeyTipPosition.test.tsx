import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import {
  declaration,
  declarations,
  ruleBlocks,
  unconditionalRule,
} from '../../lib/__tests__/helpers/cssRules'

describe('Alt Hotkey Tip Position (REQ-182)', () => {
  it('positions .os-fav-tile__shortcut at the top-right of favourite card', () => {
    const cssPath = path.resolve(__dirname, '../../index.css')
    const css = fs.readFileSync(cssPath, 'utf-8')
    const match = css.match(/\.os-fav-tile__shortcut\s*\{([^}]+)\}/)
    expect(match).not.toBeNull()
    const ruleBody = match![1]

    expect(ruleBody).toMatch(/top:\s*0\.\d+rem/)
    expect(ruleBody).not.toMatch(/bottom:/)
    expect(ruleBody).toMatch(/right:\s*0\.\d+rem/)
    expect(ruleBody).toMatch(/z-index:\s*10/)

    expect(css).toContain('.os-fav-tile:hover .os-fav-tile__shortcut')
    expect(css).not.toContain('.os-fav-tile:focus-within .os-fav-tile__shortcut')
  })

  /* ── the two assertions below replaced #691's corner contract ───────────
   *
   * #579 held the role badge in the tile's top-RIGHT corner and #691 moved it to
   * the top-LEFT, both absolutely positioned. That made the ⌥N hint and the
   * badge two occupants of one top edge, which is what the next two tests used
   * to police: "opposite corners", and "hover moves nothing, because the other
   * corner is the hint's".
   *
   * The role now reads UNDER the name, in the tile's own flow, so the top edge
   * has exactly one tenant — the hint. The properties those tests protected are
   * asserted in the form the new layout can keep: the hint's corner is its own,
   * and NO rule in the sheet relates the hint to the badge at all, which is a
   * stronger statement than "the two corners do not overlap". The overlap itself
   * is a layout question and is measured in Chromium by
   * `scripts/measure-pinned-role-row.mjs`; jsdom boxes are all zero-sized, so an
   * overlap assertion here would pass without meaning anything. */

  it('the pinned role badge takes no corner, so the hint owns the top edge alone', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf-8')
    const badge = declarations(unconditionalRule(css, '.os-fav-tile__badge'))
    // Nothing offsets the badge: not from the left (as #691 had it), not from
    // the right (as #579 had it), and not centred over the avatar either.
    for (const prop of ['position', 'top', 'left', 'right', 'transform']) {
      expect(badge[prop], `unexpected \`${prop}\` on .os-fav-tile__badge`).toBeUndefined()
    }
    // The hint is unmoved: it is still the top-right occupant, on hover only.
    expect(declaration(css, '.os-fav-tile__shortcut', 'top')).toMatch(/^0\./)
    expect(declaration(css, '.os-fav-tile__shortcut', 'right')).toMatch(/^0\./)
  })

  it('#713 (superseded by the in-flow role): no rule moves the badge, and only the avatar-only hide pairs it with the hint', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf-8')
    const blocks = ruleBlocks(css, '.os-fav-tile__badge')

    // (a) The old `:hover:has(.os-fav-tile__shortcut) .os-fav-tile__badge` slide
    // and the `:has(.os-fav-tile__attention) .os-fav-tile__badge` offset existed
    // only because the two boxes shared a corner. No rule keyed on a STATE of the
    // tile may mention the badge at all, so neither can return under a selector
    // this file has not heard of.
    const stateKeyed = blocks
      .map((block) => block.prelude)
      .filter((prelude) => /:hover|:focus|:has\(/.test(prelude))
    expect(stateKeyed).toEqual([])

    // (b) The one rule that legitimately mentions the hint alongside the badge is
    // the avatar-only hide, which hides BOTH and the name with them. It must
    // declare nothing but `display`, or the pairing stops being a hide.
    const withHint = blocks.filter((block) => block.prelude.includes('.os-fav-tile__shortcut'))
    expect(withHint).toHaveLength(1)
    expect(withHint[0].prelude).toContain('.os-fav-tile__name')
    expect(declarations(withHint[0].body)).toEqual({ display: 'none' })

    // (c) …and with (a) and (b) true there is nothing left to offset, which is
    // what "hover moves nothing" became once nothing moves.
    const offenders: string[] = []
    for (const block of blocks) {
      const declared = declarations(block.body)
      for (const prop of ['position', 'top', 'left', 'right', 'bottom', 'transform']) {
        if (declared[prop] !== undefined) offenders.push(`${block.prelude} { ${prop} }`)
      }
    }
    expect(offenders).toEqual([])
  })
})
