import { putAgentChatSession, type PersistedChatMessage } from './agentChatSessions'
import { AGENT_CHAT_SESSIONS_EVENT, getRailPreviewScope, ownsRailPreview } from './railPreviewScope'
import { apiGet, apiPatch, apiPost, ensureCsrfCookie } from './api'
import { classifyAgentKind, type AgentKind } from './agentKind'
import { chatHrefForRowId } from './agentNotifications'
import {
  isConversationSummary,
  type ConversationSummary,
} from './chatCompact'
import { parseContextUsage, type ContextUsage } from './contextUsage'
import { newConversationId } from './chatWs'
import { asTranscriptRole, isStatusRole, type ChatTranscriptRole } from './chatStatus'
import { messagesFromThreadPayload } from './transcriptReconstruct'
import { parseContextMeta, type ContextMeta } from './contextCull'
import { parseMessageReactions, type MessageReaction } from './messageReactions'
import {
  normalizePersonaAccessories,
  type PersonaAccessories,
} from './personaAvatars'
import {
  parseDelegatedAction,
  type DelegatedActionData,
} from './delegatedAction'
import {
  parseExternalTaskReceipt,
  type ExternalTaskReceipt,
} from './externalTaskReceipt'
import { parseTeamRun, type TeamRunReceipt } from './teamRunReceipt'

export type { ContextMeta } from './contextCull'

export type { ConversationSummary } from './chatCompact'

/** Blueprint id used when Chat is on “Server default model”. */
export const DEFAULT_AGENT_ID = '_default'

const STORAGE_PREFIX = 'swarm_agent_chat:'
const TASKS_PREFIX = 'swarm_agent_tasks:'

/** Last selected swarm conversation id changed (CLI or Django). */
export const AGENT_CONVERSATION_EVENT = 'swarm:agent-conversation'

export function agentIdFromBlueprint(blueprintId: string | null | undefined): string {
  const trimmed = (blueprintId ?? '').trim()
  return trimmed || DEFAULT_AGENT_ID
}

const provisionalConversations = new Map<string, string>()

export function agentConversationStorageKey(owner: string, agent: string): string {
  return STORAGE_PREFIX + 'v2:' + owner + ':' + encodeURIComponent(agentIdFromBlueprint(agent))
}

function provisionalKey(agent: string): string {
  return JSON.stringify([getRailPreviewScope(), agentIdFromBlueprint(agent)])
}

/** This foreground selection stays in the document until the server confirms it. */
export function setConversationIdForAgent(agentId: string, id: string): void {
  const agent = agentIdFromBlueprint(agentId)
  const key = provisionalKey(agent)
  if (!id.trim() || provisionalConversations.get(key) === id) return
  provisionalConversations.set(key, id)
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(AGENT_CONVERSATION_EVENT, {
    detail: {agentId: agent, conversationId: id},
  }))
}

/** Active routes can render immediately unless there is scoped state to recover. */
export function hasStoredAgentConversationCandidates(): boolean {
  try {
    return Object.keys(window.localStorage).some(key => key.startsWith(STORAGE_PREFIX + 'v2:')) ||
      Object.keys(window.sessionStorage).some(key => key.startsWith('oswarm.reloadChat.') ||
        key.startsWith('oswarm.pendingTask.'))
  } catch { return false }
}

/** Verified account and seat are both required. Legacy browser-wide keys are ignored. */
export function peekConversationIdForAgent(agent: string): string | null {
  const owner = getRailPreviewScope()
  if (!owner || !ownsRailPreview(owner)) return null
  try {
    return window.localStorage.getItem(agentConversationStorageKey(owner, agent))?.trim() || null
  } catch { return null }
}

export function rememberVerifiedAgentConversation(agent: string, id: string, owner: string): void {
  if (!id || !ownsRailPreview(owner)) return
  provisionalConversations.delete(provisionalKey(agent))
  try {
    const stored = agentConversationStorageKey(owner, agent)
    if (window.localStorage.getItem(stored) === id) return
    window.localStorage.setItem(stored, id)
    window.dispatchEvent(new CustomEvent(AGENT_CHAT_SESSIONS_EVENT))
  } catch { /* optional browser storage */ }
}

export function forgetMissingAgentConversation(agent: string, id: string, owner: string | null): void {
  if (owner !== getRailPreviewScope()) return
  const key = provisionalKey(agent)
  if (provisionalConversations.get(key) === id) provisionalConversations.delete(key)
  if (!owner || !ownsRailPreview(owner)) return
  try {
    const stored = agentConversationStorageKey(owner, agent)
    if (window.localStorage.getItem(stored) !== id) return
    window.localStorage.removeItem(stored)
    window.dispatchEvent(new CustomEvent(AGENT_CHAT_SESSIONS_EVENT))
  } catch { /* optional browser storage */ }
}

export function conversationIdForAgent(agent: string): string {
  const key = provisionalKey(agent)
  const existing = provisionalConversations.get(key) || peekConversationIdForAgent(agent)
  if (existing) return existing
  const id = newConversationId()
  provisionalConversations.set(key, id)
  return id
}

/** Rail / remount href: keep the last selected session on the URL when known. */
export function agentChatHref(agentId: string): string {
  const agent = agentIdFromBlueprint(agentId)
  const session = peekConversationIdForAgent(agent)
  const base = chatHrefForRowId(agent)
  if (!session) return base
  return `${base}&session=${encodeURIComponent(session)}`
}

function tasksKey(agentId: string): string {
  return `${TASKS_PREFIX}${agentIdFromBlueprint(agentId)}`
}

function readTaskIds(agentId: string): string[] {
  try {
    const raw = window.localStorage.getItem(tasksKey(agentId))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string' && id) : []
  } catch {
    return []
  }
}

function writeTaskIds(agentId: string, ids: string[]): void {
  try {
    window.localStorage.setItem(tasksKey(agentId), JSON.stringify(ids))
  } catch {
    /* best-effort */
  }
}

/** Register a running task session so the rail can show a count. */
export function registerTaskSession(agentId: string, conversationId: string): string[] {
  const agent = agentIdFromBlueprint(agentId)
  const next = readTaskIds(agent)
  if (conversationId && !next.includes(conversationId)) next.push(conversationId)
  writeTaskIds(agent, next)
  return next
}

export function listTaskSessions(agentId: string): string[] {
  return readTaskIds(agentId)
}

export function activeTaskSessionCount(agentId: string): number {
  return listTaskSessions(agentId).length
}

/**
 * Conversation id for one user task / CoS handoff.
 *
 * Off (default): reuse the stable per-agent id.
 * On: mint a new empty session and keep it in the concurrent list.
 */
export function conversationIdForTask(
  agentId: string,
  opts?: { newChatPerTask?: boolean; taskId?: string },
): string {
  if (!opts?.newChatPerTask) {
    return conversationIdForAgent(agentId)
  }
  const minted = opts.taskId?.trim() || newConversationId()
  registerTaskSession(agentId, minted)
  return minted
}

export interface AgentThreadMessage {
  role: ChatTranscriptRole
  content: string
  edited?: boolean
  stale_after_edit?: boolean
  kind?: 'prior_history' | 'provider_switch' | 'transport_error' | 'native_history_readonly'
  transport_event_id?: string
  provider_switch?: { id: string; from_cli: string; to_cli: string; state?: string; destination_model?: string }
  /** ISO timestamp so status/info chrome can show when it occurred after reload. */
  ts?: string
  received_at?: string
  rail_time_unknown?: boolean
  /** Terminal CLI/config failure — Chat shows a recovery banner (#274). */
  fatal_config_error?: boolean
  /** #527: openai-agents persona that produced this row, when the server says. */
  persona?: string
  /** Persona avatar accessories recorded at generation time. */
  accessories?: PersonaAccessories | null
  /** Delegated action (as_tool) data if this row is a delegated subtask. */
  as_tool?: DelegatedActionData | null
  /**
   * External **task** receipt for this row — a submission acknowledgement, not
   * an answer. Absent on ordinary rows; present when a task harness (Paperclip)
   * accepted a delegation. Read from the one persisted record, never built here.
   */
  external_task?: ExternalTaskReceipt | null
  reply_link?: unknown
  decision_status?: unknown
  team_run?: TeamRunReceipt
  produced_by?: string
  speaker_agent_id?: string
  cli_provenance?: { provider: string }
  /** #1411: aggregated emoji reactions. */
  reactions?: MessageReaction[]
  /** #1411: assistant turn that is only an emoji reaction. */
  reaction_only?: boolean
}

export interface AgentThread {
  /** Only server-supplied identifiers count as evidence of a restore. */
  confirmedAddress?: boolean
  rail_cache_scope?: string
  agent_id: string
  conversation_id: string
  session_title?: string
  conversation_persisted?: boolean
  messages: AgentThreadMessage[]
  summaries: ConversationSummary[]
  kind?: AgentKind
  editable?: boolean
  /** Requested session was not on disk/DB — do not silently swap. */
  session_missing?: boolean
  /** Edited turn cannot rewind the CLI session; next message starts fresh (BE PATCH flag). */
  cli_session_reset?: boolean
  context_meta?: ContextMeta
  /** #1319: older turns exist beyond this page — fetch them with `cursor`. */
  has_more?: boolean
  /** #1319: `before` cursor for the next older page (empty when `has_more` is false). */
  cursor?: string
}

export interface ContextStartResult {
  applied: boolean
  warning: boolean
  reason: string
  info?: string | null
  start_offset: number
  estimated_tokens?: number
  estimated_pct?: number | null
  cull_trigger_pct?: number
  max_context?: number | null
  context?: Array<{ role?: string; content?: string }>
  last_event?: ContextMeta['last_event']
  context_meta?: ContextMeta
}

export interface CompactResult {
  summary: ConversationSummary
  summaries: ConversationSummary[]
  raw_count?: number
  usage?: ContextUsage | null
}

/**
 * One server row -> one client message, or `null` when the row is not a message.
 *
 * Exported so the per-key refusals (a receipt with no reference, an
 * ``as_tool`` blob that is not a delegated action) can be asserted directly
 * instead of only through a fetch that would also need a network double.
 */
export function parseThreadMessage(value: unknown): AgentThreadMessage | null {
  if (!value || typeof value !== 'object') return null
  const row = value as {
    role?: unknown
    content?: unknown
    edited?: unknown
    stale_after_edit?: unknown
    kind?: unknown
    transport_event_id?: unknown
    ts?: unknown
    timestamp?: unknown
    created_at?: unknown
    received_at?: unknown
    rail_time_unknown?: unknown
    fatal_config_error?: unknown
    persona?: unknown
    accessories?: unknown
    persona_accessories?: unknown
    as_tool?: unknown
    asTool?: unknown
    external_task?: unknown
    reply_link?: unknown
  decision_status?: unknown
    team_run?: unknown
    produced_by?: unknown
    speaker_agent_id?: unknown
    cli_provenance?: { provider?: unknown }
    provider_switch?: { id?: unknown; from_cli?: unknown; to_cli?: unknown; state?: unknown; destination_model?: unknown }
    reactions?: unknown
    reaction_only?: unknown
  }
  if (typeof row.role !== 'string' || typeof row.content !== 'string') return null
  if (row.edited !== undefined && row.edited !== true) return null
  if (row.kind === 'prior_history') {
    const prior: AgentThreadMessage = {
      role: 'system',
      content: row.content,
      kind: 'prior_history',
    }
    if (row.edited === true) prior.edited = true
    return prior
  }
  if (row.role !== 'user' && row.role !== 'assistant' && !isStatusRole(row.role)) {
    return null
  }
  const parsed: AgentThreadMessage = {
    role: asTranscriptRole(row.role),
    content: row.content,
  }
  if (row.kind === 'native_history_readonly' && isStatusRole(row.role)) parsed.kind = 'native_history_readonly'
  if (row.kind === 'transport_error' && isStatusRole(row.role)) {
    parsed.kind = 'transport_error'
    if (typeof row.transport_event_id === 'string' && row.transport_event_id.trim()) {
      parsed.transport_event_id = row.transport_event_id
    }
  }
  const providerSwitch = row.provider_switch
  if (row.kind === 'provider_switch' && typeof providerSwitch?.id === 'string'
      && typeof providerSwitch.from_cli === 'string' && typeof providerSwitch.to_cli === 'string') {
    parsed.kind = 'provider_switch'
    parsed.provider_switch = {
      id: providerSwitch.id, from_cli: providerSwitch.from_cli, to_cli: providerSwitch.to_cli,
      state: typeof providerSwitch.state === 'string' ? providerSwitch.state : undefined,
      destination_model: typeof providerSwitch.destination_model === 'string' ? providerSwitch.destination_model : undefined,
    }
  }
  if (row.edited === true) parsed.edited = true
  if (row.stale_after_edit === true) parsed.stale_after_edit = true
  const ts = row.ts || row.timestamp || row.created_at
  if (typeof ts === 'string' && ts.trim()) parsed.ts = ts.trim()
  if (typeof row.received_at === 'string' && row.received_at.trim()) parsed.received_at = row.received_at.trim()
  if (row.rail_time_unknown === true) parsed.rail_time_unknown = true
  if (row.fatal_config_error === true) parsed.fatal_config_error = true
  if (typeof row.persona === 'string' && row.persona.trim()) parsed.persona = row.persona.trim()
  const rawAccessories = row.accessories ?? row.persona_accessories
  if (rawAccessories && typeof rawAccessories === 'object') {
    const norm = normalizePersonaAccessories(rawAccessories)
    if (norm) parsed.accessories = norm
  }
  const rawAsTool = row.as_tool ?? row.asTool
  if (rawAsTool) {
    const action = parseDelegatedAction(rawAsTool)
    if (action) parsed.as_tool = action
  }
  const teamRun = row.role === 'assistant' && parseTeamRun(row.team_run)
  if (teamRun) parsed.team_run = teamRun
  if (row.reply_link) parsed.reply_link = row.reply_link
  if (row.decision_status) parsed.decision_status = row.decision_status
  const rawReceipt = row.external_task
  if (rawReceipt) {
    const receipt = parseExternalTaskReceipt(rawReceipt)
    if (receipt) parsed.external_task = receipt
  }
  if (typeof row.produced_by === 'string' && row.produced_by.trim()) {
    parsed.produced_by = row.produced_by.trim()
  }
  if (typeof row.speaker_agent_id === 'string' && row.speaker_agent_id.trim()) {
    parsed.speaker_agent_id = row.speaker_agent_id.trim()
  }
  if (row.role === 'assistant' && typeof row.cli_provenance?.provider === 'string') {
    parsed.cli_provenance = { provider: row.cli_provenance.provider }
  }
  const reactions = parseMessageReactions(row.reactions)
  if (reactions.length) parsed.reactions = reactions
  if (row.reaction_only === true && reactions.length) parsed.reaction_only = true
  return parsed
}

function parseSummaries(value: unknown): ConversationSummary[] {
  return Array.isArray(value) ? value.filter(isConversationSummary) : []
}

/** Default turns per hydration page (newest-first). */
export const THREAD_PAGE_SIZE = 50

/**
 * Render window: the most recent rows the transcript list mounts at once.
 *
 * This bounds DOM, and nothing else. The transcript handed to a provider is
 * built server-side from the canonical store and is never derived from what the
 * list has mounted, so tightening this number cannot shorten a context — a
 * client-side slice of a full fetch would, which is why the older rows are
 * fetched through `fetchEarlierAgentThreadPage` rather than re-sliced here.
 * Rows above the window are still held by the page; the window hides them from
 * the DOM and "Load earlier messages" puts them back, one page per click.
 *
 * It sits well above `THREAD_PAGE_SIZE` deliberately. A returning user hydrates
 * one page of `THREAD_PAGE_SIZE` turns and so never reaches the window at all —
 * only a session that grew while it was being watched does, which is the one
 * case whose render cost actually grows with the conversation.
 */
export const RENDER_WINDOW_ROWS = 200

/**
 * GET /chat/thread/?agent= — throws on auth/network/HTTP failure (REQ-171A-4 / #604).
 *
 * #1319: hydrates the newest page by default (`THREAD_PAGE_SIZE` turns) and
 * returns `has_more` + `cursor`. Pass `{ before }` to fetch an older page, or
 * `{ limit }` to size the page explicitly. `flush` reloads the full thread so
 * harness-synced panes are not truncated.
 *
 * `signal` aborts the request when the pane that asked for it goes away, so an
 * agent switch does not keep a thread GET (and its #726 slot) alive for a
 * conversation nobody is looking at any more.
 */
export async function fetchAgentThread(
  agentId: string,
  conversationIdOverride?: string,
  options?: {
    flush?: boolean
    limit?: number
    before?: string | number
    verifySelection?: boolean
    railOwnerId?: string
    cacheRailPreview?: boolean
    signal?: AbortSignal
  },
): Promise<AgentThread> {
  const agent = agentIdFromBlueprint(agentId)
  const conversationId =
    (conversationIdOverride || '').trim() || conversationIdForAgent(agent)
  const params = new URLSearchParams()
  params.set('agent', agent)
  params.set('conversation_id', conversationId)
  if (options?.flush) params.set('flush', '1')
  const explicitLimit = options?.limit
  const limit =
    typeof explicitLimit === 'number' && explicitLimit > 0
      ? explicitLimit
      : options?.flush
        ? undefined
        : THREAD_PAGE_SIZE
  if (limit != null) params.set('limit', String(limit))
  const before = options?.before != null ? String(options.before).trim() : ''
  if (before) params.set('before', before)
  const railScopeAtRequest = options?.railOwnerId ? getRailPreviewScope() : null
  const data = await apiGet<AgentThread>(
    `/chat/thread/?${params.toString()}`,
    // `/chat/thread/` is `@login_required`, so the session cookie is the only
    // identity that can read or own a thread. Naming it here keeps the bearer
    // off a request the view cannot authenticate anyway (defence in depth: the
    // route is a plain Django view today, and a bearer is inert on it).
    { cache: 'no-store', credential: 'session', signal: options?.signal },
  )
  // Remote seats are stored under remote_harness, with the instance and
  // session in the conversation key. Check before parsing any transcript.
  const owner = agent.startsWith('remote:') || agent.startsWith('remote-') ? 'remote_harness' : agent
  const reportedOwner = data?.agent_id
  const confirmedAddress = data?.conversation_id === conversationId &&
    (reportedOwner === owner || reportedOwner === agent)
  // A non-boolean missing flag is ambiguous. It must neither erase cached
  // rows as a confirmed absence nor authorize a success notice.
  if (options?.verifySelection && (!confirmedAddress || !Array.isArray(data?.messages) ||
      (data.session_missing !== undefined && typeof data.session_missing !== 'boolean'))) {
    throw new Error('Could not verify this session’s history. Select it again to retry.')
  }
  if (data?.session_missing === true) {
    return { confirmedAddress, agent_id:agent, conversation_id:conversationId, session_missing:true,
      messages:[], summaries:[], editable:false }
  }
  const verifiedOwner = railScopeAtRequest && !options?.signal?.aborted && confirmedAddress &&
    Array.isArray(data?.messages) && railScopeAtRequest === data?.rail_cache_scope &&
    ownsRailPreview(railScopeAtRequest) ? railScopeAtRequest : undefined
  const reconstructed = messagesFromThreadPayload(data || {})
  const messages = reconstructed
    .map(parseThreadMessage)
    .filter((row): row is AgentThreadMessage => row != null)
  // An authenticated preferences response cannot retroactively authorize an older
  // thread response. Check both endpoints' scope and the exact returned address.
  if (options?.railOwnerId && options.cacheRailPreview !== false && verifiedOwner && !before) {
    const previewMessages: PersistedChatMessage[] = messages.flatMap((row, index) => {
      if ((row.role !== 'user' && row.role !== 'assistant') || row.kind === 'prior_history' ||
          row.external_task || row.fatal_config_error || row.reaction_only || !row.content.trim()) return []
      return [{
        key: 'hydrated-' + index, role: row.role, text: row.content,
        ts: row.rail_time_unknown ? undefined : row.ts,
        receivedAt: row.rail_time_unknown ? undefined : row.received_at,
      }]
    })
    putAgentChatSession(options.railOwnerId, {conversationId, messages: previewMessages}, verifiedOwner)
  }
  const kind = classifyAgentKind(agent, data?.kind)
  return {
    confirmedAddress,
    rail_cache_scope: verifiedOwner,
    agent_id: typeof data?.agent_id === 'string' ? data.agent_id : agent,
    conversation_id:
      typeof data?.conversation_id === 'string' && data.conversation_id
        ? data.conversation_id
        : conversationId,
    session_title: typeof data?.session_title === 'string' ? data.session_title : '',
    conversation_persisted: confirmedAddress && typeof data?.conversation_persisted === 'boolean'
      ? data.conversation_persisted : undefined,
    messages,
    summaries: parseSummaries(data?.summaries),
    context_meta: parseContextMeta(data?.context_meta),
    kind,
    editable: data?.editable === true || (data?.editable !== false && kind === 'api'),
    session_missing: false,
    has_more: data?.has_more === true,
    cursor: typeof data?.cursor === 'string' ? data.cursor : '',
  }
}

/**
 * #1319: fetch the next older page of a thread from its `before` cursor.
 * Returns the page (newest-first ordering preserved) plus the next cursor.
 */
export async function fetchEarlierAgentThreadPage(
  agentId: string,
  conversationId: string,
  cursor: string,
  options?: { limit?: number; signal?: AbortSignal },
): Promise<AgentThread> {
  return fetchAgentThread(agentId, conversationId, {
    before: cursor,
    limit: options?.limit,
    signal: options?.signal,
  })
}

export interface PatchAgentMessageRequest {
  index: number
  message_id?: string
  expected_content?: string
  content: string
  conversation_id?: string
}

/**
 * The three thread writes below take the same optional `signal` and hand it to
 * the one shared transport, which passes it to `fetch` on `apiPost`/`apiPatch`.
 * That is what makes a write a pane no longer needs cancellable — and it is safe
 * here precisely because unlike `apiGet` these verbs are never deduplicated, so
 * a caller's signal cannot cancel a request another surface is waiting on. The
 * caller owns *when* to abort; this module never invents a controller.
 */
/** PATCH /chat/thread/?agent= — persist one edited turn (API agents only). */
export async function patchAgentMessage(
  agentId: string,
  body: PatchAgentMessageRequest,
  options?: { signal?: AbortSignal },
): Promise<AgentThread> {
  const agent = agentIdFromBlueprint(agentId)
  await ensureCsrfCookie()
  const data = await apiPatch<AgentThread>(
    `/chat/thread/?agent=${encodeURIComponent(agent)}`,
    body,
    { credential: 'session', signal: options?.signal },
  )
  const reconstructed = messagesFromThreadPayload(data || {})
  const messages = reconstructed
    .map(parseThreadMessage)
    .filter((row): row is AgentThreadMessage => row != null)
  const kind = classifyAgentKind(agent, data?.kind)
  return {
    agent_id: typeof data?.agent_id === 'string' ? data.agent_id : agent,
    conversation_id:
      typeof data?.conversation_id === 'string' && data.conversation_id
        ? data.conversation_id
        : conversationIdForAgent(agent),
    messages,
    summaries: parseSummaries(data?.summaries),
    kind,
    editable: data?.editable === true || (data?.editable !== false && kind === 'api'),
    cli_session_reset: data?.cli_session_reset === true,
  }
}

/** POST /chat/thread/?agent= — wipe a poisoned thread (#274). */
export async function clearAgentThread(
  agentId: string,
  conversationId?: string,
  options?: { signal?: AbortSignal },
): Promise<AgentThread> {
  const agent = agentIdFromBlueprint(agentId)
  await ensureCsrfCookie()
  const data = await apiPost<AgentThread>(
    `/chat/thread/?agent=${encodeURIComponent(agent)}${conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : ''}`,
    { action: 'clear', conversation_id: conversationId },
    { credential: 'session', signal: options?.signal },
  )
  const reconstructed = messagesFromThreadPayload(data || {})
  const messages = reconstructed
    .map(parseThreadMessage)
    .filter((row): row is AgentThreadMessage => row != null)
  const kind = classifyAgentKind(agent, data?.kind)
  return {
    agent_id: typeof data?.agent_id === 'string' ? data.agent_id : agent,
    conversation_id:
      typeof data?.conversation_id === 'string' && data.conversation_id
        ? data.conversation_id
        : conversationId || conversationIdForAgent(agent),
    messages,
    summaries: parseSummaries(data?.summaries),
    kind,
    editable: data?.editable === true || (data?.editable !== false && kind === 'api'),
  }
}

/** POST /chat/thread/?agent= — append a status/turn message (REQ-46). */
export async function appendAgentMessage(
  agentId: string,
  message: { role: string; content: string },
  conversationId?: string,
  options?: { signal?: AbortSignal },
): Promise<AgentThread> {
  const agent = agentIdFromBlueprint(agentId)
  await ensureCsrfCookie()
  const data = await apiPost<AgentThread>(
    `/chat/thread/?agent=${encodeURIComponent(agent)}${conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : ''}`,
    { message, conversation_id: conversationId },
    { credential: 'session', signal: options?.signal },
  )
  const reconstructed = messagesFromThreadPayload(data || {})
  const messages = reconstructed
    .map(parseThreadMessage)
    .filter((row): row is AgentThreadMessage => row != null)
  const kind = classifyAgentKind(agent, data?.kind)
  return {
    agent_id: typeof data?.agent_id === 'string' ? data.agent_id : agent,
    conversation_id:
      typeof data?.conversation_id === 'string' && data.conversation_id
        ? data.conversation_id
        : conversationId || conversationIdForAgent(agent),
    messages,
    summaries: parseSummaries(data?.summaries),
    kind,
    editable: data?.editable === true || (data?.editable !== false && kind === 'api'),
  }
}

/**
 * The three `/chat/` writes below join the three `/chat/thread/` writes above:
 * all six are `@login_required` plain-Django routes that act on a conversation
 * the signed-in browser owns, so all six name the `session` credential and
 * complete the CSRF cycle through the one shared transport.
 *
 * This is defence in depth and consistency, **not** a behaviour fix, and nothing
 * here claims otherwise. No DRF authenticator and no middleware in this project
 * reads `Authorization` on these routes, so a bearer on them is inert — the
 * server side of that claim is pinned in
 * `tests/views/test_browser_owner_credential_2164.py` and in
 * `tests/views/test_chat_context_start_owner_2199.py`. What the conversion does
 * guarantee is that the browser never carries a credential these routes cannot
 * authenticate, and that when a route later becomes DRF it is already asking as
 * the right identity.
 *
 * A-097 deliberately bounds cancellation to the *fire-and-forget* writes
 * (`void … .catch(…)` in `useChatRouting` / `useChatTurnOps`). These three are
 * not that: each is an operator click that `useChatCompact` / `ChatPage` awaits
 * inside a `try`, and a pane unmounting must not turn "Compact" into a lost
 * request. So they take no `signal` here either — the same decision, applied
 * deliberately rather than by omission.
 */
/** POST /chat/compact/ — summarise the backlog. Raw transcript stays on disk. */
export async function compactAgentThread(opts: {
  conversationId: string
  agentId: string
  messages: AgentThreadMessage[]
  spanStart?: number
  spanEnd?: number
  throughMessageId?: string | number
}): Promise<CompactResult> {
  const agent = agentIdFromBlueprint(opts.agentId)
  await ensureCsrfCookie()
  const data = await apiPost<CompactResult>(
    '/chat/compact/',
    {
      conversation_id: opts.conversationId,
      agent,
      messages: opts.messages.filter((row) => row.role === 'user' || row.role === 'assistant'),
      span_start: opts.spanStart,
      span_end: opts.spanEnd,
      through_message_id: opts.throughMessageId,
    },
    { credential: 'session' },
  )
  const summaries = parseSummaries(data?.summaries)
  const summary = isConversationSummary(data?.summary)
    ? data.summary
    : summaries[summaries.length - 1]
  if (!summary) {
    throw new Error('Compact returned no summary')
  }
  return {
    summary,
    summaries: summaries.length ? summaries : [summary],
    raw_count: data?.raw_count,
    usage: parseContextUsage((data as { usage?: unknown })?.usage),
  }
}

/** POST /chat/summary/toggle-context/ — #214: tick/untick a summary's context inclusion. */
export async function toggleSummaryInContext(opts: {
  summaryId: number
  includeInContext: boolean
}): Promise<{ summary: ConversationSummary; usage?: ContextUsage | null }> {
  await ensureCsrfCookie()
  const data = await apiPost<{ summary: unknown; usage?: unknown }>(
    '/chat/summary/toggle-context/',
    {
      summary_id: opts.summaryId,
      include_in_context: opts.includeInContext,
    },
    { credential: 'session' },
  )
  if (!isConversationSummary(data?.summary)) {
    throw new Error('Toggle returned no summary')
  }
  return { summary: data.summary, usage: parseContextUsage(data?.usage) }
}

/** POST /chat/context-start/ — start chat context from a chosen message (REQ-121). */
export async function startContextFromHere(opts: {
  conversationId: string
  agentId: string
  messages: AgentThreadMessage[]
  startOffset?: number
  throughMessageId?: string | number
  confirm?: boolean
  contextMax?: number | null
}): Promise<ContextStartResult> {
  const agent = agentIdFromBlueprint(opts.agentId)
  await ensureCsrfCookie()
  const data = await apiPost<ContextStartResult>(
    '/chat/context-start/',
    {
      conversation_id: opts.conversationId,
      agent,
      messages: opts.messages.filter((row) => row.role === 'user' || row.role === 'assistant'),
      start_offset: opts.startOffset,
      through_message_id: opts.throughMessageId,
      confirm: opts.confirm === true,
      context_length: opts.contextMax != null && opts.contextMax > 0 ? opts.contextMax : undefined,
    },
    { credential: 'session' },
  )
  return {
    applied: data?.applied === true,
    warning: data?.warning === true,
    reason: typeof data?.reason === 'string' ? data.reason : '',
    info: typeof data?.info === 'string' ? data.info : data?.info ?? null,
    start_offset: typeof data?.start_offset === 'number' ? data.start_offset : opts.startOffset ?? 0,
    estimated_tokens: data?.estimated_tokens,
    estimated_pct: data?.estimated_pct ?? null,
    cull_trigger_pct: data?.cull_trigger_pct,
    max_context: data?.max_context ?? null,
    context: data?.context,
    last_event: data?.last_event ?? null,
    context_meta: parseContextMeta(data?.context_meta ?? { start_offset: data?.start_offset, last_event: data?.last_event }),
  }
}
