import { sessionDisplay, sessionGroup } from '../../../lib/sessionDisplay'
import { useMemo, useRef, useState } from 'react'
import { Plus, RefreshCw, Search } from 'lucide-react'

export interface InboxRow {
  id: string
  title: string
  snippet?: string
  status?: string
  folder?: string
  cwd?: string
  workspace?: { state: string; path?: string }
  updated_at?: string
  updatedAt?: number
  startedAt?: number
}

export interface InboxProps {
  seat: string
  source: string
  currentId?: string
  onOpened: () => void
}

interface SessionInboxProps<T extends InboxRow> extends InboxProps {
  selectedFolder?: string
  rows: readonly T[]
  state: { status: string; message: string }
  onRefresh: () => Promise<void>
  onOpen: (row: T) => Promise<boolean> | boolean
  onNew?: () => Promise<boolean>
}

function lastUpdate(row: InboxRow) {
  const value = row.updatedAt || row.startedAt || Date.parse(row.updated_at ?? '')
  return Number.isFinite(value) ? new Date(value).toLocaleString() : ''
}

/** Keep list identity and scroll position while reading a thread on a phone.
 * Actions belong to the existing switchers so provider IDs never become OS IDs.
 */
export function SessionInbox<T extends InboxRow>({
  seat, source, currentId, selectedFolder, rows, state, onRefresh, onOpen, onNew, onOpened,
}: SessionInboxProps<T>) {
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)
  const visible = useMemo(() => {
    const terms = query.toLowerCase().trim().split(/\s+/)
    const results = rows.filter((row) => {
      const text = [seat, row.title, row.id, row.snippet, row.folder, row.cwd, row.workspace?.path, row.status].join(' ').toLowerCase()
      return terms.every((term) => text.includes(term))
    })
    return selectedFolder
      ? results.sort((a, b) => sessionGroup(a, selectedFolder) - sessionGroup(b, selectedFolder))
      : results
  }, [rows, query, seat, selectedFolder])

  async function select(action: () => Promise<boolean> | boolean) {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setFailed(false)
    try {
      if (await action()) onOpened()
      else setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  return (
    <div className="os-inbox">
      <div className="os-view-line">
        <h3>{seat}</h3>
        <button type="button" aria-label="Refresh sessions" disabled={pending || state.status === 'loading'}
          onClick={() => { setFailed(false); void onRefresh() }}>
          <RefreshCw size={16} aria-hidden />
        </button>
        {onNew && <button type="button" disabled={pending || !source || state.status === 'loading'} onClick={() => void select(onNew)}>
          <Plus size={16} aria-hidden /> New
        </button>}
      </div>
      <label className="os-inbox-search">
        <Search size={16} aria-hidden />
        <input type="search" aria-label="Filter sessions" placeholder="Title, folder, ID or status"
          value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
      </label>
      {failed && <p role="alert">Could not open this session. Refresh and try again.</p>}
      {state.message && <p role="status">{state.message}</p>}
      {state.status === 'rows' && visible.length === 0 && <p role="status">No matching sessions</p>}
      <ol aria-label="Session results" aria-busy={pending}>
        {visible.map((row) => {
          const current = currentId === row.id
          const { title, snippet, path } = sessionDisplay(row)
          return (
            <li key={JSON.stringify([row.id, row.folder])}>
              <button type="button" disabled={pending || !source} aria-current={current ? 'true' : undefined}
                onClick={() => current ? onOpened() : void select(() => onOpen(row))}>
                <strong>{title}</strong>
                {snippet && <span className="os-inbox-snippet">{snippet}</span>}
                {path && <span title={path}>{path}</span>}
                <span className="os-inbox-meta">
                  <span>{[row.status, lastUpdate(row)].filter(Boolean).join(' · ')}</span>
                  <code title={row.id}>{row.id}</code>
                  <b>{current ? 'Current' : 'Open'}</b>
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
