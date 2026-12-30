/**
 * #1833 — which vendor groups the operator left collapsed in the model catalog.
 *
 * Why this is a module and not `useState` in the palette
 * ------------------------------------------------------
 * `ModelSearchPalette` keeps `collapsed` in component state, and the agent-config
 * catalog **unmounts the palette on close** (`AgentModelCatalog` renders it only
 * while `open`). So every close/reopen reset it to `[]`: the REQ's "with the
 * collapsed state persisted" was unmet, and no amount of re-rendering the palette
 * could meet it. The palette now accepts a host-owned `collapsedIds` and calls
 * back on a toggle, so the host is the one place that has to keep it — and the
 * host's only durable owner is the preference bag.
 *
 * Why the same bag as everything else
 * ----------------------------------
 * `UserPreference.values` through `saveUserPrefs`/`fetchUserPrefs`, which is
 * where rail sections, theme, the per-agent dropdowns and the #1833 pin list
 * already live. No new API, no new store, no browser-only key.
 *
 * Shape and tolerance
 * -------------------
 * A list of group **names**, capped, de-duplicated, junk-dropped — a collapsed
 * name that no longer exists simply matches no group, so a stale entry costs
 * nothing and needs no migration when a vendor is renamed.
 */

import { fetchUserPrefs, saveUserPrefs } from './userPrefs'

/** The durable key. Registered on the server's list of known extras. */
export const MODEL_COLLAPSED_GROUPS_PREF_KEY = 'model_catalog_collapsed_groups'

/**
 * Cap. A vendor list with more than this many collapsed groups is an operator who
 * has folded everything, not one reading position — and an unbounded list in a
 * preference row is a liability, not a feature.
 */
export const MODEL_COLLAPSED_GROUPS_MAX = 24

/** Tolerant parse. Anything that is not a list of names becomes "nothing folded". */
export function parseCollapsedGroups(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of raw) {
    if (typeof value !== 'string') continue
    const name = value.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push(name)
    if (out.length >= MODEL_COLLAPSED_GROUPS_MAX) break
  }
  return out
}

/** Add or remove one group name, preserving the order of the rest. */
export function toggledCollapsedGroups(current: readonly string[], groupName: string): string[] {
  const name = (groupName || '').trim()
  if (!name) return [...current]
  const without = current.filter((row) => row !== name)
  if (without.length === current.length) return [name, ...without].slice(0, MODEL_COLLAPSED_GROUPS_MAX)
  return without
}

/** Read the stored set. A failed read keeps nothing rather than inventing it. */
export async function readCollapsedGroups(): Promise<string[]> {
  let prefs = null
  try {
    prefs = await fetchUserPrefs()
  } catch {
    return []
  }
  if (!prefs) return []
  const values = prefs.values
  const raw =
    values?.[MODEL_COLLAPSED_GROUPS_PREF_KEY] ??
    (prefs as unknown as Record<string, unknown>)[MODEL_COLLAPSED_GROUPS_PREF_KEY]
  return parseCollapsedGroups(raw)
}

/**
 * Persist the set. Fire-and-forget on purpose: the palette is already showing the
 * new state from the value the caller holds, so waiting on a round trip would put
 * a spinner in front of a disclosure button.
 */
export function writeCollapsedGroups(names: readonly string[]): Promise<unknown> {
  return saveUserPrefs({
    values: { [MODEL_COLLAPSED_GROUPS_PREF_KEY]: parseCollapsedGroups([...names]) },
  }).catch(() => null)
}
