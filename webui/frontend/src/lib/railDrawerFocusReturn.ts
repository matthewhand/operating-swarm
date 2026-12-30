import { useEffect, useRef, type RefObject } from 'react'
import { pageModalIsOpen } from './typingFocus'

interface RailDrawerFocusReturnOptions {
  overlayOpen: boolean
  drawerHidden: boolean
  drawerRef: RefObject<HTMLElement | null>
  backdropRef: RefObject<HTMLButtonElement | null>
}

function focusOpener(node: HTMLElement | null): boolean {
  if (!node?.isConnected ||
      node.closest('[inert], [hidden], [aria-hidden="true"], [aria-disabled="true"]') ||
      node.matches(':disabled') || getComputedStyle(node).visibility !== 'visible') return false

  const rect = node.getBoundingClientRect()
  if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 ||
      rect.top >= window.innerHeight || rect.left >= window.innerWidth) return false

  node.focus({ preventScroll: true })
  return document.activeElement === node
}

export function useRailDrawerFocusReturn({
  overlayOpen,
  drawerHidden,
  drawerRef,
  backdropRef,
}: RailDrawerFocusReturnOptions) {
  const openerRef = useRef<HTMLElement | null>(null)
  const wasOverlayOpen = useRef(false)

  useEffect(() => {
    const wasOpen = wasOverlayOpen.current
    wasOverlayOpen.current = overlayOpen

    const focused = document.activeElement
    const drawerOwnedFocus = focused == null || focused === document.body ||
      focused === document.documentElement || focused === backdropRef.current ||
      Boolean(drawerRef.current?.contains(focused))

    if (overlayOpen) {
      if (!wasOpen) {
        openerRef.current = focused instanceof HTMLElement && !drawerOwnedFocus ? focused : null
      }
      return
    }
    if (!wasOpen) return

    const opener = openerRef.current
    openerRef.current = null
    // Docking or resizing can end the overlay while the rail stays open.
    if (!drawerHidden || !drawerOwnedFocus || pageModalIsOpen()) return

    if (focusOpener(opener)) return
    document.getElementById('os-main')?.focus({ preventScroll: true })
  }, [overlayOpen, drawerHidden, drawerRef, backdropRef])
}
