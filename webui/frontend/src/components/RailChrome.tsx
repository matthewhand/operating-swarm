import { createContext, useContext } from 'react'
import { X } from 'lucide-react'
import type { RailSide } from '../lib/railSide'

/** The one agents sidebar. Header controls point `aria-controls` at this id. */
export const AGENTS_SIDEBAR_ID = 'os-agents-sidebar'

/** The hint names the edge the rail is docked to, so the copy mirrors too. */
export function swipeHintText(side: RailSide): string {
  return side === 'right'
    ? 'Swipe from the right for the list'
    : 'Swipe from the left for the list'
}

export interface RailChromeValue {
  narrow: boolean
  railOpen: boolean
  railSide: RailSide
  openRail: () => void
  closeRail: () => void
}

const RailChromeContext = createContext<RailChromeValue>({
  narrow: false,
  railOpen: true,
  railSide: 'left',
  openRail: () => undefined,
  closeRail: () => undefined,
})

export const RailChromeProvider = RailChromeContext.Provider

export function useRailChrome(): RailChromeValue {
  return useContext(RailChromeContext)
}

export function SwipeHint({
  open,
  side,
  onDismiss,
}: {
  open: boolean
  side: RailSide
  onDismiss: () => void
}) {
  if (!open) return null
  return (
    <div
      role="status"
      className={`os-swipe-hint os-swipe-hint--${side}`}
      data-testid="os-swipe-hint"
      data-rail-side={side}
    >
      <p className="os-swipe-hint__text">{swipeHintText(side)}</p>
      <button
        type="button"
        className="btn btn-ghost btn-xs btn-circle shrink-0"
        aria-label="Dismiss swipe hint"
        onClick={onDismiss}
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}
