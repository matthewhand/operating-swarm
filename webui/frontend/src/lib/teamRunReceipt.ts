// Historical team results are read-only. Never hydrate them as live jobs.
type Leg = { id: string; label: string; status: 'done' | 'error' | 'cancelled' }
export type TeamRunReceipt = { batch_id: string; roster_id: string; legs: Leg[] }

function label(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 256
}

export function parseTeamRun(value: unknown): TeamRunReceipt | undefined {
  if (!value || typeof value !== 'object') return
  const { batch_id, roster_id, legs } = value as Partial<TeamRunReceipt>
  if (!label(batch_id) || !label(roster_id) || !Array.isArray(legs) || !legs.length) return
  const seen = new Set<string>()
  const ordered: Leg[] = []
  for (const leg of legs) {
    if (!leg || !label(leg.id) || seen.has(leg.id) || !label(leg.label)) return
    if (!['done', 'error', 'cancelled'].includes(leg.status)) return
    seen.add(leg.id)
    ordered.push({ id: leg.id, label: leg.label, status: leg.status })
  }
  return { roster_id, batch_id, legs: ordered }
}
