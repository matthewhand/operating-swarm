/**
 * Server-backed model favourites, with a browser cache.
 *
 * A favourite is the other thing entirely. It is a *choice* with no dispatch
 * behind it, so it has to be stored — and **since #1833 it is stored on the
 * server**, in `UserPreference.values.model_favourites`, which is the same
 * principal-resolving bag every other durable UI preference already uses. This
 * module used to justify a browser-local store by claiming the wire carries no
 * user identity to key on (`/v1/llm-profiles/` has no principal, and no endpoint
 * publishes one). That was true of the *profiles* endpoint and false of the
 * product: `GET /v1/preferences/` publishes `principal` and resolves the caller
 * server-side, so "per user, not global" was implementable the whole time and the
 * cost was real — a pin did not follow the operator to another browser and did
 * not survive a cleared profile.
 *
 * localStorage is now a **cache**, not the store, and the relationship is the one
 * `lib/userPrefs.ts` already documents for favourites, Hidden Bots and the
 * per-agent dropdowns: the server wins when it has an opinion, this browser's bag
 * is imported once when it does not, and an unexpected or offline answer keeps
 * the local copy rather than reading as "the server says you have none".
 *
 * Storage shape and failure
 * -------------------------
 * One key, one object, `localStorage` plus a `storage` event so a second tab
 * agrees. Reads are tolerant:
 * junk, a non-object, a non-array member, all drop to "no favourites" rather than
 * throwing, because a corrupt preference must not stop an operator naming a model
 * for a seat. Writes are best-effort **to both** stores: the local cache is
 * updated first so the star is instant, and the PATCH failure is swallowed
 * because a pin that could not be synced is not a reason to lose the pin.
 *
 * A tag is metadata and a favourite is a preference: neither is ever a routing
 * input. Nothing here is written by a selection and nothing here is read by the
 * write path — `useAgentModelDefault.choose` remains the only thing that persists
 * a model choice, and this module cannot be confused with it because it exports
 * no function that takes a pair.
 */
import { fetchUserPrefs, saveUserPrefs } from './userPrefs'

export const MODEL_FAVOURITES_STORAGE_KEY = 'swarm_model_favourites_v1'

/** #1833 — the durable key, in the preference bag the server owns. */
export const MODEL_FAVOURITES_PREF_KEY = 'model_favourites'

/** How many favourites one operator may keep. A pin list, not an archive. */
export const MODEL_FAVOURITES_MAX = 24

export interface ModelFavourites {
  /** Model ids, most-recently-favourited first. */
  ids: string[]
}

export const EMPTY_MODEL_FAVOURITES: ModelFavourites = { ids: [] }

export const MODEL_FAVOURITES_EVENT = 'swarm:model-favourites'

function isFavouriteId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Tolerant read of one persisted bag. Junk becomes "no favourites". */
export function parseFavourites(raw: string | null | undefined): ModelFavourites {
  if (!raw) return { ...EMPTY_MODEL_FAVOURITES }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...EMPTY_MODEL_FAVOURITES }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...EMPTY_MODEL_FAVOURITES }
  }
  const ids = (parsed as { ids?: unknown }).ids
  if (!Array.isArray(ids)) return { ...EMPTY_MODEL_FAVOURITES }
  // De-duplicated on read as well as on write, because two tabs racing a write
  // can put the same id in twice and a pin list that lists a model twice is a
  // list that cannot be trusted to be a set.
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of ids) {
    if (!isFavouriteId(value)) continue
    const id = value.trim()
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MODEL_FAVOURITES_MAX) break
  }
  return { ids: out }
}

/** The stored favourites, or none when storage is unavailable. */
export function readModelFavourites(): ModelFavourites {
  if (typeof window === 'undefined') return { ...EMPTY_MODEL_FAVOURITES }
  try {
    return parseFavourites(window.localStorage.getItem(MODEL_FAVOURITES_STORAGE_KEY))
  } catch {
    // Private-mode / disabled storage: a preference that cannot be persisted is
    // not a reason to refuse the pick.
    return { ...EMPTY_MODEL_FAVOURITES }
  }
}

/**
 * `toggleFavourite` as a pure function, so the "what happens when…" cases are
 * answerable without a DOM.
 *
 * Favouriting an already-favourite row **removes** it and is the only way a row
 * leaves the list: there is no eviction rule beyond the cap, because a favourite
 * the operator cannot un-favourite is a preference they have lost.
 */
export function toggledFavourites(current: ModelFavourites, modelId: string): ModelFavourites {
  const id = (modelId || '').trim()
  if (!id) return { ids: [...current.ids] }
  const without = current.ids.filter((row) => row !== id)
  if (without.length === current.ids.length) return { ids: [id, ...without].slice(0, MODEL_FAVOURITES_MAX) }
  return { ids: without }
}

export function isFavourite(current: ModelFavourites, modelId: string): boolean {
  return current.ids.includes((modelId || '').trim())
}

/**
 * Persist a favourite. Local cache first, then the server.
 *
 * #1833 — this used to stop after `localStorage`. The order is deliberate and is
 * the one `userPrefs` uses everywhere else: the cache write is synchronous so
 * the star is instant and the click never waits on a round trip, and the PATCH
 * is fire-and-forget. Its failure is swallowed for the same reason a full
 * `localStorage` is: the pin is already in the cache, the next
 * `hydrateModelFavourites` will find it, and a rejected preference must not throw
 * out of a click handler.
 *
 * Returns the promise so a caller (a test, or a surface that wants to know) can
 * observe the sync; callers are not required to.
 */
export function writeModelFavourites(next: ModelFavourites): Promise<unknown> {
  if (typeof window === 'undefined') return Promise.resolve(null)
  try {
    window.localStorage.setItem(MODEL_FAVOURITES_STORAGE_KEY, JSON.stringify({ ids: next.ids }))
    window.dispatchEvent(new Event(MODEL_FAVOURITES_EVENT))
  } catch {
    /* storage full or unavailable — a preference is not worth an exception */
  }
  return syncModelFavouritesToServer(next.ids)
}

/** The one write to `/v1/preferences/` this module makes. */
function syncModelFavouritesToServer(ids: readonly string[]): Promise<unknown> {
  return saveUserPrefs({ values: { [MODEL_FAVOURITES_PREF_KEY]: [...ids] } }).catch(
    () => null,
  )
}

/**
 * #1833 — adopt the server's pin list, and import this browser's once.
 *
 * Called when the catalog opens. Three cases, and they are different answers:
 *
 * - **The server has pins** → they win, and the cache is rewritten to match. This
 *   is the whole point: the operator's other browser is authoritative.
 * - **The server has none and this browser does** → import once. Without the
 *   import, upgrading an existing install would silently lose every pin, which
 *   would read as "the feature deleted my pins".
 * - **The request failed** (`null`) → keep the cache and say nothing. A 429 or an
 *   offline read must not be mistaken for "the server says you have none", which
 *   is the same rule `fetchUserPrefs` states for every other key.
 */
export async function hydrateModelFavourites(): Promise<ModelFavourites> {
  const local = readModelFavourites()
  let prefs = null
  try {
    prefs = await fetchUserPrefs()
  } catch {
    prefs = null
  }
  const fromServer = serverFavourites(
    prefs?.values,
    (prefs as { model_favourites?: unknown } | null)?.model_favourites,
  )
  if (!prefs) return local
  if (fromServer.ids.length > 0) {
    writeCacheOnly(fromServer)
    return fromServer
  }
  if (local.ids.length > 0) {
    void syncModelFavouritesToServer(local.ids)
    return local
  }
  return { ids: [] }
}

/**
 * The server's list, read from whichever of the two shapes carried it.
 *
 * A registered key is published beside the others *and* may appear in the values
 * bag, and which one a server does depends on its version. So the non-empty one
 * wins rather than a fixed preference for top level: preferring top level
 * unconditionally would read a `[]` published there as "you have no pins" and
 * ignore a list the same payload carried in `values`, which is the one property
 * this function exists to get right.
 */
function serverFavourites(
  values: Record<string, unknown> | undefined,
  topLevel: unknown,
): ModelFavourites {
  const fromTop = parseFavourites(JSON.stringify({ ids: topLevel ?? [] }))
  if (fromTop.ids.length > 0) return fromTop
  return parseFavourites(JSON.stringify({ ids: values?.[MODEL_FAVOURITES_PREF_KEY] ?? [] }))
}

/** The cache half of `writeModelFavourites`, without the network write. */
function writeCacheOnly(next: ModelFavourites): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(MODEL_FAVOURITES_STORAGE_KEY, JSON.stringify({ ids: next.ids }))
    window.dispatchEvent(new Event(MODEL_FAVOURITES_EVENT))
  } catch {
    /* see writeModelFavourites */
  }
}

/**
 * Re-read after any preferences change.
 *
 * `saveUserPrefs` already dispatches `USER_PREFS_CHANGED_EVENT` with the
 * server's own payload, so a second client writing a pin is picked up without a
 * poll — the same sibling-agreement the `storage` event provides for two tabs.
 */
export function adoptServerFavourites(detail: unknown): void {
  if (!detail || typeof detail !== 'object') return
  const payload = detail as { values?: Record<string, unknown>; model_favourites?: unknown }
  const next = serverFavourites(payload.values, payload.model_favourites)
  if (next.ids.length === 0) return
  if (next.ids.join(' ') === readModelFavourites().ids.join(' ')) return
  writeCacheOnly(next)
}
