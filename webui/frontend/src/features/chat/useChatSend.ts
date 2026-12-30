/**
 * #856 — the chat send path (``sendText``) as its own hook.
 *
 * Builds the WS frame for a user turn across every seat kind — team compose,
 * remote harnesses (incl. the OpenMousBot target contract), and the API/CLI
 * blueprint path with inference-list scale-out, plugin/skill/folder params,
 * and the #566 backend audit written from the frame's own values. The body is
 * moved verbatim from ChatPage; ``wsRef`` and ``lastUserTextRef`` stay owned
 * by the page and are passed in.
 */
import { buildIdentityBlocksDispatch, buildIdentityRemediation } from '../../lib/buildIdentityGate'
import { useCallback, useRef, type MutableRefObject } from 'react'
import {
  buildChatWsFrame,
  cliAgentChatParams,
  mergeChatSendParams,
} from '../../lib/chatWs'
import { browserComputerTurnLease } from '../computer/browserComputer'
import { DEFAULT_BUBBLE_THEME } from '../../lib/bubbleTheme'
import { readyAttachmentIds } from '../../lib/chatAttachments'
import { composeOutboundDisplayText, trimOutboundChatText } from '../../lib/voiceNotes'
import type { PendingAttachment } from '../../lib/chatAttachments'
import type { QueuedSendAttachment, QueuedSendRow } from '../../lib/chatQueue'
import { chatTurnToolParams } from '../../lib/mcpTurnParams'
import { railSectionsParam } from '../../lib/railSections'
import { isOpenMousBotKind } from '../../lib/remoteKinds'
import {
  OMB_BOT_REQUIRED_GAP,
  OMB_SELECT_AGENT_WARNING,
  ombSendTarget,
} from '../../lib/ombBots'
import type { OmbBotOption } from '../../lib/ombBots'
import { remoteChatTurnParams, remoteListsSessions } from '../../lib/remoteSessions'
import { remoteEndpointLabel } from '../../lib/cliRemote'
import { SUPPORT_AGENT_ID, isSupportAgent, supportTurnExtras } from '../../lib/supportAgent'
import { loadAgentEdit, loadInferenceList } from '../../lib/agentEdits'
import { nextInferenceIndex, serializeInferenceList } from '../../lib/inferenceList'
import { chatFolderParams } from '../../lib/agentFolder'
import { buildSkillParams, parseComposerSkillNames } from '../../lib/skills'
import { loadElicitQuestions } from '../../lib/elicitQuestions'
import { modelForCompanyRoute } from '../../lib/companyRoute'

import type { ReplyRequest } from '../../lib/replyLinks'

export interface UseChatSendOptions {
  wsRef: MutableRefObject<WebSocket | null>
  lastUserTextRef: MutableRefObject<string>
  pendingAttachments: PendingAttachment[]
  clearPendingAttachments: () => void
  runtimeBlueprint: string | null
  selectedBlueprint: string | null
  selectedCli: { cli: string } | null | undefined
  isCliAgent: boolean
  unavailableApiChoice?: boolean
  isApiAgent: boolean
  currentCli: string
  currentCliModel: string
  verifiedCliSwitchId?: string
  persistedDropdown: Partial<Record<string, string>>
  /** #1317: Company route used only when this API seat has no explicit model. */
  companyRoute?: { applied?: boolean; model?: string } | null
  searchParams: URLSearchParams
  teamFromUrl: string
  memberTarget: string | null
  teamTargetReady?: boolean
  newChatPerTask: boolean
  messages: unknown[]
  remoteFromUrl: string
  remoteKind: string
  remoteModel?: string | null
  sessionFromUrl: string
  ombBots: readonly OmbBotOption[]
  addToast: (toast: { type: 'warning'; title: string; message: string }) => void
  activeChatAgentId: string | null
  isRoutingPending?: () => boolean
  /** #1411: active bubble theme, so the agent tool schema matches the picker. */
  bubbleTheme?: string
}

import { apiManualChoice } from '../../lib/chatModelChoices'

export function useChatSend({
  wsRef,
  lastUserTextRef,
  pendingAttachments,
  clearPendingAttachments,
  runtimeBlueprint,
  selectedBlueprint,
  selectedCli,
  isCliAgent,
  unavailableApiChoice,
  isApiAgent,
  currentCli,
  currentCliModel,
  verifiedCliSwitchId,
  persistedDropdown,
  companyRoute,
  searchParams,
  teamFromUrl,
  memberTarget,
  teamTargetReady,
  newChatPerTask,
  messages,
  remoteFromUrl,
  remoteKind,
  remoteModel,
  sessionFromUrl,
  ombBots,
  addToast,
  activeChatAgentId,
  bubbleTheme,
  isRoutingPending,
}: UseChatSendOptions) {
  // A refused send (routing, session, or recipient) is not a dropped socket.
  // The page reads this after a false return and keeps the drop sentence for
  // a socket that was not open.
  const sendRefusalRef = useRef(false)
  const sendText = useCallback(
    (
      text: string,
      capture?: (frame: string) => void,
      queuedAttachments?: QueuedSendAttachment[],
      modelChoice = remoteModel,
      submission?: string,
      replyTo?: ReplyRequest,
      draft?: { owner?: string; conversation: string; authored?: boolean; onWire?: () => void; decision?: { message: string; version: string } },
    ): boolean => {
      sendRefusalRef.current = false
      // Question cards and replay can enter here without the composer.
      if (buildIdentityBlocksDispatch()) {
        sendRefusalRef.current = true
        addToast({ type: 'warning', title: 'Draft kept', message: buildIdentityRemediation() })
        return false
      }
      if (isRoutingPending?.()) {
        sendRefusalRef.current = true
        return false
      }
      // Preparing an HTTP job reuses the socket's exact routing contract without
      // sending a frame, acknowledging attachments, or recording a socket turn.
      const socket = capture ? { readyState: WebSocket.OPEN, send: capture } : wsRef.current
      // All routes share the same acknowledgement listener, including team
      // sends and queued replies. Keep the application submission ID on top.
      const ws = socket && submission && (replyTo || draft) ? {
        readyState: socket.readyState,
        send: (frame: string) => {
          const payload = JSON.stringify({ ...JSON.parse(frame), client_send_id: submission,
            ...(draft?.owner ? { draft_owner: draft.owner, draft_conversation: draft.conversation, ...(draft.authored ? { draft_source: "authored" } : {}) } : {}),
          })
          draft?.onWire?.()
          socket.send(payload)
        },
      } : socket
      // The queue owns its accepted text and uploads independently of the
      // next draft that may now be in the composer.
      const attachIds = queuedAttachments?.map(({ id }) => id) ?? readyAttachmentIds(pendingAttachments)
      const trimmed = queuedAttachments ? trimOutboundChatText(text) : composeOutboundDisplayText(text, pendingAttachments)
      if (!trimmed || !ws || ws.readyState !== WebSocket.OPEN) return false
      if (isApiAgent && unavailableApiChoice) {
        sendRefusalRef.current = true
        addToast({type:'warning', title:'Draft kept', message:'Selected API model is unavailable. Review agent settings.'})
        return false
      }
      if (teamFromUrl && (teamTargetReady === false || !memberTarget)) {
        sendRefusalRef.current = true
        addToast({ type: 'warning', title: 'Draft kept', message: 'Select a current team recipient before sending.' })
        return false
      }
      if (!capture) lastUserTextRef.current = trimmed
      // Team compose adds params { team, target: "all" | memberId }.
      // #516: the allowlist is the **agent's**, keyed by the same seat id the
      // toggles and the badge read — never the conversation id.
      // #1313: a saved mcp_tools map omits enabled_tools so the turn uses the grant.
      const toolParams = chatTurnToolParams(activeChatAgentId || '')
      const pluginParams = {
        ...toolParams,
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(draft?.decision ? { decision_answer: draft.decision } : {}),
      }
      const sectionParams = railSectionsParam()
      const attachArg = attachIds.length > 0 ? attachIds : undefined
      if (teamFromUrl) {
        ws.send(
          buildChatWsFrame(trimmed, undefined, {
            team: teamFromUrl,
            target: memberTarget,
            ...pluginParams,
            ...sectionParams,
          }, attachArg),
        )
        if (!capture && !queuedAttachments && !draft) clearPendingAttachments()
        return true
      }
      if (remoteFromUrl) {
        if (modelChoice === null || (modelChoice && !sessionFromUrl)) {
          addToast({ type: 'warning', title: 'Draft kept', message: 'Select a session and an available model.' })
          sendRefusalRef.current = true
          return false
        }
        if (isOpenMousBotKind(remoteKind)) {
          const target = ombSendTarget(sessionFromUrl, remoteFromUrl, ombBots)
          if (!target) {
            addToast({
              type: 'warning',
              title: 'Select an OpenMousBot agent',
              message: `${OMB_SELECT_AGENT_WARNING} gap=${OMB_BOT_REQUIRED_GAP}`,
            })
            sendRefusalRef.current = true
            return false
          }
          ws.send(
            buildChatWsFrame(trimmed, 'remote_harness', {
              remote: remoteFromUrl,
              name: remoteFromUrl,
              remoteKind,
              op: 'send',
              target,
              ...pluginParams,
              ...sectionParams,
            }, attachArg),
          )
          if (!capture && !queuedAttachments && !draft) clearPendingAttachments()
          return true
        }
        if (remoteListsSessions({ id: remoteFromUrl, kind: remoteKind || remoteFromUrl }) && !sessionFromUrl) {
          // #852: a session-capable remote with no chosen session sends
          // fresh instead of blocking the turn behind a picker toast. Users
          // resume explicitly from the navbar session button.
          ws.send(
            buildChatWsFrame(trimmed, 'remote_harness', {
              ...remoteChatTurnParams(remoteFromUrl, sessionFromUrl),
              remoteKind,
              ...pluginParams,
              ...sectionParams,
            }, attachArg),
          )
          if (!capture && !queuedAttachments && !draft) clearPendingAttachments()
          return true
        }
        ws.send(
          buildChatWsFrame(trimmed, 'remote_harness', {
            ...remoteChatTurnParams(remoteFromUrl, sessionFromUrl),
            ...(modelChoice ? { remote_model: modelChoice } : {}),
            ...pluginParams,
            ...sectionParams,
          }, attachArg, undefined, submission),
        )
        if (!capture && !queuedAttachments && !draft) clearPendingAttachments()
        return true
      }
      const supportParams = isSupportAgent({
        id: runtimeBlueprint || selectedBlueprint || SUPPORT_AGENT_ID,
      })
        ? supportTurnExtras()
        : undefined
      const namedAgy = isCliAgent && (selectedBlueprint === 'agy_agent' || selectedBlueprint === 'agy')
      const persistedModel = (persistedDropdown.model || persistedDropdown.api || '').trim()
      const explicitModelParam = isApiAgent ? apiManualChoice(searchParams, persistedDropdown.api) : (
        namedAgy ? currentCliModel : (searchParams.get('model') ?? '').trim() ||
        (isCliAgent ? currentCliModel : persistedModel)
      ).trim()
      // #1317: API turns with no manual model pick send the Company route.
      // CLI/remote/team frames keep their own model namespace.
      const selectedModelParam = isApiAgent
        ? modelForCompanyRoute(explicitModelParam, companyRoute)
        : explicitModelParam
      const customModel = searchParams.get('custom_model')
      if (customModel && (!isApiAgent || isCliAgent || teamFromUrl || remoteFromUrl ||
          !selectedModelParam || selectedModelParam === 'default' || searchParams.get('model') !== selectedModelParam)) {
        sendRefusalRef.current = true
        addToast({ type: 'warning', title: 'Draft kept', message: 'Select an exact API connection before sending this custom model.' })
        return false
      }
      const agentIdForInference =
        runtimeBlueprint || selectedBlueprint || SUPPORT_AGENT_ID
      const inferenceSeats = loadInferenceList(agentIdForInference).filter(seat => (!replyTo && !draft?.decision) || seat.kind === 'llm')
      const inferenceKeys = serializeInferenceList(inferenceSeats)
      let inferenceIndex: number | undefined
      let scaleSeat = inferenceSeats[0]
      if (!replyTo && !draft?.decision && newChatPerTask && inferenceSeats.length > 0) {
        inferenceIndex = nextInferenceIndex(agentIdForInference, inferenceSeats.length, !capture)
        scaleSeat = inferenceSeats[inferenceIndex]
      }
      const folderParams = chatFolderParams(agentIdForInference)
      const persistedSkills = loadAgentEdit(agentIdForInference).skills ?? []
      const skillParams = buildSkillParams([
        ...persistedSkills,
        ...parseComposerSkillNames(trimmed),
      ])
      const seatRemote = loadAgentEdit(agentIdForInference).remote
      const sessionRemote =
        (searchParams.get('cli_remote') ?? '').trim() ||
        (seatRemote?.box || remoteEndpointLabel(seatRemote) || '')
      const elicitParams =
        isApiAgent && loadElicitQuestions(agentIdForInference)
          ? { elicit_questions: true }
          : undefined
      const switchId = namedAgy ? verifiedCliSwitchId : searchParams.get('cli_switch')
      const cliParams = isCliAgent && currentCli
        ? {
            ...cliAgentChatParams(currentCli, selectedModelParam),
            ...(switchId ? { cli_switch: switchId } : {}),
            ...(sessionRemote ? { cli_remote: sessionRemote } : {}),
          }
        : isApiAgent && selectedModelParam && selectedModelParam !== 'default'
          ? { model: selectedModelParam, ...(customModel ? { custom_model_id: customModel } : {}) }
          : selectedCli
            ? { cli: selectedCli.cli, failover: false }
            : newChatPerTask && !replyTo && !draft?.decision
              ? { new_session: messages.length === 0 }
              : undefined
      // #849: an explicit dropdown pick (persisted cli/model or ?cli=/?model=)
      // is the operator's latest word — do not let the REQ-69 seat list rotate
      // them back onto a CLI they did not choose. Seats only drive turns the
      // user left open.
      const explicitCliPick = Boolean(
        (searchParams.get('cli') ?? '').trim() || (persistedDropdown.cli || '').trim(),
      )
      const explicitModelPick = isApiAgent ? Boolean(explicitModelParam) : Boolean(
        (searchParams.get('model') ?? '').trim() || (persistedDropdown.model || persistedDropdown.api || '').trim(),
      )
      const seatsDeferred = explicitCliPick || explicitModelPick
      const inferenceParams =
        !seatsDeferred && inferenceKeys.length > 0
          ? {
              inference_list: inferenceKeys,
              ...(inferenceIndex !== undefined ? { inference_index: inferenceIndex, scale_out: true } : {}),
              ...(scaleSeat?.kind === 'llm' ? { llm_profile: scaleSeat.id, model: scaleSeat.id } : {}),
              ...(scaleSeat?.kind === 'cli' ? { cli: scaleSeat.id } : {}),
              ...(scaleSeat?.kind === 'remote' ? { remote_id: scaleSeat.id } : {}),
            }
          : undefined
      ws.send(
        buildChatWsFrame(
          trimmed,
          runtimeBlueprint || selectedBlueprint || undefined,
          mergeChatSendParams(
            inferenceParams,
            supportParams,
            pluginParams,
            folderParams,
            skillParams,
            sectionParams,
            elicitParams,
            cliParams,
            // REQ-49: only send an explicit bubble_theme when the user has
            // actually chosen a non-default theme; the server already
            // defaults to 'speech' (REQ-844) and test payloads assert the
            // minimal shape.
            bubbleTheme && bubbleTheme !== DEFAULT_BUBBLE_THEME
              ? { bubble_theme: bubbleTheme }
              : undefined,
          ),
          attachArg,
          !capture && !replyTo && isApiAgent ? browserComputerTurnLease(selectedBlueprint, runtimeBlueprint) : undefined,
        ),
      )
      if (!capture && !queuedAttachments && !draft) clearPendingAttachments()
      return true
    },
    [
      runtimeBlueprint,
      selectedBlueprint,
      selectedCli,
      isCliAgent,
      currentCli,
      currentCliModel,
      verifiedCliSwitchId,
      persistedDropdown.model,
      persistedDropdown.cli,
      persistedDropdown.api,
      companyRoute,
      isApiAgent,
      unavailableApiChoice,
      isRoutingPending,
      searchParams,
      teamFromUrl,
      memberTarget,
      teamTargetReady,
      newChatPerTask,
      messages.length,
      remoteFromUrl,
      remoteKind,
      remoteModel,
      sessionFromUrl,
      ombBots,
      addToast,
      pendingAttachments,
      clearPendingAttachments,
      activeChatAgentId,
      bubbleTheme,
    ],
  )
  const sendQueued = useCallback(
    (row: QueuedSendRow, submission?: string) => sendText(row.text, undefined, row.attachments ?? [], row.remoteModel?.id ?? '', submission,
      row.replyTo ? { ...row.replyTo, submission: 'user-pending-drain-' + row.id } : undefined),
    [sendText],
  )
  function takeSendRefusal(): boolean {
    const refused = sendRefusalRef.current
    sendRefusalRef.current = false
    return refused
  }
  return Object.assign(sendText, {
    sendQueued,
    takeSendRefusal,
    prepare(text: string, replyTo?: ReplyRequest): { message: string; blueprint?: string; params?: Record<string, unknown> } | null {
      let frame: string | null = null
      sendText(text, (value) => { frame = value }, undefined, undefined, undefined, replyTo)
      return frame ? JSON.parse(frame) : null
    },
    acknowledgePrepared() {
      const agent = runtimeBlueprint || selectedBlueprint || SUPPORT_AGENT_ID
      const seats = loadInferenceList(agent)
      if (newChatPerTask && seats.length) nextInferenceIndex(agent, seats.length)
    },
  })
}
