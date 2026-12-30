/**
 * The transcript each chat publishes for the rail to preview.
 *
 * The key is the id the READER asks by, not the seat: a rail chat row is asked
 * for by its own id (`chat:<seat>:<session>`, `railChatRowId`) and a seat row
 * by the seat id. Keying by the seat alone cannot describe more than one chat —
 * the last writer wins, so every session of a seat showed the same line and the
 * session a reply actually belonged to showed nothing. Callers holding a pane
 * derive the key from what the URL names; see `transcriptOwnerId` in ChatPage.
 *
 * Conversation ids and transcripts persist in localStorage so switching rows
 * (or favourite tiles) restores that chat instead of appending into a global
 * mash.
 */

import { newConversationId } from './chatWs'
import { railEventTimeMs } from './chatTime'

import { AGENT_CHAT_SESSIONS_KEY, AGENT_CHAT_SESSIONS_EVENT, readRailPreviewCache, writeRailPreviewCache, getRailPreviewScope } from './railPreviewScope'
export { AGENT_CHAT_SESSIONS_KEY, AGENT_CHAT_SESSIONS_EVENT }

export interface PersistedChatMessage {
  key: string
  role: 'user' | 'assistant'
  text: string
  /** Authoritative provider/server event instant; absent for old unknown rows. */
  ts?: string
  /** Completed response observed by this browser. Stored separately from ts. */
  receivedAt?: string
  /** Durable reply-link identity, not a text hash or hydrated row index. */
  eventId?: string
}

export interface AgentChatSession {
  conversationId: string
  messages: PersistedChatMessage[]
}

export type AgentChatSessionMap = Record<string, AgentChatSession>

export function threadKeyForAgent(agentId: string | null | undefined): string {
  return String(agentId || '').trim()
}

function isPersistedMessage(value: unknown): value is PersistedChatMessage {
  if (!value || typeof value !== 'object') return false
  const row = value as PersistedChatMessage
  return (
    typeof row.key === 'string' &&
    row.key.length > 0 &&
    (row.role === 'user' || row.role === 'assistant') &&
    typeof row.text === 'string'
  )
}

function isSession(value: unknown): value is AgentChatSession {
  if (!value || typeof value !== 'object') return false
  const row = value as AgentChatSession
  return (
    typeof row.conversationId === 'string' &&
    row.conversationId.length > 0 &&
    Array.isArray(row.messages) &&
    row.messages.every(isPersistedMessage)
  )
}

export function loadAgentChatSessions(expectedScope = getRailPreviewScope()): AgentChatSessionMap {
  try {
    const raw = readRailPreviewCache(expectedScope)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: AgentChatSessionMap = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isSession(value)) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

export function emitAgentChatSessionsChanged(agentId?: string): void {
  try {
    window.dispatchEvent(
      new CustomEvent(AGENT_CHAT_SESSIONS_EVENT, { detail: { agentId } }),
    )
  } catch {
    /* jsdom / SSR */
  }
}

export function saveAgentChatSessions(sessions: AgentChatSessionMap, agentId?: string, expectedScope = getRailPreviewScope()): void {
  if (writeRailPreviewCache(JSON.stringify(sessions), expectedScope)) emitAgentChatSessionsChanged(agentId)
}

export function persistableMessages(
  messages: Array<{ key: string; role: string; text: string; streaming?: boolean; pending?: boolean; sendFailed?: boolean; ts?: string; receivedAt?: string; railEventAt?: string; railReceivedAt?: string; replyLink?: { id: string }; eventId?: string }>,
): PersistedChatMessage[] {
  return messages
    .filter(
      (row) =>
        (row.role === 'user' || row.role === 'assistant') &&
        !row.streaming && !row.pending && !row.sendFailed,
    )
    .map((row) => {
      // Hydrated messages carry railEventAt. A previously persisted row can
      // also carry ts; a streaming/optimistic bubble's ts is NOT completion.
      const ts = row.railEventAt ?? (row.streaming === undefined ? row.ts : undefined)
      const receivedAt = row.railReceivedAt ?? row.receivedAt
      const eventId = row.replyLink?.id ?? row.eventId
      return {
        key: row.key, role: row.role as 'user' | 'assistant', text: row.text,
        ...(railEventTimeMs(ts) !== null ? { ts } : {}),
        ...(railEventTimeMs(receivedAt) !== null ? { receivedAt } : {}),
        ...(typeof eventId === 'string' && eventId ? { eventId } : {}),
      }
    })
}

export function getOrCreateAgentChatSession(agentId: string | null | undefined): AgentChatSession {
  const key = threadKeyForAgent(agentId)
  const all = loadAgentChatSessions()
  const existing = all[key]
  if (existing) return existing
  const created: AgentChatSession = {
    conversationId: newConversationId(),
    messages: [],
  }
  all[key] = created
  saveAgentChatSessions(all, key)
  return created
}

export function putAgentChatSession(
  /** The id the reader asks this transcript by — a chat row's id, or a seat's. */
  ownerId: string | null | undefined,
  session: AgentChatSession,
  expectedScope = getRailPreviewScope(),
): void {
  if (!expectedScope || expectedScope !== getRailPreviewScope()) return
  const key = threadKeyForAgent(ownerId)
  const all = loadAgentChatSessions(expectedScope)
  const former = all[key]?.conversationId === session.conversationId
    ? all[key].messages : []
  const messages = persistableMessages(session.messages).map(row => {
    // A hydrate changes local bubble keys. Only an exact durable reply identity
    // in this same conversation can carry the earlier observed receiver stamp.
    if (!row.eventId) return row
    const prior = former.find(previous => previous.eventId === row.eventId && previous.role === row.role)
    if (!prior || railEventTimeMs(prior.receivedAt) === null) return row
    return { ...row, receivedAt: prior.receivedAt }
  })
  all[key] = { conversationId: session.conversationId, messages }
  saveAgentChatSessions(all, key, expectedScope)
}
