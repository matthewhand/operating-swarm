/**
 * Session list for the #394 / #398 search-style picker.
 *
 * Pre-filtered to one team, remote, or (later) scale-out agent. Running and
 * finished rows. Empty copy is “no sessions yet”.
 */

import { parseStartedAt, type StackFace } from './avatarStack'
import type { RemoteAgent, RemoteEntry } from './remotesCatalog'
import type { TeamRoster } from './teamRosters'
// #1692: one avatar-URL precedence for every seat surface (rail, header,
// pickers). This module used to carry a private copy of the four-name chain.
import { seatAvatarSrc } from './seatAvatar'

export type SessionStatus = 'running' | 'finished'
export type SessionGroupKind = 'team' | 'remote' | 'agent'

export interface MemberSession {
  id: string
  groupId: string
  groupKind: SessionGroupKind
  memberId: string
  title: string
  snippet: string
  status: SessionStatus
  startedAt: number
  href: string
  role?: string
  avatarSrc?: string | null
  /**
   * #1353 — the provider scope this session belongs to (`cli:<name>`,
   * `remote:<id>`, `api`, …). The session picker is scoped to the selected
   * agent's provider; a session from another provider (or the default
   * inference profile) is never listed.
   */
  provider?: string
  /**
   * #1876 — this row is a STAND-IN for the seat, not an agent the harness named.
   *
   * A remote whose harness reported no agents still gets one row so its rail row
   * has a face (#747). Flagged here so nothing downstream can mistake it for a
   * harness-reported agent; absent on every real one.
   */
  synthetic?: boolean
}

export function facesFromSessions(sessions: MemberSession[]): StackFace[] {
  return sessions.map((session) => ({
    id: session.memberId || session.id,
    agentId: session.memberId || session.id,
    name: session.title,
    startedAt: session.startedAt,
    role: session.role,
    working: session.status === 'running',
    avatarSrc: session.avatarSrc,
    src: session.avatarSrc,
  }))
}

export function filterSessions(sessions: MemberSession[], query: string): MemberSession[] {
  const q = query.trim().toLowerCase()
  if (!q) return sessions
  return sessions.filter((session) => {
    return (
      session.title.toLowerCase().includes(q) ||
      session.snippet.toLowerCase().includes(q) ||
      session.memberId.toLowerCase().includes(q)
    )
  })
}

/**
 * #1353 — scope a session list to one provider. A `null`/empty provider keeps
 * every row (no provider context). When a provider is given, only sessions
 * declaring that provider are listed; sessions with no declared provider are
 * foreign once a scope exists (they cannot be proven to belong), and a stale
 * session carrying the default inference profile is dropped by key mismatch.
 */
export function filterSessionsByProvider(
  sessions: MemberSession[],
  provider: string | null | undefined,
): MemberSession[] {
  const key = (provider ?? '').trim()
  if (!key) return sessions
  return sessions.filter((session) => (session.provider ?? '').trim() === key)
}

function memberName(member: { id: string; name?: string }): string {
  return (member.name && member.name.trim()) || member.id
}

function memberStatus(member: {
  working?: boolean
  status?: string
}): SessionStatus {
  if (member.status === 'running' || member.working) return 'running'
  return 'finished'
}

export function sessionsForTeam(team: TeamRoster): MemberSession[] {
  return team.members.map((member, index) => {
    const memberId = member.team_id && member.kind === 'team' ? member.team_id : member.id
    const startedAt = parseStartedAt(member.started_at ?? member.startedAt, index)
    const href =
      member.kind === 'team'
        ? `/chat?team=${encodeURIComponent(member.team_id || member.id)}`
        : `/chat?team=${encodeURIComponent(team.id)}&session=${encodeURIComponent(member.id)}`
    return {
      id: `${team.id}:${member.id}`,
      groupId: team.id,
      groupKind: 'team',
      memberId,
      title: memberName(member),
      snippet: member.snippet || [member.kind, member.role].filter(Boolean).join(' · '),
      status: memberStatus(member),
      startedAt,
      href,
      role: member.role,
      avatarSrc: seatAvatarSrc(member),
    }
  })
}

export function sessionsForRemote(remote: RemoteEntry): MemberSession[] {
  // Session-capable remotes (AnythingLLM/Open WebUI) are listed via operate(),
  // not a fake single-agent row that cannot resume.
  if (!remote.agents.length && remote.capabilities?.sessions) {
    return []
  }
  // #1876: a remote whose harness reported NO agents still needs a face on its
  // rail row (#747), so the stand-in stays — but it is a stand-in, and it says
  // so. It was previously indistinguishable from a harness-named agent: same
  // shape, the seat's own name on it, and an href naming a session the harness
  // never advertised. An agent name has to come from the harness; where a
  // fallback is unavoidable it must be visibly one.
  const agents: RemoteAgent[] = remote.agents.length
    ? remote.agents
    : [
        {
          id: remote.id,
          name: `${remote.title || remote.id} (seat)`,
          startedAt: 0,
          // The catalog lists local bindings. Native bots are loaded separately.
          snippet: remote.capabilities?.list ? 'Browse in Fleet' : 'No agent binding',
        },
      ]
  return agents.map((agent, index) => {
    const startedAt = parseStartedAt(agent.startedAt ?? agent.started_at, index)
    const synthetic = !remote.agents.length
    return {
      id: `${remote.id}:${agent.id}`,
      groupId: remote.id,
      groupKind: 'remote',
      memberId: agent.id,
      title: agent.name || agent.id,
      snippet: agent.snippet || [agent.role, agent.status].filter(Boolean).join(' · '),
      status: memberStatus(agent),
      startedAt,
      // A stand-in names no session: it must not offer to resume one the
      // harness never listed.
      href: synthetic
        ? `/chat?remote=${encodeURIComponent(remote.id)}`
        : `/chat?remote=${encodeURIComponent(remote.id)}&session=${encodeURIComponent(agent.id)}`,
      role: agent.role,
      avatarSrc: seatAvatarSrc(agent),
      ...(synthetic ? { synthetic: true as const } : {}),
    }
  })
}

export function stackFacesForTeam(team: TeamRoster): StackFace[] {
  return facesFromSessions(sessionsForTeam(team))
}

export function stackFacesForRemote(remote: RemoteEntry): StackFace[] {
  return facesFromSessions(sessionsForRemote(remote))
}

/**
 * REQ-130 / REQ-846: Default talk-to session for a team.
 * Prefers configured Chief of Staff (cos / chief_of_staff), falls back to first member.
 */
export function defaultSessionForTeam(team: TeamRoster): MemberSession | null {
  const sessions = sessionsForTeam(team)
  if (sessions.length === 0) return null
  const cos = sessions.find(
    (s) =>
      s.memberId === 'cos' ||
      s.role === 'chief_of_staff' ||
      s.role === 'cos' ||
      /chief.?of.?staff/i.test(s.role || '') ||
      /cos/i.test(s.title),
  )
  return cos || sessions[0] || null
}

/**
 * "Select Agent" is only useful when there is more than one listed bot
 * (or team member) to choose. Zero or one: omit the control. A single
 * bot is already implicit; an empty remote uses the existing Add/bind path.
 */
export function shouldShowSelectAgent(
  sessions: readonly MemberSession[] | null | undefined,
): boolean {
  return Boolean(sessions && sessions.length > 1)
}

/**
 * REQ-130: Default talk-to session for a remote.
 * Prefers configured Chief of Staff, falls back to first member.
 */
export function defaultSessionForRemote(remote: RemoteEntry): MemberSession | null {
  const sessions = sessionsForRemote(remote)
  if (sessions.length === 0) return null
  const cos = sessions.find(
    (s) =>
      s.memberId === 'cos' ||
      s.role === 'chief_of_staff' ||
      s.role === 'cos' ||
      /chief.?of.?staff/i.test(s.role || '') ||
      /cos/i.test(s.title),
  )
  return cos || sessions[0] || null
}

