/**
 * Configured remotes for the AGENTS rail (REQ-68).
 *
 * Reads GET /v1/remotes/ only. Never health-probes or operate() — those hit
 * live LAN. Compatible with remotes opt-in (#384): default catalog rows
 * without agents stay off the rail.
 *
 * UI label for the omb kind is OpenMousBot, never OMB.
 */

import { parseStartedAt } from './avatarStack'
import { ApiThrottleError, coalescedRemotesFetch, isThrottleError } from './api'
import { humanizeRemoteAgentLabel } from './remoteAgentLabels' // #1876

export const REMOTES_URL = '/v1/remotes/'
/** Optional local fixture (no LAN). Checked before GET /v1/remotes/. */
export const REMOTES_FIXTURE_URL = '/remotes_catalog.json'
export const OPENMOUSBOT_LABEL = 'OpenMousBot'
export const OPENMOUSBOT_IDS = new Set(['omb', 'openmousbot', 'openmausbot'])

export interface RemoteAgent {
  id: string
  name: string
  role?: string
  started_at?: string
  startedAt?: number
  working?: boolean
  status?: 'running' | 'finished'
  snippet?: string
}

export interface RemoteEntry {
  id: string
  kind: string
  title: string
  base_url?: string
  /** UI-only group projection; route IDs remain exact native registrations. */
  profileIds?: string[]
  routeProfileId?: string
  configured: boolean
  /**
   * Server's combined answer: added *and* holding a probeable address. Optional
   * because the local `/remotes_catalog.json` fixture predates the field, and
   * because `false` for a server that does not send it must not be invented —
   * read it as "unknown" rather than "not configured".
   */
  usable?: boolean
  agents: RemoteAgent[]
  /**
   * Only the keys the SPA acts on are carried through: `agents` and `sessions`
   * gate the navbar pickers, `list` / `send` state the live verbs. Everything
   * else the server sends is dropped, including a stale `operate` from a
   * backend that still sends `operate` — the SPA has no computer-control
   * control to gate it on, so reading it would only be a lie waiting to be
   * believed.
   *
   * `agents` is the one key kept TRI-STATE, unlike its strict-boolean
   * siblings. Absent means "this server never said", and reading that as
   * `false` would take the Agents control away from every remote the moment an
   * older backend answers. So a declared `false` (a sessions-only harness) and
   * a missing key stay distinguishable, and `remoteListsAgents` falls back to
   * its kind mirror only for the second.
   */
  /**
   * `tasks` is strict-boolean like `sessions`: a declared `false` means "this
   * server says its delegated unit is not a task", and that has to stay
   * distinguishable from an older backend that never published the key.
   */
  capabilities?: { agents?: boolean; sessions?: boolean; tasks?: boolean; list?: boolean; send?: boolean; native_queue?: boolean }
  /** #601: server-stamped activity instant (epoch ms), absent when unknown. */
  lastMessageAt?: number
  rail_cache_scope?: string
  /** #844: server-derived recent-activity snippet, absent when unknown. */
  lastMessage?: string
  /** #1441: ``error`` when lastMessage is a failure preview. */
  lastMessageClass?: 'error'
  /** Operator description. Rail subtitle uses it when there is no snippet. */
  description?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Public label. Internal ids may stay `omb`. */
export function remoteDisplayName(remote: {
  id?: string
  title?: string
  name?: string
  kind?: string
}): string {
  const id = String(remote.id || remote.kind || '').trim().toLowerCase()
  if (OPENMOUSBOT_IDS.has(id)) return OPENMOUSBOT_LABEL
  // The first NON-BLANK of title, name, id — and `||` is not that chain. A title of
  // `'   '` is truthy, so it short-circuits the fallback, trims to nothing, and every
  // remote carrying a whitespace-only title is painted the literal `'Remote'`: two
  // instances of one kind, both blank, become two rows reading the same word, which is
  // the defect #1752 reports. A missing title already fell through to the id, so the
  // blank one was the odd case out — the one where the fallback stopped working.
  const raw =
    [remote.title, remote.name, remote.id]
      .map((value) => String(value ?? '').trim())
      .find((value) => value !== '') ?? ''
  if (!raw) return 'Remote'
  if (OPENMOUSBOT_IDS.has(raw.toLowerCase()) || /^omb$/i.test(raw) || /openmausbot/i.test(raw)) {
    return OPENMOUSBOT_LABEL
  }
  return raw
}

export function remoteHideId(remoteId: string): string {
  return `remote:${remoteId}`
}

/**
 * A remote agent's display name, from the row's own fields.
 *
 * #1876: the name is whatever the harness named the agent, humanised by
 * `humanizeRemoteAgentLabel`; the id is only ever a fallback, and a machine
 * handle — `run_4711`, or the ULID TrueForge keys `GET /api/v1/agents` on —
 * falls back to something that says it is a fallback instead of to itself.
 * Reading `remoteDisplayName({ id, title })` here put the raw id on screen
 * whenever the row carried no name, which is how a ULID came to be presented
 * as an agent's name.
 */
function agentDisplayName(id: string, row: Record<string, unknown>): string {
  return humanizeRemoteAgentLabel(id, row)
}

function parseAgent(raw: unknown, index: number): RemoteAgent | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id) return null
  const name = agentDisplayName(id, rec)
  const role = typeof rec.role === 'string' ? rec.role : undefined
  const started =
    rec.started_at ?? rec.startedAt ?? rec.created_at ?? rec.updated_at ?? index
  const status = rec.status === 'running' || rec.status === 'finished' ? rec.status : undefined
  const snippet = typeof rec.snippet === 'string' ? rec.snippet : undefined
  return {
    id,
    name,
    role,
    started_at: typeof rec.started_at === 'string' ? rec.started_at : undefined,
    startedAt: parseStartedAt(started, index),
    working: rec.working === true || status === 'running',
    status,
    snippet,
  }
}

function agentList(rec: Record<string, unknown>): unknown[] {
  if (Array.isArray(rec.agents)) return rec.agents
  if (Array.isArray(rec.bots)) return rec.bots
  if (Array.isArray(rec.members)) return rec.members
  if (Array.isArray(rec.workers)) return rec.workers
  return []
}

export function parseRemote(raw: unknown): RemoteEntry | null {
  const rec = asRecord(raw)
  if (!rec) return null
  if (rec.object === 'blueprint' || rec.object === 'team_roster' || rec.object === 'team') {
    return null
  }
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id) return null
  const source = typeof rec.source === 'string' ? rec.source : ''
  const configured =
    rec.configured === true || (source !== '' && source !== 'default')
  const usable = rec.usable === true
  const kind =
    typeof rec.kind === 'string' && rec.kind.trim()
      ? rec.kind.trim()
      : id
  const title = remoteDisplayName({
    id,
    kind,
    title: typeof rec.title === 'string' ? rec.title : undefined,
    name: typeof rec.name === 'string' ? rec.name : undefined,
  })
  const agents = agentList(rec)
    .map((row, index) => parseAgent(row, index))
    .filter((row): row is RemoteAgent => row !== null)
  const capsRec = asRecord(rec.capabilities)
  const capabilities = capsRec
    ? {
        // Tri-state on purpose — see the field comment.
        ...(typeof capsRec.agents === 'boolean' ? { agents: capsRec.agents } : {}),
        sessions: capsRec.sessions === true,
        tasks: capsRec.tasks === true,
        ...(capsRec.native_queue === true ? {native_queue: true} : {}),
        list: capsRec.list === true,
        ...(typeof capsRec.send === 'boolean' ? { send: capsRec.send } : {}),
      }
    : undefined
  const description = typeof rec.description === 'string' ? rec.description.trim() : ''
  return {
    id,
    kind,
    title,
    ...(typeof rec.base_url === "string" ? {base_url:rec.base_url} : {}),
    configured,
    usable,
    agents,
    capabilities,
    ...(typeof rec.rail_cache_scope === 'string' ? {rail_cache_scope: rec.rail_cache_scope} : {}),
    ...parseLastMessageAt(rec),
    ...parseLastMessageText(rec),
    ...parseLastMessageClass(rec),
    ...(description ? { description } : {}),
  }
}

function parseLastMessageClass(rec: Record<string, unknown>): { lastMessageClass: 'error' } | Record<string, never> {
  const raw = rec.last_message_class ?? rec.lastMessageClass ?? rec.preview_class
  if (raw === 'error') return { lastMessageClass: 'error' }
  return {}
}

/** #601: server stamps ISO-8601 or epoch-ms; normalise to epoch ms or absent. */
function parseLastMessageAt(rec: Record<string, unknown>): { lastMessageAt: number } | Record<string, never> {
  const raw = rec.last_message_at ?? rec.lastMessageAt
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return { lastMessageAt: raw }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return { lastMessageAt: parsed }
  }
  return {}
}

/** #844: pass the server snippet through (validated string). */
function parseLastMessageText(rec: Record<string, unknown>): { lastMessage: string } | Record<string, never> {
  const raw = rec.last_message ?? rec.lastMessage
  if (typeof raw === 'string' && raw.trim()) return { lastMessage: raw }
  return {}
}

/**
 * #1725: the historic `PINNED_RAIL_REMOTE_IDS` set (Hermes + OpenMousBot) was
 * **deleted**, not wired up. It had no reader, and the admission rule it was
 * groping towards is now a real capability check owned by the server
 * (`swarm.core.vanilla_seats`): a Remote-kind recipe is withheld from the seat
 * list until a remote is actually configured, and returns the moment one is
 * added. A hardcoded id list is exactly the "advertises a mechanism that does
 * not exist" shape #1725 is about — and it would need extending for every
 * remote kind `remotes.REMOTE_KIND_IDS` ever gains.
 */

/** Operator-added remotes, or rows that already report agents. */
export function isRailRemote(remote: RemoteEntry): boolean {
  return remote.configured || remote.agents.length > 0
}

export function parseRemotes(payload: unknown): RemoteEntry[] {
  if (Array.isArray(payload)) {
    return payload.map(parseRemote).filter((row): row is RemoteEntry => row !== null)
  }
  const rec = asRecord(payload)
  if (!rec) return []
  const list = Array.isArray(rec.data)
    ? rec.data
    : Array.isArray(rec.configured)
      ? rec.configured
      : null
  if (!list) return []
  return list.map(parseRemote).filter((row): row is RemoteEntry => row !== null)
}

export function parseRailRemotes(payload: unknown): RemoteEntry[] {
  // The general catalog can omit named instances. Preserve rows with
  // dependents and let the configured instance win on an exact ID match.
  const rows = parseRemotes(payload).filter(isRailRemote)
  const catalog = asRecord(payload)
  if (!Array.isArray(catalog?.data) || !Array.isArray(catalog.configured)) return rows
  const byId = new Map(rows.map(row => [row.id, row]))
  for (const row of parseRemotes(catalog.configured)) {
    if (isRailRemote(row)) byId.set(row.id, row)
  }
  return [...byId.values()]
}

/**
 * Optional /remotes_catalog.json, then GET /v1/remotes/ — list only.
 * Empty on auth/network/unexpected shape. Does not POST health or operate
 * (no live LAN).
 */
export async function fetchConfiguredRemotes(): Promise<RemoteEntry[]> {
  // #581: optional fixture first (static file — not throttled), then the
  // shared coalesced GET /v1/remotes/ instead of an independent fetch.
  try {
    const response = await fetch(REMOTES_FIXTURE_URL, {
      headers: { Accept: 'application/json' },
    })
    if (response.ok) {
      const parsed = parseRailRemotes(await response.json())
      if (parsed.length > 0) return parsed
    }
  } catch {
    // Fixture is optional; fall through to the API.
  }
  try {
    const payload = await coalescedRemotesFetchWithThrottleRetry()
    return parseRailRemotes(payload)
  } catch (err) {
    // Re-throw rate limits, auth failures, and server errors so react-query
    // lands in a retryable error state instead of caching an empty rail.
    const status = (err as { status?: number } | null)?.status
    if (isThrottleError(err) || status === 401 || status === 403 || (typeof status === 'number' && status >= 500)) {
      throw err
    }
    return []
  }
}

/**
 * #680: the coalesced GET with bounded throttle patience.
 *
 * A 429 means the burst tripped the server throttle — the data exists, we
 * just asked too fast. Wait out the server's Retry-After (capped) and retry
 * a bounded number of times so the section self-heals without a manual
 * reload. A genuine failure still surfaces after the budget is spent.
 */
const THROTTLE_RETRY_CAP_SECONDS = 20
const THROTTLE_MAX_ATTEMPTS = 3

function throttleWaitMs(err: ApiThrottleError, attempt: number): number {
  const seconds = Math.min(
    err.retryAfterSeconds > 0 ? err.retryAfterSeconds : 2 ** attempt,
    THROTTLE_RETRY_CAP_SECONDS,
  )
  return seconds * 1_000
}

export async function coalescedRemotesFetchWithThrottleRetry(): Promise<
  ReturnType<typeof coalescedRemotesFetch>
> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await coalescedRemotesFetch()
    } catch (err) {
      if (!isThrottleError(err) || attempt >= THROTTLE_MAX_ATTEMPTS - 1) throw err
      await new Promise((resolve) => setTimeout(resolve, throttleWaitMs(err, attempt)))
    }
  }
}
