/**
 * #1196 (shape) + #1783 (traffic) — shared remote health state.
 *
 * `RemoteSessionsPopup` probed health privately and died with its unmount.
 * This store owns the probes once, on a 60s interval (plus a manual refresh),
 * and every consumer — popup, rail rows, chat banner — reads the same map.
 * The CustomEvent mirrors the localStorage-pref pattern so components react
 * without a context provider.
 *
 * #1783: one write per tick, whatever the remote count.
 *
 * `POST /v1/remotes/<id>/health/` takes a single id, and a 60s tick over N
 * remotes is therefore N writes against a DRF write throttle of 1/minute.
 * Measured: ~290k requests to that endpoint in a day, and a `Too many requests
 * — the server is busy` toast every tick. So the poll no longer uses that route
 * at all: it asks `POST /v1/seats/health` — already batch-shaped, already
 * probing `kind: "remote"` through the same `remotes.check_health`, and cached
 * server-side for a minute — with every tracked id in ONE body. The per-id
 * route survives for the deliberate single "test this remote" click in
 * Settings; a poll is not that.
 *
 * The rules below are all load-bearing, and each one exists because of a
 * measured failure:
 *  - `startRemoteHealthPolling` re-probes only when a caller has just ADDED ids
 *    to its own list (#1196). The rail rebuilds its id list on every `remotes`
 *    poll and the chat pane rebuilds one on every remote switch; re-probing per
 *    call turned each rebuild into a fresh volley. An unchanged list costs
 *    nothing, and that invariant is unchanged by batching.
 *  - a tick landing while a request is in flight is DROPPED, not queued. The
 *    next tick is 60s away; queueing is a busy loop, and a busy loop is what
 *    the throttle report was recording.
 *  - a 429 SHUTS THE GATE until the server's own `Retry-After` is up (#1783).
 *    Retrying into a throttle is what produced the toast loop, and a poll is
 *    the one caller that can afford to be quiet.
 *
 * Honesty rules, unchanged in spirit from the per-id version and sharpened by
 * the batch: a verdict is only written when the server actually said something
 * about THAT remote. A failed or throttled batch request says nothing about any
 * remote, so every last verdict stands rather than the rail lighting up every
 * offline dot because the server was busy.
 */
import { probeRemoteHealthBatch, type SeatHealthInventory, type SeatHealthRow } from './api/seatHealth'
import { createThrottleGate } from './healthThrottle'
import { isThrottleError, type RemoteConnection } from './api'

export type RemoteHealthStatus = 'pending' | 'ok' | 'failed' | 'unconfigured'

export interface RemoteHealthObservation {
  /** Last definitive verdict: existing routing-facing readers retain it. */
  readonly status: RemoteHealthStatus
  /** Latest response, including an explicit no-answer response. */
  readonly latestStatus: RemoteHealthStatus
  /** Server observation clock, epoch ms. Never the time a cached row arrived. */
  readonly checkedAt: number | null
  /** Last successful observation in this browser session; not durable history. */
  readonly lastSeenAt: number | null
  /** Normalized live agent inventory for the latest healthy observation, or null. */
  readonly inventory: SeatHealthInventory | null
}

export const REMOTE_HEALTH_CHANGED_EVENT = 'swarm:remote-health-changed'
const POLL_INTERVAL_MS = 60_000
/** Small server-vs-browser clock skew must not degrade fresh observations to Unknown. */
export const MAX_FUTURE_CLOCK_SKEW_MS = 30_000

/**
 * `check_health` gap codes for the two "nothing was probed" short-circuits,
 * carried through the seat batch row as `gap` (#1783). A remote in one of these
 * states has no instance to reach, so it must never be folded into `failed` —
 * the honest rendering is "not configured", and `isRemoteOffline` deliberately
 * stays false for them.
 */
export const UNCONFIGURED_GAPS = new Set([
  'remote_not_added',
  'remote_base_url_placeholder',
])

/**
 * `MAX_BATCH` in `swarm/core/seat_health.py` truncates the `seats` array
 * without saying so. A rail longer than this is split across requests rather
 * than have its tail silently unprobed for ever — the same trade the seat
 * store makes. At any realistic remote count this is one write per tick.
 */
const BACKEND_MAX_BATCH = 60

type StoredObservation = RemoteHealthObservation & {
  configurationKey?: string
  configurationPresent?: boolean
  generation: number
  /** A newly requested batch may still return the previous config's cache. */
  observationsAfter?: number
}
const status = new Map<string, StoredObservation>()
/**
 * #1876 — remote id → harness kind, exactly as the SERVER resolved it.
 *
 * The store is written by remote INSTANCE id (that is what the seat batch is
 * asked for, and what a rail remote row reads), but an agent row and a pinned
 * agent tile only know the harness KIND — that is all a `Blueprint` carries.
 * Those two readers used to ask with the kind and land on whichever instance
 * happened to be keyed by that string, which for `trueforge` is the healthy
 * the first instance seat while `trueforge-2` (the second instance) was refusing TCP: a genuine
 * outage hidden behind its sibling, the one failure an operator cannot recover
 * from. `nemohermes` never landed on any key at all.
 *
 * The kind is server-resolved on purpose. Nothing in the SPA can derive it: a
 * remote id does not carry its kind, and guessing one from an id's shape is how
 * `nemohermes` would have been filed under itself.
 */
const remoteKinds = new Map<string, string>()
/**
 * Who asked for a poll, and which ids each of them currently wants. Scoped per
 * owner so the rail unmounting cannot silently stop the chat pane's poll (and
 * vice versa) — two surfaces with different lifetimes, one shared interval.
 * The interval runs while at least one owner remains.
 */
const owners = new Map<string, Set<string>>()
/** The default owner, for callers that hold no lifetime of their own. */
const DEFAULT_OWNER = 'default'
let timer: ReturnType<typeof setInterval> | null = null
/** A batch is in flight — a tick landing now is dropped, not queued. */
let inFlight = false
/** True when polling gained new remote IDs while a batch was already in flight. */
let pendingResend = false
/** #1783: shut until the throttle window frees. See `lib/healthThrottle`. */
const throttle = createThrottleGate()

/**
 * The transport, behind a seam so a test can drive verdicts without a network.
 * (Same reason as the seat store's seam: module-mocking the store's own API
 * module is brittle because store and API module share a basename.)
 */
type RemoteProber = (ids: string[]) => Promise<SeatHealthRow[]>

const defaultProber: RemoteProber = (ids) => probeRemoteHealthBatch(ids)

let prober: RemoteProber = defaultProber

/** Test hook: replace the transport, and get the default back to restore it. */
export function __setRemoteHealthProber(next: RemoteProber | null): void {
  prober = next || defaultProber
}

function emit(): void {
  try {
    window.dispatchEvent(new CustomEvent(REMOTE_HEALTH_CHANGED_EVENT))
  } catch {
    /* non-browser (tests) */
  }
}

/** Only observable transport/configuration fields, not labels or agent lists. */
function configurationKey(remote: RemoteConnection): string {
  return JSON.stringify([
    remote.kind, remote.base_url, remote.health_path, remote.version_path,
    remote.configured, remote.base_url_placeholder, remote.transport, remote.herdr_mode,
    remote.ssh_host, remote.ssh_user, remote.ssh_port, remote.ssh_identity_env, remote.ssh_agent,
    remote.api_key_env, remote.api_key_set, remote.cookie_set, remote.model, remote.hop_model,
  ])
}

function parseCount(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  return undefined
}

function parseInventory(raw: unknown): SeatHealthInventory | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.complete !== 'boolean') return null
  const total = parseCount(record.total)
  const active = parseCount(record.active)
  const idle = parseCount(record.idle)
  const attention = parseCount(record.attention)
  if (total === undefined || active === undefined || idle === undefined || attention === undefined) {
    return null
  }
  if (record.complete && (total === null || active === null || idle === null || attention === null)) {
    return null
  }
  const scope = typeof record.scope === 'string' ? record.scope.trim().slice(0, 64) : ''
  const reason = typeof record.reason === 'string' ? record.reason.trim().slice(0, 128) : ''
  return {
    total: record.complete ? total : null,
    active: record.complete ? active : null,
    idle: record.complete ? idle : null,
    attention: record.complete ? attention : null,
    complete: record.complete,
    ...(scope ? { scope } : {}),
    ...(reason ? { reason } : {}),
  }
}

function sameInventory(a: SeatHealthInventory | null, b: SeatHealthInventory | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.total === b.total &&
    a.active === b.active &&
    a.idle === b.idle &&
    a.attention === b.attention &&
    a.complete === b.complete &&
    (a.scope ?? '') === (b.scope ?? '') &&
    (a.reason ?? '') === (b.reason ?? '')
  )
}

/**
 * Bind observation history to the current configured instances. Call only with
 * a successfully read complete configured catalog, never a loading/error empty
 * fallback. The key stays private in the existing map; no second registry or
 * poll is created. A tombstone's generation rejects requests from before a
 * removal, including when the same ID is later reused for another instance.
 */
export function syncRemoteHealthConfigurations(remotes: readonly RemoteConnection[]): void {
  let changed = false
  const present = new Set<string>()
  for (const remote of remotes) {
    const id = typeof remote?.id === 'string' ? remote.id.trim() : ''
    if (!id) continue
    present.add(id)
    const key = configurationKey(remote)
    const previous = status.get(id)
    if (previous?.configurationKey === key && previous.configurationPresent === true) continue
    const firstBinding = previous?.configurationKey === undefined
    if (firstBinding) {
      // The app rail may already have completed or started a poll when Fleet's
      // first catalog lands. Adopt valid shared observations rather than wiping them.
      status.set(id, {
        status: previous?.status ?? 'pending',
        latestStatus: previous?.latestStatus ?? 'pending',
        checkedAt: previous?.checkedAt ?? null,
        lastSeenAt: previous?.lastSeenAt ?? null,
        inventory: previous?.inventory ?? null,
        configurationKey: key,
        configurationPresent: true,
        generation: previous?.generation ?? 0,
        observationsAfter: undefined,
      })
      changed = true
      continue
    }
    status.set(id, {
      status: 'pending', latestStatus: 'pending', checkedAt: null, lastSeenAt: null, inventory: null,
      configurationKey: key, configurationPresent: true,
      generation: previous.generation + 1,
      observationsAfter: Math.max(Date.now(), previous.checkedAt ?? 0),
    })
    remoteKinds.delete(id)
    changed = true
  }
  for (const [id, previous] of status) {
    if (previous.configurationKey === undefined || previous.configurationPresent === false || present.has(id)) continue
    status.set(id, {
      ...previous, status: 'pending', latestStatus: 'pending', checkedAt: null, lastSeenAt: null, inventory: null,
      configurationPresent: false, generation: previous.generation + 1,
      observationsAfter: Math.max(Date.now(), previous.checkedAt ?? 0),
    })
    remoteKinds.delete(id)
    changed = true
  }
  if (changed) emit()
}

/** Ephemeral request context, held only until that one request completes. */
function requestGenerations(ids: string[]): Map<string, number> {
  return new Map(ids.map((id) => [id, status.get(id)?.generation ?? 0]))
}

/** `every id any owner currently wants`, de-duplicated across owners. */
function trackedIds(): string[] {
  const all = new Set<string>()
  for (const ids of owners.values()) {
    for (const id of ids) all.add(id)
  }
  return Array.from(all)
}

/** One request per `BACKEND_MAX_BATCH` ids. */
function toRequests(ids: string[]): string[][] {
  const parts: string[][] = []
  for (let i = 0; i < ids.length; i += BACKEND_MAX_BATCH) {
    parts.push(ids.slice(i, i + BACKEND_MAX_BATCH))
  }
  return parts
}

/**
 * The verdict for one remote seat row, or `null` when the row says nothing
 * about it.
 *
 * `unknown` is the ABSENCE of an answer, not a verdict: it is what a capped-out
 * CLI seat, an unrecognised kind, a probe that raised, and a deliberately
 * skipped seat all report. A remote that was never configured is the one
 * `unknown` case with a positive claim behind it, and it says so with a `gap`
 * code — so it becomes `unconfigured`, and every other `unknown` leaves the
 * last verdict alone. Marking a whole remote fleet offline because our own
 * probe crashed is the exact lie the `⚠ broken` badge must not tell.
 */
function verdictFor(row: SeatHealthRow): RemoteHealthStatus | null {
  const id = (row?.seat_id || '').trim()
  if (!id) return null
  if (row.state === 'ok') return 'ok'
  if (row.state === 'broken') return 'failed'
  const gap = (row.gap || '').trim()
  if (UNCONFIGURED_GAPS.has(gap)) return 'unconfigured'
  return null
}

let probeSeq = 0
let lastThrottleSeq = 0
const lastAppliedSeq = new Map<string, number>()

function applyRows(rows: SeatHealthRow[], seq: number, generations: ReadonlyMap<string, number>): void {
  let changed = false
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = typeof row?.seat_id === 'string' ? row.seat_id.trim() : ''
    if (!id) continue
    const previous = status.get(id)
    if (!generations.has(id) || generations.get(id) !== (previous?.generation ?? 0)) continue
    // Ordering protects the whole observation, including kind and no-answer
    // rows. A slow poll must not overwrite a newer deliberate retry's metadata.
    const prevSeq = seq !== undefined ? (lastAppliedSeq.get(id) ?? 0) : 0
    if (seq !== undefined && seq < prevSeq) continue
    const checkedAt = typeof row.checked_at === 'number' && Number.isFinite(row.checked_at) && row.checked_at > 0 && row.checked_at <= Math.min(Date.now() + MAX_FUTURE_CLOCK_SKEW_MS, 8_640_000_000_000_000)
      ? row.checked_at : null
    // Server seat health caches by kind + ID. A request begun after replacing
    // an endpoint can still receive the old endpoint's cached observation.
    if (previous?.observationsAfter !== undefined && (checkedAt === null || checkedAt <= previous.observationsAfter)) continue
    const kind = typeof row?.remote_kind === 'string' ? row.remote_kind.trim() : ''
    const priorKind = remoteKinds.get(id)
    const kindChanged = Boolean(kind && priorKind && kind !== priorKind)
    // A cache can return an older observation on a newer request. It does not
    // make that observation fresher, nor may it regress the current metadata.
    if (checkedAt !== null && previous?.checkedAt != null && checkedAt < previous.checkedAt) continue
    if (seq !== undefined) {
      lastAppliedSeq.set(id, seq)
    }
    let next: RemoteHealthStatus | null = null
    try {
      next = verdictFor(row)
    } catch {
      /* one unusable row must not cost the batch its other verdicts */
    }
    // Recorded whether or not the row carried a verdict: the kind describes the
    // SEAT, not this tick's answer, and a later `unknown` row must not erase
    // what the server already told us the seat is.
    if (kind && remoteKinds.get(id) !== kind) {
      remoteKinds.set(id, kind)
      changed = true
    }
    const priorSuccess = kindChanged ? null : previous?.lastSeenAt ?? null
    const observation: StoredObservation = {
      configurationKey: previous?.configurationKey,
      configurationPresent: previous?.configurationPresent,
      generation: previous?.generation ?? 0,
      observationsAfter: previous?.observationsAfter,
      status: next ?? (kindChanged ? 'pending' : previous?.status) ?? 'pending',
      latestStatus: next ?? 'pending',
      checkedAt,
      // A different existing owner may deliberately probe a recreated ID
      // before Fleet reads its new config. Keep that routing verdict usable,
      // but no scoped history survives a removed configuration.
      lastSeenAt: previous?.configurationPresent === false ? null : next === 'ok' && checkedAt !== null
        ? Math.max(priorSuccess ?? 0, checkedAt)
        : priorSuccess,
      inventory: previous?.configurationPresent === false || next !== 'ok' || checkedAt === null
        ? null
        : parseInventory(row.inventory),
    }
    if (previous?.status === observation.status && previous.latestStatus === observation.latestStatus &&
        previous.checkedAt === observation.checkedAt && previous.lastSeenAt === observation.lastSeenAt &&
        sameInventory(previous.inventory, observation.inventory)) continue
    status.set(id, observation)
    changed = true
  }
  if (changed) emit()
}

/**
 * Send one batch for `ids`, in as few writes as the backend cap allows.
 *
 * The ONLY place this store talks to the network. A tick that lands while a
 * batch is in flight, or while the throttle gate is shut, costs nothing: both
 * are dropped, never queued, and the ids are simply picked up by the next tick
 * (or the one after `Retry-After`).
 */
function send(ids: string[]): void {
  if (ids.length === 0) return
  if (throttle.paused()) return
  if (inFlight || retryInFlight.size > 0) return
  inFlight = true
  const seq = ++probeSeq
  const generations = requestGenerations(ids)
  const parts = toRequests(ids)
  Promise.all(
    parts.map((part) => {
      let pending: Promise<SeatHealthRow[]>
      try {
        pending = Promise.resolve(prober(part))
      } catch {
        // A transport that throws synchronously must not wedge the interval.
        return Promise.resolve({ throttled: false, rows: [] as SeatHealthRow[] })
      }
      // Per-request isolation: one failed request must not cost the others
      // their verdicts, and a 429 on one of them is recorded, not thrown away.
      return pending.then(
        (rows) => ({ throttled: false, rows: Array.isArray(rows) ? rows : [] }),
        (err: unknown) => {
          const throttled = isThrottleError(err)
          if (throttled) {
            lastThrottleSeq = Math.max(lastThrottleSeq, seq)
            throttle.note(err)
          }
          return { throttled, rows: [] as SeatHealthRow[] }
        },
      )
    }),
  )
    .then((batches) => {
      // A split batch is the only way two parts race here, and a success must
      // not un-shut a gate the other part or a newer call just closed.
      if (batches.every((b) => !b.throttled) && seq >= lastThrottleSeq) throttle.noteSuccess()
      for (const batch of batches) applyRows(batch.rows, seq, generations)
    })
    .catch(() => {
      // A failed status poll is not proof any remote is down. Every last
      // verdict is left alone rather than announcing an offline fleet.
    })
    .finally(() => {
      inFlight = false
      if (pendingResend) {
        pendingResend = false
        if (!throttle.paused() && trackedIds().length > 0) {
          probeTracked()
        }
      }
    })
}

/**
 * One poll tick: the whole tracked set, in one write. The source is the owners'
 * lists rather than `status`, so a remote the operator can see is polled
 * whether or not its last verdict ever landed.
 */
function probeTracked(): void {
  send(trackedIds())
}

const retryInFlight = new Map<string, Promise<RemoteHealthStatus>>()

/** Explicit single-remote health retry using the existing batch health endpoint. */
export function retryRemoteHealth(remoteId: string): Promise<RemoteHealthStatus> {
  const id = (remoteId || "").trim()
  if (!id) return Promise.resolve("pending")
  const existing = retryInFlight.get(id)
  if (existing) return existing
  if (throttle.paused()) {
    return Promise.reject(new Error('Health check paused — server busy; try again shortly'))
  }
  const seq = ++probeSeq
  const generations = requestGenerations([id])
  let pending: Promise<SeatHealthRow[]>
  try {
    pending = Promise.resolve(prober([id]))
  } catch (err) {
    pending = Promise.reject(err)
  }
  const p = pending
    .then(
      (rows) => {
        if (seq >= lastThrottleSeq) throttle.noteSuccess()
        applyRows(Array.isArray(rows) ? rows : [], seq, generations)
        return remoteHealthStatus(id)
      },
      (err: unknown) => {
        if (isThrottleError(err)) {
          lastThrottleSeq = Math.max(lastThrottleSeq, seq)
          throttle.note(err)
        }
        throw err
      },
    )
    .finally(() => {
      if (retryInFlight.get(id) === p) retryInFlight.delete(id)
    })
  retryInFlight.set(id, p)
  return p
}

export function remoteHealthStatus(remoteId: string): RemoteHealthStatus {
  return status.get(remoteId)?.status ?? 'pending'
}

/** Observation metadata for displays that must distinguish current from cached. */
export function remoteHealthObservation(remoteId: string, configuration?: RemoteConnection): RemoteHealthObservation {
  const observation = status.get(remoteId)
  const matches = !configuration || (observation?.configurationPresent === true && observation.configurationKey === configurationKey(configuration))
  return observation && matches ? {
    status: observation.status, latestStatus: observation.latestStatus,
    checkedAt: observation.checkedAt, lastSeenAt: observation.lastSeenAt,
    inventory: observation.inventory,
  } : {
    status: 'pending', latestStatus: 'pending', checkedAt: null, lastSeenAt: null, inventory: null,
  }
}

export function isRemoteOffline(remoteId: string): boolean {
  return remoteHealthStatus(remoteId) === 'failed'
}

/**
 * #1876 — the kind-scoped read, for surfaces that hold only a harness KIND.
 *
 * An agent row and a pinned agent tile are the two places that know an agent
 * talks to "some `trueforge`" without knowing which instance. It is offline
 * when ANY configured instance of that kind is offline: a surface that cannot
 * say which instance it means cannot claim the seat is reachable while a sibling
 * of the same kind is refusing TCP. Every instance healthy — or none of them
 * ever probed, or all of them unconfigured — reads online, so this is an
 * aggregate over real evidence and not a wider badge.
 *
 * Deliberately separate from `isRemoteOffline`, which stays instance-scoped: a
 * healthy seat must not inherit a sibling's outage, and the rail remote row
 * knows its instance id.
 */
export function isRemoteKindOffline(kind: string): boolean {
  const wanted = (kind || '').trim().toLowerCase()
  if (!wanted) return false
  for (const [id, state] of status) {
    if (state.status !== 'failed') continue
    // A remote whose id IS its kind is trivially an instance of that kind, so
    // the read still answers before the server's first row lands.
    const resolved = (remoteKinds.get(id) || id).trim().toLowerCase()
    if (resolved === wanted) return true
  }
  return false
}

/** True when the seat has no instance to talk to — "not configured", not "down". */
export function isRemoteUnconfigured(remoteId: string): boolean {
  return remoteHealthStatus(remoteId) === 'unconfigured'
}

export function remoteHealthSnapshot(): Record<string, RemoteHealthStatus> {
  // Preserve the legacy snapshot: unknown-only observations did not add a
  // definitive verdict, even though their metadata now belongs to this store.
  return Object.fromEntries(Array.from(status).filter(([, row]) => row.status !== 'pending').map(([id, row]) => [id, row.status]))
}

/**
 * Probe the given remotes now, whatever the poll is doing. No-op while a batch
 * is in flight or while the throttle gate is shut (#1783: no dig-while-429).
 * This is the explicit "refresh" path and deliberately does NOT change what
 * the poll tracks.
 */
export function refreshRemoteHealth(remoteIds: string[]): void {
  const ids = Array.from(new Set((remoteIds || []).filter(Boolean)))
  send(ids)
}

/**
 * Publish the remotes an owner wants, and keep polling them.
 *
 * Whether to re-probe is decided by what changed in that owner's LIST, not by
 * the caller's array identity: only ids this owner has just ADDED are probed.
 * A fresh owner — its first call, or a remount after a stop — probes once,
 * because that is a new subscription rather than a rail rebuild.
 *
 * The immediate verdict for a newly added id is one write for the WHOLE
 * tracked set, not a write for the new id: the batch is the unit of traffic
 * here, and a second write would be the amplification this replaced.
 */
export function startRemoteHealthPolling(
  remoteIds: string[],
  owner: string = DEFAULT_OWNER,
): void {
  const ids = Array.from(new Set((remoteIds || []).filter(Boolean)))
  const previous = owners.get(owner)
  const added = previous ? ids.filter((id) => !previous.has(id)) : ids
  owners.set(owner, new Set(ids))
  if (timer == null && typeof window !== 'undefined') {
    timer = setInterval(probeTracked, POLL_INTERVAL_MS)
  }
  // A new remote, or a new subscription, gets an immediate verdict; a rebuild
  // carrying the same ids spends no traffic at all.
  if (added.length > 0) {
    if (inFlight) pendingResend = true
    probeTracked()
  }
}

/**
 * Release one owner's demand. The shared interval stops only when the LAST
 * owner lets go, so one surface unmounting cannot starve another.
 */
export function stopRemoteHealthPolling(owner: string = DEFAULT_OWNER): void {
  owners.delete(owner)
  if (owners.size === 0 && timer != null) {
    clearInterval(timer)
    timer = null
  }
}

/** Test-only: the store is a singleton, so suites need a clean slate. */
export function __resetRemoteHealthForTests(): void {
  owners.clear()
  if (timer != null) {
    clearInterval(timer)
    timer = null
  }
  status.clear()
  remoteKinds.clear()
  retryInFlight.clear()
  lastAppliedSeq.clear()
  probeSeq = 0
  lastThrottleSeq = 0
  inFlight = false
  pendingResend = false
  throttle.noteSuccess()
}
