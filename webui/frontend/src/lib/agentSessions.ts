/**
 * REQ-105 — Django-backed sessions for any agent.
 *
 * Shared picker chrome with #468. This module lists / creates swarm-owned
 * rows only. It does not browse CLI provider sessions.
 */

import { apiGet, apiPost, type ApiRequestOptions } from './api'
import { agentIdFromBlueprint, setConversationIdForAgent } from './agentChat'
import { formatRailTimestamp } from './chatTime'
import {
  listAgentSessions,
  upsertAgentSession,
  type AgentSession,
  type AgentSessionStatus,
} from './scaleOutSessions'

export const AGENT_SESSIONS_EVENT = 'swarm:agent-sessions'

export interface DjangoAgentSession {
  id: string
  conversation_id: string
  agent_id: string
  title: string
  snippet: string
  created_at: string
  updated_at: string
  labels: string[]
  cli_session_id: string | null
  status: AgentSessionStatus
  started_at?: string
  updated_at_ms?: number
  started_at_ms?: number
  empty?: boolean
  unused_browser_session?: boolean
}

export interface AgentSessionList {
  object: string
  agent_id: string
  sessions: DjangoAgentSession[]
  history_only?: boolean
  default_conversation_id?: string | null
  default_cli?: string | null
  conversation_id?: string
  conversation_cli?: string | null
}

function agentSessionsPath(agent: string): string {
  return `/v1/agents/${encodeURIComponent(agent)}/sessions/`
}

function getAgentSessionList(
  agentId: string,
  options?: ApiRequestOptions,
  conversationId?: string,
): Promise<AgentSessionList> {
  const query = conversationId ? `?${new URLSearchParams({ conversation_id: conversationId })}` : ''
  return apiGet<AgentSessionList>(agentSessionsPath(agentId) + query, options)
}

export async function fetchProjectConversation(
  agentId: string,
  requestedId: string,
  signal?: AbortSignal,
): Promise<{ conversationId: string; cli: string }> {
  const data = await getAgentSessionList(
    agentIdFromBlueprint(agentId), { credential: 'session', signal }, requestedId,
  )
  if (requestedId) {
    if (data?.conversation_id !== requestedId) throw new Error('Project conversation is unavailable.')
    return { conversationId: requestedId, cli: data.conversation_cli?.trim() || 'agy' }
  }
  const conversationId = data?.default_conversation_id?.trim()
  if (!conversationId) throw new Error('The server did not identify a default conversation for this project.')
  return { conversationId, cli: data.default_cli?.trim() || 'agy' }
}

export interface AgyRouteReceipt {
  agent_id: string
  conversation_id: string
  route: {id: string; target: string; model?: string} | null
  last_model: string | null
}

export async function fetchAgyRouteReceipt(agent: string, conversation: string, signal?: AbortSignal): Promise<AgyRouteReceipt> {
  const query = new URLSearchParams({agy_route: '1', conversation_id: conversation})
  const data = await apiGet<AgyRouteReceipt>(agentSessionsPath(agentIdFromBlueprint(agent)) + '?' + query, {credential: 'session', signal})
  if (data.agent_id !== agentIdFromBlueprint(agent) || data.conversation_id !== conversation) throw new Error('AGY route is unavailable.')
  return data
}

function asStatus(value: unknown): AgentSessionStatus {
  return value === 'running' ? 'running' : 'finished'
}

function parseIsoMs(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value.trim()) return fallback
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

const PLACEHOLDER_SESSION_TITLES = new Set(['Session 1', 'New session'])

/** A shared placeholder is not a name. Real text wins; otherwise the id suffix does. */
export function distinguishableSessionTitle(title: string, id: string, snippet = ''): string {
  const trimmed = title.trim()
  if (trimmed && !PLACEHOLDER_SESSION_TITLES.has(trimmed)) return trimmed
  const preview = snippet.trim()
  if (preview) return preview.length > 80 ? `${preview.slice(0, 79).trimEnd()}…` : preview
  const tail = id.trim().slice(-6) || 'unknown'
  return `Empty session ${tail}`
}

export function parseDjangoSession(value: unknown, agentId: string): DjangoAgentSession | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const id = String(row.id || row.conversation_id || '').trim()
  if (!id) return null
  const created = typeof row.created_at === 'string' ? row.created_at : ''
  const updated = typeof row.updated_at === 'string' ? row.updated_at : created
  return {
    id,
    conversation_id: String(row.conversation_id || id),
    agent_id: typeof row.agent_id === 'string' && row.agent_id ? row.agent_id : agentId,
    snippet: typeof row.snippet === 'string' ? row.snippet : '',
    title: distinguishableSessionTitle(
      typeof row.title === 'string' ? row.title : '',
      id,
      typeof row.snippet === 'string' ? row.snippet : '',
    ),
    created_at: created,
    updated_at: updated,
    labels: Array.isArray(row.labels)
      ? row.labels.filter((item): item is string => typeof item === 'string')
      : [],
    cli_session_id: typeof row.cli_session_id === 'string' && row.cli_session_id
      ? row.cli_session_id
      : null,
    status: asStatus(row.status),
    started_at: typeof row.started_at === 'string' ? row.started_at : created,
    updated_at_ms:
      typeof row.updated_at_ms === 'number' ? row.updated_at_ms : parseIsoMs(updated),
    started_at_ms:
      typeof row.started_at_ms === 'number' ? row.started_at_ms : parseIsoMs(created),
    empty: row.empty === true,
    unused_browser_session: row.unused_browser_session === true,
  }
}

export function djangoSessionToPicker(row: DjangoAgentSession): AgentSession {
  const startedAt = row.started_at_ms || parseIsoMs(row.created_at)
  const updatedAt = row.updated_at_ms || parseIsoMs(row.updated_at, startedAt)
  return {
    id: row.id,
    agentId: row.agent_id,
    title: row.title,
    snippet: row.snippet,
    status: row.status,
    startedAt,
    updatedAt,
  }
}

/** Merge Django rows with leftover local scale-out sessions (same picker). */
export function mergePickerSessions(
  agentId: string,
  django: readonly DjangoAgentSession[],
  keep?: (id: string) => boolean,
): AgentSession[] {
  const agent = agentIdFromBlueprint(agentId)
  const fromDjango = django.map(djangoSessionToPicker)
  const seen = new Set(fromDjango.map((row) => row.id))
  const local = listAgentSessions(agent).filter((row) => !seen.has(row.id))
  const visible = fromDjango.filter((row, i) =>
    !keep || !django[i].unused_browser_session || row.status === 'running' || keep(row.id))
  return [...visible, ...local]
}

export function sessionRelativeLabel(
  session: { updatedAt?: number; startedAt?: number },
  nowMs: number = Date.now(),
): string | null {
  return formatRailTimestamp(session.updatedAt || session.startedAt || 0, nowMs)
}

export function emitAgentSessionsChanged(agentId?: string): void {
  try {
    window.dispatchEvent(new CustomEvent(AGENT_SESSIONS_EVENT, { detail: { agentId } }))
  } catch {
    /* jsdom / SSR */
  }
}

async function fetchSessionHistory(agent: string, strict?: boolean) {
  try {
    const data = await getAgentSessionList(agent)
    const rows = Array.isArray(data?.sessions) ? data.sessions : []
    return {
      authoritative: data?.history_only === true,
      rows: rows.map(row => parseDjangoSession(row, agent))
        .filter((row): row is DjangoAgentSession => row != null),
    }
  } catch (error) {
    if (strict) throw error
    return { authoritative: false, rows: [] }
  }
}

export async function fetchAgentSessions(agentId: string, options?: { strict?: boolean }): Promise<DjangoAgentSession[]> {
  return (await fetchSessionHistory(agentIdFromBlueprint(agentId), options?.strict)).rows
}

export async function createAgentSession(
  agentId: string,
  opts?: { title?: string; labels?: string[]; canCommit?: () => boolean },
): Promise<DjangoAgentSession | null> {
  const agent = agentIdFromBlueprint(agentId)
  try {
    const data = await apiPost<DjangoAgentSession>(
      agentSessionsPath(agent),
      { new: true, empty: true, title: opts?.title || '', labels: opts?.labels || [] },
    )
    const parsed = parseDjangoSession(data, agent)
    if (opts?.canCommit && !opts.canCommit()) return null
    if (parsed?.id) {
      setConversationIdForAgent(agent, parsed.id)
      // #1709: the rail row is the only place a chat shows up as a chat, and it
      // reads the scale-out cache — so a created row has to land there or the
      // sidepane cannot show that a chat was added. The Django row stays
      // canonical; this is the same derived cache the picker merges from, and
      // `mergePickerSessions` dedupes the two by id.
      //
      // Filed under `agent` rather than `parsed.agent_id`: every reader
      // normalizes to the blueprint id (the rail indexes `loadAllAgentSessions`
      // by its own row id, `mergePickerSessions` reads under
      // `agentIdFromBlueprint`), so the server's echo is not a safe key.
      upsertAgentSession({ ...djangoSessionToPicker(parsed), agentId: agent })
    }
    emitAgentSessionsChanged(agent)
    return parsed
  } catch {
    return null
  }
}

export async function loadPickerSessions(agentId: string, options?: { strict?: boolean; keep?: (id: string) => boolean }): Promise<AgentSession[]> {
  const { rows, authoritative } = await fetchSessionHistory(agentIdFromBlueprint(agentId), options?.strict)
  // Browsers also cache minted addresses for draft recovery. An authoritative
  // history response can exclude one of those addresses without deleting it.
  return authoritative ? rows.map(djangoSessionToPicker) : mergePickerSessions(agentId, rows, options?.keep)
}

/**
 * The same honest answer as `cliSessionListState`, for OS's OWN conversation
 * rows -- the Django agent-sessions collection this module already reads above --
 * rather than a CLI provider store. The endpoint is named, not spelled: this
 * module may issue exactly one, and the exhaustive contract test counts the
 * literals in this file, comments included.
 *
 * Both API and remote seats list through here, and both used to answer a failed
 * request with `setSessions([])`. An empty `sessions` prop then renders the
 * picker's "no sessions yet" row, so a 404, a 500 or a dropped socket was
 * presented to the operator as *this seat has no conversations* — the exact
 * false negative the picker exists to avoid. "Not asked yet" is a third answer
 * again, and it is the one an operator sees for the first frame after opening.
 */
export type OsSessionListStatus = 'loading' | 'request-error' | 'empty' | 'rows'

export interface OsSessionListState {
  status: OsSessionListStatus
  message: string
}

/** Byte-identical to the picker's pre-existing empty row. */
export const OS_SESSION_EMPTY_MESSAGE = 'no sessions yet'
export const OS_SESSION_LOADING_MESSAGE = 'Loading sessions…'

export function osSessionListState(input: {
  loading?: boolean
  error?: string | null
  /** `null` means "not fetched yet". */
  rows?: readonly unknown[] | null
}): OsSessionListState {
  const { loading = false, error = null, rows = null } = input
  if (loading) return { status: 'loading', message: OS_SESSION_LOADING_MESSAGE }
  const failure = (error ?? '').trim()
  if (failure) return { status: 'request-error', message: failure }
  if (rows === null) return { status: 'loading', message: OS_SESSION_LOADING_MESSAGE }
  return rows.length > 0
    ? { status: 'rows', message: '' }
    : { status: 'empty', message: OS_SESSION_EMPTY_MESSAGE }
}

/**
 * The status row for the OS-conversation picker, or `null`.
 *
 * `visibleRows` is the count AFTER the query filter, so typing a query that
 * matches nothing reads as "no match" instead of repeating the seat's own
 * "no sessions yet" — the same distinction `composerStage2Status` draws.
 */
export function osSessionPickerStatus(
  state: OsSessionListState,
  visibleRows: number,
  query = '',
): { status: OsSessionListStatus | 'no-match'; label: string } | null {
  if (state.status === 'loading') return { status: 'loading', label: state.message }
  if (visibleRows > 0) return null
  if (state.status === 'request-error') return { status: state.status, label: state.message }
  const q = query.trim()
  // `no-match` needs rows to have been filtered away; a seat with none stays
  // `empty`, so a keystroke cannot relabel "no sessions exist".
  if (q !== '' && state.status === 'rows') {
    return { status: 'no-match', label: `No sessions match “${q}”` }
  }
  return { status: state.status, label: state.message }
}
