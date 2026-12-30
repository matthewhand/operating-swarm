import type { RemoteConnection } from '../../../lib/api/types'
import { remoteHealthObservation } from '../../../lib/remoteHealth'

/** The catalogue declares configuration, not authentication or availability.
 * Read the same instance-specific observation as Fleet. Never probe on open. */
export function ConnectionDetails({ row, loading, failed, taskOnly }: {
  row?: RemoteConnection
  loading: boolean
  failed: boolean
  taskOnly: boolean
}) {
  if (loading || failed || !row) return (
    <p role="status">{loading ? 'Reading configuration…' : failed ? 'Configuration unavailable' : 'Not configured'}</p>
  )
  const check = remoteHealthObservation(row.id, row)
  const stale = check.checkedAt !== null && Date.now() - check.checkedAt > 120_000
  const configured = row.configured !== false && !row.base_url_placeholder && row.usable !== false
  const health = stale ? 'Stale' : ({
    ok:'Last check passed', failed:'Last check failed', pending:'Unknown', unconfigured:'Not configured',
  })[check.latestStatus]
  const credentials = row.api_key_set || row.cookie_set ? 'Credential present' :
    row.ssh_agent ? 'SSH agent selected' : 'Unknown'
  const capabilities = Object.entries(row.capabilities ?? {}).filter(([key, value]) =>
    value === true && ['list','agents','sessions','send','tasks','health','routines'].includes(key))
  // Display origin only. Userinfo, query parameters and paths can contain secrets.
  let origin = ''
  try {
    const url = new URL(row.base_url)
    if (['http:', 'https:'].includes(url.protocol)) origin = url.origin
  } catch { /* Local/SSH transports need not have HTTP endpoints. */ }
  return <dl className="os-view-details" aria-label="Provider connection" data-task-provider={taskOnly ? "true" : undefined}>
    <dt>Instance</dt><dd>{row.title || row.kind}</dd>
    {origin && configured && <><dt>Endpoint</dt><dd>{origin}</dd></>}
    {row.kind === 'paperclip' && <><dt>Company</dt><dd>{row.company_name || row.company_slug ||
      (row.company_id ? 'Company identifier configured' : 'Configuration required')}</dd></>}
    <dt>Configuration</dt><dd>{configured ? 'Configured' : 'Configuration required'}</dd>
    <dt>{taskOnly ? 'Public reachability' : 'Connection'}</dt><dd>{health}{check.checkedAt && ' · ' + new Date(check.checkedAt).toLocaleString()}</dd>
    <dt>{taskOnly ? 'Company credentials' : 'Authentication'}</dt><dd>{credentials}
      {taskOnly ? ' · Company access checked on the task board' : ' · Sign-in unverified'}</dd>
    <dt>Capabilities</dt><dd>{taskOnly && 'Task provider, no conversations. '}
      {capabilities.map(([name]) => name).join(', ') || 'Unknown'}</dd>
  </dl>
}
