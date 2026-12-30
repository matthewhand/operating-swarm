import { parseDecisionStatus, presentDecisionQuestion, type DecisionStatus } from '../../lib/decisionQuestion'
import { parseGroupHandoff } from '../../lib/interBot'
/**
 * #856 slice 1 — ChatPage module-scope message/session surface, moved verbatim.
 *
 * Owns the wire/transcript shape (ChatMessage), thread-row hydration, and the
 * Django session-gate login helpers. ChatPage re-imports these and re-exports
 * the login helpers, so both the component body and the pages/ChatPage import
 * surface are unchanged.
 */
import type { SuggestionResult } from '../../lib/suggestions'
import { isCompressionNoticeText } from '../../lib/compressionNotices'
import { asTranscriptRole } from '../../lib/chatStatus'
import {
  isRateLimitWait,
  type RateLimitWait,
} from '../../lib/providerRateLimits'
import { parsePrOpened } from '../../lib/prOpened'
import { parseTeammateTask } from '../../lib/teammateTask'
import { parseSubagentFanOut } from '../../lib/subagentFanOut'
import { parseSubagentLifecycle, registrationsForLifecycle } from '../../lib/subagentLifecycle'
import { registerDynamicSubagent } from '../../lib/dynamicSubagents'
import type { PrOpenedEvent } from '../../lib/prOpened'
import type { TeammateTaskEvent } from '../../lib/teammateTask'
import type { SubagentFanOutData } from '../../lib/subagentFanOut'
import type { SubagentLifecycleEvent } from '../../lib/subagentLifecycle'
import type { ToolCallState } from '../../lib/safety'
import type { DecisionQuestion } from '../../lib/decisionQuestion'
import { parseMessageReactions, type MessageReaction } from '../../lib/messageReactions'
import { parseCarriedSummary, type CarriedSummary } from '../../lib/carriedSummary'
import { parseAgentQuestion, type AgentQuestion } from '../../components/chat/AgentQuestionCard'
import {
  parseExternalTaskReceipt,
  type ExternalTaskReceipt,
} from '../../lib/externalTaskReceipt'
import type { QueuedSendRow } from '../../lib/chatQueue'
import { parseReplyLink, type ReplyLink } from '../../lib/replyLinks'
import { parseTeamRun, type TeamRunReceipt } from '../../lib/teamRunReceipt'
import {
  normalizePersonaAccessories,
  type PersonaAccessories,
} from '../../lib/personaAvatars'
import {
  parseDelegatedAction,
  type DelegatedActionData,
} from '../../lib/delegatedAction'

export function latestConversationRowIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const role = messages[index]?.role
    if (role === 'assistant' || role === 'user') return index
  }
  return -1
}

export interface ChatMessage {
  protectedComposerSend?: boolean
  /** Stable key; for assistant messages this is the server-issued container id. */
  key: string
  /**
   * The backend container this row is a slice of, when it is not the FIRST slice.
   *
   * The server mints one container per assistant message and keeps streaming into
   * it across an `ask_user` pause, so the reply after an answer arrives on the same
   * id the question interrupted. The transcript projects that one message onto more
   * than one bubble (see `features/chat/responseSlots`), and this is the field that
   * projection routes by: absent means "this row IS the container", which is every
   * row minted before the projection existed and every hydrated history row.
   */
  containerId?: string
  role: 'user' | 'assistant' | 'status' | 'system'
  text: string
  /** True while the assistant message is still streaming. */
  streaming: boolean
  followupSuggestions?: SuggestionResult
  /** #1149: user row echoed optimistically, not yet confirmed by the server. */
  pending?: boolean
  /** #1168: optimistic row the server never confirmed — resend offered. */
  sendFailed?: boolean
  /**
   * Why the optimistic row failed. `dropped` is a socket that never confirmed.
   * `refused` is a send the client did not put on the wire (routing, session,
   * or recipient). Absent means the historical drop sentence.
   */
  sendFailure?: 'dropped' | 'refused'
  tools?: ToolCallState[]
  /** Blocking ``ask_user`` card or a non-blocking ```question fence. */
  question?: DecisionQuestion
  questionBlocking?: boolean
  questionAnswered?: boolean
  questionSettling?: boolean
  questionState?: import('../../lib/decisionQuestion').QuestionTerminalState
  decisionStatus?: DecisionStatus
  edited?: boolean
  staleAfterEdit?: boolean
  /** REQ-71 chrome — structured PR-opened tool result, not markdown. */
  prOpened?: PrOpenedEvent
  /** REQ-84 chrome — team task whose worker is a configured remote. */
  teammateTask?: TeammateTaskEvent
  handoffTeamId?: string
  subagentFanOut?: SubagentFanOutData
  subagentLifecycle?: SubagentLifecycleEvent
  /** REQ-104 — expandable archive of the previous swarm thread. */
  kind?: 'prior_history' | 'provider_switch' | 'transport_error' | 'native_history_readonly'
  providerSwitch?: { id: string; from_cli: string; to_cli: string; state?: string; destination_model?: string | null }
  /**
   * #1694 — what a session hop actually carried, so the boundary marker can be
   * inspected instead of only announced. Absent when nothing was carried.
   */
  carriedSummary?: CarriedSummary
  /** #527 — openai-agents persona that produced the row, when the server says. */
  persona?: string
  /** Immutable accessory snapshot recorded when this message was produced. */
  accessories?: PersonaAccessories
  /** REQ-156 — as_tool delegated action subtask card. */
  recordedAction?: boolean
  asTool?: DelegatedActionData
  /**
   * PRODUCER — which seat's *turn* wrote this row's text. Not the seat the
   * operator is looking at, and not necessarily the seat the row is addressed
   * by: an aggregator relays a turn it did not run, and a seat graph answers
   * as a node nobody addressed.
   *
   * Absent means nobody could name one. The server omits the key rather than
   * writing `""` for exactly that case, and this type keeps the omission: a
   * renderer that finds an empty value has no choice but to resolve it into
   * whatever seat it already has, which is the claim being avoided. Read it
   * through {@link rowAttribution}, which returns nothing rather than a
   * substitute.
   */
  producedBy?: string
  /**
   * PRESENTER — who the operator is addressed by, which a handoff moves.
   * Independent of {@link ChatMessage.producedBy}: they coincide after a
   * handoff and disagree everywhere else. Absent means not recorded, which is
   * not the same as "the same seat as the producer" and is not a licence to
   * show one in the other's place.
   */
  speakerAgentId?: string
  cliProvider?: string
  /** Persist/reload timestamp (ISO). Status/info chrome shows this. */
  ts?: string
  /** Provider/server event instant, distinct from an optimistic bubble clock. */
  railEventAt?: string
  /** Local observation of the completed response, not its provider timestamp. */
  railReceivedAt?: string
  /** REQ-88 — provider queue wait; click opens that provider's rate-limit fields. */
  rateLimit?: RateLimitWait
  /** Terminal CLI/config failure — recovery banner (#274). */
  fatalConfigError?: boolean
  /** #850: Raw unstripped terminal response captured from Herdr. */
  rawResponse?: string
  /** #1411: aggregated emoji reactions on this turn. */
  reactions?: MessageReaction[]
  /** #1411: the assistant turn is only an emoji, with no text body. */
  reactionOnly?: boolean
  /**
   * The agent stopped and is waiting on the operator — a permission decision
   * or a question it could only answer by asking. Its own field rather than a
   * role the rest of the transcript branches on, so the card can be rendered
   * without the bubble that would make it look like a message.
   */
  agentQuestion?: AgentQuestion
  /** The operator has answered; stop offering. */
  agentQuestionAnswered?: boolean
  /**
   * The external **task** this turn submitted, if it delegated one.
   *
   * Its own field, like `agentQuestion`, and not a role the transcript branches
   * on: a receipt is an acceptance record with a lifecycle, not something the
   * seat said, so the card renders beside the bubble instead of inside it.
   * Validated at the wire boundary by `parseExternalTaskReceipt`, which returns
   * `null` for a payload with no `task_ref` — a card naming no task could not
   * be re-read, so none is rendered at all.
   */
  externalTask?: ExternalTaskReceipt
  replyLink?: ReplyLink
  responseError?: boolean
  pendingEnvelope?: QueuedSendRow
  replySubmission?: string
  teamRun?: TeamRunReceipt
}

/** An id from the wire, trimmed, or `null` when it is not one. */
function speakerId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/**
 * The speaker fields of a row, with the keys OMITTED when they hold nothing.
 *
 * The omission is the whole contract, on both sides of the wire: the server
 * projects an empty column as a missing key, and this keeps it missing. Writing
 * `''` instead would satisfy every truthiness check and still hand the next
 * layer something to resolve — and what it resolves an empty producer into is
 * the seat the page already has selected.
 */
export function speakerAttributionKeys(source: {
  producedBy?: unknown
  speakerAgentId?: unknown
}): Pick<ChatMessage, 'producedBy' | 'speakerAgentId'> {
  const out: Pick<ChatMessage, 'producedBy' | 'speakerAgentId'> = {}
  const producer = speakerId(source.producedBy)
  if (producer) out.producedBy = producer
  const presenter = speakerId(source.speakerAgentId)
  if (presenter) out.speakerAgentId = presenter
  return out
}

/** What a row has to say about who wrote it and who it speaks as. */
export interface RowAttribution {
  /** The producer's id, verbatim. */
  producer: string
  /** The producer's display name, or its id when no seat resolves it. */
  producerName: string
  /** The presenter's id, or `null` when none was recorded. */
  presenter: string | null
  /** The presenter's display name, or `null` alongside a null presenter. */
  presenterName: string | null
}

/**
 * Which of a row's two speaker fields is worth showing, or `null` for nothing.
 *
 * The gate is the PRODUCER, and it is the only gate:
 *
 * - No producer → nothing. Not the page's seat, and not the presenter. A
 *   presenter on its own is the one shape that cannot be shown honestly: a lone
 *   name above a row reads as provenance, and a row that never said who wrote
 *   it is exactly the row that must not imply it. `nameFor` is not even
 *   consulted, so no resolver can supply the substitution later.
 * - Producer and presenter name the same seat → nothing to add. That is the
 *   post-handoff case, and a line on every such row would be noise.
 * - Otherwise both names, each labelled with which field it is, because a
 *   reader who cannot tell the two apart cannot use either.
 */
export function rowAttribution(
  row: Pick<ChatMessage, 'producedBy' | 'speakerAgentId'>,
  nameFor: (agentId: string) => string,
): RowAttribution | null {
  const producer = speakerId(row.producedBy)
  if (!producer) return null
  const presenter = speakerId(row.speakerAgentId)
  if (presenter && presenter === producer) return null
  return {
    producer,
    producerName: nameFor(producer),
    presenter,
    presenterName: presenter ? nameFor(presenter) : null,
  }
}

/** #534: persisted compression rows never render on restored transcripts. */
export function hydrateThreadRows(messages: Array<Parameters<typeof chatMessageFromThreadRow>[0]>): ChatMessage[] {
  return messages
    .filter((message) => !(message.role === 'status' && isCompressionNoticeText(message.content)))
    .map(chatMessageFromThreadRow)
}

/** Reload path: persisted lifecycle rows refill the Subagents run store. */
export function registerHydratedSubagents(
  rows: ChatMessage[],
  fallbackParent = '',
): void {
  const now = Date.now()
  for (const row of rows) {
    if (!row.subagentLifecycle) continue
    for (const item of registrationsForLifecycle(row.subagentLifecycle, now, fallbackParent)) {
      registerDynamicSubagent(item)
    }
  }
}

export function hydrateThreadRowsAndRegister(
  messages: Array<Parameters<typeof chatMessageFromThreadRow>[0]>,
  fallbackParent = '',
): ChatMessage[] {
  const rows = hydrateThreadRows(messages)
  registerHydratedSubagents(rows, fallbackParent)
  return rows
}

export function chatMessageFromThreadRow(
  message: {
    role: string
    content: string
    edited?: boolean
    stale_after_edit?: boolean
    kind?: string
    ts?: string
    rail_time_unknown?: boolean
    received_at?: string
    rate_limit?: RateLimitWait
    fatal_config_error?: boolean
    persona?: string
    accessories?: unknown
    persona_accessories?: unknown
    as_tool?: unknown
    asTool?: unknown
    raw_response?: string
    reactions?: unknown
    reaction_only?: unknown
    carried_summary?: unknown
    question?: unknown
    decision_status?: unknown
    external_task?: unknown
    reply_link?: unknown
    team_run?: unknown
    produced_by?: unknown
    speaker_agent_id?: unknown
    cli_provenance?: { provider?: unknown }
    transport_event_id?: string
    provider_switch?: { id: string; from_cli: string; to_cli: string; state?: string }
  },
  index: number,
): ChatMessage {
  if (message.kind === 'transport_error') {
    return {
      key: message.transport_event_id || `hist-${index}-status`,
      role: 'status',
      kind: 'transport_error',
      text: message.content,
      streaming: false,
      responseError: true,
      replyLink: parseReplyLink(message.reply_link),
      ts: message.ts,
    }
  }
  const prOpened = parsePrOpened(message.content) ?? undefined
  const teammateTask = parseTeammateTask(message.content) ?? undefined
  const groupHandoff = message.role === 'status' ? parseGroupHandoff(message.content) : null
  const subagentFanOut = parseSubagentFanOut(message.content) ?? undefined
  const subagentLifecycle = parseSubagentLifecycle(message.content) ?? undefined
  const asTool = parseDelegatedAction(message.as_tool || message.asTool || message.content) ?? undefined
  const prior = message.kind === 'prior_history'
  const reactions = parseMessageReactions(message.reactions)
  // #1694: the hop's payload is validated here, at the wire boundary, so
  // nothing downstream has to trust it. An announcement without a body (the
  // honest "No prior context to carry" branch) yields undefined and therefore
  // renders no disclosure at all.
  const carriedSummary = parseCarriedSummary(message.carried_summary) ?? undefined
  // A prompt the agent is blocked on. Validated at the same wire boundary as
  // every other payload here — it carries a permission decision, so an
  // unvouched-for blob renders nothing rather than an "allow" button.
  const agentQuestion = parseAgentQuestion(message.question) ?? undefined
  const decision = message.role === 'assistant' ? presentDecisionQuestion(message.content) : undefined
  // The same rule, for the same reason, on a different payload: an external
  // task receipt is validated at the boundary so nothing downstream has to
  // trust it, and a payload naming no task reference renders no card.
  const externalTask = parseExternalTaskReceipt(message.external_task) ?? undefined
  const accessories = normalizePersonaAccessories(message.accessories || message.persona_accessories) ?? undefined
  return {
    key: `hist-${index}-${message.role}`,
    role: prior ? 'system' : asTranscriptRole(message.role),
    // The prompt's own text lives on the card; leaving it here too would
    // print the question twice.
    text: prOpened || teammateTask || subagentFanOut || subagentLifecycle || agentQuestion || asTool ? '' : groupHandoff?.text ?? decision?.text ?? message.content,
    rawResponse: typeof message.raw_response === 'string' ? message.raw_response : undefined,
    streaming: false,
    edited: message.edited === true,
    ...(message.stale_after_edit ? { staleAfterEdit: true } : {}),
    prOpened,
    teammateTask,
    handoffTeamId: groupHandoff?.teamId,
    subagentFanOut,
    subagentLifecycle,
    asTool,
    ...(message.as_tool || message.asTool ? {recordedAction: true} : {}),
    kind: prior ? 'prior_history' : message.kind === 'provider_switch' || (message.kind === 'native_history_readonly' && message.role === 'status') ? message.kind : undefined,
    providerSwitch: message.provider_switch,
    carriedSummary,
    agentQuestion,
    question: decision?.question ?? undefined,
    decisionStatus: parseDecisionStatus(message.decision_status),
    externalTask,
    replyLink: parseReplyLink(message.reply_link),
    teamRun: message.role === 'assistant' ? parseTeamRun(message.team_run) : undefined,
    // Two independent fields, and neither is the seat the page has selected.
    // A spread of the conditionally-built object so a row nobody could
    // attribute hydrates with NO producer key at all — the same omission the
    // server makes, and the one that keeps a renderer from resolving "" into
    // the page's seat.
    ...speakerAttributionKeys({
      producedBy: message.produced_by,
      speakerAgentId: message.speaker_agent_id,
    }),
    ...(typeof message.cli_provenance?.provider === 'string'
      ? { cliProvider: message.cli_provenance.provider } : {}),
    ts: message.ts,
    railEventAt: message.rail_time_unknown === true ? undefined : message.ts,
    railReceivedAt: message.received_at,
    rateLimit: isRateLimitWait(message.rate_limit) ? message.rate_limit : undefined,
    fatalConfigError: message.fatal_config_error === true,
    persona: typeof message.persona === 'string' ? message.persona : (asTool?.workerPersona || undefined),
    accessories: accessories ?? asTool?.accessories,
    reactions,
    reactionOnly: message.reaction_only === true && reactions.length > 0,
  }
}

/** Snippet for a finished turn. A reaction-only reply is its emoji. */
export function assistantCompletionSnippet(messages: ChatMessage[]): string | undefined {
  const last = [...messages].reverse().find(
    (message) => message.role === 'assistant' && (Boolean(message.text) || message.reactionOnly),
  )
  if (!last) return undefined
  if (last.reactionOnly) return last.reactions?.[0]?.emoji || undefined
  return last.text || undefined
}

/** Post-login return path for the Django session gate (rooted, same-origin). */
export function chatLoginNext(searchParams: URLSearchParams): string {
  const qs = searchParams.toString()
  return qs ? `/chat?${qs}` : '/chat'
}

export function chatLoginHref(searchParams: URLSearchParams): string {
  return `/accounts/login/?next=${encodeURIComponent(chatLoginNext(searchParams))}`
}
