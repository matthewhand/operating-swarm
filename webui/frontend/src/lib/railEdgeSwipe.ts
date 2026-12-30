import { useEffect, useRef } from 'react'
import type { RailSide } from './railSide'

/**
 * The restore gesture for a tucked mobile rail, on whichever edge the rail is
 * docked to. 'left' keeps the historical band + rightward travel; 'right'
 * mirrors both, so a right-docked drawer is restored by a leftward swipe from
 * the right edge rather than the left one.
 */

/** Finger must begin at or inside this many CSS pixels from the docked edge. */
export const RAIL_EDGE_PX = 24
/** Horizontal travel required before the rail reopens. */
export const MIN_SWIPE_DX = 48

/** True when the touch began inside the docked edge band. */
export function startsOnRailEdge(
  side: RailSide,
  startX: number,
  viewportWidth: number,
): boolean {
  if (side === 'right') return startX >= viewportWidth - RAIL_EDGE_PX
  return startX <= RAIL_EDGE_PX
}

/**
 * True when the gesture both starts on the docked edge and travels inward far
 * enough to count as a restore. "Inward" is side-relative: rightward on the
 * left edge, leftward on the right edge. An outward swipe is a dismissal and
 * never restores.
 */
export function isEdgeRestoreSwipe(
  side: RailSide,
  viewportWidth: number,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): boolean {
  if (!startsOnRailEdge(side, startX, viewportWidth)) return false
  const dx = endX - startX
  const dy = Math.abs(endY - startY)
  const inward = side === 'right' ? -dx : dx
  return inward >= MIN_SWIPE_DX && inward >= dy
}

/**
 * Native touch only — no extra gesture library. Enabled while the rail is
 * tucked on a narrow viewport so an edge swipe on the docked side restores the
 * list. The viewport width is read per touch sequence rather than per render so
 * a rotate mid-gesture cannot misread the edge band.
 */
export function useRailEdgeSwipe(
  enabled: boolean,
  side: RailSide,
  onSwipe: () => void,
): void {
  const onSwipeRef = useRef(onSwipe)
  onSwipeRef.current = onSwipe
  const sideRef = useRef(side)
  sideRef.current = side

  useEffect(() => {
    if (!enabled) return
    let startX = 0
    let startY = 0
    let viewportWidth = 0
    let tracking = false

    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (!touch) return
      viewportWidth = window.innerWidth || touch.screenX
      if (startsOnRailEdge(sideRef.current, touch.clientX, viewportWidth)) {
        tracking = true
        startX = touch.clientX
        startY = touch.clientY
      }
    }

    const onMove = (event: TouchEvent) => {
      if (!tracking) return
      const touch = event.touches[0]
      if (!touch) return
      if (
        isEdgeRestoreSwipe(
          sideRef.current,
          viewportWidth,
          startX,
          startY,
          touch.clientX,
          touch.clientY,
        )
      ) {
        tracking = false
        onSwipeRef.current()
      }
    }

    const onEnd = () => {
      tracking = false
    }

    window.addEventListener('touchstart', onStart, { passive: true })
    window.addEventListener('touchmove', onMove, { passive: true })
    window.addEventListener('touchend', onEnd)
    window.addEventListener('touchcancel', onEnd)
    return () => {
      window.removeEventListener('touchstart', onStart)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onEnd)
      window.removeEventListener('touchcancel', onEnd)
    }
  }, [enabled])
}
