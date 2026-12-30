/**
 * #856 slice 16 — CLI session ops, turn interrupt, suggestion chips and
 * message-edit save, verbatim from ChatPage.
 *
 * startFreshCliSession / retryCliSession / clearCliSessionHistory (#499
 * recovery surface), interruptRunningTurn (#198 enter-to-interrupt), the
 * SUGGESTION_CHIP_EVENT listener, and the save-only edit path. Threads,
 * ws and refs stay page-owned.
 *
 * There is no reaction writer here. Reactions are agent-to-operator
 * acknowledgements, so the operator has no frame to send and no optimistic
 * toggle to roll back.
 */
import { useCallback, useEffect, useRef } from 'react'
import { agentIdFromBlueprint, clearAgentThread, patchAgentMessage, setConversationIdForAgent, DEFAULT_AGENT_ID } from '../../lib/agentChat'
import {
  buildCancelTurnFrame,
  buildChatWsReactionFrame,
  canPersistReactionFrame,
  newConversationId,
} from '../../lib/chatWs'
import { toggleUserReaction } from '../../lib/messageReactions'
import { turnIndexFromDisplay } from '../../lib/transcriptReconstruct'
import { parseReplyLink } from '../../lib/replyLinks'
import { SUGGESTION_CHIP_EVENT, suggestionChipText } from '../../lib/chatQueue'

import type { ChatMessage } from './chatMessages'

export interface UseChatTurnOpsOptions {
  selectedBlueprint: string | null
  setSearchParams: (updater: (prev: URLSearchParams) => URLSearchParams) => void
  messages: ChatMessage[]
  submitUserText: (text: string, resendKey?: string, retry?: ChatMessage | null) => void
  conversationId: string
  threadKey: string
  threads: Record<string, ChatMessage[]>
  setThreads: (updater: (prev: Record<string, ChatMessage[]>) => Record<string, ChatMessage[]>) => void
  wsRef: { current: WebSocket | null }
  lastUserTextRef: { current: string }
  conversationIdRef: { current: string }
  messagesEditable: boolean
  setAwaitingAssistant: (value: boolean) => void
  setEditingKey: (key: string | null) => void
  addToast: (toast: { type: 'info' | 'error' | 'success'; title: string; message: string }) => void
}

export function useChatTurnOps(opts: UseChatTurnOpsOptions) {
  const {
    selectedBlueprint,
    setSearchParams,
    messages,
    submitUserText,
    conversationId,
    threadKey,
    threads,
    setThreads,
    wsRef,
    lastUserTextRef,
    conversationIdRef,
    messagesEditable,
    setAwaitingAssistant,
    setEditingKey,
    addToast,
  } = opts

  // The #499 recovery wipe is fired and forgotten: it clears the pane locally
  // and persists `clear` without waiting. That write has no reader left once
  // the pane unmounts, so the pane's lifetime is its signal — aborted on cleanup,
  // and never aborted while the pane is alive, because the operator asked for it.
  const wipeRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    wipeRef.current = controller
    return () => {
      wipeRef.current = null
      controller.abort()
    }
  }, [])

  const startFreshCliSession = useCallback(() => {
    const agent = agentIdFromBlueprint(selectedBlueprint)
    const minted = newConversationId()
    setConversationIdForAgent(agent, minted)
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (agent && agent !== DEFAULT_AGENT_ID) next.set('blueprint', agent)
      next.set('session', minted)
      return next
    })
  }, [selectedBlueprint, setSearchParams])

  const retryCliSession = useCallback(() => {
    const lastUser = [...messages].reverse().find((row) => row.role === 'user')
    const text = (lastUserTextRef.current || lastUser?.text || '').trim()
    if (text) submitUserText(lastUser?.text || text, undefined, lastUser || null)
  }, [lastUserTextRef, messages, submitUserText])

  const clearCliSessionHistory = useCallback(() => {
    const agent = agentIdFromBlueprint(selectedBlueprint)
    const previousId = conversationId
    setThreads((prev) => ({ ...prev, [threadKey]: [] }))
    void clearAgentThread(agent, previousId, { signal: wipeRef.current?.signal }).catch(() => undefined)
    startFreshCliSession()
  }, [conversationId, selectedBlueprint, startFreshCliSession, threadKey])

  /**
   * #198: interrupt the turn in flight (enter-to-interrupt on a queued send).
   * The drain effect promotes the top queued row automatically once the
   * cancelled turn closes, so this only needs to request the cancel.
   *
   * #1096: an optional `agent` scopes the cancel — the stop button on the
   * generating agent's transcript row interrupts THAT agent's turn only;
   * other concurrent turns keep streaming (#1097 seam). Bare calls keep the
   * legacy behavior (cancel the active turn).
   *
   * ADR-017 PR-2: an optional `turnId` (from the server's `turn_started`
   * bookend, tracked in the SPA turn registry) names the exact turn, so a
   * stop cannot misfire onto a newer turn of the same agent that began
   * after the button rendered.
   */
  const interruptRunningTurn = useCallback(
    (agent?: string, turnId?: string, options?: { preserveAwaiting?: boolean }) => {
      const ws = wsRef.current
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(buildCancelTurnFrame(agent, turnId))
      }
      // #1226: acknowledge the interrupt locally instead of waiting for the
      // server's turn_finished. The queued-drain effect and submitUserText's
      // in-flight guard both read this state; leaving a streaming row behind
      // after cancel made enter-to-interrupt bounce the promoted queued row
      // (removed from the pane → re-enqueued → removed again) and left the
      // user unsure the interrupt executed. Bare calls cancel THE active
      // turn, so every streaming row of this thread ends; agent-scoped calls
      // (#1096) keep the server-driven path — rows carry no agent marker, so
      // a local clear could not respect the other-members-keep-streaming
      // contract.
      if (!agent) {
        setThreads((prev) => {
          const list = prev[threadKey] ?? []
          if (!list.some((row) => row.streaming)) return prev
          return {
            ...prev,
            [threadKey]: list.map((row) =>
              row.streaming ? { ...row, streaming: false } : row,
            ),
          }
        })
      }
      // #1374: a Running card can stop a sibling that is not this thread.
      // Clearing awaiting here dropped the seat on screen's own indicator.
      if (!options?.preserveAwaiting) {
        setAwaitingAssistant(false)
      }
    },
    [setAwaitingAssistant, setThreads, threadKey],
  )

  useEffect(() => {
    const onChip = (event: Event) => {
      const text = suggestionChipText(event)
      if (text.trim()) submitUserText(text)
    }
    window.addEventListener(SUGGESTION_CHIP_EVENT, onChip)
    return () => {
      window.removeEventListener(SUGGESTION_CHIP_EVENT, onChip)
    }
  }, [submitUserText])

  const savingEdits = useRef(new Set<string>())
  const saveEditedMessage = useCallback(
    async (index: number, nextText: string) => {
      if (!messagesEditable || savingEdits.current.has(threadKey)) return
      const current = threads[threadKey] ?? []
      const target = current[index]
      const cid = conversationIdRef.current
      if (!target || target.streaming || current.some(row => row.streaming) || !cid) return
      const turnIndex = turnIndexFromDisplay(current, index)
      savingEdits.current.add(threadKey)
      try {
        const patched = await patchAgentMessage(agentIdFromBlueprint(selectedBlueprint), {
          index: turnIndex, message_id: target.replyLink?.id,
          expected_content: target.text, content: nextText, conversation_id: cid,
        })
        if (patched.conversation_id !== cid || conversationIdRef.current !== cid) return
        const byId = new Map(patched.messages.map(row => [parseReplyLink(row.reply_link)?.id, row]))
        setThreads(prev => ({
          ...prev,
          [threadKey]: (prev[threadKey] ?? []).map(row => {
            const saved = row.replyLink?.id ? byId.get(row.replyLink.id) : undefined
            if (row.key === target.key) return { ...row, text: saved?.content ?? nextText, edited: saved?.edited ?? true }
            return saved?.stale_after_edit ? { ...row, staleAfterEdit: true } : row
          }),
        }))
        setEditingKey(null)
        if (patched.kind === 'cli' && patched.cli_session_reset) {
          addToast({
            type: 'info',
            title: 'CLI session cleared',
            message: 'The next message will start a fresh CLI session.',
          })
        }
      } catch {
        if (conversationIdRef.current === cid) addToast({
          type: 'error',
          title: 'Could not save edit',
          message: 'Reload the conversation to check the saved message before retrying.',
        })
      } finally {
        savingEdits.current.delete(threadKey)
      }
    },
    [addToast, conversationIdRef, messagesEditable, selectedBlueprint, setEditingKey, setThreads, threadKey, threads],
  )

  const toggleMessageReaction = useCallback(
    (displayIndex: number, emoji: string) => {
      const current = threads[threadKey] ?? []
      const target = current[displayIndex]
      if (!target || target.streaming) return
      const ws = wsRef.current
      if (!ws || !canPersistReactionFrame(ws.readyState)) {
        addToast({
          type: 'error',
          title: 'Could not save reaction',
          message: 'The chat connection is down. Try again once it reconnects.',
        })
        return
      }
      setThreads((prev) => {
        const list = prev[threadKey] ?? []
        if (!list[displayIndex]) return prev
        const next = list.slice()
        next[displayIndex] = {
          ...next[displayIndex],
          reactions: toggleUserReaction(next[displayIndex].reactions, emoji),
        }
        return { ...prev, [threadKey]: next }
      })
      const turnIndex = turnIndexFromDisplay(current, displayIndex)
      ws.send(buildChatWsReactionFrame(turnIndex, emoji))
    },
    [addToast, threadKey, threads, wsRef],
  )

  return {
    startFreshCliSession,
    retryCliSession,
    clearCliSessionHistory,
    interruptRunningTurn,
    saveEditedMessage,
    toggleMessageReaction,
  }
}

