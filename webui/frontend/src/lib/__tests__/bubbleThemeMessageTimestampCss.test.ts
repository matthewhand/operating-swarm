/**
 * The clock's own styling, as PARSED CSS.
 *
 * Why a stylesheet half exists for a change made in TypeScript
 * -----------------------------------------------------------
 * `showTimestamp` decides whether the element is rendered, and that decision is
 * asserted as rendered structure in `BubbleThemeMessageTimestamp`. What no DOM
 * assertion can see is the other half: the rule that REVEALS a clock, and the
 * rule that keeps the header-slot clock hidden. jsdom never applies
 * `index.css`, so both are facts about the sheet, and both are asserted here and
 * again in `tests/unit/test_bubble_theme_message_timestamp_css.py` — two
 * engines, because neither can see the other.
 *
 * Each claim below is a DECLARATION read out of its own brace-matched rule body
 * by `helpers/cssRules`, never a substring of the file: a needle would also be
 * satisfied by the comment above the rule, and by the same value under an
 * unrelated selector.
 *
 * The claims:
 *
 *   1. A clock in the meta/header slot stays hidden. That slot is still rendered
 *      — it is where the "edited" hint lives — so this rule is the only thing
 *      between a theme whose placement is `above` and a clock on every message.
 *   2. No theme-scoped rule reveals a clock either. Claim 1 alone is satisfiable
 *      by a sheet that also contains a higher-specificity rule putting the clock
 *      back under one named theme, so the negative is asserted too.
 *   3. The rule that does reveal a clock is placement-scoped and takes its ink
 *      from a token, so the theme that prints a time reads the same in both
 *      colour schemes rather than needing a second palette.
 *   4. The inline clock keeps tabular figures — a log column whose digits shift
 *      as the minutes change is not a column.
 *   5. Nothing about a clock animates, so `prefers-reduced-motion` has nothing
 *      to switch off. A clock is the one piece of chrome that looks like it
 *      wants a tick-in, which is why it is stated rather than left to review.
 */
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  declaration,
  declarations,
  readCssSource,
  rule,
  selectors,
} from './helpers/cssRules'

const css = readCssSource()
/** The rule that reveals a clock, keyed on placement rather than on theme. */
const PLACED = '.os-chat-transcript[data-timestamp-placement="inline"]'
const REVEALED = `${PLACED} .os-bubble-time`
const REVEALED_SLOT = `${PLACED} .os-bubble-time-inline`

describe('a clock in the header slot stays hidden', () => {
  it('is display:none on the meta slot, in every theme', () => {
    expect(declaration(css, '.os-bubble-meta .os-bubble-time', 'display')).toBe('none')
  })

  it('is not re-revealed by any theme-scoped rule', () => {
    // The negative half of claim 1. A theme-scoped rule may set a clock's
    // geometry (the simple theme places one in a grid column), but it may not
    // make one visible: the only rule allowed to reveal a clock is the
    // placement-scoped one above, and a theme that renders one declares it.
    const offenders = selectors(css).filter(
      (selector) =>
        selector.includes('.os-bubble-time') &&
        selector.includes('[data-bubble-theme') &&
        declaration(css, selector, 'display') !== undefined,
    )
    expect(
      offenders,
      `a theme-scoped rule sets display on a clock: ${offenders.join(' | ')}`,
    ).toEqual([])
  })
})

describe('the clock the IRC theme keeps is legible in both schemes', () => {
  it('is revealed by a placement-scoped rule, in flow at normal weight', () => {
    const decls = declarations(rule(css, REVEALED))
    expect(decls.display).toBe('inline')
    expect(decls['font-weight']).toBe('400')
  })

  it('takes its ink from a token, so neither scheme needs a second palette', () => {
    const color = declarations(rule(css, REVEALED)).color
    expect(color, 'the revealed clock declares no colour').toBeDefined()
    expect(color, `the clock hard-codes a colour: ${color}`).not.toMatch(/#|rgb\(|hsl\(/)
    expect(color, `the clock is not derived from --color-base-content: ${color}`).toContain(
      'var(--color-base-content)',
    )
  })

  it('keeps its digits in columns with tabular figures, ordered ahead of the text', () => {
    const slot = declarations(rule(css, REVEALED_SLOT))
    expect(slot['font-variant-numeric']).toBe('tabular-nums')
    expect(slot.order).toBe('-1')
    expect(slot.flex).toBe('0 0 auto')
  })

  it('declares no motion anywhere on a clock, so reduced-motion has nothing to switch off', () => {
    const clockSelectors = selectors(css).filter((selector) => selector.includes('.os-bubble-time'))
    expect(clockSelectors.length, 'no rule styles a clock at all').toBeGreaterThan(0)
    for (const selector of clockSelectors) {
      const decls = declarations(rule(css, selector))
      for (const prop of ['animation', 'transition', 'animation-name', 'transition-duration']) {
        expect(
          decls[prop],
          `${selector} animates (${prop}: ${decls[prop]}) — a clock has nothing to animate`,
        ).toBeUndefined()
      }
    }
    // And no keyframes are defined for one, which is the other way a clock could
    // start moving: a rule that animates nothing of its own and borrows a
    // named animation from elsewhere.
    const clockKeyframes = atRuleBlocks(css, '@keyframes')
      .map((block) => block.prelude)
      .filter((prelude) => /bubble|clock|time/i.test(prelude))
    expect(clockKeyframes, `keyframes exist for a clock: ${clockKeyframes.join(' | ')}`).toEqual(
      [],
    )
  })
})