/**
 * The hop reading preference — how much prior context this person wants carried across
 * a quota hop, and the token budget they will spend on it. No secrets.
 *
 * #1882 / **A-132** — per person, not per browser.
 * ---------------------------------------------
 * This used to be `localStorage` and nothing else, which is per **browser**. The
 * registry's own reading files the preference `every-user` (Q3: it changes what *this
 * person's* session reads and what *their* chats cost, and it cannot break the product
 * for a colleague), so a value that does not follow the person to their other machine
 * is not the same preference — it is one browser's copy of it.
 *
 * The decision named the shared Django `UserPreference` behind `lib/userPrefs.ts` as
 * already decided and *not* a fork, because a second store is the failure mode the
 * preferences layer documents ("a fork means two code paths that drift"). So the value
 * lives in that row's generic `values` bag, under **the same key**, which is the
 * extension point `chat_width` (#1835) and `settings_surface` (#1882) already use:
 * `merge_values` merges the incoming dict rather than replacing it, `extras_bag`
 * returns unregistered keys, and `parseUserPrefs` keeps `values` verbatim. **No new
 * table, no new field, no schema, and no edit to `userPrefs.ts`** — it is a caller of
 * the store, not a second one.
 *
 * Two shapes, one key, and why that is not a fork:
 * - `loadHopPrefs` stays **synchronous** because its consumer is synchronous
 *   (`hopCliSession` reads it to build the hop request). It reads the local mirror.
 * - `hydrateHopPrefs` is **asynchronous** and is what consults the server. The mirror
 *   is a cache, exactly as `lib/userPrefs.ts` describes itself: the server wins when it
 *   has a value, a browser that has one imports it once, and an offline or failed read
 *   keeps the local bag rather than resetting a person to defaults.
 *
 * Failure is reported, not absorbed: `hopPrefsSyncState()` is `failed` when a write did
 * not reach the server, and the pane says so. A silently browser-local preference is
 * exactly the defect this file was changed to remove.
 */

import { fetchUserPrefs, saveUserPrefs, USER_PREFS_CHANGED_EVENT } from './userPrefs'

export type HopMode = 'summary' | 'full'

export const HOP_PREFS_KEY = 'swarm_session_hop'
export const DEFAULT_HOP_MODE: HopMode = 'summary'
export const DEFAULT_HOP_TOKEN_BUDGET = 4000
export const FULL_HOP_TOKEN_BUDGET = 16_000

/** Announced when the effective value changes underneath a mounted control. */
export const HOP_PREFS_CHANGED_EVENT = 'swarm:hop-prefs-changed'

export type SessionHopPrefs = {
  mode: HopMode
  tokenBudget: number
}

export function defaultHopPrefs(): SessionHopPrefs {
  return { mode: DEFAULT_HOP_MODE, tokenBudget: DEFAULT_HOP_TOKEN_BUDGET }
}

export function parseHopMode(raw: unknown): HopMode {
  const text = String(raw || '').trim().toLowerCase()
  if (text === 'full') return 'full'
  return DEFAULT_HOP_MODE
}

export function parseTokenBudget(raw: unknown, mode: HopMode = DEFAULT_HOP_MODE): number {
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 64 && n <= 128_000) return Math.floor(n)
  return mode === 'full' ? FULL_HOP_TOKEN_BUDGET : DEFAULT_HOP_TOKEN_BUDGET
}

/**
 * The stored shape, normalized. The server bag is written by other clients and by older
 * builds, so an unrecognised value is coerced rather than trusted — the same reason
 * `parseUserPrefs` normalizes every key it reads back.
 */
export function normalizeHopPrefs(raw: unknown): SessionHopPrefs {
  const rec = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as {
    mode?: unknown
    tokenBudget?: unknown
  }
  const mode = parseHopMode(rec.mode)
  return {
    mode,
    tokenBudget: parseTokenBudget(rec.tokenBudget, mode),
  }
}

export function loadHopPrefs(): SessionHopPrefs {
  try {
    const raw = localStorage.getItem(HOP_PREFS_KEY)
    if (!raw) return defaultHopPrefs()
    return normalizeHopPrefs(JSON.parse(raw))
  } catch {
    return defaultHopPrefs()
  }
}

function writeMirror(next: SessionHopPrefs): void {
  try {
    localStorage.setItem(HOP_PREFS_KEY, JSON.stringify(next))
  } catch {
    /* private mode / quota — the server copy is the one that has to survive */
  }
}

function announce(next: SessionHopPrefs): void {
  try {
    window.dispatchEvent(new CustomEvent<SessionHopPrefs>(HOP_PREFS_CHANGED_EVENT, { detail: next }))
  } catch {
    /* environments without window */
  }
}

/** Subscribe to the effective value; returns an unsubscribe. Pane-local by design. */
export function subscribeHopPrefs(listener: (prefs: SessionHopPrefs) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<SessionHopPrefs>).detail
    if (detail) listener(detail)
  }
  window.addEventListener(HOP_PREFS_CHANGED_EVENT, handler)
  return () => window.removeEventListener(HOP_PREFS_CHANGED_EVENT, handler)
}

/* ------------------------------------------------------------------ server side */

/**
 * Where the preference came from, so a caller can tell "the server has no opinion" from
 * "the server said nothing is hidden" — the distinction `lib/userPrefs.ts` makes about
 * `role_assignments`, and the reason `empty` is reported separately from `missing`.
 */
export type HopPrefsSource = 'server' | 'import' | 'local'

export type HopPrefsSyncState = 'idle' | 'syncing' | 'failed'

let syncState: HopPrefsSyncState = 'idle'
let pending: SessionHopPrefs | null = null
let writePromise: Promise<unknown> | null = null
let stopListening: (() => void) | null = null

/** The last write's honest state. `failed` means the value is browser-local so far. */
export function hopPrefsSyncState(): HopPrefsSyncState {
  return syncState
}

/** For tests: reset the module's write queue, status and cross-client listener. */
export function __resetHopPrefsSyncForTests(): void {
  syncState = 'idle'
  pending = null
  writePromise = null
  stopListening?.()
  stopListening = null
}

function readServerBag(prefs: { values?: Record<string, unknown> } | null): unknown {
  const bag = prefs?.values
  if (!bag || typeof bag !== 'object') return undefined
  return bag[HOP_PREFS_KEY]
}

/**
 * Write through to the shared row, coalescing and serialising.
 *
 * The coalescing is not an optimisation: the token budget is a number input, so a
 * three-digit answer is three changes, and three concurrent PATCHes can land out of
 * order and leave the server holding `400` for a value the person set to `4000`. This
 * is `saveChatWidthPrefs`' queue, for the same reason and with the same consequence:
 * the queue lives at module scope, so a chosen preference is still saved after the pane
 * closes, while the unmounted control stops observing its completion.
 */
function persistToServer(next: SessionHopPrefs): void {
  pending = next
  syncState = 'syncing'
  if (writePromise) return
  writePromise = (async () => {
    try {
      while (pending) {
        const toWrite = pending
        pending = null
        await saveUserPrefs({ values: { [HOP_PREFS_KEY]: toWrite } })
      }
      syncState = 'idle'
    } catch {
      // Reported, not swallowed: the value is in this browser's mirror and the person
      // is told so. A failed write must not look like a saved one.
      syncState = 'failed'
    } finally {
      writePromise = null
    }
  })()
}

export function saveHopPrefs(prefs: Partial<SessionHopPrefs>): SessionHopPrefs {
  const current = loadHopPrefs()
  const next: SessionHopPrefs = {
    mode: prefs.mode ? parseHopMode(prefs.mode) : current.mode,
    tokenBudget:
      prefs.tokenBudget !== undefined
        ? parseTokenBudget(prefs.tokenBudget, prefs.mode || current.mode)
        : current.tokenBudget,
  }
  writeMirror(next)
  persistToServer(next)
  return next
}

/**
 * Adopt a value another client in this browser session wrote.
 *
 * `saveUserPrefs` dispatches `USER_PREFS_CHANGED_EVENT` after a successful PATCH, so
 * two panes — or the pane and a hop in flight — converge on one value. A payload with
 * no hop key is left alone: "the preferences bag changed" is not "your hop preference
 * changed", and treating it as one would reset the control on every unrelated save.
 *
 * Registered by the first {@link hydrateHopPrefs}, which is the only caller that wants
 * the value to be current, rather than at import time — a module-scope side effect in a
 * preferences module fires in tests and in tools that import it for a type.
 */
function ensureListening(): void {
  if (stopListening || typeof window === 'undefined') return
  const handler = (event: Event) => {
    const detail = (event as CustomEvent).detail as { values?: Record<string, unknown> } | null
    const raw = readServerBag(detail)
    if (raw === undefined || raw === null) return
    const next = normalizeHopPrefs(raw)
    const current = loadHopPrefs()
    if (next.mode === current.mode && next.tokenBudget === current.tokenBudget) return
    writeMirror(next)
    announce(next)
  }
  window.addEventListener(USER_PREFS_CHANGED_EVENT, handler)
  stopListening = () => window.removeEventListener(USER_PREFS_CHANGED_EVENT, handler)
}

/**
 * Read the shared row and adopt it. Safe to call repeatedly and from anywhere: the
 * underlying `fetchUserPrefs` dedupes in flight and caches for 60s.
 *
 * * server has a value → it wins, the mirror is refreshed, listeners are told;
 * * server empty, this browser has one → import it **once**, then the server wins;
 * * server empty, no local value → nothing is written. A first read must not create a
 *   preference nobody chose.
 */
export async function hydrateHopPrefs(): Promise<{
  prefs: SessionHopPrefs
  source: HopPrefsSource
}> {
  ensureListening()
  let server: Awaited<ReturnType<typeof fetchUserPrefs>> = null
  try {
    server = await fetchUserPrefs()
  } catch {
    // Offline or throttled: the local bag is the honest answer, and a hop that
    // carries a person's own setting beats one that silently resets it.
    return { prefs: loadHopPrefs(), source: 'local' }
  }
  const raw = readServerBag(server)
  if (raw !== undefined && raw !== null) {
    const next = normalizeHopPrefs(raw)
    writeMirror(next)
    announce(next)
    return { prefs: next, source: 'server' }
  }
  const local = loadHopPrefs()
  if (localStorageHasValue()) {
    // One-time import of this browser's bag, mirroring `hydrateRailPrefs`.
    await persistAndReport(local)
    return { prefs: local, source: 'import' }
  }
  return { prefs: local, source: 'local' }
}

function localStorageHasValue(): boolean {
  try {
    return localStorage.getItem(HOP_PREFS_KEY) !== null
  } catch {
    return false
  }
}

async function persistAndReport(next: SessionHopPrefs): Promise<void> {
  try {
    await saveUserPrefs({ values: { [HOP_PREFS_KEY]: next } })
    syncState = 'idle'
  } catch {
    syncState = 'failed'
  }
}
