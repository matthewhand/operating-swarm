import type { LlmProfile } from './api/types'
import { isApiNamespaceProfile } from './cliAgentContext'
import { isOpaqueLabel } from './selectedSessionLabel'
import { isHiddenRoutingLabel } from './routingPath'

export interface ChatModelChoice {
  /** Swarm dispatch accepts the stored connection key, never a display alias. */
  id: string
  label: string
}

export function apiManualChoice(search: URLSearchParams, saved?: string) {
  return search.get('model')?.trim() || saved?.trim() || ''
}

/** Publish only model/connection pairs for which Swarm has an actual route.
 * Additional served_models entries have no independent per-turn binding.
 * An absent endpoint never implies that two profiles share a gateway. */
export function chatModelChoices(
  rows: readonly LlmProfile[] = [], current = '', allowed: readonly string[] = [],
): ChatModelChoice[] {
  const candidates = rows.filter(row => {
    const model = row.model?.trim()
    return Boolean(model && row.id && row.connection_id === row.id &&
      !row.hidden && row.enabled === true && !row.unavailable_reason && row.model_type === 'chat' &&
      isApiNamespaceProfile(row) && !isOpaqueLabel(model) && !isHiddenRoutingLabel(model) &&
      (!row.model_ids?.length || row.model_ids.includes(model)) &&
      (!allowed.length || allowed.includes(row.id)))
  })
  const selected = candidates.filter(row => row.id === current)
  if (selected.length !== 1) return []
  const active = selected[0]
  const groups = new Map<string, LlmProfile[]>()
  for (const row of candidates) {
    if (row.id === 'default') continue
    if (row !== active && (!active.base_url || row.base_url !== active.base_url)) continue
    const key = row.model!.trim()
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  const result: ChatModelChoice[] = []
  for (const [label, group] of groups) {
    const route = group.includes(active) ? active : group.length === 1 ? group[0] : undefined
    if (route && candidates.filter(row => row.id === route.id).length === 1)
      result.push({id: route.id, label})
  }
  return result
}
