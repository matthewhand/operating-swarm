/** #1917 paint-server, token, and reduced-motion authoring safeguards.
 * Actual rendered geometry, glyph treatment, contrast, keyboard focus and
 * hit targets are asserted by the registered measured Chromium gate.
 * Keep these three unique checks until equivalent browser contracts exist.
 */
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  declarations,
  readCssSource,
  ruleBodies,
} from '../../lib/__tests__/helpers/cssRules'

const css = readCssSource()
const BARE = '.os-jump-btn'
const PILL = '.os-new-pill'
const PILL_JUMP = '.os-new-pill__jump'

/** Every body declared for any of the jump controls, band-scoped or not. */
function allJumpBodies(): Array<{ selector: string; body: string }> {
  const out: Array<{ selector: string; body: string }> = []
  for (const selector of [BARE, PILL, PILL_JUMP, `${PILL_JUMP} svg`]) {
    for (const body of ruleBodies(css, selector)) out.push({ selector, body })
  }
  for (const block of atRuleBlocks(css)) {
    for (const selector of [BARE, PILL, PILL_JUMP, `${PILL_JUMP} svg`]) {
      for (const body of ruleBodies(block.body, selector)) out.push({ selector, body })
    }
  }
  return out
}

describe('#1917 the scroll-jump controls are quiet', () => {
  it('self-contains the gradient, so the arrow cannot paint flat through a broken reference', () => {
    // A `url(#id)` fill is a reference, and a reference to a gradient that is
    // never declared paints as if the rule were absent — which is the flat arrow,
    // arriving through a different route. A CSS `linear-gradient` keyword needs
    // no declaration, so the check is conditional on which form is used.
    const usesPaintServer = allJumpBodies().some(({ body }) => {
      const props = declarations(body)
      return ['fill', 'stroke'].some((prop) => props[prop]?.includes('url(#'))
    })
    if (!usesPaintServer) return
    const declares = /linearGradient|radialGradient/.test(css)
    expect(
      declares,
      'the chevron references a paint server that is never declared — it would paint flat',
    ).toBe(true)
  })

  it('keeps the badge on a surface of its own, so the contrast has something to read against', () => {
    // Criterion 3. A badge over the transcript inherits whatever is behind it —
    // a bubble, a code block, a dark rail — so "the badge stays legible" is not
    // a property of the badge's own colour. It needs an opaque-enough surface of
    // its own, and that has to be a THEME TOKEN: a raw hex would be a light-mode
    // regression waiting to happen, and this file's neighbours all use tokens.
    const pillBodies = ruleBodies(css, PILL)
    expect(pillBodies.length, `${PILL} has no rule, so the badge has no surface to be legible against`).toBeGreaterThan(0)
    const surfaces = pillBodies
      .map((body) => declarations(body))
      .map((props) => props['background-color'] ?? props['background'] ?? props.background)
      .filter((v): v is string => Boolean(v))
    expect(surfaces.length, `${PILL} paints no background`).toBeGreaterThan(0)
    for (const value of surfaces) {
      expect(value, `${PILL} background: ${value} is a raw hex, not a theme token`).not.toMatch(/#[0-9a-f]{3,8}/iu)
      expect(value, `${PILL} background: ${value} is fully transparent, so the badge inherits the transcript`).not.toMatch(
        /rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/u,
      )
    }
  })

  it('honours prefers-reduced-motion on the one motion it has', () => {
    // The controls' only movement is the chevron's nudge, if any. Asserted as a
    // requirement rather than a hope: a transition added later without this guard
    // is a regression, and the absence of the guard is invisible in jsdom.
    const reduced = atRuleBlocks(css, '@media').filter((b) =>
      /prefers-reduced-motion\s*:\s*reduce/u.test(b.prelude),
    )
    const guarded = reduced.some((b) => /transition\s*:\s*none/u.test(b.body))
    // The sheet has a global guard today; this asserts it keeps existing, and
    // that the jump controls do not opt OUT of it with their own transition.
    expect(guarded, 'the sheet has no prefers-reduced-motion guard for transitions').toBe(true)
    const optOut = allJumpBodies().filter(({ body }) => {
      const value = declarations(body).transition
      return Boolean(value) && value !== 'none'
    })
    expect(
      optOut,
      `the jump controls declare their own transition with no local guard: ${optOut.map((o) => o.selector).join(', ')}`,
    ).toEqual([])
  })

})
