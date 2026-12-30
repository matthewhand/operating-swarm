/**
 * #856 slice 5 — ChatPage's WS frame dispatcher, moved verbatim.
 *
 * Owns the per-frame routing: unknown-frame warning, spa hello, context
 * usage, aux task frames, tool status/question attachments, suggestion
 * chips, PR/teammate/subagent transcript frames, generation-complete
 * notifications, and #96 unread marking. All state stays owned by
 * ChatPage; callbacks and setters are passed in. Deps array is unchanged.
 */
import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import {
  applyAuxFrame,
  announceAuxTasks,
  type AuxTask,
} from '../../lib/auxTasks'
import {
  publishContextUsage,
  type ContextUsage,
} from '../../lib/contextUsage'
import { latestConversationRowIndex } from './chatMessages'
import { publishExpectedSpaVersion } from '../../lib/spaHello'
import { markAgentUnread } from '../../lib/unreadAgents'
import {
  summarizeUnknownWsFrame,
  type ChatWsEvent,
} from '../../lib/chatWs'
import {
  applyTurnFrame,
  recordToolPhaseFrame,
  recordTurnFrame,
  type TurnSnapshot,
} from '../../lib/agentTurns'
import { applyFanOutLeg, type FanOutLeg } from '../../lib/runningCards'
import {
  applyFanOutLegTurn,
  recordFanOutLegTurn,
} from '../../lib/fanOutLegTurns'
import {
  applySeatRunningTurn,
  applySeatTurnsFinished,
  recordSeatRunningTurn,
  recordSeatTurnsFinished,
} from '../../lib/seatRunningTurns'
import type { DecisionQuestion } from '../../lib/decisionQuestion'
import { presentDecisionQuestion } from '../../lib/decisionQuestion'
import { registerDynamicSubagent } from '../../lib/dynamicSubagents'
import { insertSubagentLifecycleRow } from './subagentLifecycleRows'
import { registrationsForLifecycle } from '../../lib/subagentLifecycle'
import { isToolAlwaysAllowed, type ToolCallState } from '../../lib/safety'
import { isCompressionNoticeText } from '../../lib/compressionNotices'
import { isSwarmOwnedAgent } from '../../lib/agentKind'
import { CLI_TERMINATED_STATUS } from '../../lib/cliRunState'
import { insertCliSessionNotice } from '../../lib/chatTranscript'
import { notifyGenerationComplete } from '../../lib/railOrder'
import { railEventTimeMs } from '../../lib/chatTime'
import { maybeNotifyAgentTurn } from '../../lib/agentNotifications'
import { speakerAttributionKeys, type ChatMessage } from './chatMessages'
import { appendChunk, finalizeContainer, finalizeTransportError, openContainerSlot, settleManagedQuestion } from './responseSlots'

interface UseChatWsDispatcherOptions {
  onReplyRefused?: () => void
  activeChatAgentId: string | null
  attachQuestionToThread: (question: DecisionQuestion, blocking: boolean) => void
  attachToolToThread: (tool: ToolCallState) => void
  sendToolDecision: (id: string, decision: 'allow' | 'always' | 'deny') => void
  threadKey: string
  useSuggestions: boolean
  seatUnread: boolean
  pinnedToBottomRef: MutableRefObject<boolean>
  setContextUsage: Dispatch<SetStateAction<ContextUsage | null>>
  setAgentTurns: Dispatch<SetStateAction<TurnSnapshot>>
  setFanOutLegs: Dispatch<SetStateAction<FanOutLeg[]>>
  setAuxTasks: Dispatch<SetStateAction<AuxTask[]>>
  setSuggestionChips: Dispatch<SetStateAction<string[]>>
  setThreads: Dispatch<SetStateAction<Record<string, ChatMessage[]>>>
  setUnreadIds: Dispatch<SetStateAction<string[]>>
  selectedBlueprint: string
  userKeyCounterRef: MutableRefObject<number>
  notifyCtxRef: MutableRefObject<{
    agentId: string | null
    agentName: string
    agentKind: string
    blueprintId: string
  }>
  /** #1168: disarm the pending-send watchdog on first server confirmation. */
  disarmPendingSendWatchdog?: () => void
  /**
   * The conversation this chat's socket is subscribed to, live.
   *
   * A ref rather than a value because the subscription is what makes a frame
   * arrive here: this dispatcher only ever sees frames for the conversation the
   * page mounted, so the id is known rather than inferred — it is the same
   * `conversationId` the mux was handed in `subscribeSpa`, and a bookend is
   * therefore stamped with the conversation it actually belongs to instead of
   * being resolved later from "some turn of this seat".
   */
  conversationIdRef?: MutableRefObject<string>
}

export function useChatWsDispatcher(options: UseChatWsDispatcherOptions) {
  // The `turn_id` of the turn currently running on this socket, tracked from the
  // `turn_started` bookend. A `seat_running` frame names the participant but not
  // the turn, and the participant turn has to be namespaced by it — otherwise two
  // turns of the same seat on two conversations would share one participant turn
  // and finishing one would switch the other's face off. Turns are serialised per
  // agent server-side, so the latest bookend is the one in flight.
  const currentTurnIdRef = useRef('')
  const {
    activeChatAgentId,
    attachQuestionToThread,
    attachToolToThread,
    sendToolDecision,
    threadKey,
    useSuggestions,
    seatUnread,
    pinnedToBottomRef,
    setContextUsage,
    setAgentTurns,
    setFanOutLegs,
    setAuxTasks,
    setSuggestionChips,
    setThreads,
    setUnreadIds,
    selectedBlueprint,
    userKeyCounterRef,
    notifyCtxRef,
    conversationIdRef,
  } = options
  const handleWsEvent = useCallback(
    (event: ChatWsEvent) => {
      // The submission-scoped mux listener also covers background chats.
      if (event.kind === 'remote_history_refused' || event.kind === 'remote_history_committed') return
      if (event.kind === 'reply_refused') options.onReplyRefused?.()
      if (event.kind === 'unknown') {
        console.warn('Unrecognised chat websocket frame:', summarizeUnknownWsFrame(event.raw))
        return
      }
      if (event.kind === 'spa_hello') {
        publishExpectedSpaVersion(event.spaVersion)
        return
      }
      if (event.kind === 'fan_out_leg') {
        setFanOutLegs((prev) =>
          applyFanOutLeg(prev, {
            id: event.id,
            label: event.label,
            status: event.status,
            legKind: event.legKind,
            openId: event.openId,
            href: event.href,
            batchId: event.batchId,
          }),
        )
        // #1979: a fan-out turn registers ONE turn, not one per member
        // (`swarm/consumers.py` leaves `member_key` empty for `target="all"`),
        // so until a leg was folded in, the sidepane and the header were blind
        // to a fan-out that was visibly running. The leg folds into the *same*
        // registry — globally for the rail, and into the page's own snapshot
        // for the header, exactly as `tool_status` below is. No second "am I
        // animating" store: a parallel one is how #1866 read seven seconds
        // stale. `fanOutLegs` above is untouched, so the transcript's running
        // cards behave identically.
        const leg = {
          legId: event.id,
          status: event.status,
          batchId: event.batchId,
          conversationId: conversationIdRef?.current,
        }
        recordFanOutLegTurn(leg)
        setAgentTurns((prev) => applyFanOutLegTurn(prev, leg))
        return
      }
      if (event.kind === 'seat_running') {
        // The participant the runtime actually chose, not the seat the composer
        // was pointed at. Folded into the same registry the rail and header
        // resolve `isSeatWorking` against — no second "am I animating" store,
        // which is what produced the stale reads and avatar displacement earlier.
        const announcement = {
          seatId: event.seatId,
          agentId: event.agentId,
          turnId: currentTurnIdRef.current,
        }
        // Two writes because there are two readers and they must not be able to
        // disagree: the process-wide registry the rail resolves `isSeatWorking`
        // against, and the page's own snapshot the header ring reads. One
        // derivation, two folds — exactly how the fan-out leg is wired, and the
        // reason there is no second "am I animating" store.
        recordSeatRunningTurn(announcement)
        setAgentTurns((prev) => applySeatRunningTurn(prev, announcement))
        return
      }
      if (event.kind === 'turn_started' || event.kind === 'turn_finished') {
        // ADR-017 PR-2: fold the bookend into the SPA turn registry so the
        // row stop can name the exact turn_id when it cancels (#1113).
        // #1684: `turn_finished` also retires any in-flight tool badge
        // (never-stuck layer 2 — see lib/agentTurns.ts).
        if (event.kind === 'turn_started') {
          currentTurnIdRef.current = String(event.turnId || '')
        } else {
          // Stand the announced participant down. `turn_finished` is the frame
          // the server guarantees for every turn, so it is the only safe place
          // to do this — without it the participant's face stays lit for as
          // long as the registry lives.
          recordSeatTurnsFinished(event.turnId)
          if (currentTurnIdRef.current === String(event.turnId || '')) {
            currentTurnIdRef.current = ''
          }
        }
        recordTurnFrame(event, conversationIdRef?.current)
        // Same two readers, same one derivation: the stand-down reaches the page
        // snapshot too, so the header cannot keep a face lit the rail retired.
        setAgentTurns((prev) =>
          event.kind === 'turn_finished'
            ? applySeatTurnsFinished(
                applyTurnFrame(prev, event, conversationIdRef?.current),
                event.turnId,
              )
            : applyTurnFrame(prev, event, conversationIdRef?.current),
        )

        // #1764: drop this seat's fan-out legs when the turn ends so a missed
        // terminal `fan_out_leg` cannot leave a stuck Running card. Sibling
        // legs (other openIds) stay until their own bookends arrive.
        if (event.kind === 'turn_finished') {
          setThreads(prev => {
            const rows = prev[threadKey] ?? []
            const next = rows.reduce((current, row) => row.question?.managed && row.question.turnId &&
              row.question.turnId === event.turnId && !row.questionAnswered
              ? settleManagedQuestion(current, row.question.id, 'interrupted', false, new Date().toISOString())
              : current, rows)
            return next === rows ? prev : {...prev, [threadKey]: next}
          })
          const finishedId = String(event.agentId || '').trim()
          if (finishedId) {
            setFanOutLegs((prev) =>
              prev.filter((leg) => {
                const openId = String(leg.openId || leg.id || '').trim()
                if (!openId) return true
                if (openId === finishedId || leg.id === finishedId) return false
                if (finishedId.includes('#') && openId === finishedId.split('#').pop()) return false
                if (openId.includes('#') && finishedId === openId.split('#').pop()) return false
                return true
              }),
            )
          }
        }
        // #1168: a server bookend proves the send arrived — disarm the
        // pending-send watchdog so healthy slow turns never get failed.
        options.disarmPendingSendWatchdog?.()
        return
      }
      if (event.kind === 'context_usage') {
        publishContextUsage(event.usage)
        setContextUsage(event.usage)
        return
      }
      if (event.kind === 'aux_started' || event.kind === 'aux_update') {
        // #818: background LLM work surfaces in the navbar indicator.
        setAuxTasks((prev) => {
          const next = applyAuxFrame(
            prev,
            event.kind === 'aux_started'
              ? { type: 'aux_task_started', ...event.task }
              : { type: 'aux_task_update', ...event.task },
          )
          announceAuxTasks(next)
          return next
        })
        return
      }
      if (event.kind === 'tool_status') {
        const inThisConversation = !event.conversationId ||
          event.conversationId === conversationIdRef?.current
        if (inThisConversation) attachToolToThread({
          id: event.id,
          name: event.name,
          status: event.status,
          agentId: event.agentId,
          needsApproval: false,
          ...(event.backgroundable !== undefined ? { backgroundable: event.backgroundable } : {}),
        })
        // #1684: …and fold the phase into the turn registry, which is what
        // the "Running" badge reads. The frame carries no `turn_id` (see
        // `lib/agentTurns.ToolPhaseFrame`), so the reducer resolves the turn
        // by `agentId`; demo replay sends the same turn-less shape.
        recordToolPhaseFrame(event)
        setAgentTurns((prev) => applyTurnFrame(prev, event))
        return
      }
      if (event.kind === 'handoff') {
        // Announced, because control moved — but as chrome, not as a speaker.
        // The row is `status` for two reasons. It keeps the notice out of the
        // assistant slot, so a handoff can never read as the subagent having
        // answered (the doctrine for `as_tool`, which shares this dispatcher).
        // And `role: 'status'` is what `transcript_roles.is_chrome_message`
        // accepts server-side, so the notice stays out of model context.
        //
        // Which agent the chat treats as *answering* is a separate question,
        // owned by the turn registry rather than by an announcement.
        setThreads((prev) => {
          const current = prev[threadKey] ?? []
          // The id is minted per handoff, so a redelivered frame (demo replay,
          // a reconnect mid-notice) updates the existing row instead of
          // stacking a second identical notice.
          if (current.some((m) => m.key === event.id)) return prev
          return {
            ...prev,
            [threadKey]: [
              ...current,
              {
                key: event.id,
                role: 'status',
                text: event.text,
                handoffTeamId: event.teamId,
                streaming: false,
                ts: new Date().toISOString(),
              },
            ],
          }
        })
        return
      }
      if (event.kind === 'user_question') {
        attachQuestionToThread(event.question, true)
        return
      }
      if (event.kind === 'question_settled') {
        setThreads((prev) => {
          const current = prev[threadKey] ?? []
          if (!current.some(row => row.question?.managed && row.question.id === event.id &&
              row.question.turnId === event.turnId)) return prev
          const next = settleManagedQuestion(current, event.id, event.state, event.resume, new Date().toISOString())
          return next === current ? prev : {...prev, [threadKey]: next}
        })
        return
      }
      if (event.kind === 'reaction_turn') {
        setThreads((prev) => {
          const current = prev[threadKey] ?? []
          const exists = current.some((row) => row.key === event.id)
          const nextRow = {
            text: '',
            streaming: false,
            reactionOnly: true,
            reactions: event.reactions,
          }
          const next = exists
            ? current.map((row) => (row.key === event.id ? { ...row, ...nextRow } : row))
            : [
                ...current,
                {
                  key: event.id,
                  role: 'assistant' as const,
                  ts: new Date().toISOString(),
                  ...nextRow,
                },
              ]
          return { ...prev, [threadKey]: next }
        })
        const { agentId, agentName } = notifyCtxRef.current
        if (agentId) {
          notifyGenerationComplete(agentId, { snippet: event.emoji, agentName })
        }
        return
      }
      if (event.kind === 'reaction') {
        setThreads((prev) => {
          const current = prev[threadKey] ?? []
          let seen = 0
          const next = current.map((row) => {
            if (row.role !== 'user' && row.role !== 'assistant') return row
            const turnIndex = seen
            seen += 1
            if (turnIndex === event.index) {
              return { ...row, reactions: event.reactions }
            }
            return row
          })
          return { ...prev, [threadKey]: next }
        })
        return
      }
      if (event.kind === 'suggestions') {
        if (event.replyId) {
          if (
            event.conversationId !== conversationIdRef?.current ||
            event.agentId !== (activeChatAgentId || selectedBlueprint)
          ) return
        } else if (!useSuggestions) {
          return
        }
        if (!event.suggestions.length && !event.decision) return
        if (!event.replyId && event.suggestions.length) setSuggestionChips(event.suggestions)
        // The final frame and suggestions may arrive in the same React batch.
        // Resolve against the thread update queue so they bind to the actual
        // final assistant slice and cannot overwrite a later turn.
        setThreads((prev) => {
          const current = prev[threadKey] ?? []
          const latest = latestConversationRowIndex(current)
          const reply = current[latest]
          if (!reply || reply.role !== 'assistant' || reply.streaming || !reply.text.trim()) return prev
          if (event.replyId && event.replyId !== (reply.containerId || reply.key)) return prev
          const next = current.slice()
          next[latest] = {
            ...reply,
            followupSuggestions: { suggestions: event.suggestions, ...(event.decision ? { decision: event.decision } : {}) },
          }
          return { ...prev, [threadKey]: next }
        })
        return
      }
      if (event.kind === 'pr_opened') {
        setThreads((prev) => {
          const current = prev[threadKey] ?? []
          return {
            ...prev,
            [threadKey]: [
              ...current,
              {
                key: `pr-opened-${current.length}-${Date.now()}`,
                role: 'status' as const,
                text: '',
                streaming: false,
                ts: new Date().toISOString(),
                prOpened: event.event,
              },
            ],
          }
        })
        return
      }
      if (event.kind === 'teammate_task' || event.kind === 'subagent_fan_out') {
        const payload = event.event as {
          subagents?: Array<Record<string, any>>
          communications?: unknown[]
          comms?: unknown[]
        }
        const children = payload.subagents ?? []
        for (const s of children) {
          if (!s?.id) continue
          const parentAgentId = String(
            s.parentAgentId || selectedBlueprint || activeChatAgentId || '',
          ).trim()
          registerDynamicSubagent({
            id: s.id,
            name: s.name,
            ...(parentAgentId ? { parentAgentId } : {}),
            role: s.role,
            status: s.status,
            summary: s.summary,
            task: s.task,
            prompt: s.prompt || s.task,
            result: s.result,
            events: s.events,
            startedAt: s.startedAt,
            finishedAt: s.finishedAt,
          })
        }
        const comms = payload.communications || payload.comms
        const hasComms = Array.isArray(comms) && comms.length > 0
        if (event.kind === 'subagent_fan_out' || (!hasComms && children.length > 0)) {
          return
        }
        setThreads((prev) => {
          const current = prev[threadKey] ?? []
          return {
            ...prev,
            [threadKey]: [
              ...current,
              {
                key: `teammate-task-${current.length}-${Date.now()}`,
                role: 'status' as const,
                text: '',
                streaming: false,
                ts: new Date().toISOString(),
                teammateTask: event.event,
              },
            ],
          }
        })
        return
      }
      if (event.kind === 'subagent_lifecycle') {
        setThreads((prev) => {
          const current = prev[threadKey] ?? []
          return {
            ...prev,
            [threadKey]: insertSubagentLifecycleRow(
              current,
              event.event,
              `subagent-lifecycle-${current.length}-${Date.now()}`,
            ),
          }
        })
        const fallbackParent = String(selectedBlueprint || activeChatAgentId || '').trim()
        for (const row of registrationsForLifecycle(event.event, Date.now(), fallbackParent)) {
          registerDynamicSubagent(row)
        }
        return
      }
      if (event.kind === 'tool_approval') {
        const agentId = event.agentId || selectedBlueprint || threadKey
        if (isToolAlwaysAllowed(agentId, event.name)) {
          sendToolDecision(event.id, 'always')
          attachToolToThread({
            id: event.id,
            name: event.name,
            status: 'allowed',
            agentId,
            needsApproval: false,
            concerned: true,
          })
          return
        }
        attachToolToThread({
          id: event.id,
          name: event.name,
          status: 'running',
          agentId,
          needsApproval: true,
          concerned: true,
        })
        return
      }
      if (event.kind === 'user_echo') {
        options.disarmPendingSendWatchdog?.()
      }
      setThreads((prev) => {
        const current = prev[threadKey] ?? []
        let next = current
        switch (event.kind) {
          case 'reply_refused': {
            next = current.filter(m => !event.submission ||
              (m.replySubmission !== event.submission && m.key !== event.submission))
            next = [...next, { role: 'status', key: 'reply-refused-' + Date.now(), streaming: false,
              text: 'The original message is unavailable. Your reply was not sent.' }]
            break
          }
          case 'user_echo': {
            // #1149: the row already exists optimistically (pending) —
            // upgrade the FIRST matching pending row instead of appending a
            // duplicate; only unmatched echoes append as before.
            // (Watchdog disarmed cleanly outside the updater below.)
            const pendingIdx = current.findIndex(
              (m) =>
                m.role === 'user' &&
                (m.pending || m.sendFailed) &&
                (event.submission ? m.key === event.submission : !m.pendingEnvelope && (m.text === event.text || !m.text)),
            )
            if (pendingIdx >= 0) {
              next = current.map((m, i) =>
                i === pendingIdx
                  ? { ...m, text: event.text || m.text, pending: false, sendFailed: false,
                      railReceivedAt: m.railReceivedAt ?? new Date().toISOString(),
                      ...(event.link ? { replyLink: event.link, pendingEnvelope: undefined } : {}) }
                  : m,
              )
            } else {
              userKeyCounterRef.current += 1
              next = [
                ...current,
                {
                  key: `user-${userKeyCounterRef.current}-${Date.now()}`,
                  role: 'user',
                  ...(event.link ? { replyLink: event.link } : {}),
                  text: event.text,
                  streaming: false,
                  ts: new Date().toISOString(),
                  railReceivedAt: new Date().toISOString(),
                },
              ]
            }
            break
          }
          case 'assistant_start':
            // One container can be more than one bubble. A slot opened at Send is
            // ADOPTED here rather than duplicated, and a container that is already
            // open (the replayed start of a turn whose slice is live) is a no-op —
            // both of which the one-container case reduced to this same check.
            // #774: stamp arrival time now — the row's clock must not wait for
            // final text, or the IRC gutter shows nothing for the turn.
            next = openContainerSlot(current, event.id, new Date().toISOString())
            if (event.link) next = next.map(row =>
              row.containerId === event.id ? { ...row, replyLink: event.link } : row)
            break
          case 'assistant_chunk':
            // Routed to the container's OPEN slice. After a question that is a
            // different bubble from the one the question interrupted, which is the
            // reported "the reply animates inside the question's own bubble".
            next = appendChunk(current, event.id, event.text, new Date().toISOString())
            break
          case 'assistant_final': {
            if (event.responseError) {
              next = finalizeTransportError(current, event.id, event.text, event.eventAt ?? new Date().toISOString(), event.link)
              break
            }
            const { question: fence, text } = presentDecisionQuestion(event.text)
            const rawResp =
              typeof (event as { raw_response?: string }).raw_response === 'string'
                ? (event as { raw_response?: string }).raw_response
                : undefined
            // What the turn wrote, and who the row speaks as. The final frame is
            // the only one that carries either — the start partial is rendered
            // before the answering seat is known — so this is where a live row
            // becomes attributable, and it has to be the same code path the
            // rehydrated row uses or the two would disagree after a reload.
            // `speakerAttributionKeys` omits a key the frame did not name, so a
            // frame with no producer produces a row with no producer rather
            // than one holding something to resolve.
            const speakerKeys = speakerAttributionKeys(event)
            // CUMULATIVE, and the container may be several bubbles by now, so the
            // final's share is projected onto the open slice rather than copied
            // over it — the text the earlier slices already show is its head.
            const receivedAt = new Date().toISOString()
            const priorReceipt = current.find(row =>
              (row.containerId === event.id || row.key === event.id) && row.railReceivedAt)?.railReceivedAt
            const priorEvent = current.find(row =>
              (row.containerId === event.id || row.key === event.id) && railEventTimeMs(row.railEventAt) !== null)?.railEventAt
            const authoritativeAt = priorEvent ?? (railEventTimeMs(event.eventAt) !== null ? event.eventAt : undefined)
            const replyLink = event.link ??
              current.find(row => row.containerId === event.id && row.replyLink)?.replyLink
            next = finalizeContainer(current, event.id, text, receivedAt, {
              // A replay of the same container does not acquire a newer receipt.
              railReceivedAt: priorReceipt ?? receivedAt,
              ...(authoritativeAt ? { railEventAt: authoritativeAt } : {}),
              ...(/^message-response-[0-9a-f]{32}$/.test(event.id)
                ? { replyLink: replyLink ?? { id: event.id.slice('message-response-'.length) } } : {}),
              rawResponse: rawResp,
              responseError: event.responseError,
              question: fence ?? undefined,
              questionBlocking: false,
              ...speakerKeys,
              ...(event.cliProvider ? { cliProvider: event.cliProvider } : {}),
            })
            break
          }
          case 'status':
            // #534: compression notices belong to API seats only. Remote/CLI
            // seats manage their own context — never show the notice.
            if (
              isCompressionNoticeText(event.text) &&
              !isSwarmOwnedAgent(notifyCtxRef.current.blueprintId, notifyCtxRef.current.agentKind)
            ) {
              break
            }
            if (
              event.text === CLI_TERMINATED_STATUS &&
              current.some((row) => row.role === 'status' && row.text === CLI_TERMINATED_STATUS)
            ) {
              next = current.map((row) => (row.streaming ? { ...row, streaming: false } : row))
              break
            }
            next = insertCliSessionNotice(current, {
              key: `status-${current.length}-${Date.now()}`,
              role: 'status',
              text: event.text,
              streaming: false,
              ts: new Date().toISOString(),
              rateLimit: event.rateLimit,
            })
            break
        }
        return { ...prev, [threadKey]: next }
      })
      if (event.kind === 'assistant_final' && !event.responseError) {
        const { agentId, agentName } = notifyCtxRef.current
        if (agentId) {
          notifyGenerationComplete(agentId, {
            snippet: event.text,
            agentName,
          })
          maybeNotifyAgentTurn({
            agentId,
            agentName,
            snippet: event.text,
            selectedAgentId: agentId,
          })
        }
        // #96: a turn finishing on the open-but-scrolled-up seat was never
        // seen — mark it unread (the rail only dots unselected seats today).
        if (
          agentId &&
          !seatUnread &&
          !pinnedToBottomRef.current &&
          !(typeof document !== 'undefined' && document.visibilityState === 'hidden')
        ) {
          setUnreadIds(markAgentUnread(agentId))
        }
      }
    },
    [
      activeChatAgentId,
      attachQuestionToThread,
      attachToolToThread,
      sendToolDecision,
      threadKey,
      selectedBlueprint,
      useSuggestions,
      seatUnread,
      options.disarmPendingSendWatchdog,
    ],
  )
  return handleWsEvent
}
