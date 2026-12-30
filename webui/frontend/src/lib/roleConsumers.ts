/**
 * #532 / REQ-919 — role wire-up persistence: which agents *consume* a role
 * provider, and where that fact lives.
 *
 * A role (suggestions, skeptic, gate, advisor, ...) is a badge on the provider
 * agent, but it only does work once other agents are wired to use it. That edge
 * — consumer → provider for a given role — is keyed by provider agent id:
 * `roleAssignments[providerId][role] = consumerIds`.
 *
 * **The server is the authority.** The map persists in the Django
 * `UserPreference` bag under `role_assignments`, so a wire-up follows the
 * operator to another browser, another machine, and the next deploy. It used to
 * live only in this browser's `localStorage` under `swarm_role_consumers`,
 * which meant a wiring configured on one machine was invisible everywhere else
 * and nothing on the server could see it at all.
 *
 * `localStorage` remains as a **read cache**, for the same reason the rail
 * layout keeps one: the loaders below are synchronous, and a component that
 * renders pills or a wire-up checkbox must not await a round trip to know
 * whether anything is wired. Two rules make that safe:
 *
 * 1. **The server wins on hydrate.** `hydrateRoleAssignments()` pulls
 *    `role_assignments` from GET /v1/preferences/ and replaces the cache.
 * 2. **A damaged server value never reads as "nothing wired".** The payload
 *    carries `role_assignments_problems`; while that is non-empty we keep the
 *    local cache, report the damage, and refuse to write over the server. A
 *    corrupt read that resolved to `{}` would be indistinguishable from an
 *    operator who wired nothing — the same class of bug as a notice-mode
 *    fallback resolving the wrong way.
 *
 * localStorage → server migration runs once, on hydrate: if the server has no
 * wiring and this browser does, the local map is PATCHed up first, and only once
 * that write is confirmed is the legacy key retired. A failed write leaves that
 * key intact, so the next hydrate retries rather than losing the wiring. The
 * read cache is a *separate* key from the legacy one precisely so retiring the
 * migration source cannot empty the cache the synchronous loaders read.
 *
 * **Scope: storage only.** Making the assignment durable does not make it do
 * anything. Nothing at dispatch time consults this map yet; a consumer listed
 * here is not yet routed to its provider. That is the separate enforcement
 * change, and this module must not be read as claiming it landed.
 *
 * Vocabulary is not defined here either — roles are validated against the
 * backend's role registry, so a typo'd role is a 400 rather than a wire-up that
 * quietly does nothing.
 */

import { USER_PREFS_PATH, saveUserPrefs, fetchUserPrefs } from './userPrefs'

/** Legacy browser-only key. Migration source only: read once at hydrate and
 *  retired only after the server has confirmed it holds the same wiring. It is
 *  deliberately *not* the read cache — see {@link ROLE_ASSIGNMENTS_CACHE_KEY}. */
export const ROLE_CONSUMERS_KEY = 'swarm_role_consumers'
/**
 * The synchronous read cache. Separate from {@link ROLE_CONSUMERS_KEY} because
 * the migration source has to be deletable while the cache has to survive: a
 * confirmed import retires the legacy key, and the loaders still have to answer
 * from *something* on the next synchronous render.
 */
export const ROLE_ASSIGNMENTS_CACHE_KEY = 'swarm_role_assignments'
export const ROLE_CONSUMERS_CHANGED_EVENT = 'swarm:role-consumers-changed'
/** Canonical key inside the UserPreference bag. */
export const ROLE_ASSIGNMENTS_KEY = 'role_assignments'

/** A provider may host several roles; an edge is one consumer using one role of one provider. */
export interface RoleConsumerEdge {
  providerId: string
  role: string
  consumerId: string
}

export type RoleAssignments = Record<string, Record<string, string[]>>

/** The server reported a stored wiring map it could not fully read. */
export interface RoleAssignmentsHydrateResult {
  /** True when the server's value was accepted and is now the cache. */
  adopted: boolean
  /** True when this browser's local map was pushed to an empty server row. */
  imported: boolean
  /** Non-empty when the server value was damaged and therefore not adopted. */
  problems: string[]
  /** Why the hydrate could not complete at all (offline, 5xx, throttle). */
  error?: string
}

let lastProblems: string[] = []
let lastHydrate: Promise<RoleAssignmentsHydrateResult> | null = null
/** The map awaiting the debounced server write, and the in-flight write. */
let pendingMap: RoleAssignments = {}
let queuedMap: RoleAssignments | null = null
let pendingSync: Promise<unknown> | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Shape-validate a wiring map. Drops what it cannot understand rather than
 * throwing, so a malformed value cannot wedge a render — but unlike the old
 * silent-empty read, a *problem* is recorded so `hydrateRoleAssignments` can
 * refuse to treat the result as authoritative.
 */
export function parseRoleAssignments(parsed: unknown): RoleAssignments {
  if (!isRecord(parsed)) return {}
  const out: RoleAssignments = {}
  for (const [provider, roles] of Object.entries(parsed)) {
    if (!isRecord(roles)) continue
    const roleMap: Record<string, string[]> = {}
    for (const [role, consumers] of Object.entries(roles)) {
      if (!Array.isArray(consumers)) continue
      const ids = consumers
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0 && id !== provider)
      // A confirmed empty edge is a stored disconnect. Preserve it when
      // writing a different provider or role from this browser.
      if (ids.length > 0 || consumers.length === 0) roleMap[role] = Array.from(new Set(ids))
    }
    if (Object.keys(roleMap).length > 0) out[provider] = roleMap
  }
  return out
}

function readLocalMap(): RoleAssignments {
  // The cache wins once it exists. The legacy key is the fallback so a browser
  // that has not hydrated yet still renders the wiring it already had, and so
  // that wiring is reachable as the migration source.
  for (const key of [ROLE_ASSIGNMENTS_CACHE_KEY, ROLE_CONSUMERS_KEY]) {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw) return parseRoleAssignments(JSON.parse(raw) as unknown)
    } catch {
      /* unusable value in this key — try the next one */
    }
  }
  return {}
}

function writeLocalMap(map: RoleAssignments): void {
  try {
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(ROLE_ASSIGNMENTS_CACHE_KEY)
    } else {
      window.localStorage.setItem(ROLE_ASSIGNMENTS_CACHE_KEY, JSON.stringify(map))
    }
  } catch {
    /* storage unavailable — the server copy is still authoritative */
  }
  window.dispatchEvent(new CustomEvent(ROLE_CONSUMERS_CHANGED_EVENT))
}

function announceChanged(): void {
  window.dispatchEvent(new CustomEvent(ROLE_CONSUMERS_CHANGED_EVENT))
}

/** Test isolation only. */
export function __resetRoleAssignmentsCacheForTests(): void {
  lastProblems = []
  lastHydrate = null
  pendingSync = null
  queuedMap = null
  pendingMap = {}
  syncTimer = undefined
}

/** Problems the last hydrate saw, for callers that want to surface them. */
export function roleAssignmentsProblems(): string[] {
  return [...lastProblems]
}

function normalizeInput(providerId: unknown, role: unknown, consumers: readonly unknown[]): {
  key: string
  roleKey: string
  ids: string[]
} | null {
  const key = String(providerId ?? '').trim()
  const roleKey = String(role ?? '').trim()
  if (!key || !roleKey) return null
  const ids = Array.from(
    new Set(
      consumers
        .map((id) => String(id ?? '').trim())
        .filter((id) => id.length > 0 && id !== key),
    ),
  )
  return { key, roleKey, ids }
}

function applyEdge(
  map: RoleAssignments,
  key: string,
  roleKey: string,
  ids: readonly string[],
): RoleAssignments {
  const next: RoleAssignments = { ...map }
  if (ids.length === 0) {
    const roles = { ...(next[key] ?? {}) }
    delete roles[roleKey]
    if (Object.keys(roles).length === 0) delete next[key]
    else next[key] = roles
  } else {
    next[key] = { ...(next[key] ?? {}), [roleKey]: [...ids] }
  }
  return next
}

// Debounced PATCH to /v1/preferences/. The cache is written synchronously so
// the UI stays instant; the server catches up behind it.
const ROLE_SYNC_DEBOUNCE_MS = 400
let syncTimer: ReturnType<typeof setTimeout> | undefined

function sendQueued(): Promise<unknown> {
  queuedMap = null
  pendingSync = saveUserPrefs({ role_assignments: pendingMap })
  return pendingSync
}

function scheduleSync(map: RoleAssignments): void {
  // While the server value is known-damaged, do not write: overwriting it
  // would replace a recoverable row with this browser's cache.
  if (lastProblems.length > 0) return
  pendingMap = map
  queuedMap = map
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    syncTimer = undefined
    if (queuedMap) void sendQueued()
  }, ROLE_SYNC_DEBOUNCE_MS)
}

/**
 * Push the debounced server write now instead of waiting out the timer.
 *
 * Test/tooling affordance, and the honest way to observe the write: the cache
 * is already updated synchronously, so this only closes the gap to the server.
 */
export function flushRoleAssignmentsSync(): Promise<unknown> {
  if (syncTimer) {
    clearTimeout(syncTimer)
    syncTimer = undefined
  }
  if (queuedMap) return sendQueued()
  return pendingSync ?? Promise.resolve(null)
}

/**
 * Adopt the server's wiring map, or explain why not.
 *
 * Success: the server value replaces the local cache and, when this browser
 * held wiring the server did not, the local map is written up first and the
 * legacy key is cleared *only after* that write is confirmed.
 *
 * Damaged server value (`role_assignments_problems` non-empty): the local cache
 * is left alone, the problems are recorded, and nothing is written. The next
 * successful PATCH is refused until the row is repaired, so a bad read cannot
 * become a silent wipe.
 */
export function hydrateRoleAssignments(): Promise<RoleAssignmentsHydrateResult> {
  if (lastHydrate) return lastHydrate
  const request = (async (): Promise<RoleAssignmentsHydrateResult> => {
    let server: Awaited<ReturnType<typeof fetchUserPrefs>> = null
    try {
      server = await fetchUserPrefs()
    } catch (err) {
      lastProblems = []
      return {
        adopted: false,
        imported: false,
        problems: [],
        error: err instanceof Error ? err.message : String(err),
      }
    }
    if (!server) {
      return { adopted: false, imported: false, problems: [], error: 'no preferences' }
    }
    const problems = Array.isArray(server.role_assignments_problems)
      ? server.role_assignments_problems.filter((p): p is string => typeof p === 'string')
      : []
    if (problems.length > 0) {
      // Damaged row: keep whatever this browser has and refuse to write. Do
      // NOT treat the normalized server value as the answer — that is the
      // "read failed, so nothing is wired" failure this exists to prevent.
      lastProblems = problems
      return { adopted: false, imported: false, problems }
    }
    const fromServer = parseRoleAssignments(
      server.role_assignments !== undefined
        ? server.role_assignments
        : server.values?.[ROLE_ASSIGNMENTS_KEY],
    )
    const local = readLocalMap()
    const serverHas = Object.keys(fromServer).length > 0
    if (!serverHas && Object.keys(local).length > 0) {
      // One-time import. The legacy key is retired only after the server has
      // confirmed the write, so a failed PATCH leaves it to retry next hydrate.
      const saved = await saveUserPrefs({ role_assignments: local })
      if (saved) {
        // Seed the cache from the wiring the server just confirmed, then retire
        // the migration source. These are two different keys on purpose: the
        // legacy key has to be deletable for the migration to be finished, and
        // the cache has to still be there for the next synchronous render —
        // pills and wire-up checkboxes read it without awaiting anything.
        writeLocalMap(local)
        try {
          window.localStorage.removeItem(ROLE_CONSUMERS_KEY)
        } catch {
          /* nothing to clear */
        }
        lastProblems = []
        announceChanged()
        return { adopted: true, imported: true, problems: [] }
      }
      return {
        adopted: false,
        imported: false,
        problems: [],
        error: 'import write failed; local wiring kept for retry',
      }
    }
    lastProblems = []
    writeLocalMap(fromServer)
    return { adopted: true, imported: false, problems: [] }
  })()
  lastHydrate = request
  void request.finally(() => {
    if (lastHydrate === request) lastHydrate = null
  })
  return request
}

/** All consumer ids wired to `providerId` for `role`, ordered, deduped, self-free. */
export function loadRoleConsumers(providerId: string, role: string): string[] {
  const key = String(providerId || '').trim()
  const roleKey = String(role || '').trim()
  if (!key || !roleKey) return []
  return readLocalMap()[key]?.[roleKey] ?? []
}

/** Every edge in the store — the provider side renders these as pills. */
export function loadAllRoleConsumerEdges(): RoleConsumerEdge[] {
  const map = readLocalMap()
  const edges: RoleConsumerEdge[] = []
  for (const [providerId, roles] of Object.entries(map)) {
    for (const [role, consumers] of Object.entries(roles)) {
      for (const consumerId of consumers) edges.push({ providerId, role, consumerId })
    }
  }
  return edges
}

/** Edges where `agentId` is the role provider — its chat shows these as pills. */
export function loadProviderEdges(agentId: string): RoleConsumerEdge[] {
  return loadAllRoleConsumerEdges().filter((edge) => edge.providerId === agentId)
}

/** Edges where `agentId` consumes a role — the editor shows these as wiring. */
export function loadConsumerEdges(agentId: string): RoleConsumerEdge[] {
  return loadAllRoleConsumerEdges().filter((edge) => edge.consumerId === agentId)
}

/** Agent ids across the catalog that have any consumer wired to them. */
export function providersWithConsumers(): string[] {
  return Array.from(new Set(loadAllRoleConsumerEdges().map((edge) => edge.providerId)))
}

/**
 * Replace the consumer list for one (provider, role) edge. Empty list unwires.
 *
 * Synchronous by design — the editor and the pills read this on render. The
 * cache is written immediately and the server is PATCHed behind a short debounce.
 */
export function saveRoleConsumers(
  providerId: string,
  role: string,
  consumers: readonly string[],
): string[] {
  const parsed = normalizeInput(providerId, role, consumers)
  if (!parsed) return []
  const next = applyEdge(
    readLocalMap(),
    parsed.key,
    parsed.roleKey,
    parsed.ids,
  )
  writeLocalMap(next)
  scheduleSync(next)
  return loadRoleConsumers(parsed.key, parsed.roleKey)
}

/** Toggle one consumer on a (provider, role) edge. Returns the new list. */
export function toggleRoleConsumer(providerId: string, role: string, consumerId: string): string[] {
  const current = loadRoleConsumers(providerId, role)
  const wanted = String(consumerId || '').trim()
  if (!wanted || wanted === String(providerId || '').trim()) return current
  const next = current.includes(wanted)
    ? current.filter((id) => id !== wanted)
    : [...current, wanted]
  return saveRoleConsumers(providerId, role, next)
}

export { USER_PREFS_PATH as ROLE_ASSIGNMENTS_PREFS_PATH }
