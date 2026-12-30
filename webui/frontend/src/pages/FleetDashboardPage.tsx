import FleetRoster from './FleetRoster'
import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation } from 'react-router-dom'
import { ArrowRight, Clock3, RefreshCw, Server, Settings2 } from 'lucide-react'
import { fetchCliAgents, fetchLlmProfiles, fetchRemotes } from '../lib/api'
import {
  REMOTE_HEALTH_CHANGED_EVENT, refreshRemoteHealth, remoteHealthObservation,
  startRemoteHealthPolling, stopRemoteHealthPolling, syncRemoteHealthConfigurations,
} from '../lib/remoteHealth'
import {
  fleetConfiguredRemotes, fleetProviders, fleetProviderStatus,
  type FleetProviderKind, type FleetProviderState, type FleetProviderStatus, type FleetProviderTile,
} from './fleetModel'
import { isSendEligible, isHerdrNativeEligible } from '../lib/remotes'

const OWNER = 'fleet-dashboard'
const kindLabels: Record<FleetProviderKind, string> = {
  api: 'API connection', cli: 'CLI runtime', remote: 'Remote runtime',
}
const statusClasses: Record<FleetProviderState, string> = {
  online: 'border-success/30 bg-success/10 text-success',
  offline: 'border-error/30 bg-error/10 text-error',
  'checked-ok': 'border-success/30 bg-success/10 text-success',
  'checked-failed': 'border-error/30 bg-error/10 text-error',
  'checked-warning': 'border-warning/30 bg-warning/10 text-warning',
  unconfigured: 'border-base-300 bg-base-300/30 text-base-content/70',
  unknown: 'border-base-300 bg-base-300/30 text-base-content/70',
  stale: 'border-base-300 bg-base-300/30 text-base-content/70',
  disabled: 'border-base-300 bg-base-300/30 text-base-content/70',
}
const settingsSections: Record<FleetProviderKind, string> = {
  api: 'llm-profiles', cli: 'cli-agents', remote: 'remotes',
}
const controlClass = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-base-300 px-3 py-2 text-sm font-medium hover:bg-base-300/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary'

function ObservationTime({ value }: { value: number | null }) {
  return value === null ? <>Unknown</> : <time dateTime={new Date(value).toISOString()}>{new Date(value).toLocaleString()}</time>
}

function ProviderCard({ tile, health }: { tile: FleetProviderTile; health: FleetProviderStatus }) {
  const nativeTerminal = tile.kind === 'remote' && isHerdrNativeEligible(tile.remote)
  const opensChat = tile.kind === 'remote' && (nativeTerminal || (tile.remote.capabilities?.send === true && isSendEligible(tile.remote))) &&
    tile.remote.configured !== false && tile.remote.base_url_placeholder !== true
  const lastSeenLabel = health.lastSeenScope === 'session'
    ? 'Last seen (this session)' : health.lastSeenScope === 'saved' ? 'Last successful check' : 'Last seen'
  return (
    <article
      data-testid="provider-tile" data-provider-id={tile.id} data-provider-kind={tile.kind} data-provider-status={health.state}
      aria-label={tile.title}
      className="min-w-0 rounded-2xl border border-base-300/80 bg-base-200/60 p-4 shadow-sm sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
            <Server aria-hidden="true" className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h2 className="break-words text-base font-semibold">{tile.title}</h2>
            <p className="text-xs text-base-content/60">{kindLabels[tile.kind]}</p>
          </div>
        </div>
        <span className={`max-w-full rounded-full border px-2.5 py-1 text-xs font-medium ${statusClasses[health.state]}`}>
          {health.label}
        </span>
      </div>
      <p className="mt-4 text-sm text-base-content/70">{health.detail}</p>
      <dl className="mt-4 space-y-3 border-t border-base-300/70 pt-4 text-sm">
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
          <dt className="text-base-content/60">Last checked</dt>
          <dd className="break-words"><ObservationTime value={health.checkedAt} /></dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
          <dt className="text-base-content/60">{lastSeenLabel}</dt>
          <dd className="break-words"><ObservationTime value={health.lastSeenAt} /></dd>
        </div>
        <div className="grid grid-cols-2 gap-3 rounded-xl bg-base-100/50 p-3">
          <div className="col-span-2"><dt className="text-xs text-base-content/60">Total agents</dt><dd className="mt-1 font-medium">{health.totalAgents ?? 'Unknown'}</dd></div>
          <div><dt className="text-xs text-base-content/60">Active agents</dt><dd className="mt-1 font-medium">{health.activeAgents ?? 'Unknown'}</dd></div>
          <div><dt className="text-xs text-base-content/60">Idle agents</dt><dd className="mt-1 font-medium">{health.idleAgents ?? 'Unknown'}</dd></div>
        </div>
        {health.attentionAgents !== null && health.attentionAgents > 0 && (
          <div className="flex flex-wrap justify-between gap-3">
            <dt className="text-base-content/60">Needs attention</dt>
            <dd className="font-medium text-warning">{health.attentionAgents}</dd>
          </div>
        )}
        {health.state === 'online' && !health.inventoryComplete && health.inventoryReason && (
          <div className="flex flex-wrap justify-between gap-3">
            <dt className="text-base-content/60">Agent inventory</dt>
            <dd className="text-base-content/70">Incomplete ({health.inventoryReason})</dd>
          </div>
        )}
        {tile.configuredBindings !== null && (
          <div className="flex flex-wrap justify-between gap-3">
            <dt className="text-base-content/60">Configured bindings</dt><dd>{tile.configuredBindings}</dd>
          </div>
        )}
        {tile.kind === 'remote' && tile.remote.host_label?.trim() && (
          <div className="flex flex-wrap justify-between gap-3">
            <dt className="text-base-content/60">Host</dt><dd className="min-w-0 break-words">{tile.remote.host_label}</dd>
          </div>
        )}
        {tile.kind === 'remote' && <>
          <div className="flex flex-wrap justify-between gap-3"><dt className="text-base-content/60">Agent catalog</dt><dd>{tile.remote.capabilities?.list === true ? 'Advertised' : 'Not advertised'}</dd></div>
          <div className="flex flex-wrap justify-between gap-3"><dt className="text-base-content/60">Task dispatch</dt><dd>{tile.remote.capabilities?.send === true ? 'Advertised' : 'Not advertised'}</dd></div>
        </>}
      </dl>
      {tile.kind === 'remote' && !isHerdrNativeEligible(tile.remote) && <FleetRoster remote={tile.remote} />}
      <div className="mt-5 flex flex-wrap gap-2">
        {opensChat && (
          <Link to={`/chat?remote=${encodeURIComponent(tile.sourceId)}`} className={`${controlClass} flex-1 bg-base-300/30`} aria-label={nativeTerminal?`Open ${tile.title} terminal`:`Open ${tile.title} in chat`}>
            {nativeTerminal?'Open terminal':'Open in chat'} <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          </Link>
        )}
        <Link to={`/chat?settings-section=${settingsSections[tile.kind]}`} className={`${controlClass} ${opensChat ? '' : 'flex-1'}`} aria-label={`Manage ${tile.title} in settings`}>
          <Settings2 className="h-4 w-4 shrink-0" aria-hidden="true" /> Settings
        </Link>
      </div>
    </article>
  )
}

export default function FleetDashboardPage() {
  // Reuse the Settings/query owners. API health here is persisted metadata:
  // adding API IDs to seat health would run inference merely by opening `/`.
  const llm = useQuery({ queryKey: ['llm-profiles'], queryFn: fetchLlmProfiles, retry: false, refetchOnWindowFocus: false })
  const clis = useQuery({ queryKey: ['cli-agents'], queryFn: fetchCliAgents, retry: false, refetchOnWindowFocus: false })
  const remotes = useQuery({ queryKey: ['remotes-list'], queryFn: fetchRemotes, retry: false, refetchOnWindowFocus: false })
  const tiles = useMemo(() => fleetProviders(llm.data, clis.data, remotes.data), [llm.data, clis.data, remotes.data])
  const configuredRemotes = useMemo(() => fleetConfiguredRemotes(remotes.data), [remotes.data])
  const remoteIdsKey = JSON.stringify(configuredRemotes.map((remote) => remote.id.trim()))
  const [nowMs, setNowMs] = useState(Date.now)
  const [, setHealthRevision] = useState(0)

  useEffect(() => {
    const changed = () => { setNowMs(Date.now()); setHealthRevision((revision) => revision + 1) }
    window.addEventListener(REMOTE_HEALTH_CHANGED_EVENT, changed)
    // Display clock only: old observations become Stale even if a network
    // failure leaves the shared store's routing-facing verdict unchanged.
    const clock = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => { window.removeEventListener(REMOTE_HEALTH_CHANGED_EVENT, changed); window.clearInterval(clock) }
  }, [])

  useEffect(() => {
    // A failed/loading read is not proof an instance was removed. Successful
    // config reads invalidate same-ID replacements before this page subscribes.
    if (remotes.data && !remotes.isError) syncRemoteHealthConfigurations(configuredRemotes)
  }, [configuredRemotes, remotes.data, remotes.isError])

  useEffect(() => {
    // probeRemoteHealthBatch hardcodes kind=remote. CLI/API IDs never enter it.
    const ids = JSON.parse(remoteIdsKey) as string[]
    if (ids.length > 0) startRemoteHealthPolling(ids, OWNER)
    return () => stopRemoteHealthPolling(OWNER)
  }, [remoteIdsKey])

  const loading = llm.isPending || clis.isPending || remotes.isPending
  const fetching = llm.isFetching || clis.isFetching || remotes.isFetching
  const failed = [llm.isError && 'API connections', clis.isError && 'CLI runtimes', remotes.isError && 'remote runtimes'].filter(Boolean)
  function refresh() {
    // Read catalogs and refresh only safe shared remote health. No selection,
    // provider probe, draft, route or conversation is modified by observation.
    void llm.refetch()
    void clis.refetch()
    void remotes.refetch()
    refreshRemoteHealth(JSON.parse(remoteIdsKey) as string[])
    setNowMs(Date.now())
  }

  const location = useLocation()
  const signInNext = `${location.pathname}${location.search}` || '/fleet'
  const signInHref = `/login/?next=${encodeURIComponent(signInNext)}`
  return (
    <div className="h-full min-w-0 overflow-y-auto bg-base-100 text-base-content" data-testid="fleet-dashboard">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 p-4 sm:p-6 lg:p-8">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold">Providers</h1>
            <p className="mt-2 max-w-3xl text-sm text-base-content/70">Your configured API connections, CLI runtimes and remote runtimes. Status is based on the observations shown on each tile.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={`${controlClass} disabled:opacity-50`} disabled={fetching} onClick={refresh}>
              <RefreshCw className={`h-4 w-4 ${fetching ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
            </button>
            <Link to="/chat" className={controlClass}>Open the default chat <ArrowRight className="h-4 w-4" aria-hidden="true" /></Link>
          </div>
        </header>

        <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm text-base-content/70" aria-label="Loaded provider counts">
          <span>{tiles.filter((tile) => tile.kind === 'api').length} API connections</span>
          <span>{tiles.filter((tile) => tile.kind === 'cli').length} CLI runtimes</span>
          <span>{tiles.filter((tile) => tile.kind === 'remote').length} remote runtimes</span>
        </div>
        {loading && <p className="flex items-center gap-2 text-sm text-base-content/70" role="status"><Clock3 className="h-4 w-4" aria-hidden="true" /> Loading configured providers…</p>}
        {failed.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-base-300 bg-base-200/50 p-4 text-sm text-base-content/80" role="status">
            <span>Could not load {failed.join(', ')}. The list may be incomplete. Check your sign-in and use Refresh to try again.</span>
            <a href={signInHref} className={controlClass}>Sign in</a>
          </div>
        )}
        {!loading && failed.length === 0 && tiles.length === 0 && (
          <section className="rounded-2xl border border-base-300 bg-base-200/50 p-5">
            <h2 className="font-semibold">No configured providers</h2>
            <p className="mt-2 text-sm text-base-content/70">Add a connection or runtime in Settings to include it here.</p>
            <Link to="/chat?settings-section=llm-profiles" className={`${controlClass} mt-4`}>Open provider settings</Link>
          </section>
        )}
        <section className="grid min-w-0 gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Configured providers">
          {tiles.map((tile) => <ProviderCard key={tile.id} tile={tile} health={fleetProviderStatus(tile, tile.kind === 'remote' ? remoteHealthObservation(tile.sourceId, tile.remote) : null, nowMs)} />)}
        </section>
        <footer className="rounded-xl border border-base-300/70 bg-base-200/30 px-5 py-4 text-xs leading-relaxed text-base-content/65">
          API tiles read saved checks; opening or refreshing this page does not test an API connection. Remote observations older than two minutes are marked Stale. Remote last-seen history lasts only for this browser session. Runtimes that report a complete live inventory show observed local active/idle counts while fresh; all other active and idle counts stay Unknown, and configured bindings remain separate.
        </footer>
      </div>
    </div>
  )
}
