/**
 * #1902 — the discussion index, drawn on a seat face.
 *
 * One component, used wherever a conversation's seat face is drawn, so the
 * marker is a single element with a single accessible name rather than a class
 * string copied per call site.
 *
 * Two rules live here and nowhere else:
 *
 *   - **The glyph is decoration.** `#2` is `aria-hidden`; the fact it states is
 *     carried by a clipped text node beside it. A screen reader that only
 *     announced "hash two" would be reporting a glyph, not a discussion.
 *   - **No marker means no node at all.** `plan.overlay === null` renders nothing,
 *     because a `sr-only` sentence about a discussion that is not numbered is
 *     noise, and an empty badge is decoration pretending to be information.
 *
 * Theme tokens only, no animation (so there is no motion to suppress under
 * `prefers-reduced-motion`), and no `index.css` — the frame is Tailwind utilities
 * on a `relative` parent.
 */
import type { SeatInstancePlan } from '../lib/seatInstances'

export const SEAT_INSTANCE_BADGE_TESTID = 'os-seat-instance-badge'
export const SEAT_INSTANCE_LABEL_TESTID = 'os-seat-instance-label'

export interface SeatInstanceBadgeProps {
  plan: SeatInstancePlan
  /** Prefix for the clipped text, e.g. `Codey`. Omitted when there is no name. */
  seatName?: string | null
  className?: string
  inline?: boolean
}

export default function SeatInstanceBadge({
  plan,
  seatName = '',
  className = '',
  inline = false,
}: SeatInstanceBadgeProps) {
  if (!plan.secondary || !plan.overlay || !plan.label) return null
  const name = typeof seatName === 'string' ? seatName.trim() : ''
  const label = name ? `${name} — ${plan.label}` : plan.label
  return (
    <span className={`pointer-events-none ${inline ? 'inline-flex' : 'absolute -bottom-0.5 -right-0.5'} ${className}`.trim()}>
      <span
        aria-hidden="true"
        data-testid={SEAT_INSTANCE_BADGE_TESTID}
        data-seat-instance={String(plan.index)}
        data-seat-instance-total={String(plan.total)}
        className="block rounded-full border border-base-100 bg-base-content px-1 text-[9px] font-semibold leading-tight text-base-100"
      >
        {plan.overlay}
      </span>
      <span className="sr-only" data-testid={SEAT_INSTANCE_LABEL_TESTID}>
        {label}
      </span>
    </span>
  )
}
