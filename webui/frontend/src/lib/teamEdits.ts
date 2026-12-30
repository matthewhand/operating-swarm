/**
 * Per-team editor overrides (REQ-81).
 *
 * A team seat can be assigned a catalog blueprint. Persistence is
 * localStorage until the roster PUT lands — same best-effort pattern as
 * `swarm_agent_edits`.
 */

export const TEAM_EDITS_KEY = 'swarm_team_edits'
export const TEAM_EDITS_CHANGED_EVENT = 'swarm:team-edits-changed'

export interface TeamEdit {
  name?: string
  blueprintId?: string
  members?: string[]
}

export type TeamEditMap = Record<string, TeamEdit>

function readMap(): TeamEditMap {
  try {
    const raw = localStorage.getItem(TEAM_EDITS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as TeamEditMap
  } catch {
    return {}
  }
}

function writeMap(map: TeamEditMap): void {
  try {
    localStorage.setItem(TEAM_EDITS_KEY, JSON.stringify(map))
  } catch {
    /* persistence is best-effort */
  }
}

function emitChange(teamId: string): void {
  try {
    window.dispatchEvent(new CustomEvent(TEAM_EDITS_CHANGED_EVENT, { detail: { teamId } }))
  } catch {
    /* jsdom / detached window */
  }
}

export function loadTeamEdit(teamId: string): TeamEdit {
  if (!teamId) return {}
  return readMap()[teamId] ?? {}
}

export function saveTeamEdit(teamId: string, patch: TeamEdit): TeamEdit {
  if (!teamId) return {}
  const map = readMap()
  const current = map[teamId] ?? {}
  const next: TeamEdit = { ...current }
  if (patch.name !== undefined) {
    const name = patch.name.trim()
    if (name) next.name = name
    else delete next.name
  }
  if (patch.blueprintId !== undefined) {
    const blueprintId = patch.blueprintId.trim()
    if (blueprintId) next.blueprintId = blueprintId
    else delete next.blueprintId
  }
  if (patch.members !== undefined) {
    const cleaned = patch.members
      .map((m) => String(m || '').trim())
      .filter((m, i, arr) => m.length > 0 && arr.indexOf(m) === i)
    if (cleaned.length > 0) next.members = cleaned
    else delete next.members
  }
  if (Object.keys(next).length === 0) delete map[teamId]
  else map[teamId] = next
  writeMap(map)
  emitChange(teamId)
  return next
}

/**
 * Load persisted members for a team / chat discussion, falling back to initial members if unset.
 */
export function loadTeamMembers(teamId: string, fallbackMembers: string[] = []): string[] {
  if (!teamId) return fallbackMembers
  const edit = loadTeamEdit(teamId)
  if (Array.isArray(edit.members) && edit.members.length > 0) {
    return [...edit.members]
  }
  return [...fallbackMembers]
}

/**
 * Save updated members for a team / chat discussion.
 */
export function saveTeamMembers(teamId: string, members: string[]): string[] {
  const saved = saveTeamEdit(teamId, { members })
  return saved.members ?? []
}

/**
 * Add a member to the chat / team discussion.
 */
export function addTeamMember(teamId: string, memberId: string, existingMembers?: string[]): string[] {
  const trimmed = memberId.trim()
  if (!trimmed) return existingMembers ?? loadTeamMembers(teamId)
  const current = loadTeamMembers(teamId, existingMembers)
  if (current.includes(trimmed)) return current
  const next = [...current, trimmed]
  return saveTeamMembers(teamId, next)
}

/**
 * Remove a member from the chat / team discussion.
 */
export function removeTeamMember(teamId: string, memberId: string, existingMembers?: string[]): string[] {
  const trimmed = memberId.trim()
  const current = loadTeamMembers(teamId, existingMembers)
  const next = current.filter((m) => m !== trimmed)
  return saveTeamMembers(teamId, next)
}

/** Catalog blueprint this team recipe uses. Empty when none is assigned. */
export function assignedTeamBlueprintId(
  team: { id: string; blueprintId?: string | null; blueprint?: string | null },
  catalogIds?: Iterable<string>,
): string {
  const fromEdit = loadTeamEdit(team.id).blueprintId?.trim()
  if (fromEdit) return fromEdit
  const fromRoster = (team.blueprintId || team.blueprint || '').trim()
  if (fromRoster) return fromRoster
  const ids = catalogIds ? new Set([...catalogIds].map((id) => id.trim()).filter(Boolean)) : null
  if (ids && ids.has(team.id)) return team.id
  return ''
}
