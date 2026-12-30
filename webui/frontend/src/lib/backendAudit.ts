export interface BackendAuditRow {
  id: string
  source: 'assistant_turn' | 'durable_job' | 'provider_switch'
  seat: string | null
  at: string | null
  outcome_at?: string | null
  status: string
  requested_provider?: string | null
  requested_model?: string | null
  actual_provider?: string | null
  actual_model?: string | null
  gateway?: string | null
  recorded_provider?: string | null
  recorded_model?: string | null
}

export async function fetchBackendAudit(signal: AbortSignal): Promise<BackendAuditRow[]> {
  const response = await fetch('/v1/chat/backend-audit/', {
    credentials: 'same-origin', cache: 'no-store', signal,
  })
  if (!response.ok) throw new Error('Backend audit unavailable')
  const result = await response.json() as { rows: BackendAuditRow[] }
  if (!Array.isArray(result.rows)) throw new Error('Backend audit unavailable')
  return result.rows
}

/** Deduplicate confirmed API models in the server's newest-first order. */
export function recentReportedModels(
  audit: readonly BackendAuditRow[],
  catalogue: readonly { id: string; isConcreteModel?: boolean }[],
): string[] {
  const offered = new Set(catalogue.filter(row => row.isConcreteModel).map(row => row.id))
  const recent = new Set<string>()
  for (const row of audit) {
    if (
      row?.source !== 'assistant_turn' || row.status !== 'completed' || !row.at ||
      (row.gateway !== 'primary' && row.gateway !== 'fallback')
    ) continue
    const id = row.actual_model
    if (typeof id !== 'string' || !offered.has(id)) continue
    if (['default', 'none', '(none)'].includes(id.toLowerCase())) continue
    recent.add(id)
    if (recent.size === 6) break
  }
  return [...recent]
}
