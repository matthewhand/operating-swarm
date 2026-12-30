/**
 * Side-aware rail edge swipe. The gesture that restores a tucked mobile drawer
 * follows the same edge the rail is docked to, so both preference values are
 * covered: left-docked keeps the historical rightward swipe from the left edge,
 * right-docked mirrors to a leftward swipe from the right edge.
 */
import { describe, expect, it } from 'vitest'
import {
  RAIL_EDGE_PX,
  MIN_SWIPE_DX,
  isEdgeRestoreSwipe,
  startsOnRailEdge,
} from '../railEdgeSwipe'

const VIEWPORT = 390

describe('startsOnRailEdge', () => {
  it('accepts the leading 24px of the left edge when docked left', () => {
    expect(startsOnRailEdge('left', 0, VIEWPORT)).toBe(true)
    expect(startsOnRailEdge('left', RAIL_EDGE_PX, VIEWPORT)).toBe(true)
  })

  it('rejects a left-edge touch when docked right', () => {
    expect(startsOnRailEdge('right', 8, VIEWPORT)).toBe(false)
  })

  it('accepts the trailing 24px of the right edge when docked right', () => {
    expect(startsOnRailEdge('right', VIEWPORT, VIEWPORT)).toBe(true)
    expect(startsOnRailEdge('right', VIEWPORT - RAIL_EDGE_PX, VIEWPORT)).toBe(true)
  })

  it('rejects a right-edge touch when docked left', () => {
    expect(startsOnRailEdge('left', VIEWPORT - 8, VIEWPORT)).toBe(false)
  })
})

describe('isEdgeRestoreSwipe — left dock', () => {
  it('accepts a rightward swipe that starts on the left edge', () => {
    expect(isEdgeRestoreSwipe('left', VIEWPORT, 8, 200, 8 + MIN_SWIPE_DX, 204)).toBe(true)
  })

  it('rejects swipes that do not start on the left edge', () => {
    expect(isEdgeRestoreSwipe('left', VIEWPORT, RAIL_EDGE_PX + 1, 200, 120, 200)).toBe(false)
  })

  it('rejects short or mostly-vertical gestures', () => {
    expect(isEdgeRestoreSwipe('left', VIEWPORT, 8, 200, 8 + MIN_SWIPE_DX - 1, 200)).toBe(false)
    expect(isEdgeRestoreSwipe('left', VIEWPORT, 8, 200, 40, 280)).toBe(false)
  })

  it('rejects a right-edge swipe even though the travel is inward-shaped', () => {
    // Left-docked: a leftward gesture from the right edge is a close/dismiss
    // direction, never a restore.
    expect(isEdgeRestoreSwipe('left', VIEWPORT, VIEWPORT - 8, 200, VIEWPORT - 8 - 60, 200)).toBe(
      false,
    )
  })
})

describe('isEdgeRestoreSwipe — right dock', () => {
  const rightStart = VIEWPORT - 8

  it('accepts a leftward swipe that starts on the right edge', () => {
    expect(isEdgeRestoreSwipe('right', VIEWPORT, rightStart, 200, rightStart - MIN_SWIPE_DX, 204)).toBe(
      true,
    )
  })

  it('rejects swipes that do not start on the right edge', () => {
    expect(
      isEdgeRestoreSwipe('right', VIEWPORT, VIEWPORT - RAIL_EDGE_PX - 1, 200, 200, 200),
    ).toBe(false)
  })

  it('rejects short or mostly-vertical gestures', () => {
    expect(
      isEdgeRestoreSwipe('right', VIEWPORT, rightStart, 200, rightStart - MIN_SWIPE_DX + 1, 200),
    ).toBe(false)
    expect(isEdgeRestoreSwipe('right', VIEWPORT, rightStart, 200, VIEWPORT - 30, 280)).toBe(false)
  })

  it('rejects an outward (rightward) swipe from the right edge', () => {
    expect(isEdgeRestoreSwipe('right', VIEWPORT, rightStart, 200, rightStart + 60, 200)).toBe(false)
  })
})
