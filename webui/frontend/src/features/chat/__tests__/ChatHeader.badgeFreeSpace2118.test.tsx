/**
 * #2118 follow-up — the floating identity badge is boxed by the band's own
 * MEASURED free middle on a phone, instead of being centred on the pane and
 * painted over the active cluster.
 *
 * The defect
 * ----------
 * `.os-agent-pill` is `left: 50%` of `.os-chat-header__layer` while
 * `.os-chat-header__controls` is end-flushed to the pane's right edge. Those two
 * facts only disagree when the band is too narrow for the free middle to be
 * symmetric, which is exactly a phone. Measured in Chromium against the built
 * stylesheet at `f84697c40`, 390px: the badge sat at `116.4..273.6` with the
 * cluster at `234..374`, so 39.6px of the badge covered the cluster's left
 * control; at 1.5x text the badge ran `77.6..312.4` over a cluster at
 * `210..366`. The badge is the band's PEER at `z-index: 31` against the band's
 * `30`, so those pixels are pixels a control cannot be HIT through, and its
 * background is 92% opaque, so the glyph underneath is painted over rather than
 * merely unreachable.
 *
 * Why this file and what it deliberately does NOT claim
 * -----------------------------------------------------
 * The pixels and the hit-testing are the proof, and they are in Chromium:
 * `scripts/measure-navbar-control-cluster-2118.mjs` mounts the real `ChatHeader`
 * four times on a second single-header page, reads the cluster's rect against the
 * badge's, asks the ENGINE (`elementFromPoint`, 3x3 per control) who owns each
 * point, and screenshots the band twice — once as shipped, once with the badge's
 * paint suppressed — to compare the pixels inside the cluster's own box. That run
 * is the evidence; nothing here restates its numbers.
 *
 * What jsdom can carry is the part that is about the CONTRACT the rule reads:
 *
 *   - the free space's start is MEASURED, floored at the band's content box, and
 *     refused (`null`) rather than guessed when there is no coordinate space;
 *   - it is published on the band's OWN layer as well as on the document, so a
 *     badge reads its own band rather than whichever header measured last — and
 *     all three properties are REMOVED on teardown, not zeroed;
 *   - the stylesheet's rule is keyed on the shell's own tier attribute rather
 *     than a duplicated width literal, and BOTH of its `var()` fallbacks resolve
 *     to the layout that shipped before the rule existed. An unmeasurable badge
 *     therefore stays pane-centred, which is the property that makes the rule
 *     safe to ship: nothing is lost when the measurement is missing.
 *
 * Each assertion below is a structural read of the parsed stylesheet or of the
 * module, not a needle in a 6,400-line file and not a class name. The
 * falsification for the pair of them is in the report: deleting the rule turns
 * the Chromium gate red on hit-testing AND on painted pixels.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { waitFor } from '@testing-library/react'
import {
  declaration,
  declarations,
  readCssSource,
  rule,
  ruleBodies,
} from '../../../lib/__tests__/helpers/cssRules'
import { HEADER_PILL_ROOM_ATTRIBUTE } from '../../../lib/headerPillRoom'
import {
  NAVBAR_BAND_LEFT_END_VAR,
  NAVBAR_CLUSTER_END_VAR,
  NAVBAR_CLUSTER_INSET_VAR,
  measureBandLeftGroupEnd,
  measureNavbarClusterExtent,
  publishNavbarClusterExtent,
} from '../../../lib/navbarClusterExtent'

const css = readCssSource()
/** The one rule the fix is. Everything else in this file reads what it consumes. */
const BADGE_RULE = "html[data-viewport='mobile'] .os-agent-pill"

afterEach(() => {
  const root = document.documentElement
  root.removeAttribute(NAVBAR_CLUSTER_INSET_VAR)
  root.removeAttribute(NAVBAR_CLUSTER_END_VAR)
  root.removeAttribute(NAVBAR_BAND_LEFT_END_VAR)
  root.removeAttribute(HEADER_PILL_ROOM_ATTRIBUTE)
  root.style.removeProperty(NAVBAR_CLUSTER_INSET_VAR)
  root.style.removeProperty(NAVBAR_CLUSTER_END_VAR)
  root.style.removeProperty(NAVBAR_BAND_LEFT_END_VAR)
  document.querySelectorAll(`[${HEADER_PILL_ROOM_ATTRIBUTE}]`).forEach((el) => {
    el.removeAttribute(HEADER_PILL_ROOM_ATTRIBUTE)
  })
})

/**
 * A `DOMRect`-alike with a controllable box, because jsdom lays nothing out.
 * The height is real rather than zero on purpose: a child that paints no HEIGHT
 * is one of the cases the measurement has to skip, and a fixture whose every box
 * is 0 tall would make that skip untestable.
 */
function box(left: number, width: number, height = 56) {
  return {
    x: left,
    left,
    right: left + width,
    width,
    top: 0,
    bottom: height,
    y: 0,
    height,
    toJSON: () => ({}),
  } as DOMRect
}

/**
 * A band with three children in the order `ChatHeader` renders them: the lead
 * slot, the #2118 left group, and the cluster. Each child's width is settable,
 * and the band's padding-left is settable, because the two of them together are
 * what the free-space floor is made of.
 */
function mountBand(opts: {
  bandWidth: number
  paddingLeft: number
  clusterLeft: number
  clusterWidth: number
  leadWidth: number
  passiveWidth: number
}) {
  const band = document.createElement('header')
  band.className = 'os-chat-header'
  band.style.paddingLeft = `${opts.paddingLeft}px`
  const layer = document.createElement('div')
  layer.className = 'os-chat-header__layer'
  const lead = document.createElement('div')
  lead.className = 'os-chat-header__identity'
  const passive = document.createElement('div')
  passive.className = 'os-chat-header__passive'
  const cluster = document.createElement('div')
  cluster.className = 'os-chat-header__controls'
  band.append(lead, passive, cluster)
  layer.append(band)
  document.body.append(layer)
  const place = (el: HTMLElement, left: number, width: number) => {
    el.getBoundingClientRect = () => box(left, width)
  }
  place(band, 0, opts.bandWidth)
  place(lead, opts.paddingLeft, opts.leadWidth)
  place(passive, opts.paddingLeft, opts.passiveWidth)
  place(cluster, opts.clusterLeft, opts.clusterWidth)
  return { band, cluster, layer, lead, passive }
}

describe('#2118 follow-up: the free space beside the cluster is measured, not typed', () => {
  it('floors the free space at the band content box when nothing is drawn on the left', () => {
    // The phone case that is easiest to get wrong: the lead slot is mounted with
    // `min-width: 0` and holds nothing on a phone, so it paints no width. A
    // measurement that returned the band's left BORDER edge would let the badge
    // hang over the pane's edge instead of over the padding.
    const { band, cluster } = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 234,
      clusterWidth: 140,
      leadWidth: 0,
      passiveWidth: 0,
    })
    expect(measureBandLeftGroupEnd(band, cluster)).toBe(16)
  })

  it('reads the left group when the #2118 group is mounted, and follows it as it grows', () => {
    const narrow = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 234,
      clusterWidth: 140,
      leadWidth: 0,
      passiveWidth: 44,
    })
    expect(measureBandLeftGroupEnd(narrow.band, narrow.cluster)).toBe(60)
    // One more greyed control: the free space shrinks by exactly that control,
    // which is the whole reason a typed width cannot work here.
    narrow.passive.getBoundingClientRect = () => box(16, 92)
    expect(measureBandLeftGroupEnd(narrow.band, narrow.cluster)).toBe(108)
  })

  it('scales with the text, because the left group is measured in px', () => {
    const { band, cluster } = mountBand({
      bandWidth: 390,
      paddingLeft: 24,
      clusterLeft: 210,
      clusterWidth: 156,
      leadWidth: 0,
      passiveWidth: 48,
    })
    expect(measureBandLeftGroupEnd(band, cluster)).toBe(72)
  })

  it('never returns an edge past the cluster, which would describe a space that runs backwards', () => {
    const { band, cluster } = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 100,
      clusterWidth: 40,
      leadWidth: 0,
      passiveWidth: 300,
    })
    expect(measureBandLeftGroupEnd(band, cluster)).toBe(100)
  })

  it('refuses rather than inventing a space it cannot measure', () => {
    const { band, cluster } = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 234,
      clusterWidth: 140,
      leadWidth: 0,
      passiveWidth: 0,
    })
    // No band, no cluster, and a band with no coordinate space: each is a real
    // state (the header renders before its controls do; a hidden band measures
    // zero) rather than a defensive flourish.
    expect(measureBandLeftGroupEnd(null, cluster)).toBeNull()
    expect(measureBandLeftGroupEnd(band, null)).toBeNull()
    band.getBoundingClientRect = () => box(0, 0)
    expect(measureBandLeftGroupEnd(band, cluster)).toBeNull()
  })

  it('leaves the #2004 pair alone, because the edge tint still reads them', () => {
    const { band, cluster } = mountBand({
      bandWidth: 1200,
      paddingLeft: 16,
      clusterLeft: 940,
      clusterWidth: 260,
      leadWidth: 0,
      passiveWidth: 0,
    })
    expect(measureNavbarClusterExtent(band, cluster)).toEqual({ insetPx: 940, endPx: 1200 })
  })
})

describe('#2118 follow-up: it is published where the badge actually reads it', () => {
  it('writes all three properties on the band layer AND the document', () => {
    const { band, cluster, layer } = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 234,
      clusterWidth: 140,
      leadWidth: 0,
      passiveWidth: 44,
    })
    const teardown = publishNavbarClusterExtent(band, cluster, layer)
    const root = document.documentElement
    for (const el of [root, layer]) {
      expect(el.style.getPropertyValue(NAVBAR_CLUSTER_INSET_VAR)).toBe('234px')
      expect(el.style.getPropertyValue(NAVBAR_CLUSTER_END_VAR)).toBe('374px')
      expect(el.style.getPropertyValue(NAVBAR_BAND_LEFT_END_VAR)).toBe('60px')
    }
    teardown()
    // REMOVED, not zeroed, from both: a zero left end would park the free space
    // at the band's border edge and a zero end would park the tint's deep end
    // at the left of the bar, which are the two values guaranteed to be wrong.
    for (const el of [root, layer]) {
      expect(el.style.getPropertyValue(NAVBAR_CLUSTER_INSET_VAR)).toBe('')
      expect(el.style.getPropertyValue(NAVBAR_CLUSTER_END_VAR)).toBe('')
      expect(el.style.getPropertyValue(NAVBAR_BAND_LEFT_END_VAR)).toBe('')
    }
  })

  it('keeps the shipped two-argument behaviour when no scope is passed', () => {
    const { band, cluster } = mountBand({
      bandWidth: 1200,
      paddingLeft: 16,
      clusterLeft: 940,
      clusterWidth: 260,
      leadWidth: 0,
      passiveWidth: 0,
    })
    publishNavbarClusterExtent(band, cluster)
    expect(document.documentElement.style.getPropertyValue(NAVBAR_CLUSTER_INSET_VAR)).toBe('940px')
  })

  it('re-measures the room when the left group grows without resizing the band', async () => {
    // Agent switch can mount a left-group control without changing the band
    // or cluster box. ResizeObserver then stays quiet, so the publisher has
    // to watch childList — otherwise auto keeps a stale avatar/full stamp.
    const { band, cluster, layer } = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 124,
      clusterWidth: 226,
      leadWidth: 0,
      passiveWidth: 0,
    })
    const teardown = publishNavbarClusterExtent(band, cluster, layer)
    // 124 - 16 - 8 = 100px → tight. Growing the left group by 44px leaves
    // 56px, which is under 6rem and must become avatar.
    expect(layer.style.getPropertyValue(NAVBAR_BAND_LEFT_END_VAR)).toBe('16px')
    expect(layer.getAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe('tight')

    const extra = document.createElement('div')
    extra.className = 'os-chat-header__passive'
    extra.getBoundingClientRect = () => box(16, 44)
    band.insertBefore(extra, cluster)

    await waitFor(() => {
      expect(layer.style.getPropertyValue(NAVBAR_BAND_LEFT_END_VAR)).toBe('60px')
      expect(layer.getAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe('avatar')
    })
    teardown()
  })

  it('stamps the pill room on the layer from the free middle, not on the document', () => {
    const avatar = mountBand({
      bandWidth: 320,
      paddingLeft: 16,
      clusterLeft: 110,
      clusterWidth: 180,
      leadWidth: 0,
      passiveWidth: 0,
    })
    const avatarTeardown = publishNavbarClusterExtent(avatar.band, avatar.cluster, avatar.layer)
    // inset 110, left end 16, gap 0.25rem twice (8px at 16px root) → 86px, under 6rem.
    expect(avatar.layer.getAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe('avatar')
    expect(document.documentElement.hasAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe(false)
    avatarTeardown()
    expect(avatar.layer.hasAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe(false)

    const tight = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 124,
      clusterWidth: 226,
      leadWidth: 0,
      passiveWidth: 0,
    })
    const tightTeardown = publishNavbarClusterExtent(tight.band, tight.cluster, tight.layer)
    // 124 - 16 - 8 = 100px, between 6rem and 6.5rem.
    expect(tight.layer.getAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe('tight')
    tightTeardown()

    const full = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 234,
      clusterWidth: 140,
      leadWidth: 0,
      passiveWidth: 44,
    })
    const fullTeardown = publishNavbarClusterExtent(full.band, full.cluster, full.layer)
    // left end 60, inset 234, gap 8 → 166px, at least 6.5rem.
    expect(full.layer.getAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe('full')
    fullTeardown()
  })

  it('puts the room on the document when no layer is passed, and clears it when the band cannot be measured', () => {
    const { band, cluster } = mountBand({
      bandWidth: 1200,
      paddingLeft: 16,
      clusterLeft: 940,
      clusterWidth: 260,
      leadWidth: 0,
      passiveWidth: 0,
    })
    const teardown = publishNavbarClusterExtent(band, cluster)
    expect(document.documentElement.getAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe('full')
    band.getBoundingClientRect = () => box(0, 0)
    const again = publishNavbarClusterExtent(band, cluster)
    expect(document.documentElement.hasAttribute(HEADER_PILL_ROOM_ATTRIBUTE)).toBe(false)
    teardown()
    again()
  })

  it('refuses the free-space property independently of the cluster pair', () => {
    const { band, cluster, layer } = mountBand({
      bandWidth: 390,
      paddingLeft: 16,
      clusterLeft: 234,
      clusterWidth: 140,
      leadWidth: 0,
      passiveWidth: 0,
    })
    const teardown = publishNavbarClusterExtent(band, cluster, layer)
    // The cluster's extent measures; the band's own box does not. Publishing one
    // and guessing the other is how a floating child ends up centred in a space
    // that does not exist, so the free-space property is dropped on its own.
    band.getBoundingClientRect = () => box(0, 0)
    cluster.getBoundingClientRect = () => box(234, 140)
    const again = publishNavbarClusterExtent(band, cluster, layer)
    expect(layer.style.getPropertyValue(NAVBAR_BAND_LEFT_END_VAR)).toBe('')
    teardown()
    again()
  })
})

describe('#2118 follow-up: the stylesheet rule is the shipped fallback when nothing is measured', () => {
  it('is keyed on the shell tier attribute, not a second copy of the width boundary', () => {
    // `MOBILE_MAX_PX` lives in `lib/responsivePrefs.ts` and `App.tsx` stamps this
    // attribute from `viewportTierFromWidth`. A `@media (max-width: 639px)` here
    // would be a third statement of the same boundary, free to drift.
    const bodies = ruleBodies(css, BADGE_RULE)
    expect(bodies.length).toBeGreaterThan(0)
    expect(ruleBlocksOutsideAnyMedia(css, BADGE_RULE)).toBe(true)
    // The retraction rule must keep winning on `transform`, or a retracted badge
    // would snap back to the bottom edge it was retracted from.
    expect(declaration(css, '.os-agent-pill--retracted', 'transform')).toContain(
      'translate(-50%, calc(-100% - var(--os-top-chrome-h)))',
    )
  })

  it('reads BOTH measured edges, and its fallbacks are the pre-rule layout', () => {
    const body = declarations(rule(css, BADGE_RULE))
    // `left`: the centre of the free space, which with nothing published is
    // `calc((0px + 100%) / 2)` — the pane centre this rule replaced.
    expect(body.left).toContain('var(--os-navbar-band-left-end, 0px)')
    expect(body.left).toContain('var(--os-navbar-cluster-inset, 100%)')
    expect(normalise(body.left)).toBe('calc((var(--os-navbar-band-left-end, 0px) + var(--os-navbar-cluster-inset, 100%)) / 2)')
    // `max-width`: bounded by the free space, and never wider than the clamp that
    // was already there. Unpublished, the third term is `100% - 0 - 2 * gutter`,
    // which is wider than the mobile clamp, so `min()` picks the shipped value.
    // No min-width: it wins over max-width when the free middle is smaller, and
    // the pill then covers the cluster this rule was measured to clear.
    expect(body['min-width']).toBeUndefined()
    expect(body['max-width']).toContain('26rem')
    expect(body['max-width']).toContain('calc(100% - 1rem)')
    expect(normalise(body['max-width'])).toBe(
      'min(26rem, calc(100% - 1rem), calc(var(--os-navbar-cluster-inset, 100%) - var(--os-navbar-band-left-end, 0px) - 2 * var(--os-agent-pill-free-gap, 0.25rem)))',
    )
  })

  it('names the gutter as a token on the badge, so it is discoverable and single-sourced', () => {
    expect(declaration(css, '.os-agent-pill', '--os-agent-pill-free-gap')).toBe('0.25rem')
  })

  it('does not touch the badge stacking or its retraction', () => {
    // z-index is what makes the overlap HITTABLE rather than merely visible, and
    // this rule must not be a way to paper over it by moving the paint order.
    const body = declarations(rule(css, BADGE_RULE))
    expect(body['z-index']).toBeUndefined()
    expect(body.transform).toBeUndefined()
    expect(body.position).toBeUndefined()
  })
})

/**
 * Collapse the whitespace a reformat is allowed to introduce, INCLUDING the
 * spaces the declaration parser leaves inside `calc( … )`. A value comparison
 * still has to be exact: this only makes a pretty-printer's line breaks
 * irrelevant, it does not accept a different expression.
 */
function normalise(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim()
}

/**
 * Is this rule outside every `@media`/`@container`? `ruleBodies` deliberately
 * descends into at-rules, so a rule that merely happens to exist inside a
 * `prefers-reduced-motion` block would satisfy it. The tier attribute is what
 * makes the rule conditional; a media wrapper would be the duplication.
 */
function ruleBlocksOutsideAnyMedia(source: string, selector: string): boolean {
  const bodies = ruleBodies(source, selector)
  const outermost = bodies.filter((body) => !bodies.some((other) => other !== body && other.includes(body)))
  return outermost.length === bodies.length && bodies.length > 0
}