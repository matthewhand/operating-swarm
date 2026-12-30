import { useEffect, useState } from 'react'
import { Server } from 'lucide-react'
import { Alert, Button } from '../../DaisyUI'

import { fetchBackendAudit, type BackendAuditRow } from '../../../lib/backendAudit'

const sourceLabel = {
  assistant_turn: 'Assistant turn',
  durable_job: 'Chat job',
  provider_switch: 'Provider switch',
}

const statusLabel: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
  lease_expired: 'Lease expired',
  restored: 'Source restored',
  recorded: 'Recorded',
  awaiting_turn: 'Awaiting next turn',
  dispatching: 'Dispatching',
}

function route(provider?: string | null, model?: string | null): string {
  return [provider, model].filter(Boolean).join(' · ') || 'Unknown'
}

export function BackendAuditPane() {
  const [rows, setRows] = useState<BackendAuditRow[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setRows([])
    setStatus('loading')
    fetchBackendAudit(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setRows(result)
      setStatus('ready')
    }).catch(() => {
      if (!controller.signal.aborted) setStatus('error')
    })
    return () => controller.abort()
  }, [revision])

  useEffect(() => {
    const refreshVisible = () => {
      if (!document.hidden) setRevision((value) => value + 1)
    }
    document.addEventListener('visibilitychange', refreshVisible)
    return () => document.removeEventListener('visibilitychange', refreshVisible)
  }, [])

  return (
    <div className="space-y-3" data-testid="backend-audit-pane">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-lg font-semibold">Backend audit</h4>
          <p className="mt-1 text-sm text-base-content/70">
            Recent server records for this account. Older turns and some routes have limited provider details.
          </p>
        </div>
        <Button type="button" variant="ghost" size="sm" disabled={status === 'loading'}
          onClick={() => setRevision((value) => value + 1)}>
          Refresh
        </Button>
      </div>
      {status === 'loading' && <p role="status" className="text-sm">Loading backend audit…</p>}
      {status === 'error' && <Alert type="error">Backend audit is unavailable.</Alert>}
      {status === 'ready' && rows.length === 0 && (
        <Alert type="info" icon={<Server className="h-5 w-5" />}>No server records available.</Alert>
      )}
      {rows.length > 0 && (
        <ul className="space-y-2" aria-label="Backend audit log">
          {rows.map((row) => (
            <li key={row.id} data-testid="backend-audit-row"
              className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-base-300 px-3 py-2">
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  {sourceLabel[row.source]}{row.seat && ` · ${row.seat}`}
                  <span className="badge badge-ghost badge-sm ms-2">{statusLabel[row.status] ?? 'Unknown'}</span>
                </p>
                <dl className="mt-1 space-y-0.5 text-xs">
                  <div className="flex gap-2"><dt>Requested</dt><dd>{route(row.requested_provider, row.requested_model)}</dd></div>
                  <div className="flex gap-2"><dt>Actual provider / model</dt><dd>{row.actual_provider ?? 'Unknown'} / {row.actual_model ?? 'Unknown'}</dd></div>
                  {row.gateway && (
                    <div className="flex gap-2"><dt>Gateway</dt><dd>{row.gateway === 'primary' ? 'Primary' : 'Fallback'}</dd></div>
                  )}
                  {(row.recorded_provider || row.recorded_model) && (
                    <div className="flex gap-2"><dt>Recorded attribution</dt><dd>{route(row.recorded_provider, row.recorded_model)}</dd></div>
                  )}
                </dl>
              </div>
              <div className="text-xs text-base-content/70">
                {row.at ? <time dateTime={row.at}>{new Date(row.at).toLocaleString()}</time> : 'Time unknown'}
                {row.outcome_at && (
                  <div>Outcome <time dateTime={row.outcome_at}>{new Date(row.outcome_at).toLocaleString()}</time></div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
