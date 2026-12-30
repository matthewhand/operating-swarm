/**
 * Memory picker for the built-in API seat.
 *
 * A 401 or 403 is a denial, never an empty library. Closing the dialog,
 * switching project or credential, or a token change drops any in-flight
 * list before it can paint the previous principal's rows.
 */
import { useEffect, useRef, useState } from 'react'
import { isAuthError, type ApiCredential } from '../lib/api'
import { API_TOKEN_STORAGE_KEY } from '../lib/api/client'
import {
  listLocalMemories,
  type LocalMemoryItem,
} from '../lib/api/memory'

export interface MemoryPickerDialogProps {
  open: boolean
  seatId: string
  projectKey?: string
  credential?: ApiCredential
  onClose: () => void
  onInsert: (content: string) => void
}

type Phase = 'loading' | 'denied' | 'partial' | 'empty' | 'ready' | 'error'

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function projectReady(projectKey: string): boolean {
  return projectKey.startsWith('/') && !projectKey.includes('//') && !projectKey.endsWith('/')
}

export function MemoryPickerDialog({
  open,
  seatId,
  projectKey = '',
  credential = 'session',
  onClose,
  onInsert,
}: MemoryPickerDialogProps) {
  const [items, setItems] = useState<LocalMemoryItem[]>([])
  const [phase, setPhase] = useState<Phase>('loading')
  const [epoch, setEpoch] = useState(0)
  const generation = useRef(0)

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== API_TOKEN_STORAGE_KEY) return
      setItems([])
      setPhase('loading')
      setEpoch((value) => value + 1)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  useEffect(() => {
    if (!open) {
      setItems([])
      setPhase('loading')
      return
    }
    const gen = ++generation.current
    const controller = new AbortController()
    setItems([])
    setPhase('loading')
    const scope = `${epoch}:${credential}:${seatId}:${projectKey}`
    const jobs = [
      listLocalMemories({
        tier: 'global',
        credential,
        signal: controller.signal,
        scopeKey: `${scope}:global`,
      }),
    ]
    if (projectReady(projectKey)) {
      jobs.push(
        listLocalMemories({
          tier: 'project',
          projectKey,
          credential,
          signal: controller.signal,
          scopeKey: `${scope}:project`,
        }),
      )
    }
    let cancelled = false
    Promise.allSettled(jobs).then((results) => {
      if (cancelled || generation.current !== gen) return
      const failures = results.filter((result) => result.status === 'rejected')
      if (failures.some((result) => isAbort(result.reason))) return
      const next = results.flatMap((result) =>
        result.status === 'fulfilled' ? (result.value.data ?? []) : [],
      )
      const denied = failures.some((result) => isAuthError(result.reason))
      const failed = failures.some((result) => !isAuthError(result.reason))
      // Each tier has an independent grant. Denial of project memory must not
      // erase an authorized global list, nor may it look like an empty library.
      setItems(failed ? [] : next)
      setPhase(failed ? 'error' : denied ? (next.length ? 'partial' : 'denied') : next.length ? 'ready' : 'empty')
    })
    return () => {
      cancelled = true
      generation.current += 1
      controller.abort()
    }
  }, [open, projectKey, credential, seatId, epoch])

  if (!open) return null

  return (
    <div
      className="os-plus-menu os-memory-picker"
      role="dialog"
      aria-modal="true"
      aria-label="Local memories"
      tabIndex={-1}
      data-testid="memory-picker"
      ref={(node) => {
        if (node && open && !node.contains(document.activeElement)) {
          node.focus()
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="os-memory-picker__bar">
        <span>Local memories</span>
        <button
          type="button"
          className="os-plus-menu__item"
          data-testid="memory-picker-close"
          onClick={onClose}
        >
          Close
        </button>
      </div>
      {phase === 'loading' ? <p data-testid="memory-picker-loading">Loading local memories…</p> : null}
      {phase === 'denied' ? (
        <p data-testid="memory-picker-denied">
          Local memory access was denied. Stored memories are not listed. Grant local memory for this seat, then open the picker again.
        </p>
      ) : null}
      {phase === 'partial' ? (
        <p data-testid="memory-picker-partial-denied">Some memory scopes were denied; only permitted memories are listed.</p>
      ) : null}
      {phase === 'error' ? (
        <div data-testid="memory-picker-error">
          Could not load local memories. Check the connection, then try again.
          <button
            type="button"
            className="btn btn-xs btn-outline ml-2 min-h-11"
            data-testid="memory-picker-retry"
            onClick={() => setEpoch((value) => value + 1)}
          >
            Retry
          </button>
        </div>
      ) : null}
      {phase === 'empty' ? (
        <p data-testid="memory-picker-empty">No local memories stored. API turns can add some, or save one from this seat.</p>
      ) : null}
      {(phase === 'ready' || phase === 'partial')
        ? items.map((item) => (
            <button
              key={item.id}
              type="button"
              className="os-plus-menu__item"
              data-testid="memory-picker-item"
              onClick={() => onInsert(item.content)}
            >
              {item.title ? <strong>{item.title}</strong> : null}
              <span>{item.content}</span>
            </button>
          ))
        : null}
    </div>
  )
}

export default MemoryPickerDialog
