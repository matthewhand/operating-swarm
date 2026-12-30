import { useCallback, useEffect, useRef } from 'react'

/**
 * Coordinates latest-wins async operations with automatic abort-on-supersede
 * and abort-on-unmount so stale responses never overwrite fresh UI state.
 */
export function useLatestAsync(): {
  start: () => { signal: AbortSignal; isCurrent: () => boolean }
  cancel: () => void
} {
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  const cancel = useCallback(() => {
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
  }, [])

  const start = useCallback(() => {
    cancel()
    const seq = seqRef.current
    const controller = new AbortController()
    abortRef.current = controller
    return {
      signal: controller.signal,
      isCurrent: () => seq === seqRef.current && !controller.signal.aborted,
    }
  }, [cancel])

  useEffect(() => cancel, [cancel])

  return { start, cancel }
}
