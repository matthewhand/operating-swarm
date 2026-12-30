import { useRef } from 'react'
import { seatHealth, type SeatKind } from '../../lib/seatHealth'
import { remoteHealthObservation } from '../../lib/remoteHealth'

export function condition(reason: string, stale: boolean) {
  if (stale) return 'Status stale'
  if (/\b(401|403|unauthorized|forbidden|permission denied)\b/i.test(reason)) return 'Access denied'
  if (/\b(unconfigured|not configured|misconfigured)\b/i.test(reason)) return 'Configuration required'
  if (/\bhost (?:is )?offline\b/i.test(reason)) return 'Host offline'
  if (/connection refused|endpoint unreachable|econnrefused/i.test(reason)) return 'Endpoint unreachable'
  return 'Check failed · cause unknown'
}

/** Never project a kind-wide failure onto a specific host or display a raw
 * provider error (which can contain URLs or other sensitive information). */
export function SeatSignal({ seat, failed }: {
  seat: { kind: SeatKind; seatId: string } | null
  failed: boolean
}) {
  const tip = useRef<HTMLSpanElement>(null)
  if (!seat) return null
  const health = seatHealth(seat)
  const observation = seat.kind === 'remote' ? remoteHealthObservation(seat.seatId) : null
  const missing = observation?.latestStatus === 'unconfigured'
  if (!failed && !missing && health.state !== 'broken') return null
  const at = observation ? observation.checkedAt : failed ? null : health.checkedAt
  const stale = !at || Date.now() - at > 150000 || observation?.latestStatus === 'pending'
  const label = failed && !observation ? 'Remote check failed · instance unknown' :
    condition(missing ? 'unconfigured' : health.reason, stale)
  const description = label + ' · ' + (at ? new Date(at).toLocaleString() : 'Check time unavailable')
  return <span role="button" tabIndex={0} title={description} aria-label={description}
    data-testid="rail-remote-offline-dot"
    className="absolute -top-1 -right-1 z-10 grid h-5 w-5 place-items-center rounded-full bg-base-100 text-xs"
    onPointerDown={e => e.stopPropagation()}
    onClick={e => { e.preventDefault(); e.stopPropagation(); tip.current?.togglePopover() }}
    onKeyDown={e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.stopPropagation()
        e.preventDefault()
        tip.current?.togglePopover()
      }
    }}>
    <span aria-hidden className={stale ? 'opacity-60' : 'text-warning'}>{stale ? '?' : '!'}</span>
    <span ref={tip} {...{ popover: 'auto' }} role="tooltip"
      className="m-auto max-w-[90vw] rounded-lg bg-base-200 p-3 text-base-content shadow-lg">{description}</span>
  </span>
}
