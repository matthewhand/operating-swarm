import { isOpaqueLabel } from './selectedSessionLabel'

export type HerdrTarget = { pane: string; workspace: string; label: string }

// Only an affirmative list from this configured instance can authorize a pane.
// Saved rows and workspace IDs are history, never dispatch destinations.
export function herdrTargets(remote: string, result: unknown): HerdrTarget[] {
  const response = result as { ok?: boolean; remote?: string; data?: { members?: unknown[] } }
  const members = response?.data?.members
  if (!remote || response?.remote !== remote || !response.ok || !Array.isArray(members)) return []
  const choices = new Map<string, HerdrTarget>()
  const ambiguous = new Set<string>()
  for (const value of members) {
    if (!value || typeof value !== 'object') continue
    const row = value as Record<string, unknown>
    if (row.source !== 'agent' || row.kind !== 'herdr') continue
    const read = (v: unknown) => typeof v === 'string' ? v.trim() : ''
    const pane = read(row.name)
    if (ambiguous.has(pane) || choices.has(pane) || !['idle', 'done'].includes(read(row.state))) {
      ambiguous.add(pane)
      choices.delete(pane)
      continue
    }
    const workspace = read(row.workspace)
    const label = read(row.display) || workspace
    if (pane && workspace && label && label !== pane && !isOpaqueLabel(label)) {
      choices.set(pane, { pane, workspace, label })
    }
  }
  return [...choices.values()]
}
