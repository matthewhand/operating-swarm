import { parseContextUsage, type ContextUsage } from './contextUsage'
import { questionFromPayload, type DecisionQuestion } from './decisionQuestion'
import { parsePrOpened, type PrOpenedEvent } from './prOpened'
import {
  isRateLimitWait,
  parseRateLimitWaitFromDataset,
  type RateLimitWait,
} from './providerRateLimits'
import { parseSuggestionDecision, parseSuggestions, type SuggestionResult } from './suggestions'
import { parseTeammateTask, type TeammateTaskEvent } from './teammateTask'
import { parseSubagentFanOut, type SubagentFanOutData } from './subagentFanOut'
import { parseSubagentLifecycle, type SubagentLifecycleEvent } from './subagentLifecycle'
import { parseMessageReactions, type MessageReaction } from './messageReactions'

/**
 * Client for the Django Channels chat websocket.
 *
 * Protocol (verified against src/swarm/consumers.py DjangoChatConsumer and
 * src/swarm/templates/chat.html / websocket_partials/*):
 *
 * - URL: ws(s)://<host>/ws/ai-demo/<conversation_id>/
 *   (the Django UI connects via HTMx: ws-connect="/ws/ai-demo/{{ conversation.id }}/")
 *   An optional ?blueprint=<id> query param sets a connection-level default
 *   blueprint on the server.
 * - Client -> server: JSON text frames: {"message": "<user text>"} with an
 *   optional "blueprint": "<id>" field selecting which discovered blueprint
 *   answers (per-message field overrides the URL default; omitting both
 *   falls back to the server-configured model). An optional "params" object
 *   is forwarded to the blueprint (e.g. {cli: "grok"} for cli_agent).
 * - Server -> client: HTML partials with HTMx out-of-band swap attributes:
 *   1. user echo:        <div id="message-list" hx-swap-oob="beforeend">
 *                          <div class="user-message ...">{text}</div></div>
 *   2. assistant start:  <div id="message-list" hx-swap-oob="beforeend">
 *                          <div id="message-response-<hex>" class="assistant-message ..."></div></div>
 *   3. stream chunk:     <div hx-swap-oob="beforeend:#message-response-<hex>">{chunk}</div>
 *   4. final message:    <div id="message-response-<hex>" hx-swap-oob="true" ...>{full text}</div>
 *
 * The consumer requires an authenticated Django **session cookie**
 * (AuthMiddlewareStack). REST API bearer tokens do not authenticate
 * websockets. Anonymous connects are accept-then-closed with code 4401.
 * The server must run under ASGI with Channels for the /ws/ route to exist.
 */

import { parseReplyLink, type ReplyLink } from './replyLinks'
import type { QuestionTerminalState } from './decisionQuestion'

export type ToolStatus = 'running' | 'allowed' | 'done' | 'denied' | 'error' | 'backgrounded'

export type ChatWsEvent =
  | { kind: 'remote_history_refused' | 'remote_history_committed'; submission: string }
  | { kind: 'decision_attention_changed' }
  | { kind: 'reply_refused'; submission: string }
  | { kind: 'user_echo'; text: string; link?: ReplyLink; submission?: string }
  | { kind: 'assistant_start'; id: string; link?: ReplyLink }
  | { kind: 'assistant_chunk'; id: string; text: string }
  | {
      kind: 'assistant_final'
      link?: ReplyLink
      responseError?: boolean
      id: string
      text: string
      /** Optional authoritative instant on the final frame. */
      eventAt?: string
      /** The PRODUCER: which seat's turn wrote this row's text. */
      producedBy?: string
      /** The PRESENTER: who the operator is addressed by. */
      speakerAgentId?: string
      cliProvider?: string
    }
  | {
      kind: 'tool_status'
      id: string
      name: string
      status: ToolStatus
      agentId?: string
      backgroundable?: boolean
      conversationId?: string
    }
  /**
   * A handoff: control transferred to another agent, which is why this one is
   * announced and `tool_status` is not. `text` is the server's chrome line and
   * is rendered verbatim; `fromAgent`/`toAgent` stay on the frame so the pair
   * survives the lossy label and can be asserted on.
   */
  | {
      kind: 'handoff'
      id: string
      text: string
      fromAgent: string
      toAgent: string
      agentId?: string
      teamId?: string
    }
  | {
      kind: 'tool_approval'
      id: string
      name: string
      agentId?: string
    }
  | {
      kind: 'user_question'
      question: DecisionQuestion
      agentId?: string
    }
  | { kind: 'question_settled'; id: string; state: QuestionTerminalState; resume: boolean; turnId: string; agentId?: string }
  | {
      kind: 'status'
      text: string
      rateLimit?: RateLimitWait
    }
  | { kind: 'pr_opened'; event: PrOpenedEvent }
  | { kind: 'teammate_task'; event: TeammateTaskEvent }
  | { kind: 'subagent_fan_out'; event: SubagentFanOutData }
  | { kind: 'subagent_lifecycle'; event: SubagentLifecycleEvent }
  | { kind: 'spa_hello'; spaVersion: string }
  | { kind: 'turn_started'; turnId: string; agentId: string; focusedSubmission?: string }
  | { kind: 'turn_finished'; turnId: string; agentId: string }
  | {
      kind: 'fan_out_leg'
      id: string
      label: string
      status: string
      legKind: string
      openId: string
      href: string
      batchId: string
    }
  | {
      /**
       * The participant a single-active turn is running, as the graph node /
       * roster member id the rail row and header already resolve. Emitted from
       * the SDK's `on_start`, so it lands with the first token still in flight.
       */
      kind: 'seat_running'
      seatId: string
      agentId: string
      turnId: string
    }
  | ({ kind: 'suggestions'; replyId?: string; conversationId?: string; agentId?: string } & SuggestionResult)
  | { kind: 'context_usage'; usage: ContextUsage }
  | { kind: 'aux_started'; task: { task_id: string; label?: string; model?: string; state: 'running' } }
  | { kind: 'aux_update'; task: { task_id: string; state: string; duration_s?: number; label?: string } }
  | {
      kind: 'interbot_hop'
      id: string
      agentId: string
      name: string
      pending: boolean
    }
  | {
      kind: 'reaction'
      index: number
      emoji: string
      actor: string
      reactions: MessageReaction[]
    }
  | {
      kind: 'reaction_turn'
      id: string
      emoji: string
      reactions: MessageReaction[]
    }
  | { kind: 'unknown'; raw: string }

/** Keys-and-size summary for unknown frames — never log the raw payload. */
export function summarizeUnknownWsFrame(raw: string): string {
  const bytes = new TextEncoder().encode(raw).length
  let keys = ''
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const names = Object.keys(parsed as Record<string, unknown>).slice(0, 8)
      if (names.length) keys = `; keys=${names.join(',')}`
    }
  } catch {
    // HTML / non-JSON
  }
  return `kind=unknown; bytes=${bytes}${keys}`
}

const OOB_CHUNK_PREFIX = 'beforeend:#'
const ASSISTANT_ID_PREFIX = 'message-response-'

export function buildChatWsUrl(
  conversationId: string,
  blueprintId?: string,
): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  const base = `${scheme}://${window.location.host}/ws/ai-demo/${encodeURIComponent(conversationId)}/`
  return blueprintId
    ? `${base}?blueprint=${encodeURIComponent(blueprintId)}`
    : base
}

/** Optional per-message params (team target, CLI, …) forwarded to the consumer. */
export type ChatWsParams = Record<string, unknown>

/**
 * Merge per-turn WS params. Later objects win on key conflicts so an explicit
 * CLI dropdown (`cli` / `failover: false`) is not overwritten by inference seats.
 */
export function mergeChatSendParams(
  ...parts: Array<ChatWsParams | undefined | null>
): ChatWsParams | undefined {
  const merged: ChatWsParams = {}
  for (const part of parts) {
    if (!part) continue
    Object.assign(merged, part)
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

/** cli_agent dropdown send params: try this CLI only (issue #99). */
export function cliAgentChatParams(cli: string, model?: string): ChatWsParams {
  const params: ChatWsParams = { cli, failover: false }
  const trimmed = (model ?? '').trim()
  if (trimmed && trimmed !== 'default') params.model = trimmed
  return params
}

/** Build the JSON frame sent to DjangoChatConsumer.receive(). */
export function buildChatWsFrame(
  message: string,
  blueprintId?: string,
  params?: ChatWsParams,
  attachments?: string[],
  browserLease?: string,
  submission?: string,
): string {
  const frame: Record<string, unknown> = { message }
  if (submission) frame.client_send_id = submission
  if (browserLease) frame.browser_lease = browserLease
  if (blueprintId) frame.blueprint = blueprintId
  if (params && Object.keys(params).length > 0) frame.params = params
  if (attachments && attachments.length > 0) frame.attachments = attachments
  return JSON.stringify(frame)
}

export function buildToolDecisionFrame(
  id: string,
  decision: 'allow' | 'always' | 'deny',
): string {
  return JSON.stringify({ type: 'tool_decision', id, decision })
}

/** Move an in-flight tool call to background (Issue #2361). */
export function buildDetachToolFrame(id?: string): string {
  return JSON.stringify({ type: 'detach_tool', ...(id ? { id } : {}) })
}

/** Resume an in-flight ``ask_user`` tool (issue #221). */
export function buildQuestionAnswerFrame(id: string, answer: string): string {
  return JSON.stringify({ type: 'question_answer', id, answer })
}

export function buildQuestionCancelFrame(id: string): string {
  return JSON.stringify({ type: 'question_cancel', id })
}

/** Build the JSON frame that edits an existing transcript turn (REQ-49). */
export function buildChatWsEditFrame(index: number, content: string): string {
  return JSON.stringify({ edit: { index, content } })
}

/** Build the JSON frame that toggles an emoji reaction. */
export function buildChatWsReactionFrame(index: number, emoji: string): string {
  return JSON.stringify({ reaction: { index, emoji } })
}

/** Reaction toggles persist only while the chat socket is open (WebSocket.OPEN === 1). */
export function canPersistReactionFrame(readyState: number | undefined | null): boolean {
  return readyState === 1
}


/** #198: ask the server to interrupt the turn in flight (enter-to-interrupt). */
/**
 * #198: cancel the turn in flight. #1096: the frame now carries the target
 * identity — `agent` scopes the cancel to that agent's turn (per-agent
 * interrupt; other concurrent turns keep streaming). The server treats an
 * absent agent exactly as before (cancel the active turn).
 *
 * ADR-017 PR-2: `turnId` names the exact turn (from the `turn_started`
 * bookend) so the stop cannot misfire onto a *newer* turn of the same agent
 * that began after the button rendered.
 */
export function buildCancelTurnFrame(agent?: string, turnId?: string): string {
  return JSON.stringify({
    type: 'cancel_turn',
    ...(agent ? { agent } : {}),
    ...(turnId ? { turn_id: turnId } : {}),
  })
}

/** #1374: stop one fan-out leg. Other legs of the same turn keep running. */
export function buildCancelFanOutLegFrame(legId: string): string {
  return JSON.stringify({ type: 'cancel_turn', leg_id: legId })
}

export function newConversationId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

function parseInterbotHop(el: Element): ChatWsEvent {
  return {
    kind: 'interbot_hop',
    id: el.id,
    agentId: el.getAttribute('data-agent-id') ?? '',
    name: el.getAttribute('data-agent-name') ?? '',
    pending: el.getAttribute('data-pending') === 'true',
  }
}

const TOOL_STATUSES = new Set<ToolStatus>(['running', 'allowed', 'done', 'denied', 'error'])

function parseToolJsonFrame(raw: string): ChatWsEvent | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const payload = JSON.parse(trimmed) as Record<string, unknown>
    if (typeof payload.text === 'string' && payload.text.trim().startsWith('<')) {
      return parseChatWsMessage(payload.text)
    }
    const type = String(payload.type || '')
    const id = String(payload.id || '')
    const name = String(payload.name || '')
    if (type === 'reply_refused') return { kind: 'reply_refused', submission: String(payload.submission || '') }
    if (type === 'tool_status' && id && name) {
      const status = String(payload.status || '') as ToolStatus
      if (!TOOL_STATUSES.has(status)) return { kind: 'unknown', raw }
      return {
        kind: 'tool_status',
        id,
        name,
        status,
        agentId: payload.agent_id ? String(payload.agent_id) : undefined,
        ...(typeof payload.backgroundable === 'boolean' ? { backgroundable: payload.backgroundable } : {}),
        ...(typeof payload.conversation_id === 'string' && payload.conversation_id ? { conversationId: payload.conversation_id } : {}),
      }
    }
    if (type === 'handoff') {
      const text = String(payload.text || '')
      // An empty id would leave the notice without a React key, and an empty
      // line is not an announcement — both downgrade to `unknown` so a
      // malformed frame is visible in the console instead of rendering an
      // orphan row. Same treatment as `tool_status` one branch above.
      if (!id || !text) return { kind: 'unknown', raw }
      return {
        kind: 'handoff',
        id,
        text,
        fromAgent: String(payload.from_agent || ''),
        toAgent: String(payload.to_agent || ''),
        ...(typeof payload.team_id === 'string' && payload.team_id.trim() ? { teamId: payload.team_id.trim() } : {}),
        agentId: payload.agent_id ? String(payload.agent_id) : undefined,
      }
    }
    if (type === 'tool_approval' && id && name) {
      return {
        kind: 'tool_approval',
        id,
        name,
        agentId: payload.agent_id ? String(payload.agent_id) : undefined,
      }
    }
    if (type === 'user_question') {
      // A remote may require a plain text answer, without predefined choices.
      const question = questionFromPayload(payload, true)
      if (question) {
        return {
          kind: 'user_question',
          question: payload.managed === true
            ? { ...question, managed: true, turnId: String(payload.turn_id || '') }
            : question,
          agentId: payload.agent_id ? String(payload.agent_id) : undefined,
        }
      }
    }
    if (type === 'question_settled' && id &&
      (payload.state === 'answered' || payload.state === 'cancelled' || payload.state === 'timed_out' || payload.state === 'interrupted')) {
      return { kind: 'question_settled', id, state: payload.state,
        resume: payload.resume === true, turnId: String(payload.turn_id || ''),
        agentId: payload.agent_id ? String(payload.agent_id) : undefined }
    }
    if (type === 'pr_opened') {
      const event = parsePrOpened(payload)
      if (event) return { kind: 'pr_opened', event }
    }
    if (type === 'teammate_task') {
      if (Array.isArray(payload.subagents) && payload.subagents.length > 0) {
        const fanOut = parseSubagentFanOut(payload)
        if (fanOut) return { kind: 'subagent_fan_out', event: fanOut }
      }
      const event = parseTeammateTask(payload)
      if (event) return { kind: 'teammate_task', event }
    }
    if (type === 'subagent_fan_out') {
      const event = parseSubagentFanOut(payload)
      if (event) return { kind: 'subagent_fan_out', event }
    }
    if (type === 'subagent_lifecycle') {
      const event = parseSubagentLifecycle(payload)
      if (event) return { kind: 'subagent_lifecycle', event }
    }
    if (type === 'spa_hello') {
      const spaVersion = String(payload.spa_version || '').trim()
      if (!spaVersion) return { kind: 'unknown', raw }
      return { kind: 'spa_hello', spaVersion }
    }
    if (type === 'fan_out_leg') {
      const id = String(payload.leg_id || payload.id || '').trim()
      if (!id) return { kind: 'unknown', raw }
      return {
        kind: 'fan_out_leg',
        id,
        label: typeof payload.label === 'string' ? payload.label : '',
        status: typeof payload.status === 'string' ? payload.status : '',
        legKind: typeof payload.kind === 'string' ? payload.kind : '',
        openId: String(payload.open_id || payload.openId || ''),
        href: typeof payload.href === 'string' ? payload.href : '',
        batchId: String(payload.batch_id || payload.batchId || ''),
      }
    }
    if (type === 'seat_running') {
      // The participant a single-active turn is running. A nameless seat drops:
      // it resolves no rail row, so accepting one would animate whatever a
      // consumer of an empty id happened to match.
      const seatId = String(payload.seat_id || payload.seatId || '').trim()
      if (!seatId) return { kind: 'unknown', raw }
      return {
        kind: 'seat_running',
        seatId,
        agentId: String(payload.agent_id || payload.agentId || ''),
        turnId: String(payload.turn_id || payload.turnId || ''),
      }
    }
    if (type === 'decision_attention_changed') return { kind: 'decision_attention_changed' }
    if ((type === 'remote_history_refused' || type === 'remote_history_committed') && typeof payload.client_send_id === 'string') {
      return { kind: type, submission: payload.client_send_id }
    }
    if (type === 'turn_started' || type === 'turn_finished') {
      // ADR-017 PR-1 bookends: every turn opens/closes with its identity.
      // Malformed frames (no turn_id) drop — the registry relies on it.
      const turnId = String(payload.turn_id || '')
      if (!turnId) return { kind: 'unknown', raw }
      const agentId = String(payload.agent_id || '')
      return {
        kind: type,
        turnId,
        agentId,
        ...(type === 'turn_started' && typeof payload.focused_submission === 'string'
          ? { focusedSubmission: payload.focused_submission } : {}),
      } as ChatWsEvent
    }
    if (type === 'turn_cancelled') {
      // #198: ack for cancel_turn — styled as a status line in the transcript.
      // #1093 (3): plain language; the promotion itself is visible below.
      return { kind: 'status', text: 'Interrupted by user.' }
    }
    if (type === 'aux_task_started') {
      // #818: background LLM work became visible.
      const taskId = String(payload.task_id || '')
      if (!taskId) return { kind: 'unknown', raw }
      const label = typeof payload.label === 'string' ? payload.label : undefined
      const model = typeof payload.model === 'string' ? payload.model : undefined
      return {
        kind: 'aux_started',
        task: { task_id: taskId, label, model, state: 'running' },
      }
    }
    if (type === 'aux_task_update') {
      const taskId = String(payload.task_id || '')
      if (!taskId) return { kind: 'unknown', raw }
      return {
        kind: 'aux_update',
        task: {
          task_id: taskId,
          state: String(payload.state || 'done'),
          duration_s: typeof payload.duration_s === 'number' ? payload.duration_s : undefined,
          label: typeof payload.label === 'string' ? payload.label : undefined,
        },
      }
    }
    if (type === 'suggestions') {
      const suggestions = parseSuggestions(payload)
      const decision = parseSuggestionDecision(payload.decision)
      const replyId = typeof payload.reply_id === 'string' && payload.reply_id.length <= 160 ? payload.reply_id : ''
      const conversationId = typeof payload.conversation_id === 'string' && payload.conversation_id.length <= 300
        ? payload.conversation_id
        : ''
      const agentId = typeof payload.agent_id === 'string' && payload.agent_id.length <= 160 ? payload.agent_id : ''
      const scoped = 'reply_id' in payload || 'conversation_id' in payload || 'agent_id' in payload
      if (scoped && (!replyId || !conversationId || !agentId)) return { kind: 'unknown', raw }
      return {
        kind: 'suggestions',
        suggestions,
        ...(decision ? { decision } : {}),
        ...(scoped ? { replyId, conversationId, agentId } : {}),
      }

    }
    if (type === 'context_usage') {
      const usage = parseContextUsage(payload)
      if (!usage) return { kind: 'unknown', raw }
      return { kind: 'context_usage', usage }
    }
    if (type === 'reaction') {
      const index = payload.index
      const emoji = String(payload.emoji || '')
      if (typeof index !== 'number' || !Number.isInteger(index) || !emoji) {
        return { kind: 'unknown', raw }
      }
      return {
        kind: 'reaction',
        index,
        emoji,
        actor: String(payload.actor || ''),
        reactions: parseMessageReactions(payload.reactions),
      }
    }
    if (type === 'reaction_turn') {
      const id = String(payload.id || '')
      const emoji = String(payload.emoji || '')
      if (!id || !emoji) return { kind: 'unknown', raw }
      return {
        kind: 'reaction_turn',
        id,
        emoji,
        reactions: parseMessageReactions(payload.reactions),
      }
    }
    if (type === 'rate_limit_wait' || payload.object === 'open_swarm.rate_limit_wait') {
      if (isRateLimitWait(payload)) {
        return {
          kind: 'status',
          text: String(payload.text || ''),
          rateLimit: payload,
        }
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * The PRODUCER of a frame's row, when the server named one.
 *
 * Absent rather than empty when the attribute is missing: an absent key and a
 * blank one are different facts (unresolved vs resolved to nothing), and a
 * reader that collapses them is back to guessing from whatever seat it has
 * open. The server omits the attribute when it cannot name the producer --
 * see `speaker_attribution`, where the same rule is written down.
 */
function producedByOf(el: Element): { producedBy?: string } {
  const producedBy = (el.getAttribute('data-produced-by') ?? '').trim()
  return producedBy ? { producedBy } : {}
}

/**
 * The PRESENTER of a frame's row: the seat the operator is addressed by.
 *
 * A different attribute from `producedBy`, and deliberately read separately --
 * the two are allowed to disagree (a seat graph answers as a node the operator
 * never addressed; an aggregator writes text it did not produce), and one reader
 * for both would invite precisely the conflation the two fields exist to prevent.
 * Absent rather than empty, for the same reason as `producedBy`.
 */
function speakerAgentIdOf(el: Element): { speakerAgentId?: string } {
  const speakerAgentId = (el.getAttribute('data-speaker-agent-id') ?? '').trim()
  return speakerAgentId ? { speakerAgentId } : {}
}

/** Parse one HTMx HTML partial frame (or JSON tool event) into a typed event. */
export function parseChatWsMessage(raw: string): ChatWsEvent {
  const jsonEvent = parseToolJsonFrame(raw)
  if (jsonEvent) return jsonEvent

  let root: Element | null = null
  try {
    const doc = new DOMParser().parseFromString(raw, 'text/html')
    root = doc.body.firstElementChild
  } catch {
    return { kind: 'unknown', raw }
  }
  if (!root) {
    return { kind: 'unknown', raw }
  }

  const oob = root.getAttribute('hx-swap-oob') ?? ''

  // 3. Streaming chunk appended to an assistant message container.
  if (oob.startsWith(OOB_CHUNK_PREFIX)) {
    return {
      kind: 'assistant_chunk',
      id: oob.slice(OOB_CHUNK_PREFIX.length),
      text: root.textContent ?? '',
    }
  }

  // 1 + 2. Appends to the global #message-list.
  if (root.id === 'message-list' && oob === 'beforeend') {
    const child = root.firstElementChild
    if (child?.classList.contains('user-message')) {
      const link = parseReplyLink({ id: child.getAttribute('data-message-id'),
        parent: child.getAttribute('data-parent-id'), root: child.getAttribute('data-root-id') })
      const submission = child.getAttribute('data-submission')
      return { kind: 'user_echo', text: (child.textContent ?? '').trim(),
        ...(link ? { link } : {}), ...(submission ? { submission } : {}) }
    }
    if (child?.classList.contains('chat-status-line')) {
      return {
        kind: 'status',
        text: (child.textContent ?? '').trim(),
        rateLimit: parseRateLimitWaitFromDataset(child),
      }
    }
    if (child?.classList.contains('os-interbot-hop')) {
      return parseInterbotHop(child)
    }
    if (child?.id.startsWith(ASSISTANT_ID_PREFIX)) {
      const link = parseReplyLink({ id: child.getAttribute('data-message-id'),
        parent: child.getAttribute('data-parent-id'), root: child.getAttribute('data-root-id') })
      return { kind: 'assistant_start', id: child.id, ...(link ? { link } : {}) }
    }
    return { kind: 'unknown', raw }
  }

  if (root.classList.contains('os-interbot-hop')) {
    return parseInterbotHop(root)
  }

  // 4. Final replacement of the assistant message container.
  if (root.id.startsWith(ASSISTANT_ID_PREFIX) && oob === 'true') {
    const link = parseReplyLink({ id: root.getAttribute('data-message-id'),
      parent: root.getAttribute('data-parent-id'), root: root.getAttribute('data-root-id') })
    return {
      kind: 'assistant_final',
      id: root.id,
      ...(link ? { link } : {}),
      text: (root.textContent ?? '').trim(),
      ...(root.getAttribute('data-response-error') === 'true' ? { responseError: true } : {}),
      ...producedByOf(root),
      ...speakerAgentIdOf(root),
      ...(root.getAttribute('data-cli-provider') ? { cliProvider: root.getAttribute('data-cli-provider')! } : {}),
      ...((root.getAttribute('data-timestamp') || root.getAttribute('data-ts'))
        ? { eventAt: (root.getAttribute('data-timestamp') || root.getAttribute('data-ts'))! } : {}),
    }
  }

  return { kind: 'unknown', raw }
}
