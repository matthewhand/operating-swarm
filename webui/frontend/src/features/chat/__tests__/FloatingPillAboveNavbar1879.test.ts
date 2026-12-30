/**
 * #1879 — the floating agent badge floats ABOVE the top navbar, not inside it.
 *
 * What "above" has to mean, and why most of it is not a number:
 *
 *   1. it overlaps the navbar        — vertical geometry, below;
 *   2. the navbar does not clip it   — nothing between badge and pane clips;
 *   3. it does not participate in the navbar's stacking context.
 *
 * (3) is the one that cannot be reached by editing a z-index. `.os-chat-header`
 * is `position: relative; z-index: 30` AND carries #1701's `backdrop-filter`,
 * so it is a stacking context, and a stacking context traps every descendant:
 * a `z-index` on the badge was only ever compared with the band's other
 * children. That is why the badge could hang *below* the navbar and never
 * float *over* it, and why #1719 had to fix the band's level rather than the
 * badge's. So (3) is settled in the DOM — the badge is a sibling of the band,
 * asserted in `FloatingPillAboveNavbar1879.test.tsx` — and what this file
 * settles is that the CSS does not undo it and does not pay for it with the
 * one level that is load-bearing.
 *
 * #1719's band keeps its 30 and `.os-rail-resizer` keeps its 50. What the badge
 * needs is a level that is decisive in exactly one direction: above the band
 * (to paint over the glass) and below the resizer (whose hit-zone deliberately
 * overlaps this pane). Everything here is read through the parsed helpers in
 * `lib/__tests__/helpers/cssRules` — this sheet is ~6,400 lines and declares
 * `position`, `z-index` and `overflow` hundreds of times, so a needle for any
 * of them would pass on an unrelated rule and fail on the right one.
 */
import { describe, expect, it } from 'vitest'
import {
  declaration,
  declarationIn,
  declarations,
  readCssSource,
  rule,
  ruleBodies,
} from '../../../lib/__tests__/helpers/cssRules'

const css = readCssSource()

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)'
const NARROW = '@media (max-width: 639px)'

const band = declarations(rule(css, '.os-chat-header'))
const layer = declarations(rule(css, '.os-chat-header__layer'))
const badge = declarations(rule(css, '.os-agent-pill'))

/**
 * `prop` on `selector`, scanning EVERY rule the sheet declares for it.
 * `declaration` reads the first body, which is only the winning one for
 * selectors the sheet declares once — and `:root` and
 * `.os-chat-header__controls` are each declared twice, the second body carrying
 * the declaration under test.
 */
function declarationAcross(selector: string, prop: string): string | undefined {
  for (const body of ruleBodies(css, selector)) {
    const value = declarations(body)[prop.toLowerCase()]
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * Collapse the whitespace a reformat is allowed to introduce, INCLUDING the
 * spaces the declaration parser leaves inside `calc( … )`. The comparison that
 * uses it is still exact — this only makes a pretty-printer's line breaks
 * irrelevant, it does not accept a different expression. The same helper, with
 * the same contract, is in `ChatHeader.badgeFreeSpace2118.test.tsx`, which pins
 * the phone half of this same clamp.
 */
function normalise(value: string | undefined): string {
  return (value || '')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim()
}

/**
 * A custom property's value, read out of the rules `declarations()` was pointed
 * at. The helper's property pattern is `^-?[a-z][a-z0-9-]*$`, which rejects
 * `--custom` on purpose (it is there to keep pseudo-class text in a selector
 * from parsing as a declaration), so a token like `--os-top-chrome-h` has no
 * parsed accessor at all.
 *
 * Scoped the same way the helper scopes everything else — to the brace-matched
 * bodies of ONE selector, with comments stripped first — rather than searched
 * for as a needle across the sheet. The issue numbers in this file's comments
 * are hex-digit runs after a `#`, so an unstripped scan would match a comment.
 */
function customProperty(name: string, selector = ':root'): string | undefined {
  for (const body of ruleBodies(css, selector)) {
    const flat = body.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ')
    const match = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`).exec(flat)
    if (match) return match[1].trim()
  }
  return undefined
}

/** Properties that create a stacking context WITHOUT being positioned-then-indexed. */
const TRAPS = [
  'backdrop-filter',
  'filter',
  'transform',
  'perspective',
  'mix-blend-mode',
  'isolation',
  'will-change',
  'contain',
  'mask',
  'clip-path',
]

/** Properties that clip an overflowing descendant (a focus ring, a flyout). */
const CLIPPERS = ['overflow', 'contain', 'clip-path', 'mask', 'filter']

describe('#1879 the badge leaves the navbar band, and the band keeps everything', () => {
  it('reads as a plain box the badge can anchor to, not a stacking context', () => {
    // A layer that is NOT a stacking context is the whole trick: the badge's
    // level and the band's level then compete side by side in the pane, instead
    // of the badge's being trapped under the band's #1719 level. Give this
    // element a `z-index` (or a filter, or a transform) and the trap comes
    // straight back, which is why the absence is asserted and not just the
    // presence of `position`.
    expect(layer.position, '.os-chat-header__layer must be the badge\'s containing block').toBe('relative')
    expect(layer['z-index'], 'a z-index here would make the layer a stacking context and re-trap the badge').toBeUndefined()
    expect(TRAPS.filter((prop) => layer[prop])).toEqual([])
  })

  it('declares the layer exactly once, so there is one box to reason about', () => {
    expect(ruleBodies(css, '.os-chat-header__layer')).toHaveLength(1)
  })

  it("leaves the band's level and stacking resolution exactly as they were", () => {
    expect(band.position).toBe('relative')
    expect(band['z-index']).toBe('30')
    // The band carried one stacking trigger — the `backdrop-filter` its glass tint
    // needed — and now carries NONE: the band paints no background, and the tint
    // moved to the top-right icon cluster's box. The context the badge has to
    // escape is created by the band's own level, which is what the two assertions
    // above pin. A trigger coming back would trap descendants again for nothing.
    expect(TRAPS.filter((prop) => band[prop])).toEqual([])
  })

  it('keeps the badge above the transcript and the band above the rail resizer', () => {
    const bandLevel = Number(band['z-index'])
    const badgeLevel = Number(badge['z-index'])
    const resizer = Number(declarations(rule(css, '.os-rail-resizer'))['z-index'])

    // #1719, restated for a badge that is no longer the band's descendant: what
    // must stay above the transcript is the BADGE (it is the clickable thing),
    // and the transcript must not have been lifted past it to get there.
    const transcript = declaration(css, '.os-chat-transcript', 'z-index')
    expect(transcript === undefined || Number(transcript) < badgeLevel).toBe(true)
    expect(transcript === undefined || Number(transcript) < bandLevel).toBe(true)

    // The band's own guard, unchanged: the rail's resize handle deliberately
    // overlaps this pane (#1147/#1309), so nothing raised here may outrank it.
    expect(bandLevel).toBeLessThan(resizer)
    expect(resizer).toBe(50)
    // …and the badge, which now sits one level ABOVE the band, must not outrank
    // it either. This is the assertion that stops the fix from being "raise the
    // badge until the overlay wins", which breaks rail dragging.
    expect(badgeLevel).toBeLessThan(resizer)
    // …and below the fixed chat overlays, the other layer documented as having
    // to keep winning over this pane.
    expect(badgeLevel).toBeLessThan(Number(declarations(rule(css, '.os-routing-sheet'))['z-index']))

    // The badge is the band's PEER, so it has to clear the band to paint over
    // the glass. One above is the smallest such offset.
    expect(badgeLevel).toBeGreaterThan(bandLevel)
  })

  it('keeps every descendant of the band from claiming the badge\'s job', () => {
    // #1719's own rule: no descendant rule may try to solve layering by
    // indexing itself, because a descendant's level cannot leave the band's
    // context. `.os-chat-header .os-agent-pill` is in the list deliberately —
    // after #1879 it matches nothing, and a rule that reintroduced the nesting
    // would re-trap the badge without anyone noticing the selector is dead.
    for (const selector of [
      '.os-chat-header .os-agent-pill',
      '.os-chat-header__identity',
      '.os-chat-header__controls',
      '.os-chat-header__meter',
    ]) {
      expect(
        declaration(css, selector, 'z-index'),
        `${selector} must not index itself: a descendant cannot leave the band's context`,
      ).toBeUndefined()
    }
  })
})

describe('#1879 the badge actually overlaps the navbar', () => {
  it('anchors its vertical centre on the navbar\'s bottom edge, not below it', () => {
    // `top: calc(100% + 0.5rem)` was the defect: it pinned the badge's TOP just
    // past the band's bottom, so the badge hung entirely BELOW the chrome and
    // could never overlap it at any width. Anchoring on the bottom edge and
    // translating back by half its own height puts the badge's CENTRE on the
    // edge: half over the glass, half below it.
    expect(badge.top).toBe('var(--os-top-chrome-h)')
    expect(badge.transform).toContain('-50%')
    // Still centred horizontally — the centring has to survive the extra axis.
    expect(badge.left).toBe('50%')
  })

  it('anchors on the same token the band\'s height comes from, so the edge tracks', () => {
    // Not a coincidence and not a number: the band's HEIGHT and the badge's
    // ANCHOR consume the same token, so a theme that changes the top chrome
    // height moves both together and the overlap stays at half instead of the
    // badge sliding off the edge. Asserted as "the same token on both sides"
    // plus "the token exists", because the overlap only holds if they cannot
    // drift apart.
    expect(customProperty('--os-top-chrome-h')).toBeTruthy()
    expect(band.height).toBe('var(--os-top-chrome-h)')
    expect(badge.top).toBe('var(--os-top-chrome-h)')
  })

  it('stays in the pane\'s own coordinate system, never fixed to the viewport', () => {
    // A `fixed` badge is centred on the VIEWPORT, not on the chat pane, so it
    // drifts off the pane the moment the rail is resized or collapsed and ends
    // up over another seat or over the rail. `absolute` inside the pane's layer
    // cannot drift, and keeps the band\'s own scroll/retract behaviour.
    expect(badge.position).toBe('absolute')
    for (const body of ruleBodies(css, '.os-agent-pill')) {
      expect(declarations(body).position, 'no .os-agent-pill rule may re-fix the badge').not.toBe('fixed')
    }
  })

  it('clips nothing between the badge and the pane, so its focus ring stays whole', () => {
    // The avatar button's focus ring is a `box-shadow` painted 2px OUTSIDE its
    // border box, so it is exactly the thing an ancestor's `overflow` would eat.
    // The badge no longer has the band to hide behind, and its new layer has to
    // not reintroduce the hazard.
    for (const [name, decls] of [
      ['.os-chat-header__layer', layer],
      ['.os-agent-pill', badge],
    ] as const) {
      expect(CLIPPERS.filter((prop) => decls[prop]), `${name} clips the badge`).toEqual([])
    }
    // #445's invariant on the band: it clips nothing either.
    expect(band.overflow, '#445: the band must keep clipping nothing').toBeUndefined()
  })

  it('keeps the focus ring itself declared on the badge\'s controls', () => {
    expect(declarations(rule(css, '.os-agent-pill:focus-within'))['border-color']).toBeTruthy()
    const avatarRing = declarations(rule(css, '.os-chat-header__avatar-btn:focus-visible'))
    expect(avatarRing['box-shadow'], 'the avatar focus ring must still be drawn').toBeTruthy()
  })

  it('cannot reflow the navbar, because it is out of the band\'s flow', () => {
    expect(badge.position).toBe('absolute')
    expect(band.height, '#560: the band\'s height is pinned, not content-driven').toBe('var(--os-top-chrome-h)')
    expect(declaration(css, '.os-chat-header__layer', 'height')).toBeUndefined()
  })

  it('stays clear of the navbar\'s own controls: centred, clamped, and end-flushed beside it', () => {
    // The chain that keeps the navbar clickable under a badge that now overlaps
    // it, all four links of it:
    //   the band's items sit at opposite ends (`space-between`),
    //   the controls cluster is pushed to the end (`margin-left: auto`),
    //   the badge is centred on the pane (`left: 50%` + translateX(-50%)),
    //   and the badge is clamped so it cannot reach either edge.
    // Any one of them alone would be arguable; together a badge that wide can
    // only ever land on the band's empty middle.
    expect(band['justify-content']).toBe('space-between')
    expect(declarationAcross('.os-chat-header__controls', 'margin-left')).toBe('auto')
    expect(badge.left).toBe('50%')
    expect(badge.transform).toContain('translate(-50%')
    // The clamp is PINNED WHOLE, and it grew two terms since it was first
    // written. `100% - 2rem` only says the badge cannot reach the PANE's edge;
    // it says nothing about the band's own controls, which are end-flushed and
    // grow with the seat's capabilities, the text scale and the rail. Measured
    // at 768x1024 / `tablet` / 1.5x text with the real switchers, the cluster
    // reached 456px of a 768px pane, so a pane-centred badge's right edge landed
    // at 501.40px — 45.4px over the agent picker, which therefore could not be
    // pressed at all. The two added terms bound each HALF of the badge by the
    // free space on that side of the pane centre, from the two edges the app
    // already publishes (`lib/navbarClusterExtent.ts`), and both fall back to
    // `100%` so nothing is clamped when nothing has been measured.
    expect(normalise(badge['max-width'])).toBe(
      'min(26rem, calc(100% - 2rem), calc(2 * max(0px, var(--os-navbar-cluster-inset, 100%) - 50%) - 2 * var(--os-agent-pill-free-gap, 0.25rem)), calc(2 * max(0px, 50% - var(--os-navbar-band-left-end, 0px)) - 2 * var(--os-agent-pill-free-gap, 0.25rem)))',
    )
    expect(badge.width).toBe('max-content')
  })

  it('narrows that clamp further on a phone, where the band is busiest', () => {
    expect(declarationIn(css, '.os-agent-pill', 'max-width', NARROW)).toContain('100% - 1rem')
  })
})

describe('#1879 the badge retracts with the band instead of floating over nothing', () => {
  it('carries the same signal the band does, so neither can move alone', () => {
    // While it was a CHILD of the band, `.os-chat-header--hidden` retracted it
    // for free. As a sibling it has to be told, or scrolling the transcript
    // slides the navbar away and leaves the badge floating over the transcript
    // with no navbar under it.
    expect(declarationIn(css, '.os-agent-pill--retracted', 'opacity', NARROW)).toBe('0')
    expect(declarationIn(css, '.os-agent-pill--retracted', 'pointer-events', NARROW)).toBe('none')
    // The band's own retraction is unchanged, so the two cannot drift apart.
    expect(declarationIn(css, '.os-chat-header--hidden', 'opacity', NARROW)).toBe('0')
    expect(declarationIn(css, '.os-chat-header--hidden', 'pointer-events', NARROW)).toBe('none')
  })

  it('slides the badge clear of the viewport rather than just fading it', () => {
    // Opacity alone leaves an invisible badge sitting over the transcript's
    // first row. The slide is `-100% - the chrome height`: its own height plus
    // the band it was overlapping.
    const transform = declarationIn(css, '.os-agent-pill--retracted', 'transform', NARROW)
    expect(transform).toContain('-100%')
    expect(transform).toContain('--os-top-chrome-h')
    expect(transform).toContain('-50%')
  })

  it('switches the badge\'s motion off under prefers-reduced-motion', () => {
    // The badge's only non-colour movement is the retraction above, so this is
    // the rule that decides whether a badge over the navbar ever animates. The
    // band's own guard is checked here too, since the two now have separate
    // rules and only half of the pair being guarded would be a regression.
    expect(declarationIn(css, '.os-agent-pill', 'transition', REDUCED_MOTION)).toBe('none')
    expect(declarationIn(css, '.os-chat-header', 'transition', REDUCED_MOTION)).toBe('none')
    // …and the transition it switches off really does include the motion.
    expect(declarations(rule(css, '.os-agent-pill')).transition).toContain('transform')
    expect(declarations(rule(css, '.os-agent-pill')).transition).toContain('opacity')
  })
})

/**
 * Properties that can carry a COLOUR. `border-radius` is deliberately not in
 * this list: it starts with "border" and paints nothing, so a loose
 * `border.*` match would demand a theme token from a length.
 */
const PAINTS = new Set([
  'color',
  'background',
  'background-color',
  'border',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'box-shadow',
  'outline',
  'outline-color',
  'fill',
  'stroke',
])

const PAINTED_RULES = [
  '.os-agent-pill',
  '.os-agent-pill:hover',
  '.os-agent-pill:focus-within',
  ".os-agent-pill[data-empty='true']",
  '.os-agent-pill__placeholder',
]
/** Rules the badge owns that legitimately paint no colour of their own. */
const UNPAINTED_RULES = ['.os-agent-pill__actions', '.os-navbar-edit-btn']

describe('#1879 the badge is themed, in both colour schemes', () => {
  it('paints from theme tokens, never a raw colour literal', () => {
    // AGENTS.md. Checked across EVERY rule the badge owns, not just the base
    // one: a hover that fell back to a literal would look right in one scheme
    // and wrong in the other, and the base rule is the one nobody re-reads.
    for (const selector of PAINTED_RULES) {
      const body = declarations(rule(css, selector))
      expect(Object.keys(body), `${selector} declares nothing`).not.toHaveLength(0)
      const painted = Object.entries(body).filter(([prop]) => PAINTS.has(prop))
      expect(painted.length, `${selector} paints nothing`).toBeGreaterThan(0)
      for (const [prop, value] of painted) {
        // `none` is the removal of a paint, not a colour choice — the inert
        // no-seat badge dropping its shadow is still token-driven.
        if (value === 'none') continue
        expect(value, `${selector} { ${prop} } must come from a theme token`).toContain('var(--')
      }
    }
    // The action cluster and the glyph buttons paint nothing of their own, but
    // they are still checked for literals: a `color` added to either without a
    // token is the same regression, one rule further out.
    for (const selector of UNPAINTED_RULES) {
      const body = declarations(rule(css, selector))
      expect(Object.keys(body), `${selector} declares nothing`).not.toHaveLength(0)
      for (const [prop, value] of Object.entries(body)) {
        if (!PAINTS.has(prop) || value === 'none') continue
        expect(value, `${selector} { ${prop} } must come from a theme token`).toContain('var(--')
      }
      // And nothing in the rule reaches for a literal. Scanned over the PARSED
      // declarations, not the raw body text: `rule()` returns comments with the
      // body, and every comment in this sheet carries an issue number, which is
      // a run of hex digits after a `#` and would trip the pattern on text that
      // paints nothing.
      const values = Object.values(body).join('; ')
      expect(values, `${selector} uses a raw colour`).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/)
    }
  })

  it('keeps the surfaces the badge needs legible over the glass it now covers', () => {
    // It overlaps the band's own translucent background now, so its own
    // background has to be at least as opaque as it was when it hung over the
    // transcript — an under-strength mix would let the chrome read through the
    // badge. 92% is the #1676 value and is asserted as a floor, not a constant.
    const mix = /color-mix\(in srgb, var\(--color-base-100\) (\d+)%/.exec(badge.background || '')
    expect(mix, 'the badge background must be a base-100 mix').not.toBeNull()
    expect(Number(mix![1])).toBeGreaterThanOrEqual(92)
    // Hover goes fully opaque, so the badge is never glass-on-glass.
    expect(declarations(rule(css, '.os-agent-pill:hover')).background).toBe('var(--color-base-100)')
  })
})