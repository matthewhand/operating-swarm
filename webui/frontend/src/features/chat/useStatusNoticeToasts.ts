/**
 * #1874 — a transcript progress notice is mechanical chatter, and the operator
 * chooses how loudly it is presented, per viewport tier.
 *
 * Three modes (`lib/responsivePrefs.ts`):
 *
 *   none    the notice is not shown. Shipped on EVERY tier, because the brief
 *           was "not unless configured" — nothing appears that the operator did
 *           not ask for.
 *   inline  a permanent status row, mixed in with the conversation. The
 *           pre-#1874 behaviour.
 *   popups  the row is dropped and the text is raised as a transient toast.
 *
 * Two properties of the toast path are the whole difficulty, and both are about
 * firing exactly once per ARRIVAL rather than per rendering:
 *
 * 1. History never toasts. Opening a thread with twenty notices must be silent,
 *    so the seen-set is SEEDED from the transcript on mount and on every
 *    conversation change. Only a key that appears afterwards is an arrival.
 * 2. A key never toasts twice. `ChatMessageList` mounts only the newest
 *    `RENDER_WINDOW_ROWS` rows, so a row that scrolls out of the window and
 *    back in is a new render of an OLD arrival, not a new arrival.
 *
 * The seen-set is keyed, and seeding walks the FULL transcript rather than the
 * mounted window. Seeding from the window instead would make "Load earlier
 * messages" the loudest thing in the app: every notice above the window would
 * look brand new the moment the window widened.
 *
 * `useOptionalToast` rather than `useToast`: this hook runs inside
 * `ChatMessageList`, which is unit-tested bare, and a missing `ToastProvider`
 * must degrade to "no toast" instead of throwing out of a render.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  NOTIFICATION_MODES_CHANGED_EVENT,
  currentViewportTier,
  loadNotificationModes,
  subscribeViewportTier,
  type NotificationMode,
  type ResponsivePref,
  type ViewportTier,
} from '../../lib/responsivePrefs'
import { useOptionalToast } from '../../components/DaisyUI'

/** One notice, identified by the transcript row key that carries it. */
export interface StatusNotice {
  key: string
  text: string
}

export interface StatusNoticeToastOptions {
  /** Notices the transcript is showing right now (inside the render window). */
  notices: readonly StatusNotice[]
  /**
   * Every plain-notice key in the transcript, mounted or not. Seeded rather
   * than toasted, which is what keeps window paging silent.
   */
  historyKeys?: readonly string[]
  /** A change re-seeds: a different conversation is a different timeline. */
  conversationId?: string | null
  /** Whether a new arrival should become a toast at all. */
  enabled: boolean
}

/**
 * Live per-tier notification mode. Reads storage once, then re-reads on the
 * pref event, on a cross-tab `storage` write, and on resize (which is what
 * changes the active tier).
 */
export function useNotificationModes(): ResponsivePref<NotificationMode> {
  const [pref, setPref] = useState<ResponsivePref<NotificationMode>>(() => loadNotificationModes())
  const [, setTier] = useState<ViewportTier>(() => currentViewportTier())

  useEffect(() => {
    const sync = () => setPref(loadNotificationModes())
    const retier = () => setTier(currentViewportTier())
    window.addEventListener(NOTIFICATION_MODES_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    const unsubscribeTier = subscribeViewportTier(retier)
    return () => {
      window.removeEventListener(NOTIFICATION_MODES_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
      unsubscribeTier()
    }
  }, [])

  return pref
}

/** The notification mode for the tier the window is actually in. */
export function useNotificationMode(): NotificationMode {
  // `useNotificationModes` already re-renders on resize, which is what changes
  // the active tier, so this only has to resolve the tier at render time.
  return useNotificationModes()[currentViewportTier()] ?? 'none'
}

/**
 * Raise one toast per newly arrived notice, and only while `enabled`.
 *
 * Keys are recorded as seen whether or not a toast was raised, which is what
 * makes turning `popups` on mid-session quiet: the backlog it has been ignoring
 * is history, not a burst of arrivals.
 */
export function useStatusNoticeToasts({
  notices,
  historyKeys,
  conversationId,
  enabled,
}: StatusNoticeToastOptions): void {
  const toast = useOptionalToast()
  const seenRef = useRef<Set<string>>(new Set())
  const seed = historyKeys ?? notices.map((notice) => notice.key)

  // Seed FIRST, before the arrival effect below ever runs, and ONLY on mount or
  // a conversation change — which is exactly what this dep array already means,
  // so there is no in-body condition to get wrong. An ordinary append must not
  // re-seed: the notice that just arrived would be recorded as history and
  // never toast, which is the failure mode that makes a live notice system look
  // broken.
  useEffect(() => {
    seenRef.current = new Set(seed)
  }, [conversationId]) // eslint-disable-line react-hooks/exhaustive-deps

  const raise = useCallback(
    (text: string) => {
      toast?.info('Notice', text, { category: 'info' })
    },
    [toast],
  )

  useEffect(() => {
    const seen = seenRef.current
    for (const notice of notices) {
      if (!notice || typeof notice.key !== 'string' || notice.key === '') continue
      if (seen.has(notice.key)) continue
      seen.add(notice.key)
      if (!enabled) continue
      raise(notice.text)
    }
  }, [notices, enabled, raise])
}