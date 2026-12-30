/**
 * The composer paints no keyboard-shortcut chip, in CSS or in markup.
 *
 * This file used to be three raw source-substring assertions over a 6,400-line
 * `index.css`: a regex for a legacy rule, a `toMatch` loop for two
 * `data-testid` selectors, and a `text.slice` block scan. All three are the
 * canonical rotted shape this repo already has helpers for — they break on a
 * reformat and pass on any unrelated rule that happens to declare the same
 * property, and `index.css` declares `opacity: 1` in several rules, so the bare
 * needle could not tell the composer's from anything else's.
 *
 * The three rules they guarded are gone with the hints: the permanent slot, the
 * `opacity: 0` base, and the testid-scoped hover/focus-within reveal. So the
 * contract is now an ABSENCE, and `declaration()` returns `undefined` for an
 * absent declaration — absence is assertable without a needle.
 */
import { describe, expect, it } from 'vitest'
import { declaration, declarationIn, readCssSource, selectors } from '../../lib/__tests__/helpers/cssRules'

const css = () => readCssSource()

describe('no composer shortcut-chip CSS survives', () => {
  it('no selector in the sheet names the hint chip or its slot', () => {
    const survivors = selectors(css()).filter((selector) => selector.includes('os-composer__hint'))
    expect(survivors).toEqual([])
  })

  it('the hint glyph rule and its slot reservation are gone', () => {
    const sheet = css()
    expect(declaration(sheet, '.os-composer__hint', 'opacity')).toBeUndefined()
    expect(declaration(sheet, '.os-composer__hint', 'background')).toBeUndefined()
    // The slot carried a permanent `min-width: 2.1rem` — 33.6px of composer
    // width reserved for a glyph that only appeared on hover.
    expect(declaration(sheet, '.os-composer__hint-slot', 'min-width')).toBeUndefined()
    expect(declaration(sheet, '.os-composer__hint-slot', 'display')).toBeUndefined()
  })

  it('the legacy reveal-everything rule cannot come back', () => {
    // `.os-composer:hover .os-composer__hint { opacity: 1 }` revealed every
    // hint at once, including the aria-hidden placeholder, so hovering an empty
    // composer with no queue showed a ⏎ that did nothing. Nothing renders
    // `.os-composer__hint` any more, so this asserts the rule stays absent
    // rather than matching a specific old string.
    expect(declarationIn(css(), '.os-composer:hover .os-composer__hint', 'opacity', '.os-composer:hover')).toBeUndefined()
    expect(declarationIn(css(), '.os-composer:focus-within .os-composer__hint', 'opacity', '.os-composer:focus-within')).toBeUndefined()
  })

  it('the reveal is not re-introduced under a renamed slot', () => {
    // The old reveal keyed on `data-testid`, which is why it needed a source
    // needle to assert. Keyed on a class instead, it would be findable — and
    // findable means a later edit can catch it. Assert the class-keyed form is
    // absent from every `.os-composer` descendant selector.
    const offenders = selectors(css()).filter(
      (selector) =>
        selector.startsWith('.os-composer') &&
        /composer-hint|clear-hint|send-hint/.test(selector),
    )
    expect(offenders).toEqual([])
  })
})
