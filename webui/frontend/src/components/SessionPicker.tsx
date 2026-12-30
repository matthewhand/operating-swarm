import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Search } from 'lucide-react'
import { agentMarkIndex } from '../lib/hiddenAgents'
import {
  compareSessions,
  type AgentSession,
} from '../lib/scaleOutSessions'
import type { MemberSession } from '../lib/sessionPicker'
import { filterSessionsByProvider } from '../lib/sessionPicker'
import {
  osSessionPickerStatus,
  sessionRelativeLabel,
  type OsSessionListState,
} from '../lib/agentSessions'
import { newChatLabel } from '../lib/railChatRows'
import { OverlayFocusTrap } from './OverlayFocusTrap'

export type NativeSessionPickerSession = Omit<MemberSession, "status"> & {
  status: "running" | "finished" | "idle" | "blocked" | "unknown"
  nativeStateLabel: string
}

export type SessionPickerSession = (AgentSession | MemberSession) & {
  agentId?: string
  href?: string
  /** #1353 — provider scope key (`cli:<name>`, `remote:<id>`, `api`, …). */
  provider?: string
}

export interface SessionPickerProps {
  open: boolean
  title?: string
  agentName?: string
  sessions: readonly (AgentSession | MemberSession | NativeSessionPickerSession)[]
  /**
   * #1353 — scope the list to the selected agent's provider. Omitted/empty
   * keeps every row; when set, only sessions declaring that provider are
   * listed (the default inference profile never leaks in).
   */
  provider?: string
  onClose: () => void
  onSelect: (session: any) => void
  /** REQ-105: empty list still offers New session. #468 can reuse this chrome. */
  onNewSession?: () => void
  /**
   * Why the list is what it is — resolved by `osSessionListState` from the
   * owning query module. Required, not optional with an inferred fallback: the
   * inference this replaces is what rendered a failed
   * `/v1/agents/<id>/sessions/` request as "no sessions yet".
   */
  listState: OsSessionListState
  /** Conversation already open for this seat. Omitted when none is stored. */
  currentSessionId?: string
}


function sessionCompare(a: any, b: any): number {
  if(typeof a.workspaceGroupOrder==='number' && typeof b.workspaceGroupOrder==='number')return a.workspaceGroupOrder-b.workspaceGroupOrder
  if (typeof compareSessions === 'function' && 'startedAt' in a && 'startedAt' in b) {
    const aRunning = a.status === 'running'
    const bRunning = b.status === 'running'
    if (aRunning && !bRunning) return -1
    if (!aRunning && bRunning) return 1
    return (b.startedAt ?? 0) - (a.startedAt ?? 0)
  }
  return 0
}

function sessionFilter(sessions: readonly any[], query: string): any[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...sessions]
  return sessions.filter((s) => {
    const title = (s.title || '').toLowerCase()
    const snippet = (s.snippet || '').toLowerCase()
    const id = (s.id || s.memberId || '').toLowerCase()
    return title.includes(q) || snippet.includes(q) || id.includes(q)
  })
}

/**
 * Search-palette chrome, pre-filtered to one agent, team, or remote's running + finished
 * sessions. Not a new SPA page — overlay only; chat stays mounted.
 */
function sessionWhen(row: any): string {
  if(typeof row.nativeStateLabel==='string')return row.nativeStateLabel
  const relative = sessionRelativeLabel({
    updatedAt: row.updatedAt ?? row.updated_at_ms,
    startedAt: row.startedAt ?? row.started_at_ms,
  })
  if (relative) return relative
  return row.status === 'running' ? 'Running' : 'Finished'
}

export default function SessionPicker({
  open,
  title,
  agentName,
  sessions,
  provider,
  onClose,
  onSelect,
  onNewSession,
  listState,
  currentSessionId,
}: SessionPickerProps) {
  const currentId = (currentSessionId || '').trim()
  const displayName = title || agentName || ''
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  // #1353: scope to the selected agent's provider before the text filter.
  const scoped = useMemo(
    () => filterSessionsByProvider([...sessions] as MemberSession[], provider),
    [sessions, provider],
  )

  const visible = useMemo(
    () => sessionFilter([...scoped].sort(sessionCompare), query),
    [query, scoped],
  )

  const teamSession = useMemo(
    () => (sessions as readonly any[]).find((s) => s?.groupKind === 'team'),
    [sessions],
  )

  useEffect(() => {
    setActiveIdx(0)
  }, [query, open, sessions])

  useEffect(() => {
    if (!open) return
    setQuery('')
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [open])

  const choose = useCallback(
    (row: AgentSession | undefined) => {
      if (!row) return
      onSelect(row)
      onClose()
    },
    [onClose, onSelect],
  )

  const activeIdxRef = useRef(activeIdx)
  activeIdxRef.current = activeIdx
  const visibleRef = useRef(visible)
  visibleRef.current = visible

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      const items = visibleRef.current
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveIdx((i) => Math.min(i + 1, Math.max(0, items.length - 1)))
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveIdx((i) => Math.max(i - 1, 0))
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        choose(items[activeIdxRef.current])
        return
      }
      if (event.ctrlKey && /^[1-9]$/.test(event.key)) {
        event.preventDefault()
        choose(items[Number(event.key) - 1])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, choose])

  if (!open) return null

  const label = `${displayName} sessions`
  // At most one status row, and it is LAST: a statement about the list is not an
  // item in it. `role="status"` so it is announced when a list lands while the
  // palette is open; `data-status` is the property under test, because
  // loading / request-error / empty / no-match are four different bugs.
  const status = osSessionPickerStatus(listState, visible.length, query)

  // Portalled to <body>, like the navbar agent picker and the composer palette.
  // `.os-search-overlay` is `position: fixed; inset: 0`, and a `position: fixed`
  // box is laid out against its nearest *containing block* — which is any
  // ancestor with a transform, filter, backdrop-filter, perspective or
  // `contain`. Both places this palette opens are full of such ancestors: the
  // navbar band is `position: relative; z-index: 30` over a `backdrop-filter`
  // (so a stacking context AND a containing block — see the #1701 note in
  // index.css), and the rail sits in a container-query / drawer subtree.
  // Rendered in place, the overlay's `inset: 0` resolved against that ancestor,
  // so the palette was centred inside the navbar band instead of the viewport
  // and clipped by it.
  //
  // Portalling fixes the containing block without touching a single CSS rule,
  // and reuses the treatment that already works: `.os-search-overlay` for the
  // centred backdrop, `.os-search-palette` for the viewport-bounded frame
  // (`width: min(48rem, calc(100vw - 2rem))`, `height: min(38rem,
  // calc(var(--os-viewport-h) - 4rem))`), `.os-search-palette__list` as the one
  // scroll region, and `OverlayFocusTrap` for the tab cycle, Escape and the
  // focus return.
  // The explicit Escape handler above owns dismissal. Focus-trap cleanup
  // during a suspended render must not close an open history picker.
  return createPortal(
    <OverlayFocusTrap initialFocus={() => inputRef.current}>
    <div
      className="os-search-overlay"
      data-testid="os-session-picker"
      data-session-picker="true"
      data-portal="body"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="os-search-palette"
      >
        <span className="sr-only">{displayName}</span>
        <div className="os-search-palette__field">
          <Search className="h-4 w-4 shrink-0 text-base-content/45" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search"
            aria-label={title ? 'Filter sessions' : `Filter ${displayName} sessions`}
            aria-controls="os-session-results"
            aria-activedescendant={
              visible[activeIdx] ? `os-session-row-${visible[activeIdx].id}` : undefined
            }
            role="combobox"
            aria-expanded="true"
            autoComplete="off"
            className="os-search-palette__input"
          />
        </div>

        <ul
          id="os-session-results"
          role="listbox"
          aria-label={label}
          className="os-search-palette__list"
        >
          {visible.length === 0 ? (
            status ? (
              <li
                role="status"
                aria-live="polite"
                data-testid="os-session-list-status"
                data-status={status.status}
                className="os-search-empty"
              >
                {status.label}
              </li>
            ) : null
          ) : (
            visible.map((row, idx) => {
              const isCurrent = currentId !== '' && (row.id === currentId || row.memberId === currentId)
              return (
              <Fragment key={row.id}>
              {row.workspaceGroup && row.workspaceGroupId!==visible[idx-1]?.workspaceGroupId && <li role="presentation" className="px-3 py-2 text-xs text-base-content/60">{row.workspaceGroup}</li>}
              <li
                key={row.id}
                id={`os-session-row-${row.id}`}
                role="option"
                aria-selected={idx === activeIdx}
                aria-current={isCurrent ? 'true' : undefined}
                data-session-id={row.id}
                data-current={isCurrent ? 'true' : undefined}
                data-status={row.status}
                className={
                  idx === activeIdx ? 'os-search-row os-search-row--active' : 'os-search-row'
                }
                onMouseMove={() => setActiveIdx(idx)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(row)}
              >
                <span
                  className="os-search-row__icon"
                  data-mark={String(agentMarkIndex(row.id))}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1">
                  <span className="os-search-row__name">
                    <span>{row.title}</span>
                    {isCurrent ? <span className="os-search-row__current ms-2">Current</span> : null}
                  </span>
                  <span className="os-search-row__desc">
                    {sessionWhen(row)}
                    {row.snippet ? ` · ${row.snippet}` : ''}
                  </span>
                </span>

              </li></Fragment>
              )
            })
          )}
          {visible.length > 0 && status ? (
            <li
              role="status"
              aria-live="polite"
              data-testid="os-session-list-status"
              data-status={status.status}
              className="os-search-empty"
            >
              {status.label}
            </li>
          ) : null}
        </ul>
        {(teamSession || onNewSession) && (
          <div className="flex items-center justify-between gap-2 border-t border-base-300 px-3 py-2">
            {onNewSession ? (
              <button
                type="button"
                className="btn btn-ghost btn-xs text-xs text-primary"
                data-testid="os-session-new"
                onClick={() => {
                  onNewSession()
                  onClose()
                }}
              >
                {newChatLabel(displayName)}
              </button>
            ) : (
              <span />
            )}
            {teamSession ? (
              <a
                href={`/teams/#${encodeURIComponent(teamSession.groupId)}`}
                className="btn btn-ghost btn-xs text-xs text-primary"
                onClick={onClose}
              >
                Manage Team →
              </a>
            ) : null}
          </div>
        )}
      </div>
    </div>
    </OverlayFocusTrap>,
    document.body,
  )
}
