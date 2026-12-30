/**
 * #2059 — the chooser's stylesheet half.
 *
 * The component test proves the DOM; this file proves what the sheet DECLARES,
 * because the three properties that decide whether this control works on a phone
 * at 1.5x text are all cascade questions jsdom cannot ask:
 *
 *   - the machine name wraps instead of ellipsising;
 *   - the list is bounded, so a longer configured set cannot push Save out of
 *     the sheet;
 *   - the roving focus ring exists on a `div[role=option]`, which no button
 *     utility styles.
 *
 * Read through the parsed helpers (never a substring needle: `index.css` has
 * thirty `white-space` declarations and thousands of rules), and pinned per
 * property so a re-tuned VALUE is red while a reformat is not.
 */
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  declaration,
  declarations,
  innermostBlock,
  readCssSource,
  ruleBodies,
  ruleBlocks,
} from '../../lib/__tests__/helpers/cssRules'

const NAME = '.os-sandbox-chooser__name'
const LIST = '.os-sandbox-chooser__list'
const OPTION_FOCUS = '.os-sandbox-chooser [role="option"]:focus-visible'

describe('#2059 sandbox chooser CSS', () => {
  it('wraps the machine name rather than single-lining it', () => {
    const css = readCssSource()
    // `anywhere`, not `break-word`: only `anywhere` also collapses min-content,
    // so the name can break inside the flex column instead of setting a
    // min-content floor the row cannot honour. A machine label has no spaces in
    // it, so this is the difference between wrapping and not.
    expect(declaration(css, NAME, 'overflow-wrap')).toBe('anywhere')
    expect(declaration(css, NAME, 'white-space')).toBeUndefined()
    expect(declaration(css, NAME, 'text-overflow')).toBeUndefined()
  })

  it('bounds the list so a longer configured set cannot push Save out of the sheet', () => {
    const css = readCssSource()
    expect(declaration(css, LIST, 'overflow-y')).toBe('auto')
    const ceiling = declaration(css, LIST, 'max-block-size')
    expect(ceiling).toBeDefined()
    // `rem`, not `px`: the ceiling is about how much of the sheet the list may
    // take, and that has to grow with the operator's text size. `font_scale`
    // does not reach web text on the device, which is why the 1.5x cases are
    // measured with a 24px root — so a px ceiling is exactly the wrong unit.
    expect(ceiling).toMatch(/rem$/)
  })

  it('gives a keyboard ring to the roving focus on an option', () => {
    const css = readCssSource()
    const outline = declaration(css, OPTION_FOCUS, 'outline')
    expect(outline).toBeDefined()
    // A token, so the ring is legible in BOTH schemes and one screenshot cannot
    // prove it. `tests/unit/test_badge_field_css_1901.py` asserts the two
    // schemes define this token differently; this asserts the rule uses it.
    expect(outline).toContain('var(--color-primary)')
    expect(declaration(css, OPTION_FOCUS, 'outline-offset')).toBeDefined()
  })

  it('declares no text size, so 1.0x and 1.5x text are the same control', () => {
    // `font_scale` provably does not reach web text on the device, so the
    // 1.5x coverage in `measure:ci` is Chromium against a 24px root. What makes
    // that coverage mean anything for these rules is that none of them pins a
    // text size: the box grows with the text instead of clipping it.
    const css = readCssSource()
    for (const selector of [NAME, LIST, OPTION_FOCUS]) {
      const decls = declarations(ruleBodies(css, selector)[0])
      for (const prop of ['font-size', 'line-height', 'font-family', 'letter-spacing']) {
        expect(decls[prop], `${selector} must not declare ${prop}`).toBeUndefined()
      }
    }
  })

  it('declares no raw hex and no motion', () => {
    // No hex: colour comes from tokens, so both schemes read it. No transition
    // or animation: there is then nothing here for `prefers-reduced-motion` to
    // have to switch off, and no way for one to be added without this going red.
    const css = readCssSource()
    for (const selector of [NAME, LIST, OPTION_FOCUS]) {
      const body = ruleBodies(css, selector)[0]
      expect(body, `${selector} has no rule`).toBeDefined()
      expect(body).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      const decls = declarations(body)
      expect(decls.transition).toBeUndefined()
      expect(decls['transition-property']).toBeUndefined()
      expect(decls.animation).toBeUndefined()
      expect(decls['animation-name']).toBeUndefined()
    }
  })

  it('keeps its three rules out of the at-rule bands', () => {
    // A re-declaration inside a media query or container band can outrank an
    // unlayered rule by source order alone, and a band is exactly where somebody
    // reaches for when a control "looks wrong at one width". The positive
    // control is that bands exist at all — otherwise this test would pass on an
    // empty scan.
    const css = readCssSource()
    const bands = atRuleBlocks(css)
    expect(bands.length).toBeGreaterThan(0)
    for (const selector of [NAME, LIST, OPTION_FOCUS]) {
      const blocks = ruleBlocks(css, selector)
      expect(blocks.length, `${selector} has no rule`).toBeGreaterThan(0)
      for (const block of blocks) {
        expect(
          innermostBlock(bands, block.start),
          `${selector} sits inside an at-rule band — retune the base rule instead`,
        ).toBeUndefined()
      }
    }
  })
})