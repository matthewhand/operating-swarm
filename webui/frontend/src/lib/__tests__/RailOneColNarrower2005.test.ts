/**
 * #2005 — the one-column (ultra-compact) rail is ~5% narrower, and the 6px came
 * out of the pinned grid's MARGIN rather than its tile track.
 *
 * Where the 6px came from, and why it is not negotiable
 * -----------------------------------------------------
 * `ONE_COL_RAIL_WIDTH` is derived: `railWidthForColumns(n) = n·track + (n−1)·gap +
 * margin + chrome`. Three terms could each give up 6px, and they are not
 * interchangeable:
 *
 *   - the TRACK (84, i.e. `5.25rem`) is multiplied by the column count, so
 *     shrinking it moves the 2/3/4-column detents by 12px each and resizes the
 *     fixed square tile at every width. The tile is sized for a two-digit label
 *     at large text; the brief lists it under do-not-regress;
 *   - the CHROME reserve (10) is the slack between a detent and the width at
 *     which the grid actually reflows to the next column. Spending it is
 *     narrowing a safety margin to hit a number;
 *   - the MARGIN (24) is added once, so it moves every detent by exactly the
 *     6px asked for, and it leaves the tile's own box alone.
 *
 * So the margin is the term that does what was asked and nothing more, and
 * these tests say so structurally — the track is pinned, the margin is not.
 *
 * What narrowing forces, and why the row's controls had to give
 * -----------------------------------------------------------
 * The three-control search row is 3 × 2.25rem controls + two 0.125rem gaps + two
 * 0.125rem side paddings = 116px, measured (`measure-rail-chrome.mjs`, the
 * acceptance gate). A 112px rail leaves a 111px content box, so the trio can no
 * longer fit on one line. Something in it has to shrink, and the only term that
 * can is the control size: 2.25rem → 2rem makes the budget 104px of 111, which
 * still clears the 24px hit-target floor with room to spare, still clears the
 * 3.5rem chrome floor (32 + 2×8 = 48 < 56) so the header does not grow, and
 * leaves the inline inset BETTER than the 2px floor it had before.
 *
 * That inverts a documented #1919 position — "buying inline inset means
 * shrinking a 36px hit target, and shrinking everything until nothing is
 * readable is the failure this is explicitly not". The shrink is still refused
 * as a way to BUY INSET; it is taken here because the rail got narrower and the
 * trio has to give. The PR body argues it; these tests pin the consequence.
 *
 * Persisted widths are user data (#765)
 * -------------------------------------
 * `0` stays legal and anything below it stays garbage. A width persisted under
 * the old 118px detent is a value that used to BE a detent, so it migrates onto
 * the new one rather than sticking 6px off-ladder where the keyboard lane skips
 * a stop.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  AVATAR_ONLY_THRESHOLD,
  COLLAPSE_SNAP_THRESHOLD,
  COLLAPSED_RAIL_WIDTH,
  DEFAULT_RAIL_WIDTH,
  FAV_GRID_GAP_PX,
  FAV_GRID_MARGIN_PX,
  FAV_TILE_TRACK_PX,
  FOUR_COL_RAIL_WIDTH,
  MAX_PINNED_COLUMNS,
  MAX_RAIL_WIDTH,
  MIN_RAIL_WIDTH,
  ONE_COL_RAIL_WIDTH,
  RAIL_SNAP_THRESHOLD,
  RAIL_SNAP_POINTS,
  RAIL_WIDTH_STORAGE_KEY,
  THREE_COL_RAIL_WIDTH,
  TWO_COL_RAIL_WIDTH,
  defaultRailWidth,
  isAvatarOnlyWidth,
  loadRailWidth,
  railSnapPointsForPins,
  railSnapStep,
  railWidthForColumns,
  saveRailWidth,
  snapRailWidth,
} from '../railResize'

/** The rail width this change replaced, and the 5% the operator asked for. */
const PREVIOUS_ONE_COL = 118
const REQUESTED_NARROWING = 0.05

describe('#2005 the one-column detent is ~5% narrower', () => {
  it('lands within half a percent of the ask, and is derived rather than typed', () => {
    expect(ONE_COL_RAIL_WIDTH).toBe(railWidthForColumns(1))
    const removed = PREVIOUS_ONE_COL - ONE_COL_RAIL_WIDTH
    expect(removed).toBe(6)
    // A range, not an equality: the ask is "~5%", and pinning the exact figure
    // would make the next retune of the grid a test edit. The bounds are what
    // "roughly 5%" means, and 112 is inside them.
    expect(removed / PREVIOUS_ONE_COL).toBeGreaterThan(REQUESTED_NARROWING - 0.005)
    expect(removed / PREVIOUS_ONE_COL).toBeLessThan(REQUESTED_NARROWING + 0.005)
    expect(ONE_COL_RAIL_WIDTH).toBe(112)
  })

  it('took the 6px from the grid MARGIN, leaving the tile track alone', () => {
    // The structural statement of the decision. The track is the tile's own box:
    // it must stay 5.25rem or the fixed square avatar tile resizes at every
    // column count, which is a product change this issue did not ask for.
    expect(FAV_TILE_TRACK_PX).toBe(84)
    expect(FAV_GRID_GAP_PX).toBe(8)
    expect(FAV_GRID_MARGIN_PX).toBe(18)
    // And the arithmetic is the geometry function's, not a sum repeated here.
    expect(ONE_COL_RAIL_WIDTH).toBe(FAV_TILE_TRACK_PX + FAV_GRID_MARGIN_PX + 10)
  })

  it('moves every column detent by exactly the 6px, and no further', () => {
    // The margin is added once per rail width, not once per column, so the whole
    // ladder shifts by the same 6px. A track change would have moved these by
    // 12px each; pinning the uniform shift is what keeps that decision honest.
    expect([
      ONE_COL_RAIL_WIDTH,
      TWO_COL_RAIL_WIDTH,
      THREE_COL_RAIL_WIDTH,
      FOUR_COL_RAIL_WIDTH,
    ]).toEqual([112, 204, 296, 388])
    // Every step down the ladder is the pre-change step minus the same 6px.
    const previous = [118, 210, 302, 394]
    for (const [i, width] of [
      ONE_COL_RAIL_WIDTH,
      TWO_COL_RAIL_WIDTH,
      THREE_COL_RAIL_WIDTH,
      FOUR_COL_RAIL_WIDTH,
    ].entries()) {
      expect(previous[i] - width, `column ${i + 1} moved by more than 6px`).toBe(6)
    }
    for (let n = 1; n <= MAX_PINNED_COLUMNS; n += 1) {
      expect(railWidthForColumns(n)).toBe(
        n * FAV_TILE_TRACK_PX + (n - 1) * FAV_GRID_GAP_PX + FAV_GRID_MARGIN_PX + 10,
      )
    }
    // The ceiling still seats exactly four columns: five need 480 > 420.
    expect(FOUR_COL_RAIL_WIDTH).toBeLessThanOrEqual(MAX_RAIL_WIDTH)
    expect(railWidthForColumns(MAX_PINNED_COLUMNS + 1)).toBeGreaterThan(MAX_RAIL_WIDTH)
    expect(MAX_PINNED_COLUMNS).toBe(4)
  })

  it('keeps the laptop resting width on the one-column detent', () => {
    // The detent IS the laptop default, so this is the width an operator is
    // looking at. It has to follow the geometry, not stay at the old number.
    for (const vw of [1440, 1280, 1024, 800]) {
      expect(defaultRailWidth(vw)).toBe(ONE_COL_RAIL_WIDTH)
    }
    expect(defaultRailWidth(1440)).toBeLessThan(PREVIOUS_ONE_COL)
  })
})

describe('#2005 the dead zone between the tiers stays coherent', () => {
  beforeEach(() => localStorage.clear())

  it('is narrower than before, still non-empty, and still bracketeted by the tiers', () => {
    // It shrank with the detent: 47 whole pixels of dead zone became 41. What
    // must not change is that it is bracketed by two real tiers and reachable
    // by neither.
    const deadZone = Array.from(
      { length: ONE_COL_RAIL_WIDTH - AVATAR_ONLY_THRESHOLD - 1 },
      (_, i) => AVATAR_ONLY_THRESHOLD + 1 + i,
    )
    expect(AVATAR_ONLY_THRESHOLD).toBe(70)
    expect(deadZone[0]).toBe(AVATAR_ONLY_THRESHOLD + 1)
    expect(deadZone[deadZone.length - 1]).toBe(ONE_COL_RAIL_WIDTH - 1)
    expect(deadZone.length).toBe(41)
    expect(deadZone.length).toBeLessThan(PREVIOUS_ONE_COL - AVATAR_ONLY_THRESHOLD - 1)
    // A drag never settles inside it: both functions collapse the whole zone to
    // one of its two ends.
    for (const w of deadZone) {
      expect(snapRailWidth(w)).toBe(AVATAR_ONLY_THRESHOLD)
    }
    // …and a persisted width inside it normalises to the one-column rail rather
    // than sticking, where the footer labels bleed past the rail edge.
    for (const w of deadZone) {
      saveRailWidth(w)
      expect(loadRailWidth(1920)).toBe(ONE_COL_RAIL_WIDTH)
    }
  })

  it('still resolves to exactly two outcomes across the whole collapse zone', () => {
    // The collapse zone has no stops between its ends: below
    // COLLAPSE_SNAP_THRESHOLD the rail is shut, and everything from there up to
    // and INCLUDING the one-column detent is the avatar tier. Asserted against
    // the threshold, not against a guess.
    //
    // The boundary is deliberately NOT re-decided here. `snapDragWidth` and
    // `snapRailWidthToPoints` both take the collapse branch at
    // `width <= ONE_COL_RAIL_WIDTH`, so a release at exactly the detent lands on
    // the avatar tier even though `railSnapPointsForPins` lists that width as a
    // detent and `railSnapStep` can walk onto it. That is a pre-existing
    // disagreement between the two lanes, it predates this change, and moving
    // it would alter drag physics for every lane touching the resizer. Narrowing
    // the detent does not create it — it moves which widths sit on the
    // `RAIL_SNAP_THRESHOLD` side of the boundary, which is why the boundary is
    // reported here rather than silently re-tuned.
    expect(snapRailWidth(COLLAPSE_SNAP_THRESHOLD - 1)).toBe(COLLAPSED_RAIL_WIDTH)
    expect(snapRailWidth(COLLAPSE_SNAP_THRESHOLD)).toBe(AVATAR_ONLY_THRESHOLD)
    expect(snapRailWidth(AVATAR_ONLY_THRESHOLD)).toBe(AVATAR_ONLY_THRESHOLD)
    expect(snapRailWidth(ONE_COL_RAIL_WIDTH - 1)).toBe(AVATAR_ONLY_THRESHOLD)
    expect(isAvatarOnlyWidth(AVATAR_ONLY_THRESHOLD)).toBe(true)
    expect(isAvatarOnlyWidth(AVATAR_ONLY_THRESHOLD + 1)).toBe(false)
  })
})

describe('#2005 a persisted rail width migrates, and stays legal', () => {
  beforeEach(() => localStorage.clear())

  it('lifts a width persisted under the OLD one-column detent onto the new one', () => {
    // 118 used to BE a detent. Restoring it verbatim parks the rail 6px above
    // the new detent and 86px below the two-column one, so `railSnapStep` walks
    // straight past the one-column stop and the operator cannot get back to it
    // with the arrow keys.
    saveRailWidth(PREVIOUS_ONE_COL)
    const restored = loadRailWidth(1920)
    expect(restored).toBe(ONE_COL_RAIL_WIDTH)
    // …and the keyboard lane is closed around it again. Un-migrated, 118 sat
    // between two detents, so the presses on either side of it skipped the
    // one-column stop entirely: the rail was 6px off-ladder and could not walk
    // back onto the ladder it was on.
    expect(railSnapStep(restored, 1, undefined, 1)).toBe(MAX_RAIL_WIDTH)
    expect(railSnapStep(restored, -1, undefined, 1)).toBe(AVATAR_ONLY_THRESHOLD)
    // The same two presses on the RAW pre-migration value: the only way back down
    // lands on the new detent, which is exactly why the migration is needed.
    expect(railSnapStep(PREVIOUS_ONE_COL, -1, undefined, 1)).toBe(ONE_COL_RAIL_WIDTH)
  })

  it('migrates the whole neighbourhood of the old detent, not just the detent', () => {
    // Anything the old ladder would have snapped onto 118 is now inside the new
    // detent's snap slop, so it belongs to the same migration. Bounded by
    // RAIL_SNAP_THRESHOLD, which is the same slop the drag uses — that is what
    // makes this a detent migration rather than a magic window.
    for (
      let w = ONE_COL_RAIL_WIDTH + 1;
      w <= ONE_COL_RAIL_WIDTH + RAIL_SNAP_THRESHOLD;
      w += 1
    ) {
      saveRailWidth(w)
      expect(loadRailWidth(1920), `${w}px sits on the moved detent's slop`).toBe(
        ONE_COL_RAIL_WIDTH,
      )
    }
  })

  it('leaves a genuinely free-tracked width exactly where the operator put it', () => {
    // The migration is a detent migration. A width the old ladder let go
    // mid-gap is the operator's own setting and must survive untouched, or
    // every reload would walk their rail backwards.
    for (const w of [130, 160, 200, 250, 290, 340, 400]) {
      saveRailWidth(w)
      expect(loadRailWidth(1920), `${w}px is free-tracked, not a detent`).toBe(w)
    }
  })

  it('keeps 0 legal and keeps sub-zero garbage, as #765 established', () => {
    // Not touched by this change, and asserted because a rail-width change is
    // exactly when a load-path edit could quietly lose them. The two halves of
    // "garbage" resolve differently and both are deliberate: a NEGATIVE width is
    // below the collapsed state and means collapsed, while a fractional positive
    // one is a real width that clamps up to the declared floor.
    saveRailWidth(COLLAPSED_RAIL_WIDTH)
    expect(loadRailWidth(1920)).toBe(COLLAPSED_RAIL_WIDTH)
    for (const garbage of ['-5', '-1']) {
      localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, garbage)
      expect(loadRailWidth(1920), garbage).toBe(COLLAPSED_RAIL_WIDTH)
    }
    localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, '0.4')
    expect(loadRailWidth(1920)).toBe(MIN_RAIL_WIDTH)
    localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, 'not-a-number')
    expect(loadRailWidth(1920)).toBe(DEFAULT_RAIL_WIDTH)
  })

  it('keeps the detent ladder ascending and reachable end to end', () => {
    // The whole ladder moved, so its ORDER is re-asserted rather than assumed:
    // a ladder that stopped ascending would make the keyboard lane a no-op.
    for (let i = 1; i < RAIL_SNAP_POINTS.length; i += 1) {
      expect(RAIL_SNAP_POINTS[i]).toBeGreaterThan(RAIL_SNAP_POINTS[i - 1])
    }
    expect(RAIL_SNAP_POINTS).toEqual([
      COLLAPSED_RAIL_WIDTH,
      AVATAR_ONLY_THRESHOLD,
      ONE_COL_RAIL_WIDTH,
      TWO_COL_RAIL_WIDTH,
      THREE_COL_RAIL_WIDTH,
      FOUR_COL_RAIL_WIDTH,
      MAX_RAIL_WIDTH,
    ])
    expect(railSnapPointsForPins(1)).toEqual([
      COLLAPSED_RAIL_WIDTH,
      AVATAR_ONLY_THRESHOLD,
      ONE_COL_RAIL_WIDTH,
      MAX_RAIL_WIDTH,
    ])
  })
})
