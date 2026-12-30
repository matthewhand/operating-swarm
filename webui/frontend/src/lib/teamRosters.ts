import { seatAvatarSrc } from './seatAvatar'

/**
 * Team rosters for the AGENTS sidepane + team-member chat dropdown.
 *
 * Source of truth is team_rosters.json (or GET /v1/team-rosters/) — never the
 * Django LLM-alias /v1/teams/ admin registry.
 *
 * If no file/GET is present (or it is empty), a one-team stub fixture keeps
 * the sidepane populated so Teams are visible.
 */

export const TEAM_ROSTER_URLS = ['/team_rosters.json', '/v1/team-rosters/'] as const

export const ALL_MEMBERS_TARGET = 'all'
export const MANAGE_TEAMS_VALUE = '__manage__'
export const MANAGE_TEAMS_HREF = '/teams/'

/**
 * Explicit "All members" marker (#288).
 *
 * `session=` alone cannot carry the choice: a member id writes `session=<id>`,
 * while All members has no id to write — so a blank `session` is
 * indistinguishable from "no choice yet", and ChatPage re-defaults that state to
 * the team's nominated seat (#169). Without this marker an explicit All members
 * pick is silently lost on reload.
 */
export const ALL_MEMBERS_PARAM = 'members'

/** True when the URL carries an explicit All members pick. */
export function isAllMembersChoice(value: string | null | undefined): boolean {
  return value === ALL_MEMBERS_TARGET
}

/**
 * Shared ?team=&session= contract for the header Team members dropdown
 * and the rail SessionPicker (REQ-171A-1 / #601).
 *
 * A member id writes `session=<id>`. All members clears `session` and sets
 * `members=all` so the choice survives a reload (#288); the picker itself still
 * has no all-members href — `all` is only the send-target sentinel.
 */
export function applyTeamMemberSessionParam(
  params: URLSearchParams,
  teamId: string,
  memberId: string,
): URLSearchParams {
  const next = new URLSearchParams(params)
  if (teamId) next.set('team', teamId)
  // #1445: a leftover AnythingLLM `?remote=` must not keep the header on the
  // previous remote seat while `?team=` is written.
  next.delete('remote')
  next.delete('blueprint')
  next.delete('cli')
  next.delete('model')
  if (!memberId || memberId === ALL_MEMBERS_TARGET) {
    next.delete('session')
    next.set(ALL_MEMBERS_PARAM, ALL_MEMBERS_TARGET)
  } else {
    next.set('session', memberId)
    next.delete(ALL_MEMBERS_PARAM)
  }
  return next
}

export interface TeamMember {
  id: string
  name: string
  kind?: string
  role?: string
  /** Nested roster id when kind=team (REQ-28 teams-of-teams). */
  team_id?: string
  /** ISO / epoch when this member became active (REQ-68 stack stagger). */
  started_at?: string
  startedAt?: number
  working?: boolean
  status?: 'running' | 'finished'
  snippet?: string
  avatar?: string
  avatar_path?: string
  avatarSrc?: string
  src?: string
}

export interface TeamRoster {
  /** The client sample can be opened explicitly but grants no workspace mode. */
  exampleOnly?: true
  chiefOfStaffId?: string
  id: string
  name: string
  description: string
  members: TeamMember[]
  /** Catalog recipe assigned to this team (REQ-81). */
  blueprintId?: string
  blueprint?: string
  persona_count?: number
  personas?: Array<{ name: string }>
  /** #601: server-stamped activity instant (epoch ms), absent when unknown. */
  lastMessageAt?: number
  rail_cache_scope?: string
  /** #844: server-derived recent-activity snippet, absent when unknown. */
  lastMessage?: string
  /** #1441: ``error`` when lastMessage is a failure preview. */
  lastMessageClass?: 'error'
  /**
   * The stored scheduling flag, **verbatim** — never coerced here.
   *
   * `serialize_roster` publishes a real bool, but a row that arrived some other
   * way can carry the string `"false"`, and `normalize_sequential`
   * (`src/swarm/core/team_rosters.py`) reads that as **off** while JavaScript
   * truthiness reads it as on. The one coercion is `relationForRoster`
   * (`lib/groupingTaxonomy.ts`), the TypeScript mirror of `relation_for_roster`
   * in `src/swarm/core/grouping.py`; this module stores and forwards, exactly
   * as `RigTopologyInput.sequential` does.
   *
   * **This field used to be dropped here.** `/team_rosters.json` — the endpoint
   * `fetchTeamRosters` reads for the rail — serves `serialize_roster`, so the
   * flag arrived and `parseRoster` discarded it. Every rail consumer therefore
   * saw `undefined`, which reads as a fan-out, so a relay was indistinguishable
   * from a fan-out on the rail. Nothing failed: an absent field is
   * indistinguishable from an absent answer.
   */
  sequential?: unknown
}

/** One-team fixture so the sidepane stays visible without a live roster file. */
export const DEMO_TEAM_ROSTER: TeamRoster = {
  exampleOnly: true,
  id: 'demo-team',
  name: 'Demo Rig',
  description: 'Example multi-agent roster',
  members: [
    { id: 'codey', name: 'Codey', kind: 'agent', role: 'coder' },
    { id: 'stewie', name: 'Stewie', kind: 'agent', role: 'ops' },
  ],
}

export function teamHideId(teamId: string): string {
  return `team:${teamId}`
}

export function teamThreadId(teamId: string): string {
  return `team-${teamId}`
}

export function memberOptionLabel(member: TeamMember): string {
  const name = member.name || member.id
  const kindRole = [member.kind, member.role].filter(Boolean).join('/')
  return kindRole ? `${name} (${kindRole})` : name
}

/**
 * Member ids named by a send target.
 *
 * `all`, `*`, and a blank target name nobody — they address the roster.
 * A comma-separated list names each id; empty pieces are dropped.
 */
export function splitMemberTarget(target: string | null | undefined): string[] {
  const dest = (target ?? '').trim()
  if (!dest || dest === ALL_MEMBERS_TARGET || dest === '*') return []
  return dest.split(',').map((part) => part.trim()).filter(Boolean)
}

/**
 * The one member a team target addresses.
 *
 * A subset (`codey,stewie`) and a whole-roster target address more than one
 * seat, so callers that paint or lock a single member get `''`.
 */
export function singleAddressedMember(target: string | null | undefined): string {
  const parts = splitMemberTarget(target)
  return parts.length === 1 ? parts[0] : ''
}

/** Roster ids a send can name. The All-members sentinel is not a member. */
export function rosterMemberIds(memberIds: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of memberIds) {
    const id = raw.trim()
    if (!id || id === ALL_MEMBERS_TARGET || id === '*') continue
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * True when the target addresses the whole roster.
 *
 * `all`, `*`, and a blank target do. A comma-separated list does not, even
 * when it happens to name every current member: that list is a subset that
 * would miss someone added later, and the explicit All-members choice is the
 * one the URL stores as `members=all`.
 */
export function isWholeRosterTarget(target: string | null | undefined): boolean {
  return splitMemberTarget(target).length === 0
}

export interface MemberSelectionCount {
  selected: number
  total: number
}

/**
 * How many roster members the send target addresses, over how many exist.
 *
 * A whole-roster target counts as every member (`4/4`), not as one sentinel
 * row. A subset counts only ids that are actually on the roster, so a stale
 * id cannot inflate the numerator.
 */
export function memberSelectionCount(
  target: string | null | undefined,
  memberIds: readonly string[],
): MemberSelectionCount {
  const roster = rosterMemberIds(memberIds)
  const total = roster.length
  if (isWholeRosterTarget(target)) return { selected: total, total }
  const known = new Set(roster)
  const selected = splitMemberTarget(target).filter((id) => known.has(id)).length
  return { selected, total }
}

/** The count the team picker paints: `2/4 selected`. */
export function formatMemberSelectionCount(count: MemberSelectionCount): string {
  return `${count.selected}/${count.total} selected`
}

/**
 * The one member Solo should address.
 *
 * The highlighted roster row wins, so Solo follows the arrow-key highlight
 * rather than a hidden default. Otherwise the member already addressed alone
 * stays addressed. Otherwise the first roster member. An empty roster has
 * nobody to address, so the target stays the whole-roster sentinel.
 */
export function soloMemberTarget(
  current: string | null | undefined,
  highlightedId: string | null | undefined,
  memberIds: readonly string[],
): string {
  const roster = rosterMemberIds(memberIds)
  if (roster.length === 0) return ALL_MEMBERS_TARGET
  const highlight = (highlightedId ?? '').trim()
  if (highlight && roster.includes(highlight)) return highlight
  const addressed = splitMemberTarget(current).filter((id) => roster.includes(id))
  if (addressed.length === 1) return addressed[0]
  return roster[0]
}

/**
 * Next send target after a palette row is toggled.
 *
 * All members replaces the list. A member is added or removed. The last
 * remaining member stays selected: clearing it used to fall through to
 * everyone, so unchecking the seat you were talking to broadcast the next
 * send. Whole-roster is only the All members row.
 */
export function toggleTeamMemberTarget(
  current: string | null | undefined,
  memberId: string,
): string {
  const id = memberId.trim()
  if (!id || id === ALL_MEMBERS_TARGET || id === '*') return ALL_MEMBERS_TARGET
  const currentList = splitMemberTarget(current)
  if (currentList.includes(id)) {
    if (currentList.length === 1) return currentList[0]
    return currentList.filter((item) => item !== id).join(',')
  }
  return [...currentList, id].join(',')
}

/** Human label for the team send-target dropdown (All members or a seat). */
export function memberTargetLabel(target: string, team: TeamRoster | null | undefined): string {
  const parts = splitMemberTarget(target)
  if (parts.length === 0) return 'All members'
  if (parts.length === 1) {
    const member = team?.members.find((item) => item.id === parts[0])
    return member ? memberOptionLabel(member) : parts[0]
  }
  const names = parts.map((part) => {
    const member = team?.members.find((item) => item.id === part)
    return member ? (member.name || member.id) : part
  })
  return names.join(', ')
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseMember(raw: unknown): TeamMember | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id) return null
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id
  const kind = typeof rec.kind === 'string' ? rec.kind : undefined
  const role = typeof rec.role === 'string' ? rec.role : undefined
  const teamId = typeof rec.team_id === 'string' ? rec.team_id.trim() : ''
  const member: TeamMember = { id, name, kind, role }
  if (kind === 'team') {
    member.team_id = teamId || id
  } else if (teamId) {
    member.team_id = teamId
  }
  if (typeof rec.started_at === 'string' && rec.started_at.trim()) {
    member.started_at = rec.started_at.trim()
  }
  if (typeof rec.startedAt === 'number' && Number.isFinite(rec.startedAt)) {
    member.startedAt = rec.startedAt
  }
  const avatarSrc = seatAvatarSrc(rec)
  if (avatarSrc) member.avatarSrc = avatarSrc
  if (rec.working === true) member.working = true
  if (rec.status === 'running' || rec.status === 'finished') member.status = rec.status
  if (typeof rec.snippet === 'string') member.snippet = rec.snippet
  return member
}

function looksLikeRoster(rec: Record<string, unknown>): boolean {
  if (rec.object === 'blueprint') return false
  // object=team without members is the Django LLM-alias /v1/teams/ shape — skip.
  if (rec.object === 'team_roster') return true
  return Array.isArray(rec.members)
}

function parseRoster(raw: unknown): TeamRoster | null {
  const rec = asRecord(raw)
  if (!rec || !looksLikeRoster(rec)) return null
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id) return null
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id
  const description = typeof rec.description === 'string' ? rec.description : ''
  const members = Array.isArray(rec.members)
    ? rec.members.map(parseMember).filter((m): m is TeamMember => m !== null)
    : []
  const blueprintId =
    typeof rec.blueprint_id === 'string' && rec.blueprint_id.trim()
      ? rec.blueprint_id.trim()
      : typeof rec.blueprint === 'string' && rec.blueprint.trim()
        ? rec.blueprint.trim()
        : undefined
  const personas = Array.isArray(rec.personas)
    ? rec.personas
        .map((item) => {
          if (!item || typeof item !== 'object') return null
          const personaName = typeof (item as { name?: unknown }).name === 'string'
            ? (item as { name: string }).name.trim()
            : ''
          return personaName ? { name: personaName } : null
        })
        .filter((item): item is { name: string } => item !== null)
    : undefined
  const chief = rec.chief_of_staff_id ?? rec.chiefOfStaffId
  const personaCount =
    typeof rec.persona_count === 'number' && Number.isFinite(rec.persona_count)
      ? rec.persona_count
      : undefined
  return {
    id,
    name,
    description,
    ...(rec.exampleOnly === true ? { exampleOnly: true as const } : {}),
    members,
    ...(typeof chief === 'string' && members.some((m) => m.id === chief)
      ? { chiefOfStaffId: chief }
      : {}),
    ...(blueprintId ? { blueprintId, blueprint: blueprintId } : {}),
    ...(personaCount != null ? { persona_count: personaCount } : {}),
    ...(personas ? { personas } : {}),
    // Forwarded uncoerced, and only when the key is actually present, so an
    // absent flag stays absent rather than becoming a stored `false` — the
    // difference the composer reads to decide whether the operator ever chose.
    ...('sequential' in rec ? { sequential: rec.sequential } : {}),
    ...(typeof rec.rail_cache_scope === 'string' ? {rail_cache_scope: rec.rail_cache_scope} : {}),
    ...parseRosterLastMessageAt(rec),
    ...parseRosterLastMessageText(rec),
    ...parseRosterLastMessageClass(rec),
  }
}

function parseRosterLastMessageClass(
  rec: Record<string, unknown>,
): { lastMessageClass: 'error' } | Record<string, never> {
  const raw = rec.last_message_class ?? rec.lastMessageClass ?? rec.preview_class
  if (raw === 'error') return { lastMessageClass: 'error' }
  return {}
}

/** #844: pass the server snippet through (validated string). */
function parseRosterLastMessageText(rec: Record<string, unknown>): { lastMessage: string } | Record<string, never> {
  const raw = rec.last_message ?? rec.lastMessage
  if (typeof raw === 'string' && raw.trim()) return { lastMessage: raw }
  return {}
}

/** #601: server stamps ISO-8601 or epoch-ms; normalise to epoch ms or absent. */
function parseRosterLastMessageAt(rec: Record<string, unknown>): { lastMessageAt: number } | Record<string, never> {
  const raw = rec.last_message_at ?? rec.lastMessageAt
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return { lastMessageAt: raw }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return { lastMessageAt: parsed }
  }
  return {}
}

/** Accept list envelopes, `{ teams: [...] }`, or a bare array. */
export function parseTeamRosters(payload: unknown): TeamRoster[] {
  if (Array.isArray(payload)) {
    return payload.map(parseRoster).filter((t): t is TeamRoster => t !== null)
  }
  const rec = asRecord(payload)
  if (!rec) return []
  const list = Array.isArray(rec.data)
    ? rec.data
    : Array.isArray(rec.teams)
      ? rec.teams
      : null
  if (!list) return []
  return list.map(parseRoster).filter((t): t is TeamRoster => t !== null)
}

/**
 * Load rosters from team_rosters.json / GET. Empty or missing → demo stub.
 * Never reads /v1/teams/ (LLM-alias admin).
 */
export async function fetchTeamRosters(): Promise<TeamRoster[]> {
  for (const url of TEAM_ROSTER_URLS) {
    try {
      const response = await fetch(url, { headers: { Accept: 'application/json' } })
      if (!response.ok) continue
      const parsed = parseTeamRosters(await response.json())
      if (parsed.length > 0) return parsed
    } catch {
      // Try the next candidate; stub is the last resort.
    }
  }
  return [DEMO_TEAM_ROSTER]
}
