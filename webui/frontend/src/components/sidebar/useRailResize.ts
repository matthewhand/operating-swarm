/**
 * #856 slice C — the sidepane's resize/dock state machine, moved verbatim
 * from AgentSidebar.tsx: persisted width, avatar-only + collapsed states,
 * pointer drag (snap + persist), keyboard resize, and live rail-side follow.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type SetStateAction } from 'react'
import {
  clampRailWidth,
  snapRailWidthToPoints,
  railSnapThresholdForPins,
  railSnapStep,
  loadRailWidth,
  saveRailWidth,
  isAvatarOnlyWidth,
  MAX_RAIL_WIDTH,
  isFullyCollapsedWidth,
  COLLAPSED_RAIL_WIDTH,
  defaultRailWidth,
  railExpandWidthForPins,
  RAIL_WIDTH_STORAGE_KEY,
  normalizeTwoColumnRailWidth,
  type MinimumLabelledColumns,
} from '../../lib/railResize'
import { rootFontPx } from '../../lib/headerPillRoom'
import { loadRailSide, RAIL_SIDE_EVENT, type RailSide } from '../../lib/railSide'

export interface UseRailResizeOptions {
  /** Mobile drawer: resize states are desktop-only. */
  narrow: boolean
  /** Drawer conceal (mobile) delegates to the parent's close. */
  onClose?: () => void
  /**
   * #1683: how many tiles the pinned grid is rendering. It selects the
   * *rigid* column detents (`1..min(pins, 4)` of them) and, with it, where the
   * #1262 `RAIL_DETENT_ALWAYS` quantisation stops and free-tracking begins:
   * rigid up to `railWidthForColumns(pins)`, free above it. An empty pool has
   * no column detents except the labelled minimum, when configured.
   * Defaults to 1 so a caller that does not know yet keeps the #1262 guard
   * rather than silently dropping it.
   */
  pinnedCount?: number
  /** The desktop sidepane opens its labelled rows at the two-column tier. */
  minimumLabelledColumns?: MinimumLabelledColumns
}

export function useRailResize({
  narrow,
  onClose,
  pinnedCount = 1,
  minimumLabelledColumns = 1,
}: UseRailResizeOptions) {
  // #816: which edge the rail docks to ('left' historical default).
  const [railSide, setRailSideState] = useState<RailSide>(() => loadRailSide())
  useEffect(() => {
    // The setting can flip from the settings sheet — follow it live.
    const sync = () => setRailSideState(loadRailSide())
    window.addEventListener(RAIL_SIDE_EVENT, sync)
    return () => window.removeEventListener(RAIL_SIDE_EVENT, sync)
  }, [])

  const usesTwoColumnTier = !narrow && minimumLabelledColumns === 2
  const [rootFontSize, setRootFontSize] = useState(() => rootFontPx())
  useLayoutEffect(() => {
    if (!usesTwoColumnTier) return
    const measure = () => setRootFontSize(rootFontPx())
    measure()
    window.addEventListener('resize', measure)
    // A rem-sized box observes text scale changes even when the viewport stays fixed.
    const probe = document.createElement('span')
    probe.setAttribute('aria-hidden', 'true')
    probe.style.cssText = 'position:fixed;left:0;top:0;width:1rem;height:0;visibility:hidden;pointer-events:none'
    document.body.appendChild(probe)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(probe)
    return () => {
      observer?.disconnect()
      probe.remove()
      window.removeEventListener('resize', measure)
    }
  }, [usesTwoColumnTier])
  const desktopFontSize = usesTwoColumnTier ? rootFontSize : undefined

  const [requestedRailWidth, setRequestedRailWidth] = useState(() =>
    loadRailWidth(typeof window !== 'undefined' ? window.innerWidth : undefined),
  )
  const normalizeWidth = useCallback(
    (width: number) => usesTwoColumnTier ? normalizeTwoColumnRailWidth(width, desktopFontSize) : width,
    [usesTwoColumnTier, desktopFontSize],
  )
  const railWidth = normalizeWidth(requestedRailWidth)
  const setRailWidth = useCallback((update: SetStateAction<number>) => {
    setRequestedRailWidth((previous) => normalizeWidth(
      typeof update === 'function' ? update(normalizeWidth(previous)) : update,
    ))
  }, [normalizeWidth])

  useEffect(() => {
    // #1083: if the user has not explicitly customized rail width, adapt default width across laptop/desktop viewports.
    const handleResize = () => {
      try {
        if (!localStorage.getItem(RAIL_WIDTH_STORAGE_KEY)) {
          setRailWidth(defaultRailWidth(window.innerWidth))
        }
      } catch {}
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [setRailWidth])

  const [isResizing, setIsResizing] = useState(false)
  const isAvatarOnly = !narrow && isAvatarOnlyWidth(railWidth)
  // #765: the divider-only state — the pane body collapses entirely and only
  // the border spine + the expand pill remain (a strict subset of avatar-only).
  const isCollapsed = !narrow && isFullyCollapsedWidth(railWidth)

  // #1289 laptop-view reclaim: the rail reserves its own slot in the flex row
  // (App.tsx in-flow shell), so a collapsed pane's 0px lets `<main>` stretch.
  // Report the reserved width as a CSS var on the shell root so any
  // absolutely-positioned chrome can follow the same 0px when collapsed
  // instead of leaving a dead gap.
  // #1697: `--os-rail-inset-start` / `--os-rail-inset-end` split that reserved
  // width onto the edge the rail actually docks to, so a workspace-centred
  // overlay (the composer agent/model selector) can inset itself past the
  // sidepane with pure CSS — no measuring, and it follows resize, collapse and
  // the #816 right-dock flip for free.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const reserved = narrow ? null : isCollapsed ? COLLAPSED_RAIL_WIDTH : railWidth
    const root = document.documentElement
    if (reserved === null) {
      root.style.removeProperty('--os-rail-width')
      root.style.removeProperty('--os-rail-inset-start')
      root.style.removeProperty('--os-rail-inset-end')
      return
    }
    root.style.setProperty('--os-rail-width', `${reserved}px`)
    root.style.setProperty(
      '--os-rail-inset-start',
      `${railSide === 'left' ? reserved : 0}px`,
    )
    root.style.setProperty('--os-rail-inset-end', `${railSide === 'right' ? reserved : 0}px`)
    return () => {
      root.style.removeProperty('--os-rail-width')
      root.style.removeProperty('--os-rail-inset-start')
      root.style.removeProperty('--os-rail-inset-end')
    }
  }, [narrow, isCollapsed, railWidth, railSide])

  const concealSidebar = useCallback(() => {
    if (narrow) {
      onClose?.()
      return
    }
    // #765: conceal now means the full edge collapse — 0px, divider only.
    setRailWidth(COLLAPSED_RAIL_WIDTH)
    saveRailWidth(COLLAPSED_RAIL_WIDTH)
  }, [narrow, onClose, setRailWidth])

  const expandSidebar = useCallback(() => {
    // Keep the pin-fit expansion and viewport default, with the desktop
    // labelled minimum applied before persisting the restored width.
    const next = normalizeWidth(railExpandWidthForPins(
      pinnedCount,
      typeof window !== 'undefined' ? window.innerWidth : undefined,
      desktopFontSize,
    ))
    setRailWidth(next)
    saveRailWidth(next)
  }, [normalizeWidth, pinnedCount, desktopFontSize, setRailWidth])

  // #741: the pill button's click is intent-gated — after a drag from the
  // pill, the trailing click gesture is the END of the resize, not a toggle.
  const handlePillToggle = useCallback(() => {
    if (pillDraggedRef.current) {
      pillDraggedRef.current = false
      return
    }
    if (isAvatarOnly || isCollapsed) {
      expandSidebar()
    }
    else {
      concealSidebar()
    }
  }, [isAvatarOnly, isCollapsed, expandSidebar, concealSidebar])

  const startDragXRef = useRef(0)
  const startWidthRef = useRef(railWidth)
  // #741: set when a drag started on the pill — the follow-up click must be
  // swallowed so the toggle does not fire at drag end.
  const pillDraggedRef = useRef(false)

  // #741: shared drag body — the resizer strip and the pill (via intent
  // detection) both funnel here, so a grab anywhere on the divider resizes.
  const beginResizeDrag = useCallback(
    (startClientX: number, pointerId: number, target: HTMLElement | null) => {
      setIsResizing(true)
      startDragXRef.current = startClientX
      startWidthRef.current = railWidth
      try {
        target?.setPointerCapture(pointerId)
      }
      catch {}

      // #816: on the right edge the row grows leftwards, so the pointer
      // vector mirrors (negative delta = wider).
      const direction = railSide === 'right' ? -1 : 1

      const draggedWidth = (clientX: number) => {
        const delta = clientX - startDragXRef.current
        // Use the same snap calculation for live frames and the persisted release.
        const dragged = startWidthRef.current + direction * delta
        return snapRailWidthToPoints(
          dragged,
          railSide,
          railSnapThresholdForPins(dragged, pinnedCount, desktopFontSize),
          pinnedCount,
          minimumLabelledColumns,
          desktopFontSize,
        )
      }
      const handlePointerMove = (e: PointerEvent) => setRailWidth(draggedWidth(e.clientX))

      const handlePointerUp = (e: PointerEvent) => {
        setIsResizing(false)
        try {
          target?.releasePointerCapture(e.pointerId)
        }
        catch {}
        window.removeEventListener('pointermove', handlePointerMove)
        window.removeEventListener('pointerup', handlePointerUp)
        window.removeEventListener('pointercancel', handlePointerUp)
        const finalWidth = draggedWidth(e.clientX)
        setRailWidth(finalWidth)
        saveRailWidth(finalWidth)
      }

      window.addEventListener('pointermove', handlePointerMove)
      window.addEventListener('pointerup', handlePointerUp)
      window.addEventListener('pointercancel', handlePointerUp)
    },
    [railWidth, railSide, pinnedCount, minimumLabelledColumns, desktopFontSize, setRailWidth],
  )

  const handleResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      beginResizeDrag(event.clientX, event.pointerId, event.currentTarget)
    },
    [beginResizeDrag],
  )

  const handleResizeKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      // #816: arrows mirror on the right rail — the grow arrow always points
      // toward the content side.
      // The arrows walk the same detents as the pointer drag.
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        const growDelta = railSide === 'right' ? -1 : 1
        const delta = event.key === 'ArrowRight' ? growDelta : -growDelta
        setRailWidth((prev) => {
          const next = railSnapStep(prev, delta, railSide, pinnedCount, minimumLabelledColumns, desktopFontSize)
          saveRailWidth(next)
          return next
        })
      }
      else if (event.key === 'Home') {
        event.preventDefault()
        // #765: Home walks all the way to the collapsed divider-only state.
        setRailWidth(COLLAPSED_RAIL_WIDTH)
        saveRailWidth(COLLAPSED_RAIL_WIDTH)
      }
      else if (event.key === 'End') {
        event.preventDefault()
        const max = normalizeWidth(clampRailWidth(MAX_RAIL_WIDTH, window.innerWidth))
        setRailWidth(max)
        saveRailWidth(max)
      }
    },
    [railSide, pinnedCount, minimumLabelledColumns, desktopFontSize, normalizeWidth, setRailWidth],
  )

  return {
    railSide,
    railWidth,
    isResizing,
    /** #741: pill intent flag — the render's onPointerDown resets it. */
    pillDraggedRef,
    isAvatarOnly,
    isCollapsed,
    concealSidebar,
    expandSidebar,
    handlePillToggle,
    beginResizeDrag,
    handleResizeStart,
    handleResizeKeyDown,
    setRailWidth,
  }
}
