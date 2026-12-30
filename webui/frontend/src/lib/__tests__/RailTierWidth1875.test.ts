/**
 * #1875 — the ultra-compact (avatar-only) rail tier: 88px → 70px.
 *
 * The operator asked for **80% of the tier's current width, about 70px**. The
 * arithmetic is the whole difficulty: `0.8 × 88 = 70.4`, and `MIN_RAIL_WIDTH`
 * is 68, so the request lands ~2px above the rail's own declared floor.
 *
 * ## Why the floor did not move with the ceiling
 *
 * `MIN_RAIL_WIDTH` (68) is a hand-written product floor from the first resizer
 * (REQ-116), not a measurement — the issue asks for that to be said out loud,
 * so here it is, with the numbers. Measured in real Chromium against the built
 * stylesheet (`scripts/measure-rail-tier.mjs`):
 *
 *   - the tier's own chrome — 1px pane border, 2 × 0.35rem search-row padding,
 *     a 2.25rem search circle and a 2.25rem Add circle — needs 48.2px;
 *   - the row is `rail − 32px` wide and a fixed 36px tall, so its hit target
 *     keeps a 24px-or-better smaller dimension down to a **56px** rail;
 *   - `COLLAPSE_SNAP_THRESHOLD` is 52, i.e. the rail snaps fully shut *before*
 *     that 56px hit-target floor is reached.
 *
 * So nothing in the tier needs 68, let alone 88: the floor is conservative by
 * ~20px, and it is not what limits the tier. Lowering it as well was considered
 * and rejected — the operator asked for a narrower *tier*, not a narrower rail,
 * and keeping 68 preserves a live band (68–70) that a restored stored width or
 * the resizer's `Home` key can still occupy while rendering the tier's chrome,
 * since `isAvatarOnlyWidth` is `width <= AVATAR_ONLY_THRESHOLD`.
 *
 * The alternative the issue offers — "drop something in the tier rather than
 * shrinking it" — is also unnecessary: the 0.25rem row padding and the
 * 0.125rem/0.15rem section-capsule chrome are the only slack, they buy back at
 * most 14.8px, and at 70 the rail already has 31.8px of unused width past its
 * chrome. Nothing has to go.
 *
 * ## What is asserted
 *
 * FOUR of these fail on the pre-change constant (88) and pass on 70 — they are
 * the change and the reason it is safe:
 *
 *   - the tier IS 80% of the old tier, stated as `floor(0.8 × 88)` so the
 *     constant is re-derivable from the ask instead of being a magic number;
 *   - the detent ladder carries 70 (`[0, 70, 118, 210, 302, 394, 420]`);
 *   - every release inside the collapse zone settles on 70, and the arrow-key
 *     lane steps through it;
 *   - the pinned tile's fixed 5.25rem square is now WIDER than the tier, which
 *     is what makes the tier's `width: auto` override load-bearing. At 88 the
 *     square fitted and the override did nothing; at 70 it is the only reason a
 *     pinned tile is not clipped on both sides.
 *
 * The rest pass either side and are GUARDS, each saying why the number is safe:
 * the headroom above `MIN_RAIL_WIDTH`, the avatar-only boundary at the
 * constant, the row's 24px-or-better hit target, the tier's chrome fitting
 * inside the width the tier declares (48.2px of 70), the laptop default not
 * being dragged into the tier, and the tier staying visibly distinct from both
 * fully collapsed and one column.
 */
import { describe, expect, it } from 'vitest'
import { declarations, declaration, readCssSource, ruleBodies } from '../__tests__/helpers/cssRules'
import {
  AVATAR_ONLY_THRESHOLD,
  COLLAPSE_SNAP_THRESHOLD,
  COLLAPSED_RAIL_WIDTH,
  FAV_TILE_TRACK_PX,
  MAX_RAIL_WIDTH,
  MIN_RAIL_WIDTH,
  ONE_COL_RAIL_WIDTH,
  RAIL_SNAP_POINTS,
  TWO_COL_RAIL_WIDTH,
  THREE_COL_RAIL_WIDTH,
  FOUR_COL_RAIL_WIDTH,
  defaultRailWidth,
  isAvatarOnlyWidth,
  railSnapPointsForPins,
  railSnapStep,
  snapRailWidth,
} from '../railResize'

/** The tier before this change — the width the 80% ask is a fraction of. */
const PREVIOUS_TIER = 88
const REM = 16

function px(rem: string): number {
  return Number.parseFloat(rem) * REM
}

function pxOf(value: string | undefined, what: string): number {
  expect(value, `${what} is declared in index.css`).toBeTruthy()
  return value!.endsWith('rem') ? px(value!) : Number.parseFloat(value!)
}

describe('#1875 the ultra-compact tier is 80% of what it was', () => {
  it('is the 80% ask, as arithmetic rather than a typed number', () => {
    // floor(0.8 × 88) = 70. Stating it this way means the constant is
    // re-derivable from the ask instead of being a magic number.
    expect(AVATAR_ONLY_THRESHOLD).toBe(Math.floor(0.8 * PREVIOUS_TIER))
    expect(AVATAR_ONLY_THRESHOLD).toBe(70)
    expect(AVATAR_ONLY_THRESHOLD).toBeLessThan(PREVIOUS_TIER)
  })

  it('keeps the headroom above MIN_RAIL_WIDTH the issue flags as the constraint', () => {
    // 0.8 × 88 = 70.4 against a floor of 68: the request is ~2px of headroom.
    // Asserted as a floor rather than an exact gap, because the point is that
    // the ceiling stays ABOVE the rail's declared minimum — a future edit that
    // inverts them (tier below floor) would make clampRailWidth unreachable.
    expect(MIN_RAIL_WIDTH).toBeLessThan(AVATAR_ONLY_THRESHOLD)
    expect(AVATAR_ONLY_THRESHOLD - MIN_RAIL_WIDTH).toBeGreaterThanOrEqual(2)
    // …and 18px above the collapse frontier, so the tier is never the state a
    // release snaps *out* of.
    expect(AVATAR_ONLY_THRESHOLD - COLLAPSE_SNAP_THRESHOLD).toBeGreaterThanOrEqual(18)
  })

  it('moves the avatar-only boundary to where 70 says it is', () => {
    expect(isAvatarOnlyWidth(AVATAR_ONLY_THRESHOLD)).toBe(true)
    expect(isAvatarOnlyWidth(AVATAR_ONLY_THRESHOLD + 1)).toBe(false)
    // The floor is still inside the band, so a restored width of 68 renders the
    // tier's chrome rather than a half-expanded rail.
    expect(isAvatarOnlyWidth(MIN_RAIL_WIDTH)).toBe(true)
  })

  it('carries 70 through the detent ladder', () => {
    // Written off the exported detents rather than as bare numbers. #2005 moved
    // every column detent by 6px, and this assertion is about the ultra-compact
    // tier being carried through the WHOLE ladder unchanged — not about the
    // ladder's values, which the geometry module computes and several other files
    // already pin. Restating them here would have made this test fail on an
    // unrelated, deliberate re-tune while saying nothing about 70.
    expect(RAIL_SNAP_POINTS).toEqual([
      COLLAPSED_RAIL_WIDTH,
      AVATAR_ONLY_THRESHOLD,
      ONE_COL_RAIL_WIDTH,
      TWO_COL_RAIL_WIDTH,
      THREE_COL_RAIL_WIDTH,
      FOUR_COL_RAIL_WIDTH,
      MAX_RAIL_WIDTH,
    ])
    // …and the tier is still the FIRST stop above collapsed, which is the part of
    // this file's claim that is actually about 70.
    expect(RAIL_SNAP_POINTS[0]).toBe(COLLAPSED_RAIL_WIDTH)
    expect(RAIL_SNAP_POINTS[1]).toBe(AVATAR_ONLY_THRESHOLD)
    expect(railSnapPointsForPins(0)).toEqual([0, 70, MAX_RAIL_WIDTH])
    expect(railSnapPointsForPins(1)).toEqual([
      COLLAPSED_RAIL_WIDTH,
      AVATAR_ONLY_THRESHOLD,
      ONE_COL_RAIL_WIDTH,
      MAX_RAIL_WIDTH,
    ])
    expect(railSnapPointsForPins(4)).toEqual([
      COLLAPSED_RAIL_WIDTH,
      AVATAR_ONLY_THRESHOLD,
      ONE_COL_RAIL_WIDTH,
      TWO_COL_RAIL_WIDTH,
      THREE_COL_RAIL_WIDTH,
      FOUR_COL_RAIL_WIDTH,
      MAX_RAIL_WIDTH,
    ])
  })

  it('settles the collapse zone on 70, and the arrow-key lane steps through it', () => {
    // Every release inside [52, 118] lands on the tier — the band has no
    // interior stops, so the tier's width is the only avatar-only width.
    expect(snapRailWidth(52)).toBe(70)
    expect(snapRailWidth(60)).toBe(70)
    expect(snapRailWidth(90)).toBe(70)
    expect(snapRailWidth(51)).toBe(0)
    // Keyboard and drag reach the same widths.
    expect(railSnapStep(70, 1)).toBe(ONE_COL_RAIL_WIDTH)
    expect(railSnapStep(ONE_COL_RAIL_WIDTH, -1)).toBe(70)
    expect(railSnapStep(0, 1)).toBe(70)
  })

  it('stays visibly distinct from fully collapsed and from one column', () => {
    expect(AVATAR_ONLY_THRESHOLD).toBeGreaterThan(COLLAPSE_SNAP_THRESHOLD)
    // A real gap, not a rounding artefact: the operator must be able to tell
    // the tier from the one-column detent at a glance.
    expect(ONE_COL_RAIL_WIDTH - AVATAR_ONLY_THRESHOLD).toBeGreaterThanOrEqual(30)
  })
})

describe('#1875 GUARD: the tier still holds its contents at 70', () => {
  it('the row keeps a hit target at least 24px in its smaller dimension', () => {
    const css = readCssSource()
    // The tier's row is a fixed band (2.25rem = 36px), which is the smaller
    // dimension of its hit target — the width side is `rail − 32px`, so it is
    // the height that has to clear 24px. 1.5rem is the floor.
    const height = declaration(css, '.os-agent-sidebar--avatar-only .os-agent-row', 'height')
    expect(pxOf(height, '.os-agent-sidebar--avatar-only .os-agent-row height')).toBeGreaterThanOrEqual(24)
    // The row is never taller than that band, so a name cannot grow it.
    expect(
      declaration(css, '.os-agent-sidebar--avatar-only .os-agent-row', 'min-height'),
    ).toBe(height)
    expect(declaration(css, '.os-agent-sidebar--avatar-only .os-agent-row', 'max-height')).toBeUndefined()
  })

  it("the tier's fixed chrome fits inside the width the tier declares", () => {
    const css = readCssSource()
    const tier = '.os-agent-sidebar--avatar-only '
    const searchW = pxOf(
      declaration(css, `${tier}.os-rail-search`, 'width'),
      'the tier search circle width',
    )
    const rowPadL = pxOf(
      declaration(css, `${tier}.os-rail-search-row`, 'padding-left'),
      'the tier search-row padding-left',
    )
    const rowPadR = pxOf(
      declaration(css, `${tier}.os-rail-search-row`, 'padding-right'),
      'the tier search-row padding-right',
    )
    const tileFace = pxOf(
      declaration(css, `${tier}.os-fav-tile .os-agent-avatar--lg`, 'width'),
      'the tier pinned-tile face width',
    )
    // The pane's own right border is the only horizontal cost the tier cannot
    // give back. Read it off the BASE `.os-agent-sidebar` rule — the one that
    // declares `container-type: inline-size` — because the theme-scoped rules
    // above it set a background only.
    const base = ruleBodies(css, '.os-agent-sidebar')
      .map(declarations)
      .find((decls) => decls['container-type'] === 'inline-size')
    expect(base, '.os-agent-sidebar declares container-type: inline-size').toBeTruthy()
    const border = Number.parseFloat(base!['border-right'])
    expect(border, 'the pane border is 1px').toBe(1)

    // The widest thing the tier must seat is the search/Add circle column, and
    // it has to clear the pane's own chrome.
    const content = Math.max(searchW, tileFace)
    const chrome = border + rowPadL + rowPadR
    expect(content + chrome).toBeLessThanOrEqual(AVATAR_ONLY_THRESHOLD)
    // 48.2px of chrome+content is the floor the real-renderer measurement
    // recorded, so this arithmetic and that measurement must agree.
    expect(content + chrome).toBeCloseTo(48.2, 1)
  })

  it('the pinned tile still follows the column, because its square no longer fits', () => {
    const css = readCssSource()
    // #1074: the 5.25rem square overflowed the tier on both sides, so the tier
    // overrides it to `width: auto`. Assert the REASON, not just the override:
    // the override is only load-bearing while the square is wider than the tier.
    // At 88px the square (84) fitted and the rule was doing nothing; at 70px it
    // is the only thing keeping a pinned tile from being clipped on both sides.
    expect(FAV_TILE_TRACK_PX).toBeGreaterThan(AVATAR_ONLY_THRESHOLD)
    expect(
      declaration(css, '.os-agent-sidebar--avatar-only .os-fav-tile', 'width'),
    ).toBe('auto')
    // The face is the 2.25rem glyph in both the expanded and the tier rule.
    expect(
      pxOf(
        declaration(css, '.os-agent-sidebar--avatar-only .os-fav-tile .os-agent-avatar--lg', 'width'),
        'the tier pinned-tile face width',
      ),
    ).toBe(2.25 * REM)
  })

  it('the laptop default was not dragged down into the tier', () => {
    // #1083/#1098: the default sits at the one-column detent so section
    // headers and footer labels render. Lowering the tier must not pull it
    // under the avatar-only line, where the header and every label disappear.
    expect(defaultRailWidth(1280)).toBe(ONE_COL_RAIL_WIDTH)
    expect(defaultRailWidth(1280)).toBeGreaterThan(AVATAR_ONLY_THRESHOLD)
    expect(isAvatarOnlyWidth(defaultRailWidth(1280))).toBe(false)
  })
})
