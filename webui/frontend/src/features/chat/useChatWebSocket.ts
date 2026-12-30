/**
 * #856 slice 4 — ChatPage's chat-WebSocket lifecycle, moved verbatim.
 *
 * ADR-017 PR-4 / #1131 — the transport is now the whole-SPA multiplex
 * socket (``lib/spaSocket.ts``) instead of a per-conversation WebSocket.
 * Sticky server-side sessions mean an in-flight turn keeps streaming (and
 * the #1113 turn bookends keep flowing to ``agentTurnStore``) after this
 * chat unmounts — that is the root fix for #1118.
 *
 * What this hook still owns: per-chat status, auth-rejection detection,
 * streaming-interrupt-on-close, and reconnect/backoff semantics — mapped
 * onto the mux's socket lifecycle (one socket, many conversations; a close
 * of THE socket is a status change for every mounted chat).
 *
 * All state stays owned by ChatPage and is passed in; ``wsRef`` now holds a
 * mux-backed send adapter with the WebSocket-shaped surface the send paths
 * were written against (``readyState`` + ``send``), so
 * ``useChatSend``/``useChatTurnOps``/tool-decision frames route through the
 * mux without touching their code.
 */
import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import { WS_AUTH_REQUIRED_CODE } from '../../lib/chatReconnect'
import type { ChatWsEvent } from '../../lib/chatWs'
import type { ChatConnectionStatus } from '../../lib/chatConnection'
import {
  onSpaConversationError,
  onSpaStatus,
  reconnectSpaSocket,
  sendSpaChat,
  spaLastCloseCode,
  spaStatus,
  subscribeSpa,
  type SpaStatus,
  type SpaSubscription,
} from '../../lib/spaSocket'
import { notifyGenerationComplete } from '../../lib/railOrder'
import { maybeNotifyAgentTurn } from '../../lib/agentNotifications'
import { failStalePendingSends } from '../../lib/pendingSends'
import { isUnboundSlot } from './responseSlots'
import { replayManagedQuestions } from '../../lib/managedQuestions'
import type { ChatMessage } from './chatMessages'

interface NotifyCtx {
  agentId: string | null
  agentName: string
}

interface UseChatWebSocketOptions {
  enabled?: boolean
  connectAttempt: number
  conversationId: string
  runtimeBlueprint: string
  teamFromUrl: string
  remoteFromUrl: string
  threadKey: string
  wsRef: MutableRefObject<WebSocket | null>
  handleWsEventRef: RefObject<(event: ChatWsEvent) => void>
  notifyCtxRef: MutableRefObject<NotifyCtx>
  setStatus: Dispatch<SetStateAction<ChatConnectionStatus>>
  setAuthRejected: Dispatch<SetStateAction<boolean>>
  setAwaitingAssistant: Dispatch<SetStateAction<boolean>>
  setThreads: Dispatch<SetStateAction<Record<string, ChatMessage[]>>>
  setConnectAttempt: Dispatch<SetStateAction<number>>
  /** #1168: cancels the pending-send grace timer held by the page. */
  disarmPendingSendWatchdogRef?: MutableRefObject<(() => void) | null>
}

export function useChatWebSocket({
  enabled = true,
  connectAttempt,
  conversationId,
  runtimeBlueprint,
  teamFromUrl,
  remoteFromUrl,
  threadKey,
  wsRef,
  handleWsEventRef,
  notifyCtxRef,
  setStatus,
  setAuthRejected,
  setAwaitingAssistant,
  setThreads,
  setConnectAttempt,
  disarmPendingSendWatchdogRef,
}: UseChatWebSocketOptions): { reconnect: () => void } {
  const backoffAttemptRef = useRef(0)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const intentionalCloseRef = useRef(false)

  // One owner for the pending-reconnect timer. Assigning a fresh handle without
  // clearing the previous one leaves the earlier timer unreachable, so it fires
  // after unmount and after the next teardown. Every 'closed' delivery schedules
  // one, and a drop is not guaranteed to be delivered exactly once (the status
  // fan-out replays on each transition, and setup re-reads the current status
  // synchronously), so this has to be a single chokepoint rather than a
  // clear-at-the-three-call-sites discipline.
  const clearPendingReconnect = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
  }, [])

  // `threadKey` is a client-side map key (`seatThreadKey` in ChatPage), not a
  // socket address, and it moves without any dependency of the setup effect
  // moving: with `?session=` two rail seats on one blueprint share a
  // conversation, and `newChatPerTask` can flip from a settings fetch or the
  // editor's window event while `conversationId` stays pinned. The status
  // listener is driven asynchronously by the mux, so it has to read the key at
  // fire time.
  //
  // It is deliberately NOT another dependency. The socket is the shared sticky
  // mux (ADR-017 PR-4) subscribed by `conversationId`, which is already a
  // dependency, so a key change cannot change what the socket is subscribed to;
  // re-running the effect would release and rebuild the subscription and reset
  // status and backoff for nothing. `remoteFromUrl` is the opposite case and is
  // read synchronously to pick the subscription blueprint, so it must stay a
  // dependency.
  const threadKeyRef = useRef(threadKey)
  useEffect(() => {
    threadKeyRef.current = threadKey
  })

  const reconnect = useCallback(() => {
    if (!enabled) return
    backoffAttemptRef.current = 0
    clearPendingReconnect()
    reconnectSpaSocket()
    setConnectAttempt((n) => n + 1)
  }, [clearPendingReconnect, setConnectAttempt, enabled])

  useEffect(() => {
    if (!enabled) return
    intentionalCloseRef.current = false
    setStatus('connecting')
    setAuthRejected(false)

    clearPendingReconnect()

    // Read SYNCHRONOUSLY at setup, so this is exactly the dependency a ref
    // cannot serve: there is no deferred callback here to read one in. #1731
    // made the dependency load-bearing — `remoteFromUrl` alone can change while
    // `conversationId` / `runtimeBlueprint` / `teamFromUrl` hold still, and
    // without it the effect does not re-run, so `subscribeSpa` is never called
    // for the new seat and the mux keeps the OLD blueprint in
    // `registry.blueprints` — replayed on every reconnect. A `?remote=` URL
    // string, so depending on it causes none of the churn the `threadKey` ref
    // above exists to avoid.
    const blueprint = teamFromUrl
      ? undefined
      : remoteFromUrl
        ? 'remote_harness'
        : runtimeBlueprint || undefined

    // Mux-backed send adapter: legacy send sites check `readyState` and call
    // `send(frame)`; the frame is wrapped as chat.send for this conversation.
    const sendAdapter = {
      readyState: WebSocket.CLOSED as number,
      send: (frame: string) => sendSpaChat(conversationId, frame),
    }
    wsRef.current = sendAdapter as unknown as WebSocket

    let released = false

    // One mux-status listener drives both this chat's status surface and the
    // adapter's readyState; a socket close runs the interrupt semantics that
    // the per-socket era put in ws.onclose.
    const handleMuxStatus = (muxStatus: SpaStatus) => {
      if (released) return
      sendAdapter.readyState =
        muxStatus === 'open'
          ? WebSocket.OPEN
          : muxStatus === 'connecting'
            ? WebSocket.CONNECTING
            : WebSocket.CLOSED
      setStatus(muxStatus as ChatConnectionStatus)
      if (muxStatus === 'open') {
        clearPendingReconnect()
        backoffAttemptRef.current = 0
        if (spaLastCloseCode() === WS_AUTH_REQUIRED_CODE) setAuthRejected(true)
      } else if (muxStatus === 'closed' || muxStatus === 'failed') {
        const droppedKey = threadKeyRef.current
        setAwaitingAssistant(false)
        disarmPendingSendWatchdogRef?.current?.()
        const rejected = spaLastCloseCode() === WS_AUTH_REQUIRED_CODE
        setAuthRejected(rejected)
        // Compute interruption outside React's batched updater so disconnect
        // failure notifications actually fire when a turn was streaming.
        let notifyInterrupted = false
        setThreads((prev) => {
          // Physical mux loss terminates all its managed questions. Other
          // chat threads must not retain a false pending card on return.
          let reconciled = prev
          for (const [key, rows] of Object.entries(prev)) {
            if (!rows.some(row => row.question?.managed && !row.questionAnswered)) continue
            if (reconciled === prev) reconciled = { ...prev }
            reconciled[key] = rows.map(row => row.question?.managed && !row.questionAnswered
              ? { ...row, questionAnswered: true, questionSettling: false, questionState: 'interrupted' }
              : row)
          }
          const current = reconciled[droppedKey] ?? []
          const withFailedSends = failStalePendingSends(current)
          const hasStreaming = withFailedSends.some((m) => m.streaming)
          if (hasStreaming) {
            notifyInterrupted = true
            const dropUnbound = new Set(
              withFailedSends
                .filter((m) => m.streaming && isUnboundSlot(m))
                .map((m) => m.key),
            )
            const survivors = withFailedSends.filter((m) => !dropUnbound.has(m.key))
            return {
              ...reconciled,
              [droppedKey]: survivors.map((m) =>
                m.streaming ? { ...m, streaming: false } : m,
              ),
            }
          }
          if (droppedKey in reconciled && withFailedSends === current) return reconciled
          return { ...reconciled, [droppedKey]: withFailedSends }
        })
        queueMicrotask(() => {
          if (!notifyInterrupted) return
          const { agentId, agentName } = notifyCtxRef.current
          if (agentId) {
            notifyGenerationComplete(agentId, { failed: true, agentName })
            maybeNotifyAgentTurn({ agentId, agentName, failed: true, selectedAgentId: agentId })
          }
        })
        // Reconnect/backoff is owned solely by lib/spaSocket.ts; do not run
        // a second competing retry loop here.
        clearPendingReconnect()
      }
    }

    const statusSub: SpaSubscription = onSpaStatus(handleMuxStatus)
    const errSub: SpaSubscription = onSpaConversationError(conversationId, (error, code) => {
      if (released) return
      if (code === WS_AUTH_REQUIRED_CODE) {
        setAuthRejected(true)
        return
      }
      handleWsEventRef.current?.({
        kind: 'status',
        text: error || 'Connection error',
      })
    })
    const sub = subscribeSpa(
      conversationId,
      (event) => {
        if (released) return
        handleWsEventRef.current?.(event)
      },
      blueprint,
    )

    // subscribeSpa ensured the socket exists; reflect whatever state the mux
    // is already in (a previously-mounted chat may have opened it already,
    // in which case no status transition will fire).
    handleMuxStatus(spaStatus())
    if (spaStatus() === 'open') replayManagedQuestions(conversationId, event => handleWsEventRef.current?.(event))

    return () => {
      released = true
      statusSub.release()
      errSub.release()
      sub.release()
      // Sticky: releasing the subscription does NOT unsubscribe the server
      // session (#1118). The mux singleton outlives this chat.
      if (wsRef.current === (sendAdapter as unknown as WebSocket)) wsRef.current = null
      intentionalCloseRef.current = true
      clearPendingReconnect()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectAttempt, conversationId, runtimeBlueprint, teamFromUrl, remoteFromUrl, enabled])

  return { reconnect }
}
