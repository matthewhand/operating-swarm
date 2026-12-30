/**
 * Dynamic Subagents Registration & Events
 *
 * Handles runtime one-shot subagents spawned during task execution or fan-out.
 * Persists the parent's history and dispatches DYNAMIC_SUBAGENT_SPAWNED_EVENT
 * so the parent chat view can list them. Spawned helpers never occupy the
 * side pane or agent rail (#2558).
 */
import { isSubagentActive } from './subagentHistory'
import { resolveSubagentName } from './subagentName'

export const DYNAMIC_SUBAGENTS_STORAGE_KEY = 'swarm_dynamic_subagents'
export const DYNAMIC_SUBAGENT_SPAWNED_EVENT = 'swarm:dynamic-subagent-spawned'

export interface SubagentRunEvent {
  kind: 'tool' | 'output' | 'result'
  name?: string
  text?: string
  output?: string
}

export interface DynamicSubagent {
  id: string
  name: string
  parentAgentId?: string
  role?: string
  status?: 'running' | 'completed' | 'failed' | 'idle' | string
  task?: string
  summary?: string
  prompt?: string
  result?: string
  events?: SubagentRunEvent[]
  avatar_path?: string
  timestamp?: number
  startedAt?: number
  finishedAt?: number
  [key: string]: unknown
}

export interface DynamicSubagentSpawnedDetail {
  subagent?: DynamicSubagent
  subagents?: DynamicSubagent[]
  id?: string
  name?: string
  parentAgentId?: string
  role?: string
  status?: string
}

export function parseDynamicSubagents(raw: string | null): DynamicSubagent[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is DynamicSubagent =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof item.id === 'string' &&
            item.id.length > 0,
        ),
    )
  } catch {
    return []
  }
}

export function loadDynamicSubagents(): DynamicSubagent[] {
  try {
    return parseDynamicSubagents(localStorage.getItem(DYNAMIC_SUBAGENTS_STORAGE_KEY))
  } catch {
    return []
  }
}

export function saveDynamicSubagents(subagents: DynamicSubagent[]): DynamicSubagent[] {
  try {
    localStorage.setItem(DYNAMIC_SUBAGENTS_STORAGE_KEY, JSON.stringify(subagents))
  } catch {
    /* storage quota / unavailable */
  }
  return subagents
}

/** Drop keys a caller left unset so a partial update cannot erase stored fields. */
function registrationPatch(agent: DynamicSubagent): DynamicSubagent {
  const patch: DynamicSubagent = { ...agent }
  for (const key of Object.keys(patch)) {
    if (patch[key] === undefined) delete patch[key]
  }
  // A blank parent is "not in this payload", not a move off the owning chat.
  if (!String(patch.parentAgentId || '').trim()) delete patch.parentAgentId
  return patch
}

export function registerDynamicSubagent(agent: DynamicSubagent): DynamicSubagent[] {
  if (!agent || !agent.id) return loadDynamicSubagents()
  const current = loadDynamicSubagents()
  const existingIndex = current.findIndex((item) => item.id === agent.id)
  const resolvedName = resolveSubagentName({
    name: agent.name,
    prompt: agent.prompt || agent.task,
    task: agent.task,
    id: agent.id,
    role: agent.role,
  })
  const patch = registrationPatch(agent)
  let updated: DynamicSubagent[]
  if (existingIndex >= 0) {
    const previous = current[existingIndex]
    if (!isSubagentActive(previous.status) && isSubagentActive(patch.status)) {
      // A late fan-out snapshot must not paint a finished child as running.
      delete patch.status
      delete patch.startedAt
    }
    const merged: DynamicSubagent = {
      ...previous,
      ...patch,
      name: resolvedName || previous.name,
    }
    if (!isSubagentActive(merged.status) && !merged.finishedAt) {
      merged.finishedAt = Date.now()
    }
    updated = [...current]
    updated[existingIndex] = merged
  } else {
    const now = Date.now()
    const newEntry: DynamicSubagent = {
      status: 'running',
      ...patch,
      name: resolvedName,
      timestamp: agent.timestamp ?? now,
      startedAt: agent.startedAt ?? agent.timestamp ?? now,
    }
    if (!isSubagentActive(newEntry.status) && !newEntry.finishedAt) {
      newEntry.finishedAt = newEntry.timestamp
    }
    updated = [...current, newEntry]
  }
  saveDynamicSubagents(updated)

  try {
    const saved = updated.find((item) => item.id === agent.id) || agent
    window.dispatchEvent(
      new CustomEvent<DynamicSubagentSpawnedDetail>(DYNAMIC_SUBAGENT_SPAWNED_EVENT, {
        detail: {
          subagent: saved,
          subagents: updated,
          id: saved.id,
          name: saved.name,
          parentAgentId: saved.parentAgentId,
          role: saved.role,
          status: saved.status,
        },
      }),
    )
  } catch {
    /* non-browser environment */
  }

  return updated
}

export function updateDynamicSubagentStatus(
  id: string,
  status: string,
  summary?: string,
): DynamicSubagent[] {
  if (!id) return loadDynamicSubagents()
  const current = loadDynamicSubagents()
  const target = current.find((item) => item.id === id)
  if (!target) return current
  return registerDynamicSubagent({
    ...target,
    status,
    ...(summary ? { summary } : {}),
  })
}

export function removeDynamicSubagent(id: string): DynamicSubagent[] {
  const current = loadDynamicSubagents()
  const filtered = current.filter((item) => item.id !== id)
  saveDynamicSubagents(filtered)
  try {
    window.dispatchEvent(
      new CustomEvent<DynamicSubagentSpawnedDetail>(DYNAMIC_SUBAGENT_SPAWNED_EVENT, {
        detail: {
          subagents: filtered,
          id,
        },
      }),
    )
  } catch {
    /* non-browser */
  }
  return filtered
}

export function clearDynamicSubagents(): void {
  try {
    localStorage.removeItem(DYNAMIC_SUBAGENTS_STORAGE_KEY)
  } catch {
    /* ignore */
  }
  try {
    window.dispatchEvent(
      new CustomEvent<DynamicSubagentSpawnedDetail>(DYNAMIC_SUBAGENT_SPAWNED_EVENT, {
        detail: { subagents: [] },
      }),
    )
  } catch {
    /* ignore */
  }
}

export function getDynamicSubagent(id: string): DynamicSubagent | undefined {
  return loadDynamicSubagents().find((item) => item.id === id)
}
