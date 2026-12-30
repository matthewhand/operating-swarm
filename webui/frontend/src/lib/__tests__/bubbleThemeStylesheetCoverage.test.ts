/**
 * Every registered bubble theme is exercised by the stylesheet — including the
 * one the transcript defaults to.
 *
 * The failure this exists to prevent is a test that reports green about a theme
 * it never looked at. An earlier check looped `['irc', 'speech']`, looked each
 * one up in `index.css`, and `continue`d when `indexOf` returned `-1` — so a
 * theme with no rule under its attribute produced a pass, not a failure. An
 * absence was being laundered into a green result, which is the one thing a
 * stylesheet guard must never do: "the theme stopped being styled" and "the
 * theme is styled correctly" have to be distinguishable, and only a hard
 * failure tells them apart.
 *
 * So the order here is deliberate and is the whole contract:
 *
 *   1. assert the theme IS in the sheet — a missing theme FAILS;
 *   2. only then assert the property it must not gain.
 *
 * There is no early return, no `.skip`, and no `continue` between them. A theme
 * legitimately has no `.chat-bubble` rule of its own — the width lives in the
 * shared transcript rules, and `speech` in particular only customises the
 * avatar anchor and the stop-slot offset — and that is a real pass, because
 * step 1 has already proved the theme is styled at all. What must not happen is
 * step 2 being reached for a theme that is not there.
 *
 * The sheet is parsed, not grepped. `index.css` is ~6,400 lines and declares
 * `max-width` in 67 places, so a bare needle for `max-width` — or for
 * `data-bubble-theme="speech"` — could not tell this contract from any other
 * rule's. `ruleBodies` brace-matches each body so a nested `@media` /
 * `@container` / `@keyframes` block is read whole, and `declarations`
 * normalises whitespace, so reformatting the sheet is not a failure while a
 * different *value* still is.
 *
 * Both halves are falsifiable, and were:
 *   - delete the speech rules from `index.css` → the two presence tests and the
 *     width loop go red, naming `speech`;
 *   - give the irc `.chat-bubble` rule a `max-width: 46rem !important` → the
 *     width test goes red naming that rule.
 * The second probe is why `rulesForTheme` reads every body of a repeated
 * prelude rather than the first: irc spells `.chat-bubble` twice, and the first
 * of those bodies is a tail-flattening reset with no `max-width` at all, so a
 * first-body-only reader reports the clean sheet forever.
 */
import { describe, expect, it } from 'vitest'
import { declarations, readCssSource, ruleBodies, selectors } from './helpers/cssRules'
import { BUBBLE_THEMES, DEFAULT_BUBBLE_THEME } from '../bubbleTheme'

/**
 * Every rule body in the sheet whose prelude scopes itself to
 * `data-bubble-theme=<themeId>`, with each body parsed into declarations.
 *
 * Both quote styles count: the sheet already carries `[data-bubble-theme="irc"]`
 * and `[data-bubble-theme='irc']` for the same theme, and CSS treats them as the
 * same attribute selector, so a re-quote is not a loss of styling.
 *
 * `selectors` walks the sheet and returns each prelude in source order, and a
 * prelude can appear more than once — the irc theme has TWO rules spelled
 * `.os-chat-transcript[data-bubble-theme="irc"] .chat-bubble`, a tail-flattening
 * reset and the flex/width rule. `ruleBodies` returns one body per occurrence, so
 * ALL of them are read: taking only the first would have examined the reset and
 * never the `max-width`, which is precisely the declaration under test.
 *
 * `ruleBodies` also rejects a selector that is merely a PREFIX of a longer one
 * (`.chat-bubble` inside `.chat-bubble::before`), so a grouped prelude is read as
 * the single rule it really is.
 */
function rulesForTheme(css: string, themeId: string) {
  const attr = new RegExp(`data-bubble-theme\\s*=\\s*["']${themeId}["']`)
  const out: Array<{ prelude: string; decls: Record<string, string> }> = []
  const seen = new Set<string>()
  for (const prelude of selectors(css)) {
    if (!attr.test(prelude)) continue
    ruleBodies(css, prelude).forEach((body, nth) => {
      // `selectors` reports a prelude once per rule, and `ruleBodies` returns
      // every occurrence of it, so the same (prelude, body) pair arrives twice.
      // Dedupe on the pair so a failure names the offending rule, not a count.
      const key = `${nth}\x1f${prelude}`
      if (seen.has(key)) return
      seen.add(key)
      out.push({ prelude: prelude.trim(), decls: declarations(body) })
    })
  }
  return out
}

/** The subset of a theme's rules that touch the bubble box itself. */
function bubbleBoxRules(css: string, themeId: string) {
  return rulesForTheme(css, themeId).filter(({ prelude }) => prelude.includes('.chat-bubble'))
}

/**
 * Is this a `max-width` value in absolute rem — the thing a bubble must not
 * have, because it truncates a long line mid-sentence at a fixed measure?
 *
 * `!important` is stripped first: the irc rule already ends with
 * `max-width: 100% !important`, so a suffix-sensitive test would have read that
 * as "not a width at all" and quietly stopped comparing it.
 */
function isAbsoluteRemWidth(value: string): boolean {
  return /(^|\s)(-?[\d.]+rem)\s*(!important)?$/i.test(value.trim())
}

const css = readCssSource()

describe('bubble themes are styled, not silently skipped', () => {
  it('the default theme is one the registry knows', () => {
    // If the default could name a theme that is not registered, every check
    // below would be answering about a theme that does not exist.
    expect(BUBBLE_THEMES).toContain(DEFAULT_BUBBLE_THEME)
  })

  it('speech — the default — is scoped by its own attribute in the sheet', () => {
    // The specific absence the old loop skipped over. Asserted on its own, with
    // no `continue` and nothing downstream, so that dropping the theme's rules
    // from `index.css` is a failure rather than a quietly shorter loop.
    const rules = rulesForTheme(css, DEFAULT_BUBBLE_THEME)
    expect(rules.length, 'the default bubble theme has no rules in index.css').toBeGreaterThan(0)
    for (const { prelude } of rules) {
      expect(
        prelude.includes('.os-chat-transcript'),
        `${prelude} claims the theme without scoping to the transcript`,
      ).toBe(true)
    }
  })

  it('every registered theme has at least one rule scoped by its attribute', () => {
    // Looped WITHOUT a skip: a theme absent from the sheet fails here, before
    // any property assertion can quietly pass over it.
    const unstyled = BUBBLE_THEMES.filter(
      (id) => rulesForTheme(css, id).length === 0,
    )
    expect(unstyled, 'registered bubble themes with no rule in index.css').toEqual([])
  })
})

describe('no theme gains an absolute bubble max-width', () => {
  it('a rem max-width on a themed .chat-bubble rule is a failure, theme by theme', () => {
    const offenders: string[] = []
    for (const id of BUBBLE_THEMES) {
      // Presence first, for every theme, so the property scan below cannot be
      // reached for a theme the sheet does not describe.
      expect(
        rulesForTheme(css, id).length,
        `${id} must be styled before its widths can be checked`,
      ).toBeGreaterThan(0)

      for (const { prelude, decls } of bubbleBoxRules(css, id)) {
        const width = decls['max-width']
        if (width && isAbsoluteRemWidth(width)) {
          offenders.push(`${prelude} -> max-width: ${width}`)
        }
      }
    }
    expect(offenders, 'bubble widths are fluid; a rem max-width here truncates long lines').toEqual(
      [],
    )
  })

  it('the check is not vacuous: the other themes do own a .chat-bubble rule', () => {
    // Proves the loop above actually inspects real rules. Without this the
    // offender list would be empty simply because `bubbleBoxRules` matches
    // nothing, which is the same shape of false green this file is about.
    const withBubbleRules = BUBBLE_THEMES.filter(
      (id) => bubbleBoxRules(css, id).length > 0,
    )
    expect(withBubbleRules.length).toBeGreaterThan(0)
    expect(withBubbleRules).toContain('irc')
    expect(withBubbleRules).toContain('simple')
  })
})