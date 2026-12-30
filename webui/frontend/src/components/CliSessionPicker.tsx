import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { History, Plus, Search } from 'lucide-react'
import { openSettingsSheet } from './settings/kernel'
import {
  cliSessionPickerStatus,
  filterCliSessions,
  formatActivityAge,
  looksLikeSessionId,
  sanitizeCliSessionId,
  workspaceGroup,
  workspaceGroupLabels,
  type CliProviderSession,
  type CliSessionListState,
} from '../lib/cliSessions'
import { sessionDisplay, sessionPath } from '../lib/sessionDisplay'
import { OverlayFocusTrap } from './OverlayFocusTrap'

export interface CliSessionPickerProps {
  open: boolean
  agentName: string
  cli: string
  sessions: readonly CliProviderSession[]
  workspaceFolder?: string
  selectedFolder?: string
  continueTargets?: readonly string[]
  onClose: () => void
  onSelect: (session: CliProviderSession) => void
  onStartNew: () => void
  onContinueOn?: (session: CliProviderSession, targetCli: string) => void
  onManageSession?: () => void
  /**
   * Why the list is what it is — resolved by `cliSessionListState` from the
   * owning query module, so the header switcher and the rail cannot disagree
   * about the same response. It replaces this component's former
   * `canList` / `emptyReason` / `loading` triple: that inference answered "the
   * request failed" with the catalog's `paste-only` sentence, and treated the
   * first frame of every open as a finished empty list.
   */
  listState: CliSessionListState
}

/**
 * Search-palette overlay for CLI-provider sessions (REQ-104).
 * Same chrome as SessionPicker; chat stays mounted. Paste-id + Start new
 * remain available when the CLI cannot list.
 */
export default function CliSessionPicker({
  open,
  agentName,
  cli,
  sessions,
  workspaceFolder,
  selectedFolder,
  continueTargets = [],
  onClose,
  onSelect,
  onStartNew,
  onContinueOn,
  onManageSession,
  listState,
}: CliSessionPickerProps) {
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const [pageSize, setPageSize] = useState(50)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const pasted = useMemo(() => sanitizeCliSessionId(query), [query])
  const visible = useMemo(() => filterCliSessions(sessions, query), [query, sessions])
  // Paste-id is for an arbitrary id that is not already in the list. If the
  // query matches existing title/snippet/id rows, treat it as a filter only.
  const showPaste =
    workspaceFolder === undefined &&
    Boolean(pasted) &&
    looksLikeSessionId(query) &&
    !sessions.some((row) => row.id === pasted) &&
    visible.length === 0

  const groupFolder = workspaceFolder ?? (selectedFolder && sessions.some(sessionPath) ? selectedFolder : undefined)
  const rows = useMemo(() => {
    const list = [...visible]
    if (groupFolder !== undefined) list.sort((a, b) => workspaceGroup(a, groupFolder) - workspaceGroup(b, groupFolder))
    if (showPaste && pasted) {
      list.unshift({
        id: pasted,
        title: `Use session ${pasted}`,
        snippet: 'Pasted session id',
        updated_at: '',
        source: 'swarm',
      })
    }
    return list
  }, [pasted, showPaste, visible, groupFolder])

  useEffect(() => {
    setActiveIdx(0)
    setPageSize(50)
  }, [query, open, sessions])

  useEffect(() => {
    if (!open) return
    setQuery('')
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [open])

  const choose = useCallback(
    (row: CliProviderSession | undefined) => {
      if (!row) return
      onSelect(row)
      onClose()
    },
    [onClose, onSelect],
  )

  const startNew = useCallback(() => {
    onStartNew()
    onClose()
  }, [onClose, onStartNew])

  const manageSession = useCallback(() => {
    onClose()
    if (onManageSession) {
      onManageSession()
      return
    }
    openSettingsSheet({ section: 'cli-agents' })
  }, [onClose, onManageSession])

  const activeIdxRef = useRef(activeIdx)
  activeIdxRef.current = activeIdx
  const rowsRef = useRef(rows)
  rowsRef.current = rows.slice(0, pageSize)

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      const items = rowsRef.current
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      // Only the search combobox owns list navigation. Native Enter on the
      // footer buttons/select must activate that control, never a highlighted
      // session (and IME composition must not prematurely select a session).
      if (event.target !== inputRef.current || event.isComposing) return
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
        if (items[activeIdxRef.current]) {
          choose(items[activeIdxRef.current])
          return
        }
        const sid = sanitizeCliSessionId(query)
        if (sid) {
          choose({
            id: sid,
            title: sid,
            snippet: '',
            updated_at: '',
            source: 'swarm',
          })
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, choose, query])

  if (!open) return null

  const label = `${agentName} sessions`
  // `visible.length`, not `rows.length`: the paste-id row is an ACTION the
  // operator typed, not a session the store returned, so it must not turn a
  // "your filter matched nothing" into "this CLI has one session".
  const status = cliSessionPickerStatus(listState, visible.length, query)

  // The explicit Escape handler above owns dismissal. Focus-trap cleanup
  // during a suspended render must not close an open history picker.
  return createPortal(
    <OverlayFocusTrap initialFocus={() => inputRef.current}>
    <div
      className="os-search-overlay"
      data-testid="os-cli-session-picker"
      data-session-picker="true"
      data-portal="body"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div role="dialog" aria-modal="true" aria-label={label} className="os-search-palette">
        <span className="sr-only">{cli}</span>
        <div className="os-search-palette__field">
          <Search className="h-4 w-4 shrink-0 text-base-content/45" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={workspaceFolder === undefined ? "Search or paste a session id" : "Search sessions"}
            aria-label={`Filter ${agentName} sessions`}
            aria-controls="os-cli-session-results"
            aria-activedescendant={
              rows[activeIdx] ? `os-cli-session-row-${rows[activeIdx].id}` : undefined
            }
            role="combobox"
            aria-expanded="true"
            autoComplete="off"
            className="os-search-palette__input"
            data-testid="cli-session-filter"
          />
        </div>

        <ul
          id="os-cli-session-results"
          role="listbox"
          aria-label={label}
          className="os-search-palette__list"
        >
          {rows.length === 0 ? (
            status ? (
              <li
                role="status"
                aria-live="polite"
                data-testid="os-cli-session-list-status"
                data-status={status.status}
                className="os-search-empty"
              >
                {status.label}
              </li>
            ) : null
          ) : (
            rows.slice(0, pageSize).map((row, idx) => {
              const age = formatActivityAge(row.updated_at)
              const display = sessionDisplay(row)
              const group = groupFolder === undefined || showPaste ? undefined : workspaceGroup(row, groupFolder)
              const previousGroup = groupFolder === undefined || idx === 0 ? undefined : workspaceGroup(rows[idx - 1], groupFolder)
              return (
                <Fragment key={row.id}>
                {group !== undefined && group !== previousGroup &&
                  <li role="presentation" className="px-3 py-1 text-xs opacity-70">{workspaceGroupLabels[group]}</li>}
                <li
                  id={`os-cli-session-row-${row.id}`}
                  role="option"
                  aria-selected={idx === activeIdx}
                  style={{ paddingBlock: '0.3rem', minHeight: 44 }}
                  data-session-id={row.id}
                  data-source={row.source}
                  className={
                    idx === activeIdx ? 'os-search-row os-search-row--active' : 'os-search-row'
                  }
                  onMouseMove={() => setActiveIdx(idx)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(row)}
                >
                  <History className="h-4 w-4 shrink-0 opacity-60" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="os-search-row__name truncate">{showPaste ? row.title : display.title}</span>
                    <span className="os-search-row__desc" title={display.path || undefined}>
                      {[age || (row.source === 'provider' ? 'Provider' : 'Swarm'), display.path,
                        showPaste ? row.snippet : display.snippet].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </li>
                </Fragment>
              )
            })
          )}
          {rows.length > 0 && status ? (
            <li
              role="status"
              aria-live="polite"
              data-testid="os-cli-session-list-status"
              data-status={status.status}
              className="os-search-empty"
            >
              {status.label}
            </li>
          ) : null}
        </ul>
        {rows.length > pageSize && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPageSize(n => n + 50)}>
            Show more sessions ({pageSize} of {rows.length})
          </button>
        )}
        <div
          role="separator"
          className="border-t border-base-300"
          data-testid="manage-surface-divider"
        />
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <button
            type="button"
            className="btn btn-ghost btn-xs min-h-[44px] min-w-[44px] gap-1 text-xs"
            data-testid="cli-session-start-new"
            onClick={startNew}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Start new session
          </button>
          {onContinueOn && continueTargets.length > 0 ? (
            <label className="flex items-center gap-1 text-xs text-base-content/70">
              <span className="sr-only">Continue selected session on another CLI</span>
              <select
                /* #569: `select-ghost` is transparent by design, which reads as a
                   broken/unstyled control inside the dialog. Match the popup's
                   other inputs instead. */
                className="select select-bordered select-xs"
                aria-label="Continue on CLI"
                data-testid="cli-session-continue-on"
                defaultValue=""
                onChange={(event) => {
                  const target = event.target.value
                  event.target.value = ''
                  const row = rows[activeIdx]
                  if (!target || !row) return
                  onContinueOn(row, target)
                  onClose()
                }}
              >
                <option value="">Continue on…</option>
                {continueTargets.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost btn-xs min-h-[44px] min-w-[44px] ms-auto text-xs"
            data-testid="cli-session-manage"
            onClick={manageSession}
          >
            Manage Session
          </button>
        </div>
      </div>
    </div>
    </OverlayFocusTrap>,
    document.body,
  )
}
