import { useCallback, useLayoutEffect, useRef } from 'react'
import { loadQueuedSends, prependQueuedSend, saveQueuedSends, type QueuedSendRow } from '../../lib/chatQueue'
import { onSpaFrame, onSpaStatus } from '../../lib/spaSocket'

type Attempt = { id: string; queue: string; echo: string; row: QueuedSendRow }
type Restore = (attempt: Attempt) => void

/**
 * The mux outlives an individual chat subscription. Watch the exact submission
 * on its original conversation until the server commits it or refuses it.
 * Losing the connection is ambiguous and never authorizes another send.
 */
export function useRemoteHistoryReceipt(conversation: string, queue: string, restore: Restore) {
  const current = useRef<{ queue: string; restore: Restore } | null>(null)
  useLayoutEffect(() => {
    current.current = { queue, restore }
    return () => { current.current = null }
  }, [queue, restore])

  return useCallback((attempt: Attempt) => {
    const finish = () => {
      frames.release()
      status.release()
      clearTimeout(expiry)
    }
    const frames = onSpaFrame((event, owner) => {
      if (owner !== conversation || (event.kind !== 'remote_history_refused' &&
        event.kind !== 'remote_history_committed') || event.submission !== attempt.id) return
      finish()
      if (event.kind === 'remote_history_committed') return
      const held = { ...attempt.row, manualOnly: true }
      if (current.current?.queue === attempt.queue) {
        current.current.restore({ ...attempt, row: held })
      } else {
        const rows = loadQueuedSends(attempt.queue)
        saveQueuedSends(attempt.queue, prependQueuedSend(rows, held))
      }
    })
    const status = onSpaStatus(state => {
      if (state === 'closed' || state === 'failed') finish()
    })
    // Bound retention against older servers which do not send a receipt.
    const expiry = setTimeout(finish, 120_000)
  }, [conversation])
}


/** Focused drafts retain their own immutable submission and do not enter the channel queue. */
export function watchFocusedReplyReceipt(
  conversation: string,
  submission: string,
  settle: (result: 'committed' | 'refused' | 'unconfirmed') => void,
) {
  let finished = false
  const finish = (result: Parameters<typeof settle>[0]) => {
    if (finished) return
    finished = true
    frames.release()
    status.release()
    clearTimeout(expiry)
    settle(result)
  }
  const frames = onSpaFrame((event, owner) => {
    if (owner !== conversation || !('submission' in event) || event.submission !== submission) return
    if (event.kind === 'remote_history_committed') finish('committed')
    if (event.kind === 'remote_history_refused') finish('refused')
  })
  const status = onSpaStatus(state => {
    if (state === 'closed' || state === 'failed') finish('unconfirmed')
  })
  const expiry = setTimeout(() => finish('unconfirmed'), 120_000)
  return () => finish('unconfirmed')
}
