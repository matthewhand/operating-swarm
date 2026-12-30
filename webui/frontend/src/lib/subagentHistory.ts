/**
 * #2558 — parent-scoped Active / Done grouping for ephemeral subagents.
 */
import { isPrimaryRole } from './agentRoles'
import { SUPPORT_AGENT_ID, isPrimarySeatRole } from './supportAgent'
import type { DynamicSubagent } from './dynamicSubagents'

/**
 * Primary may spawn one-shot helpers. Recognition includes the retired
 * `support` / `helper` spellings and the Support seat id — `isPrimaryRole`
 * is the narrower wiring question and would hide the tab on a stored
 * pre-rename role.
 */
export function agentCanSpawnSubagents(role: unknown, agentId?: string): boolean {
  if (isPrimarySeatRole(role) || isPrimaryRole(role)) return true
  return String(agentId || '').trim().toLowerCase() === SUPPORT_AGENT_ID
}

export function parentHasSubagentHistory(
  parentAgentId: string,
  items: readonly DynamicSubagent[],
): boolean {
  const grouped = groupSubagentsForParent(items, parentAgentId)
  return grouped.active.length > 0 || grouped.done.length > 0
}

/** Hide the Edit Agent Subagents tab when the seat cannot spawn and has no history. */
export function shouldShowSubagentsEditorTab(
  role: unknown,
  parentAgentId: string,
  items: readonly DynamicSubagent[],
): boolean {
  return (
    agentCanSpawnSubagents(role, parentAgentId) ||
    parentHasSubagentHistory(parentAgentId, items)
  )
}

export function isSubagentActive(status?: string): boolean {
  const normalized = String(status || '').trim().toLowerCase()
  if (!normalized) return true
  if (
    normalized === 'completed' ||
    normalized === 'done' ||
    normalized === 'finished' ||
    normalized === 'success' ||
    normalized === 'failed' ||
    normalized === 'error' ||
    normalized === 'denied' ||
    normalized === 'rejected' ||
    normalized === 'cancelled' ||
    normalized === 'canceled'
  ) {
    return false
  }
  return (
    normalized === 'running' ||
    normalized === 'in_progress' ||
    normalized === 'working' ||
    normalized === 'active' ||
    normalized === 'idle'
  )
}

export function subagentsForParent(
  items: readonly DynamicSubagent[],
  parentAgentId: string,
): DynamicSubagent[] {
  const parent = parentAgentId.trim()
  if (!parent) return []
  return items.filter((item) => String(item.parentAgentId || '').trim() === parent)
}

export function groupSubagentsForParent(
  items: readonly DynamicSubagent[],
  parentAgentId: string,
): { active: DynamicSubagent[]; done: DynamicSubagent[] } {
  const mine = subagentsForParent(items, parentAgentId)
  const active: DynamicSubagent[] = []
  const done: DynamicSubagent[] = []
  for (const item of mine) {
    if (isSubagentActive(item.status)) active.push(item)
    else done.push(item)
  }
  return { active, done }
}

export function formatSubagentElapsed(startedAt: number, nowMs: number = Date.now()): string {
  const elapsed = Math.max(0, nowMs - startedAt)
  const totalSec = Math.floor(elapsed / 1000)
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

export function formatSubagentRelative(finishedAt: number, nowMs: number = Date.now()): string {
  const diff = Math.max(0, nowMs - finishedAt)
  if (diff < 60 * 1000) return 'Just now'
  if (diff < 60 * 60 * 1000) {
    const mins = Math.floor(diff / 60000)
    return `${mins} min ago`
  }
  if (diff < 24 * 60 * 60 * 1000) {
    const hours = Math.floor(diff / (60 * 60 * 1000))
    return `${hours} hr ago`
  }
  const days = Math.floor(diff / (24 * 60 * 60 * 1000))
  return days === 1 ? '1 day ago' : `${days} days ago`
}

export function truncateSubagentStatus(text: string, max = 72): string {
  const value = text.replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  if (max <= 1) return '…'
  return `${value.slice(0, max - 1).trimEnd()}…`
}

export function subagentStatusLine(item: DynamicSubagent): string {
  return truncateSubagentStatus(String(item.summary || item.task || item.prompt || item.result || ''))
}

export function subagentTimeLabel(item: DynamicSubagent, nowMs: number = Date.now()): string {
  const started = Number(item.startedAt ?? item.timestamp ?? 0)
  const finished = Number(item.finishedAt ?? 0)
  if (isSubagentActive(item.status)) {
    if (Number.isFinite(started) && started > 0) return formatSubagentElapsed(started, nowMs)
    return ''
  }
  const doneAt = Number.isFinite(finished) && finished > 0 ? finished : started
  if (Number.isFinite(doneAt) && doneAt > 0) return formatSubagentRelative(doneAt, nowMs)
  return ''
}
