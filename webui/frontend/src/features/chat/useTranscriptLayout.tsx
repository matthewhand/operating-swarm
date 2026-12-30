/**
 * #856 slice 18 — transcript layout & read-state effects, verbatim from
 * ChatPage.
 *
 * Composer-dock inset measuring (#743 family) + ResizeObservers, the
 * identity-title truncation probe (#678), unread-event listening (#96),
 * the scroll/new-divider/visibility read-marking effects, and the WS
 * toast/reconnect plumbing. All state and refs stay page-owned.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { TOAST_KIND_WS_DISCONNECT, type Toast } from '../../components/DaisyUI'
import {
  isPinnedToTranscriptBottom,
  measureComposerDockInset,
  publishDockClearance,
  scrollTranscriptToBottom,
} from '../../lib/composerInset'
import { countableChatCount } from '../../lib/chatLog'
import { generationIsInFlight } from '../../lib/chatQueue'
import { saveLastRead } from '../../lib/chatLastRead'
import {
  loadUnreadAgentIds,
  markAgentRead,
  UNREAD_CHANGED_EVENT,
} from '../../lib/unreadAgents'
import type { ChatConnectionStatus } from '../../lib/chatConnection'
import type { ChatMessage } from './chatMessages'
import { isChromeRevealBand } from './mobileChromeReveal'

export interface UseTranscriptLayoutOptions {
  messages: ChatMessage[]
  replyTarget: unknown
  input: string
  awaitingAssistant: boolean
  selectedAgentName: string
  workspaceSubtitle: string
  status: ChatConnectionStatus
  connectAttempt: number
  signInRequired: boolean
  seatUnread: boolean
  activeChatAgentId: string
  conversationId: string
  composerInsetPx: number
  newBeforeKey: string | null
  bottomDockRef: RefObject<HTMLDivElement | null>
  scrollBoxRef: RefObject<HTMLDivElement | null>
  listEndRef: RefObject<HTMLDivElement | null>
  composerRef: RefObject<HTMLTextAreaElement | null>
  pinnedToBottomRef: { current: boolean }
  setComposerInsetPx: (value: number | ((prev: number) => number)) => void
  setTranscriptHeightPx: (value: number) => void
  setUnreadIds: (value: string[]) => void
  addToast: (toast: Omit<Toast, 'id'>) => void
  dismissByKind: (kind: string) => void
  reconnect: () => void
}

export function useTranscriptLayout(opts: UseTranscriptLayoutOptions) {
  const {
    messages,
    replyTarget,
    input,
    awaitingAssistant,
    selectedAgentName,
    workspaceSubtitle,
    status,
    connectAttempt,
    signInRequired,
    seatUnread,
    activeChatAgentId,
    conversationId,
    newBeforeKey,
    bottomDockRef,
    scrollBoxRef,
    setComposerInsetPx,
    setTranscriptHeightPx,
    listEndRef,
    composerRef,
    pinnedToBottomRef,
    composerInsetPx,
    setUnreadIds,
    addToast,
    dismissByKind,
    reconnect,
  } = opts
  const prevStatusRef = useRef<ChatConnectionStatus>('connecting')
  const lastScrollTopRef = useRef(0)
  const [mobileHeaderHidden, setMobileHeaderHidden] = useState(false)

  useEffect(() => {
    setMobileHeaderHidden(false)
    lastScrollTopRef.current = 0
  }, [conversationId, activeChatAgentId])

  const applyComposerInset = useCallback(() => {
    const next = measureComposerDockInset(bottomDockRef.current)
    setComposerInsetPx((prev) => (prev === next ? prev : next))
  }, [])

  useLayoutEffect(() => {
    applyComposerInset()
  }, [applyComposerInset, messages, replyTarget, input])

  useLayoutEffect(() => {
    const dock = bottomDockRef.current
    if (!dock || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => {
      applyComposerInset()
    })
    observer.observe(dock)
    return () => observer.disconnect()
  }, [applyComposerInset])

  /**
   * The dock's band, published for the bottom-anchored toast stack to sit above.
   *
   * This page owns the composer's box, and the toast is an overlay at the app
   * root that cannot see it — the transcript's own inset is an inline style on
   * the scroll pane, which a `position: fixed` stack inherits nothing from. So
   * the measurement has to be handed across explicitly, and it has to be
   * measured: a constant would be wrong the moment an attachment grows the
   * composer, which is the same class of lie as a fixed `bottom-4` gutter.
   */
  useLayoutEffect(() => publishDockClearance(bottomDockRef.current), [])

  useLayoutEffect(() => {
    const box = scrollBoxRef.current
    if (!box) return undefined
    let previousHeight = box.clientHeight
    const apply = () => {
      const height = box.clientHeight
      // Opening Team, inspecting a worker or expanding details can shorten
      // the transcript without a new message. Respect a reader who scrolled up.
      if (height > 0 && height < previousHeight && pinnedToBottomRef.current &&
        box.closest('[data-team-band="true"]')) {
        scrollTranscriptToBottom(box)
      }
      previousHeight = height
      setTranscriptHeightPx(height)
    }
    apply()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(apply)
    observer.observe(box)
    return () => observer.disconnect()
  }, [])

  // #678: gate the navbar name's fade on actual truncation. The mask must
  // not engage while the name fits — the header's other items are not greedy
  // (shrink-0 clusters aside, the identity card owns the remaining width).
  const identityTitleRef = useRef<HTMLHeadingElement | null>(null)
  useLayoutEffect(() => {
    const title = identityTitleRef.current
    if (!title) return undefined
    const apply = () => {
      const clipped = title.scrollWidth > title.clientWidth
      title.dataset.truncated = clipped ? 'true' : 'auto'
    }
    apply()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(apply)
    observer.observe(title)
    return () => observer.disconnect()
  }, [selectedAgentName, workspaceSubtitle])

  useEffect(() => {
    const onUnread = () => setUnreadIds(loadUnreadAgentIds())
    window.addEventListener(UNREAD_CHANGED_EVENT, onUnread)
    window.addEventListener('storage', onUnread)
    return () => {
      window.removeEventListener(UNREAD_CHANGED_EVENT, onUnread)
      window.removeEventListener('storage', onUnread)
    }
  }, [])

  useEffect(() => {
    if (newBeforeKey) {
      const marker = scrollBoxRef.current?.querySelector('[data-testid="chat-new-divider"]')
      if (marker) {
        marker.scrollIntoView({ block: 'center', inline: 'nearest' })
        pinnedToBottomRef.current = false
        return
      }
    }
    if (pinnedToBottomRef.current) {
      scrollTranscriptToBottom(scrollBoxRef.current, listEndRef.current)
    }
  }, [messages, composerInsetPx, newBeforeKey, awaitingAssistant])

  useEffect(() => {
    if (!activeChatAgentId || seatUnread) return
    if (!pinnedToBottomRef.current) return
    // #96: a hidden tab never counts as reading the transcript.
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    saveLastRead(activeChatAgentId, conversationId, countableChatCount(messages))
  }, [activeChatAgentId, conversationId, messages, seatUnread])

  // #96: returning to a visible tab while pinned at the bottom counts as
  // catching up — the scroll handler alone would miss it (no scroll event).
  useEffect(() => {
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      if (!pinnedToBottomRef.current || !seatUnread || !activeChatAgentId) return
      setUnreadIds(markAgentRead(activeChatAgentId))
      saveLastRead(activeChatAgentId, conversationId, countableChatCount(messages))
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [seatUnread, activeChatAgentId, conversationId, messages])

  // #96: unread clears only when the seat is visible AND pinned to the
  // transcript bottom — not merely because a scroll happened.
  const handleTranscriptScroll = useCallback(
    (e: React.UIEvent<HTMLElement>) => {
      const el = e.currentTarget
      const scrollTop = el.scrollTop
      const atBottom = isPinnedToTranscriptBottom(el, composerInsetPx)
      pinnedToBottomRef.current = atBottom

      // The chrome is gated on POSITION, and only on the reveal side.
      //
      // It used to be gated on direction alone: `scrollTop <= 24` revealed it,
      // and ANY upward delta revealed it too — so re-reading a message deep in a
      // thread surrendered the reading surface, and on a phone brought the
      // platform's own chrome back with it, because the band the app restores
      // sits at the top of the visual viewport. Scrolling up means "I missed
      // something", and the answer to that is more transcript, not less.
      //
      // The two edges are deliberately ASYMMETRIC, and downward travel is tested
      // first on purpose. Retracting costs nothing — the transcript simply grows
      // into the space — so the chrome goes as soon as the operator travels down.
      // Restoring is what moves the platform's chrome and shrinks the pane under
      // their thumb, so it waits until the top is actually in reach.
      // `mobileChromeReveal` owns that band, as a fraction of the pane, so the
      // share of the reading surface it claims is the same on every device rather
      // than a fixed run of pixels.
      const diff = scrollTop - lastScrollTopRef.current
      if (diff > 12) {
        setMobileHeaderHidden(true)
      } else if (isChromeRevealBand({ scrollTop, clientHeight: el.clientHeight })) {
        setMobileHeaderHidden(false)
      }
      // Clear of the band and not travelling down: the chrome stays where it is.
      // There is no third branch, and its absence is the fix.
      lastScrollTopRef.current = Math.max(0, scrollTop)

      if (!atBottom || !seatUnread || !activeChatAgentId) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setUnreadIds(markAgentRead(activeChatAgentId))
      saveLastRead(activeChatAgentId, conversationId, countableChatCount(messages))
    },
    [composerInsetPx, seatUnread, activeChatAgentId, conversationId, messages],
  )

  useEffect(() => {
    const wasOpen = prevStatusRef.current === 'open'
    prevStatusRef.current = status
    if (status === 'open' && !wasOpen && connectAttempt > 0) {
      // A queued edit can stay open while the socket reconnects.
      if (bottomDockRef.current?.querySelector('.os-queued-row__editor :focus')) return
      composerRef.current?.focus()
    }
  }, [status, connectAttempt, bottomDockRef, composerRef])


  useEffect(() => {
    // The persistent composer notice owns the sole sign-in action.
    if (signInRequired || status === 'open') {
      dismissByKind(TOAST_KIND_WS_DISCONNECT)
      return
    }
    if (status !== 'failed' && status !== 'closed') return
    const title = status === 'failed' ? 'Chat websocket unreachable' : 'Chat disconnected'
    const detail = status === 'failed'
      ? 'ASGI is not serving /ws/ or Origin does not match ALLOWED_HOSTS.'
      : 'The chat websocket closed. Message history is kept.'
    addToast({
      kind: TOAST_KIND_WS_DISCONNECT,
      type: 'error',
      title,
      message: (
        <span>
          {detail}{' '}
          <button type="button" className="link" onClick={reconnect}>
            Reconnect
          </button>
        </span>
      ),
      position: 'bottom-right',
      sticky: true,
    })
  }, [status, signInRequired, addToast, dismissByKind, reconnect])


  // #595: one signal for the composer's trailing controls — the Stop button
  // swaps into the microphone's slot while a turn is in flight, so the row
  // keeps a constant control count and never shifts under the pointer.
  const composerBusy = status === 'open' && generationIsInFlight(messages, awaitingAssistant)

  return { handleTranscriptScroll, composerBusy, identityTitleRef, mobileHeaderHidden }
}
