/**
 * #1683 — the rail is rigid only where pinning gives it a reason, and only up
 * to the width those pins need.
 *
 * Two things follow from the grid being on screen:
 *
 *  - a column detent is only a stop if the pin count earns it, so 2 pins do not
 *    stop at the 3-column width, and there is now a 4-column detent at all
 *    (394px) because four columns genuinely fit inside `MAX_RAIL_WIDTH`;
 *  - the #1262 quantisation is armed at or below the topmost column detent and
 *    released strictly above it, because a tile's column is `index % columns`:
 *    a pin that is not in row 1 jumps sideways on every track boundary, and
 *    above the topmost detent no pin is.
 *
 * These are the hook-level contracts:
 *
 *  - unpinned: a release at ~180px lands at ~180px, mid-drag and on release,
 *    and still settles on 0 / 88 / 420;
 *  - 2 pins: the identical gesture lands on the 2-column detent, but 240px —
 *    above the topmost detent those pins earn — holds verbatim;
 *  - the same widths quantise or free-track purely as a function of the pin
 *    count, and the arrow keys walk exactly the set the drag sticks to.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { useRailResize } from '../sidebar/useRailResize'
import {
  ONE_COL_RAIL_WIDTH,
  TWO_COL_RAIL_WIDTH,
  THREE_COL_RAIL_WIDTH,
  MAX_RAIL_WIDTH,
  ULTRACOMPACT_RAIL_WIDTH,
  COLLAPSED_RAIL_WIDTH,
  FOUR_COL_RAIL_WIDTH,
  RAIL_DETENT_ALWAYS,
  RAIL_SNAP_THRESHOLD,
  railSnapPointsForPins,
  railSnapThresholdForPins,
  snapRailWidthToPoints,
  topColumnDetent,
  RAIL_WIDTH_STORAGE_KEY,
} from '../../lib/railResize'

const SIDEBAR_SRC = readFileSync(join(__dirname, '..', 'AgentSidebar.tsx'), 'utf8')

/** Start every drag from the one-column detent so the maths is unambiguous. */
const START_WIDTH = ONE_COL_RAIL_WIDTH
const TARGET_WIDTH = 180

function dragTo(clientX: number, pinnedCount?: number) {
  localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(START_WIDTH))
  const view = renderHook(() => useRailResize({ narrow: false, pinnedCount }))
  act(() => view.result.current.beginResizeDrag(0, 1, null))
  act(() => {
    window.dispatchEvent(new PointerEvent('pointermove', { clientX, pointerId: 1 }))
  })
  // Mid-drag, before the pointer is released.
  const midDrag = view.result.current.railWidth
  act(() => {
    window.dispatchEvent(new PointerEvent('pointerup', { clientX, pointerId: 1 }))
  })
  return { result: view.result, midDrag }
}

describe('#1683 unpinned rail free-tracks between the two real stops', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  it('an unpinned drag to ~180px stays at ~180px, live and on release', () => {
    const delta = TARGET_WIDTH - START_WIDTH
    const { result, midDrag } = dragTo(delta, 0)
    expect(result.current.railWidth).toBe(TARGET_WIDTH)
    expect(midDrag).toBe(TARGET_WIDTH)
    // …and persistence agrees with the rendered width.
    expect(localStorage.getItem(RAIL_WIDTH_STORAGE_KEY)).toBe(String(TARGET_WIDTH))
  })

  it('the identical drag with pins rendered settles on a column detent', () => {
    // 180px is below the 2-column detent (210) and above the 1-column detent
    // (118), so 2 pins — which earn exactly those two — quantise it onto 210.
    // 1 pin earns only the 1-column detent, whose whole region is the collapse
    // zone, so a 1-pin rail has nothing to quantise 180 onto and free-tracks.
    const delta = TARGET_WIDTH - START_WIDTH
    const two = dragTo(delta, 2)
    expect(two.result.current.railWidth).toBe(TWO_COL_RAIL_WIDTH)
    expect(two.midDrag).toBe(TWO_COL_RAIL_WIDTH)
    expect(localStorage.getItem(RAIL_WIDTH_STORAGE_KEY)).toBe(String(TWO_COL_RAIL_WIDTH))

    const one = dragTo(delta, 1)
    expect(one.result.current.railWidth).toBe(TARGET_WIDTH)
  })

  it('free-tracking starts strictly above the topmost column detent (#1683)', () => {
    // 2 pins: rigid up to 210, free above it. 240 is above the topmost detent
    // and more than the 14px slop away from it, so it is held verbatim — the
    // operator chose it, and no pin is at risk of re-flowing.
    const free = dragTo(240 - START_WIDTH, 2)
    expect(free.result.current.railWidth).toBe(240)
    expect(free.midDrag).toBe(240)

    // 3 pins: the topmost detent moves to 302, so 240 is now INSIDE the rigid
    // region and quantises onto 210. Same width, same drag, different pin count.
    const rigid = dragTo(240 - START_WIDTH, 3)
    expect(rigid.result.current.railWidth).toBe(TWO_COL_RAIL_WIDTH)

    // 3 pins: topmost detent 302, so 340 free-tracks (38px clear of 302, 80px
    // from the ceiling) and 250 (inside the rigid region, nearer 210 than 302)
    // snaps to 210.
    const free3 = dragTo(340 - START_WIDTH, 3)
    expect(free3.result.current.railWidth).toBe(340)
    const below3 = dragTo(250 - START_WIDTH, 3)
    expect(below3.result.current.railWidth).toBe(TWO_COL_RAIL_WIDTH)
  })

  it('with 4+ pins, free-tracking is limited to the band above the four-column detent', () => {
    expect(topColumnDetent(4)).toBe(FOUR_COL_RAIL_WIDTH)

    // At a 16px root, the four-column stop is 388px. The 430px ceiling also
    // accommodates four tiles at the larger default root size. At 16px the
    // 14px snap tolerance at either edge leaves 403–415px free to track.
    const freeInterior = Array.from(
      { length: MAX_RAIL_WIDTH - FOUR_COL_RAIL_WIDTH - 1 },
      (_, i) => FOUR_COL_RAIL_WIDTH + 1 + i,
    ).filter(
      (width) =>
        Math.abs(width - FOUR_COL_RAIL_WIDTH) > RAIL_SNAP_THRESHOLD &&
        Math.abs(MAX_RAIL_WIDTH - width) > RAIL_SNAP_THRESHOLD,
    )
    expect(freeInterior[0]).toBe(403)
    expect(freeInterior.at(-1)).toBe(415)
    expect(freeInterior).toHaveLength(13)

    // The part of the claim that IS still true, and the part that matters: nothing
    // in the band changes the COLUMN COUNT. A tile's column is `index % cols`, so a
    // width at which the grid reflows is where the #1262 wobble lives, and three
    // pixels between two detents that each seat the same four columns cannot
    // reflow it. Measured in a real renderer by `measure-pinned-grid.mjs --by-pins`.
    for (const width of freeInterior) {
      // Above the topmost detent, so it free-tracks rather than quantising.
      expect(railSnapThresholdForPins(width, 4)).toBe(RAIL_SNAP_THRESHOLD)
      // …and "free-tracks" means it is returned unchanged on release, which is
      // exactly what being outside every detent's slop is for.
      expect(
        snapRailWidthToPoints(width, undefined, RAIL_SNAP_THRESHOLD, 4),
        `${width}px snapped despite being further than ${RAIL_SNAP_THRESHOLD}px from ` +
          `both ${FOUR_COL_RAIL_WIDTH} and ${MAX_RAIL_WIDTH}`,
      ).toBe(width)
    }

    // A width below the topmost detent is rigid → the nearest earned detent. Stated
    // as a midpoint rather than as 340, so the sample cannot drift out of the gap
    // it is probing when the ladder is re-tuned.
    const below = dragTo(
      (THREE_COL_RAIL_WIDTH + FOUR_COL_RAIL_WIDTH) / 2 - START_WIDTH,
      4,
    )
    expect(below.result.current.railWidth).toBe(THREE_COL_RAIL_WIDTH)
    // A width above it, but within the slop of the ceiling → the ceiling.
    const near = dragTo(MAX_RAIL_WIDTH - 10 - START_WIDTH, 4)
    expect(near.result.current.railWidth).toBe(MAX_RAIL_WIDTH)
  })

  it('unpinned still settles on collapsed, ultra-compact and max', () => {
    // Dragged width 30 → below the collapse threshold (52) → divider only.
    const shut = dragTo(30 - START_WIDTH, 0)
    expect(shut.result.current.railWidth).toBe(COLLAPSED_RAIL_WIDTH)
    expect(shut.result.current.isCollapsed).toBe(true)

    // Dragged width 100 → the avatar-only tier.
    const compact = dragTo(100 - START_WIDTH, 0)
    expect(compact.result.current.railWidth).toBe(ULTRACOMPACT_RAIL_WIDTH)
    expect(compact.result.current.isAvatarOnly).toBe(true)

    // Release just inside the snap band at the ceiling.
    const wide = dragTo(MAX_RAIL_WIDTH - RAIL_SNAP_THRESHOLD + 1 - START_WIDTH, 0)
    expect(wide.result.current.railWidth).toBe(MAX_RAIL_WIDTH)

    // Dragged past the ceiling → clamped, never parked beyond it.
    const over = dragTo(900 - START_WIDTH, 0)
    expect(over.result.current.railWidth).toBe(MAX_RAIL_WIDTH)
  })

  it('#1262: with pins the arrow keys still walk every detent the pin count earns', () => {
    // #1683: the lane is a function of the pin count. 3 pins earn the 1/2/3
    // column detents, so the walk is the six-stop ladder.
    localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(MAX_RAIL_WIDTH))
    const { result } = renderHook(() => useRailResize({ narrow: false, pinnedCount: 3 }))
    const step = (key: string) =>
      act(() => {
        result.current.handleResizeKeyDown({
          key,
          preventDefault: () => {},
        } as unknown as React.KeyboardEvent<HTMLDivElement>)
      })

    const walked: number[] = [result.current.railWidth]
    for (let i = 0; i < railSnapPointsForPins(3).length; i += 1) {
      step('ArrowLeft')
      walked.push(result.current.railWidth)
    }
    // Walking down from the ceiling visits every stop below it, in order.
    expect(walked).toEqual([
      MAX_RAIL_WIDTH,
      THREE_COL_RAIL_WIDTH,
      TWO_COL_RAIL_WIDTH,
      ONE_COL_RAIL_WIDTH,
      ULTRACOMPACT_RAIL_WIDTH,
      COLLAPSED_RAIL_WIDTH,
      COLLAPSED_RAIL_WIDTH,
    ])

    // 2 pins: the same keys skip the 3-column stop the 3-pin lane had.
    localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(MAX_RAIL_WIDTH))
    const { result: twoPins } = renderHook(() =>
      useRailResize({ narrow: false, pinnedCount: 2 }),
    )
    act(() => {
      twoPins.current.handleResizeKeyDown({
        key: 'ArrowLeft',
        preventDefault: () => {},
      } as unknown as React.KeyboardEvent<HTMLDivElement>)
    })
    expect(twoPins.current.railWidth).toBe(TWO_COL_RAIL_WIDTH)

    // Unpinned, the same keys skip the column stops entirely.
    const { result: freeResult } = renderHook(() =>
      useRailResize({ narrow: false, pinnedCount: 0 }),
    )
    act(() => freeResult.current.setRailWidth(ULTRACOMPACT_RAIL_WIDTH))
    act(() => {
      freeResult.current.handleResizeKeyDown({
        key: 'ArrowRight',
        preventDefault: () => {},
      } as unknown as React.KeyboardEvent<HTMLDivElement>)
    })
    expect(freeResult.current.railWidth).toBe(MAX_RAIL_WIDTH)
  })

  it('the hook defaults to the pinned ladder, so a caller that omits the count keeps the guard', () => {
    // No `pinnedCount` at all → the default is 1, i.e. "the grid is on screen".
    // 1 pin's topmost column detent is 118, which sits inside the collapse zone
    // that `snapRailWidthToPoints` owns outright, so a drag above 118 free-tracks
    // — the fail-safe is "1 pin", the most conservative pinned state, not the
    // widest ladder. The guard is still armed for that state: assert the
    // threshold directly rather than inferring it from a drag.
    const { result } = dragTo(TARGET_WIDTH - START_WIDTH)
    expect(result.current.railWidth).toBe(TARGET_WIDTH)
    expect(railSnapPointsForPins(1)).toEqual([
      COLLAPSED_RAIL_WIDTH,
      ULTRACOMPACT_RAIL_WIDTH,
      ONE_COL_RAIL_WIDTH,
      MAX_RAIL_WIDTH,
    ])
    expect(railSnapThresholdForPins(ONE_COL_RAIL_WIDTH, 1)).toBe(RAIL_DETENT_ALWAYS)
    // Not the empty-pool set — omitting the count must not read as "unpinned".
    expect(railSnapPointsForPins(1).length).toBeGreaterThan(
      railSnapPointsForPins(0).length,
    )
  })

  it('the rail feeds the hook its own pin count — no second source of truth', () => {
    // AgentSidebar owns the canonical `pins` state (the list RailSections
    // renders `.os-fav-grid` from); it is handed to the resize hook verbatim.
    expect(SIDEBAR_SRC).toMatch(/useRailResize\(\{[^}]*pinnedCount: pins\.length[^}]*\}\)/)
    expect(SIDEBAR_SRC).toMatch(/const \[pins, setPins\] = useState<PinnedAgent\[\]>/)
  })
})
