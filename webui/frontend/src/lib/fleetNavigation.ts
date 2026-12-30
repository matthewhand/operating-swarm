export interface FleetNavigation {
  seatId: string
  parentTeam: string
  parentQuery: string
}

/** A temporary reveal belongs to the exact selected seat and one history entry. */
export function fleetNavigationForSeat(state: unknown, seatId: string): FleetNavigation | null {
  const entry = (state as { fleetNavigation?: Partial<FleetNavigation> } | null)?.fleetNavigation
  if (!seatId || entry?.seatId !== seatId || !entry.parentTeam ||
      typeof entry.parentQuery !== 'string' ||
      new URLSearchParams(entry.parentQuery).get('team') !== entry.parentTeam) return null
  return { seatId, parentTeam: entry.parentTeam, parentQuery: entry.parentQuery }
}
