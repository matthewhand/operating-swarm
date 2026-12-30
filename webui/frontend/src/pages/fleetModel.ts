import type { CliAgentsInfo, LlmProfile, LlmProfilesSettings, RemoteConnection, RemotesListResponse } from '../lib/api'
import { profileNamespace } from '../lib/llmProfiles'
import { MAX_FUTURE_CLOCK_SKEW_MS, type RemoteHealthObservation, type RemoteHealthStatus } from '../lib/remoteHealth'

/** Dashboard verdicts never infer "up" from an API catalog row alone. */
export type FleetVerdict = 'online' | 'offline' | 'unconfigured' | 'checking'

export function fleetVerdict(
  remote: RemoteConnection,
  health: RemoteHealthStatus,
): FleetVerdict {
  // The catalog describes the current configuration; a prior cached probe may
  // belong to a remote that has since been removed or given a placeholder URL.
  if (remote.base_url_placeholder === true || remote.configured === false) {
    return 'unconfigured'
  }
  if (health === 'ok') return 'online'
  if (health === 'failed') return 'offline'
  if (health === 'unconfigured') return 'unconfigured'
  return 'checking'
}

export function fleetRemotes(catalog: RemotesListResponse | undefined): RemoteConnection[] {
  if (!catalog) return []
  const rows = Array.isArray(catalog.data)
    ? catalog.data
    : Array.isArray(catalog.configured)
      ? catalog.configured
      : []
  return rows.filter((row): row is RemoteConnection =>
    Boolean(row && typeof row.id === 'string' && row.id.trim()),
  )
}

export function fleetCounts(verdicts: FleetVerdict[]) {
  return {
    total: verdicts.length,
    online: verdicts.filter((state) => state === 'online').length,
    offline: verdicts.filter((state) => state === 'offline').length,
    unconfigured: verdicts.filter((state) => state === 'unconfigured').length,
    checking: verdicts.filter((state) => state === 'checking').length,
  }
}

export type FleetProviderKind = 'api' | 'cli' | 'remote'
type ProviderTileBase = {
  /** Connection identity, never a vendor, model, endpoint or runtime kind. */
  id: string
  sourceId: string
  title: string
  configuredBindings: number | null
  /** The catalogs describe configuration, not a live agent inventory. */
  activeAgents: null
  idleAgents: null
}
export type FleetProviderTile = ProviderTileBase & (
  | { kind: 'api'; profile: LlmProfile; disabled: boolean }
  | { kind: 'cli' }
  | { kind: 'remote'; remote: RemoteConnection }
)

function nonempty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function apiConnectionId(profile: LlmProfile): string {
  if (profileNamespace(profile) !== 'api') return ''
  const declared = nonempty(profile.connection_id)
  if (declared) return declared
  const identity = nonempty(profile.connection_identity)
  const separator = identity.indexOf('::')
  if (separator > 0) return identity.slice(0, separator).trim()
  // A catalog-only model is not another configured connection. Current stored
  // records carry connection_id; retain older record rows without that field.
  if (profile.removable === false) return ''
  const source = nonempty(profile.source).toLowerCase()
  return profile.removable === true || typeof profile.enabled === 'boolean' || source === 'config' || !source
    ? nonempty(profile.id)
    : ''
}

function recordRank(profile: LlmProfile, connectionId: string): number {
  return (profile.id === connectionId ? 100 : 0) + (profile.removable === true ? 10 : 0) + (profile.health ? 1 : 0)
}

function bindingCount(rows: unknown): number | null {
  if (!Array.isArray(rows)) return null
  const ids = rows.map((row) => nonempty(row?.id)).filter(Boolean)
  return new Set(ids).size
}

export function fleetConfiguredRemotes(catalog: RemotesListResponse | null | undefined): RemoteConnection[] {
  const rows = Array.isArray(catalog?.configured)
    ? catalog.configured
    : (Array.isArray(catalog?.data) ? catalog.data.filter((row) => row?.configured === true) : [])
  const seen = new Set<string>()
  return rows.filter((row) => {
    const id = nonempty(row?.id)
    if (!id || seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/**
 * A view of the three existing configuration owners, not another provider
 * registry. No discovery, probing, storage or selection occurs here.
 */
export function fleetProviders(
  llm: Pick<LlmProfilesSettings, 'profiles' | 'disabled_profiles'> | null | undefined,
  clis: Pick<CliAgentsInfo, 'configured' | 'rail'> | null | undefined,
  remotes: RemotesListResponse | null | undefined,
): FleetProviderTile[] {
  const tiles: FleetProviderTile[] = []
  const connections = new Map<string, { profile: LlmProfile; hasEnabled: boolean }>()
  const profiles = Array.isArray(llm?.profiles) ? llm.profiles : []
  const disabled = Array.isArray(llm?.disabled_profiles) ? llm.disabled_profiles : []
  for (const [rows, switchedOff] of [[profiles, false], [disabled, true]] as const) {
    for (const profile of rows) {
      if (!profile || !nonempty(profile.id)) continue
      const id = apiConnectionId(profile)
      if (!id) continue
      const previous = connections.get(id)
      const rowEnabled = !switchedOff && profile.enabled !== false
      connections.set(id, {
        profile: previous && recordRank(previous.profile, id) >= recordRank(profile, id) ? previous.profile : profile,
        hasEnabled: Boolean(previous?.hasEnabled || rowEnabled),
      })
    }
  }
  for (const [id, { profile, hasEnabled }] of connections) {
    tiles.push({
      id: `api:${id}`, sourceId: id, kind: 'api', profile, disabled: !hasEnabled,
      title: profile.id === id || profile.removable === true ? nonempty(profile.name) || id : id,
      configuredBindings: Array.isArray(profile.dependents) ? profile.dependents.length : null,
      activeAgents: null, idleAgents: null,
    })
  }

  const seenClis = new Set<string>()
  for (const name of Array.isArray(clis?.configured) ? clis.configured : []) {
    const id = nonempty(name).toLowerCase()
    if (!id || seenClis.has(id)) continue
    seenClis.add(id)
    const bindings = Array.isArray(clis?.rail)
      ? clis.rail.filter((row) => row?.kind === 'cli' && nonempty(row.cli).toLowerCase() === id)
      : null
    tiles.push({
      id: `cli:${id}`, sourceId: id, kind: 'cli', title: nonempty(name),
      configuredBindings: bindingCount(bindings), activeAgents: null, idleAgents: null,
    })
  }

  // The explicit configured list is authoritative, including an empty list.
  // Keep fleetRemotes' older data-first semantics for its existing callers.
  for (const remote of fleetConfiguredRemotes(remotes)) {
    const id = nonempty(remote?.id)
    // RemotesListView attaches custom-blueprint bindings as `agents`. These
    // are explicitly labelled configuration; they are not runtime activity.
    const agents = (remote as RemoteConnection & { agents?: unknown }).agents
    tiles.push({
      id: `remote:${id}`, sourceId: id, kind: 'remote', remote,
      title: nonempty(remote.title) || nonempty(remote.label) || id,
      configuredBindings: bindingCount(agents), activeAgents: null, idleAgents: null,
    })
  }
  return tiles
}

export type FleetProviderState = 'online' | 'offline' | 'unconfigured' | 'unknown' | 'stale' | 'disabled' | 'checked-ok' | 'checked-failed' | 'checked-warning'
export interface FleetProviderStatus {
  state: FleetProviderState
  label: string
  detail: string
  checkedAt: number | null
  lastSeenAt: number | null
  lastSeenScope: 'session' | 'saved' | null
  activeAgents: number | null
  idleAgents: number | null
  totalAgents: number | null
  attentionAgents: number | null
  inventoryComplete: boolean
  inventoryScope: string | null
  inventoryReason: string | null
}

/** Two shared remote-poll intervals. A dated check is never timeless uptime. */
export const FLEET_HEALTH_FRESH_MS = 120_000
function validInstant(value: unknown, nowMs: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= Math.min(nowMs + MAX_FUTURE_CLOCK_SKEW_MS, 8_640_000_000_000_000) ? value : null
}
function datedState(checkedAt: number | null, nowMs: number): 'unknown' | 'stale' | null {
  if (checkedAt === null) return 'unknown'
  return nowMs - checkedAt > FLEET_HEALTH_FRESH_MS ? 'stale' : null
}

function validCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function fleetProviderStatus(
  tile: FleetProviderTile,
  observation: RemoteHealthObservation | null | undefined,
  nowMs: number,
): FleetProviderStatus {
  const unknown: FleetProviderStatus = {
    state: 'unknown', label: 'Unknown', detail: 'No current health observation is available.',
    checkedAt: null, lastSeenAt: null, lastSeenScope: null,
    totalAgents: null, activeAgents: null, idleAgents: null, attentionAgents: null,
    inventoryComplete: false, inventoryScope: null, inventoryReason: null,
  }
  if (tile.kind === 'cli') return { ...unknown, detail: 'Configured runtime; live health is not reported here.' }
  if (tile.kind === 'api') {
    const health = tile.profile.health
    const checkedAt = validInstant(health?.checked_at, nowMs)
    const saved = { checkedAt, lastSeenAt: health?.state === 'ok' ? checkedAt : null, lastSeenScope: 'saved' as const }
    if (tile.disabled) return { ...unknown, ...saved, state: 'disabled', label: 'Disabled', detail: 'This connection is switched off.' }
    if (health?.state === 'stale') return {
      ...unknown, checkedAt, state: 'stale', label: 'Stale', detail: 'The connection changed since its saved check.',
    }
    if (!health || health.state === 'not_checked') return { ...unknown, detail: 'No saved connection check. Opening this page does not run one.' }
    const dated = datedState(checkedAt, nowMs)
    if (dated) return {
      ...unknown, ...saved, state: dated, label: dated === 'stale' ? 'Stale' : 'Unknown',
      detail: dated === 'stale' ? 'The saved connection check is over two minutes old.' : 'The saved status has no usable observation time.',
    }
    if (health.state === 'ok') return { ...unknown, ...saved, state: 'checked-ok', label: 'Last check passed', detail: 'Saved connection check; no live inference was requested.' }
    if (health.state === 'error') return { ...unknown, ...saved, state: 'checked-failed', label: 'Last check failed', detail: 'The saved check could not use this connection.' }
    if (health.state === 'warn') return { ...unknown, ...saved, state: 'checked-warning', label: 'Last check warning', detail: 'The saved check reported a reachable connection with a limitation.' }
    return unknown
  }
  const checkedAt = validInstant(observation?.checkedAt, nowMs)
  const observed = { checkedAt, lastSeenAt: validInstant(observation?.lastSeenAt, nowMs), lastSeenScope: 'session' as const }
  if (tile.remote.configured === false || tile.remote.base_url_placeholder === true || observation?.latestStatus === 'unconfigured') {
    return { ...unknown, ...observed, state: 'unconfigured', label: 'Not configured', detail: 'This remote has no usable instance configured.' }
  }
  if (!observation || observation.latestStatus === 'pending') return { ...unknown, ...observed }
  const dated = datedState(checkedAt, nowMs)
  if (dated) return {
    ...unknown, ...observed, state: dated, label: dated === 'stale' ? 'Stale' : 'Unknown',
    detail: dated === 'stale' ? 'No fresh remote observation in the last two minutes.' : 'No usable observation time was reported.',
  }
  if (observation.latestStatus !== 'ok') {
    return { ...unknown, ...observed, state: 'offline', label: 'Unreachable', detail: 'The latest remote health observation failed.' }
  }
  const inv = observation.inventory
  if (!inv) {
    return { ...unknown, ...observed, state: 'online', label: 'Online', detail: 'The latest remote health observation succeeded.' }
  }
  const complete = inv.complete === true
  const inventoryScope = typeof inv.scope === 'string' && inv.scope.trim() ? inv.scope.trim() : null
  const inventoryReason = typeof inv.reason === 'string' && inv.reason.trim() ? inv.reason.trim() : null
  return {
    ...unknown,
    ...observed,
    state: 'online',
    label: 'Online',
    detail: 'The latest remote health observation succeeded.',
    totalAgents: complete ? validCount(inv.total) : null,
    activeAgents: complete ? validCount(inv.active) : null,
    idleAgents: complete ? validCount(inv.idle) : null,
    attentionAgents: complete ? validCount(inv.attention) : null,
    inventoryComplete: complete,
    inventoryScope,
    inventoryReason,
  }
}
