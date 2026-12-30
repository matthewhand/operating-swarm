import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ChevronDown } from 'lucide-react'
import { operateRemote, type RemoteConnection, type RemoteOperateResult } from '../lib/api'
import { isSendEligible, isHerdrNativeEligible } from '../lib/remotes'
import {
  fetchTrueForgeNavbarCatalog, isTrueForgeKind, remoteAgentsFromOperate,
  remoteListsAgents, remoteListsSessions, sessionsFromOperateResult,
} from '../lib/remoteSessions'
import { isOrcaKind } from '../lib/remotes'

type Entry = { id: string; label: string }
type Roster = { agents?: Entry[]; sessions?: Entry[] }

function readRoster(remote: RemoteConnection, result: RemoteOperateResult): Roster {
  const kind = (remote.kind || remote.id).trim().toLowerCase()
  // Some older adapters return the implementation ID for named connections.
  if (!result.ok || result.op !== 'list' || ![remote.id.trim().toLowerCase(), kind].includes(result.remote?.trim().toLowerCase())) throw new Error()
  const data = result.data
  if (!data || typeof data !== 'object') throw new Error()
  const body = data as Record<string, unknown>
  const roster: Roster = {}
  const agents = remoteListsAgents(remote)
  const sessions = remoteListsSessions(remote)
  // A flat list belongs to at most one picker. In particular, a successful
  // models call can mask a failed sessions call on a gateway.
  const flat = Array.isArray(data) ? data : body.data
  const bots = body.bots ?? body.agents ?? body.members ??
    (kind === 'rakazo' ? body.json : undefined) ??
    ((body.rows_are === 'agents' || (!sessions && body.rows_are !== 'sessions')) ? flat : undefined)
  if (agents && Array.isArray(bots)) {
    roster.agents = remoteAgentsFromOperate(bots, kind)
    if (bots.length && !roster.agents.length) delete roster.agents
  }
  const threads = body.sessions ?? ((body.rows_are === 'sessions' || (!agents && body.rows_are !== 'agents')) ? flat : undefined)
  if (sessions && threads && typeof threads === 'object') {
    const nested = threads as Record<string, unknown>
    const rows = Array.isArray(threads) ? threads : nested.data ?? nested.sessions ?? nested.items
    const parsed = sessionsFromOperateResult({ ...result, data: { sessions: threads } })
    if (parsed.length || (Array.isArray(rows) && !rows.length)) {
      roster.sessions = parsed.map(({ id, title }) => ({ id, label: title }))
    }
  }
  return roster
}

function Entries({ title, rows, remote, link }: {
  title: string; rows?: Entry[]; remote: RemoteConnection; link: boolean
}) {
  return <div>
    <h3 className="font-medium">{title}{rows && ' (' + rows.length + ')'}</h3>
    {!rows ? <p className="text-base-content/70">List unavailable</p> : rows.length === 0
      ? <p className="text-base-content/70">None returned</p>
      : <ul className="max-h-56 overflow-y-auto divide-y divide-base-300">
          {rows.map(({ id, label }) => <li key={id} className="break-words [overflow-wrap:anywhere]">
            {link
              ? <Link className="flex min-h-11 items-center text-primary underline underline-offset-2"
                  to={'/chat?' + new URLSearchParams({ remote: remote.id, session: id })}>{label}</Link>
              : <span className="block py-2">{label}</span>}
          </li>)}
        </ul>}
  </div>
}

function Inventory({ remote }: { remote: RemoteConnection }) {
  const id = useId()
  const [state, setState] = useState<'closed' | 'loading' | { error: string; unauth: boolean } | Roster>('closed')
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const cancelInFlight = useCallback(() => {
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
  }, [])
  useEffect(() => () => {
    cancelInFlight()
  }, [cancelInFlight])
  const open = state !== 'closed'
  async function load() {
    cancelInFlight()
    const seq = seqRef.current
    const controller = new AbortController()
    abortRef.current = controller
    setState('loading')
    try {
      const result = isTrueForgeKind(remote.kind || remote.id)
        ? await fetchTrueForgeNavbarCatalog(remote.id, { signal: controller.signal })
        : await operateRemote(remote.id, { op: 'list' }, { timeoutMs: 15000, signal: controller.signal })
      if (seq !== seqRef.current || controller.signal.aborted) return
      setState(readRoster(remote, result))
    } catch (err) {
      if (seq !== seqRef.current || controller.signal.aborted) return
      const msg = err instanceof Error && err.message.trim()
        ? err.message.trim()
        : 'Could not read the lists. Check access in Settings.'
      const status = (err as { status?: number } | null)?.status
      setState({ error: msg, unauth: status === 401 || status === 403 || /\b(401|403|sign in|unauthorized)\b/i.test(msg) })
    }
  }
  const canOpen = remote.capabilities?.send === true && isSendEligible(remote)
  return <div className="mt-4 rounded-xl border border-base-300 text-sm">
    <button type="button" aria-expanded={open} aria-controls={id}
      className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 text-left font-medium hover:bg-base-300/40"
      onClick={() => {
        if (open) {
          cancelInFlight()
          setState('closed')
        } else {
          void load()
        }
      }}>
      Agents and sessions <ChevronDown aria-hidden="true" className={open ? 'h-4 w-4 rotate-180' : 'h-4 w-4'} />
    </button>
    <div id={id} hidden={!open} className="space-y-3 px-3 pb-2">
      {state === 'loading' && <p role="status">Reading lists…</p>}
      {typeof state === 'object' && 'error' in state && (
        <p role="status" className="flex flex-wrap items-center gap-2">
          <span>{state.error}</span>
          {state.unauth && (
            <a className="text-primary underline" href="/login/?next=/fleet">Sign in</a>
          )}
        </p>
      )}
      {typeof state === 'object' && !('error' in state) && <>
        {remoteListsAgents(remote) && <Entries title="Agents" rows={state.agents} remote={remote}
          link={canOpen && !remoteListsSessions(remote)} />}
        {remoteListsSessions(remote) && <Entries title="Sessions" rows={state.sessions} remote={remote} link={canOpen} />}
        <p className="text-xs text-base-content/70">
          Names are a catalog of what this connection returned.
          {remoteListsSessions(remote)
            ? ' A session is how you resume it in chat.'
            : canOpen
              ? ' Open in chat resumes an entry. This connection does not list sessions.'
              : ' This connection cannot open a chat from here.'}
        </p>
      </>}
      {open && state !== 'loading' && <button type="button" className="min-h-11 text-primary underline" onClick={() => void load()}>Reload lists</button>}
    </div>
  </div>
}

/** No roster requests on page load. Discard the old result on connection changes. */
export default function FleetRoster({ remote }: { remote: RemoteConnection }) {
  if (remote.configured === false || remote.base_url_placeholder || !remote.capabilities?.list ||
      (!remoteListsAgents(remote) && !remoteListsSessions(remote)) ||
      isOrcaKind(remote.kind || remote.id) || isHerdrNativeEligible(remote)) return null
  return <Inventory remote={remote} key={JSON.stringify([
    remote.id,
    remote.kind,
    remote.base_url,
    remote.health_path,
    remote.version_path,
    remote.capabilities,
    remote.transport,
    remote.herdr_mode,
    remote.ssh_host,
    remote.ssh_user,
    remote.ssh_port,
    remote.ssh_agent,
    remote.ssh_identity_env,
    remote.api_key_env,
    remote.api_key_set,
    remote.cookie_set,
    remote.model,
  ])} />
}
