/**
 * #2053 — the separator's rule, as PARSED CSS.
 *
 * Why a stylesheet test exists at all
 * -----------------------------------
 * `chatTimeSeparators` no longer renders a duration, so the row has to render as
 * a rule or it renders as nothing — and "nothing" is invisible in jsdom, which
 * has no layout engine and never applies `index.css` at all. The rendered-DOM
 * assertions in `ChatMessageList.timeSeparators1923` prove the row exists and
 * carries its accessible name; they cannot see a single declaration. So the
 * geometry claim needs its own half, and both halves are needed: a CSS rule with
 * no component is a rule nothing draws, and a component with no rule is a row
 * with no height.
 *
 * What is asserted here is parsed, not read. `helpers/cssRules` brace-matches a
 * rule body and refuses a prefix match, so `.os-chat-time-separator` inside
 * `.os-chat-time-separator > time` cannot satisfy a lookup for the former. Every
 * value below is a DECLARATION read out of its own rule, which is the thing that
 * can be wrong; a substring of `index.css` would also be satisfied by the
 * comment right above the rule, and a substring of the comment is what this
 * change is mostly made of.
 */
import { describe, expect, it } from 'vitest'
import {
  declarations,
  declaration,
  readCssSource,
  rule,
  ruleBlocks,
  selectors,
} from './helpers/cssRules'

const css = readCssSource()

describe('the separator is the rule', () => {
  it('draws its own border, so a pause still looks like a pause', () => {
    // The line is the whole point of keeping the row. Without a border the row
    // has no height and the separator is indistinguishable from a blank line in
    // the transcript — which is the "remove the words, remove the line" outcome
    // the issue rules out.
    const border = declaration(css, '.os-chat-time-separator', 'border-top')
    expect(border, 'the separator draws no border of its own').toMatch(/1px solid/)
  })

  it('is that border and nothing else, so it is a full-width rule and not a pill', () => {
    // A box that keeps `.os-chat-status`'s padding and gap is a bordered band
    // with the hairlines still flanking an empty middle — the two-dashes-with-a-
    // gap shape, which reads as a rendering fault rather than as a pause. Zeroing
    // both is what makes it one continuous line.
    const decls = declarations(rule(css, '.os-chat-time-separator'))
    expect(decls.padding).toBe('0')
    expect(decls.gap).toBe('0')
  })

  it('suppresses the two hairlines that exist to flank a label', () => {
    // `.os-chat-status::before` / `::after` draw a rule either side of the
    // status text. With no text they are two short dashes with a gap between
    // them, so they are switched off here and the border above takes over. One
    // rule, both pseudo-elements: suppressing only one would leave a dash.
    const blocks = ruleBlocks(css, '.os-chat-time-separator::after')
    expect(blocks, 'the flanking hairlines are not suppressed').toHaveLength(1)
    expect(blocks[0].prelude).toContain('.os-chat-time-separator::before')
    expect(blocks[0].prelude).toContain('.os-chat-time-separator::after')
    expect(declarations(blocks[0].body).content).toBe('none')
  })

  it('has a positive height of its own only as a border, and space around it', () => {
    // `height: 0` is what collapses the flex line to the border; the margins
    // carry the breathing room the padding used to. A negative or zero margin
    // would weld the rule onto the message above it.
    const decls = declarations(rule(css, '.os-chat-time-separator'))
    expect(decls.height).toBe('0')
    expect(decls['margin-top']).toMatch(/[1-9]/)
    expect(decls['margin-bottom']).toBe(decls['margin-top'])
  })

  it('keeps the row unselectable, now that it holds no text to quote', () => {
    // The reason the rule was restated rather than inherited: there is no text to
    // copy, but a drag across the rule must not start a transcript selection.
    expect(declaration(css, '.os-chat-time-separator', 'user-select')).toBe('none')
  })
})

describe('the rule is legible in both schemes without a second palette', () => {
  it('takes its colour from a token, not a literal', () => {
    // A raw hex here would be a colour that is right in one scheme and wrong in
    // the other, and there is no second rule to catch it.
    const decls = declarations(rule(css, '.os-chat-time-separator'))
    for (const prop of ['color', 'border-top']) {
      const value = decls[prop]
      expect(value, `${prop} is unset`).toBeDefined()
      expect(value, `${prop} hard-codes a colour: ${value}`).not.toMatch(/#|rgb\(|hsl\(/)
      expect(value, `${prop} is not derived from --color-base-content: ${value}`).toContain(
        'var(--color-base-content)',
      )
    }
  })

  it('is drawn in the same ink as the status hairlines it sits among', () => {
    // One ink for one class of chrome. A separator that is a visibly different
    // weight from the day marker beside it reads as a different kind of object
    // rather than the same kind at a different moment.
    const separatorInk = declarations(rule(css, '.os-chat-time-separator'))['border-top']
    const statusInk = declarations(
      rule(css, '.os-chat-status::after'),
    )['border-top']
    expect(statusInk, 'the status hairlines no longer declare a border-top').toBeDefined()
    expect(separatorInk).toBe(statusInk)
  })
})

describe('the label-shaped styles are gone with the label', () => {
  it('no longer styles a label wrapper that is not rendered', () => {
    // The row dropped its `<span>`, so a rule for `> span > time` is dead CSS
    // that still reads like a live contract. Its removal is the assertion.
    expect(
      selectors(css).filter((selector) => selector.includes('.os-chat-time-separator > span')),
      'a stale label-wrapper rule for the separator is still in the sheet',
    ).toEqual([])
  })
})
