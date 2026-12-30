/**
 * The floating agent badge's field toggles, persisted.
 *
 * Server home: `/v1/preferences/`, one registry key
 * ({@link BADGE_HIDDEN_FIELDS_PREF_KEY}) holding the whole per-tier map.
 * `navbarPickerPrefs` is the model — an Aesthetics toggle that survives a
 * reload writes to `UserPreference`, and localStorage is a CACHE that the
 * server overwrites on hydrate. The cache is what lets the badge react on the
 * same tick as the click instead of after a round trip.
 *
 * Why not localStorage only, which is what `responsivePrefs`' notice mode does
 * ----------------------------------------------------------------------------
 * That pref is a density choice about one pane's own chrome. This one is a
 * choice about content the operator looks at on every surface they open the app
 * on, so "which browser did I set it in" is the wrong answer to "what does my
 * badge show". More concretely: a second client store is the #1834 shape, where
 * three stores disagreed about one per-agent model default and two browsers had
 * two answers. There is one store for this preference and it is the server's.
 *
 * The rendered view is a CSS attribute, not a React prop
 * ------------------------------------------------------
 * `index.css` hides the gated rows from one attribute on the document root,
 * {@link BADGE_HIDDEN_ATTRIBUTE}, whose value is the active tier's hidden set
 * as a space-separated list so `[attr~='field']` matches one field and cannot
 * substring-match another (`workspace` vs `roleAddress` are different lengths
 * but the same failure shape as `profile` vs `profileTitle`).
 *
 * Why CSS rather than gating the rows in the badge's own render: the badge's
 * renderer is the one file in this area that half a dozen concurrent lanes are
 * editing, and a filter expressed as a prop threaded into it is a filter that a
 * badge row added later can silently escape. One attribute plus one rule cannot
 * be escaped, and it cannot be half-applied.
 *
 * What the attribute does NOT do
 * ------------------------------
 * It does not remove the values. The badge's accessible name deliberately
 * carries the workspace string on every seat that paints it, and it keeps doing
 * so with the field switched off: a view filter that also stripped a value from
 * the screen reader would be an access control wearing a settings label, which
 * is the misrepresentation the copy below is written to avoid.
 */

import { currentViewportTier, type ViewportTier } from './responsivePrefs'
import { saveUserPrefs, type UserPrefs } from './userPrefs'
import {
  badgeHiddenTiersToWire,
  emptyBadgeHiddenTiers,
  normalizeBadgeHiddenTiers,
  normalizeBadgeOptionalFields,
  type BadgeHiddenTiers,
  type BadgeOptionalField,
} from './badgeFields'

export {
  BADGE_OPTIONAL_FIELDS,
  badgeVisibilityForTier,
  normalizeBadgeHiddenTiers,
  resolveBadgeVisibility,
  type BadgeHiddenTiers,
  type BadgeOptionalField,
} from './badgeFields'

/** The registry key in `PREF_REGISTRY` (`src/swarm/core/user_preferences.py`). */
export const BADGE_HIDDEN_FIELDS_PREF_KEY = 'floating_badge_fields'

/** The document-root attribute the stylesheet reads. */
export const BADGE_HIDDEN_ATTRIBUTE = 'data-os-badge-hidden'

export const BADGE_HIDDEN_FIELDS_CHANGED_EVENT = 'swarm:badge-hidden-fields-changed'

const STORAGE_KEY = 'swarm:badge-hidden-fields'

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Read the per-tier map out of a server bag or a cached object.
 *
 * The top-level key is canonical and the `values` bag is the fallback, which is
 * what `navbarPickerPrefs` does for the same reason: the registry key is
 * excluded from the `values` bag in the GET payload, but a row written before
 * the key was registered can only be in there.
 */
export function parseBadgeHiddenTiers(raw: unknown): BadgeHiddenTiers {
  const rec = asRecord(raw)
  const values = asRecord(rec.values)
  const source = rec[BADGE_HIDDEN_FIELDS_PREF_KEY] ?? values[BADGE_HIDDEN_FIELDS_PREF_KEY]
  return normalizeBadgeHiddenTiers(source)
}

/** The cached map, or the shipped default when nothing is cached. */
export function loadBadgeHiddenTiers(): BadgeHiddenTiers {
  const storage = safeStorage()
  const raw = storage?.getItem(STORAGE_KEY)
  if (!raw) return emptyBadgeHiddenTiers()
  try {
    return normalizeBadgeHiddenTiers(JSON.parse(raw))
  } catch {
    // A corrupt cache is not a reason to paint a different badge: the server
    // hydrate below is the authority, and until it answers, the shipped default
    // is the honest answer because it is what an untouched install shows.
    return emptyBadgeHiddenTiers()
  }
}

/** Write the cache only. No PATCH, no event — the hydrate path. */
export function cacheBadgeHiddenTiers(next: BadgeHiddenTiers): BadgeHiddenTiers {
  const clean = normalizeBadgeHiddenTiers(next)
  const wire = badgeHiddenTiersToWire(clean)
  try {
    safeStorage()?.setItem(STORAGE_KEY, JSON.stringify(wire))
  } catch {
    /* quota or disabled storage: the server write below still stands */
  }
  return clean
}

function dispatchChanged(): void {
  try {
    window.dispatchEvent(new CustomEvent(BADGE_HIDDEN_FIELDS_CHANGED_EVENT))
  } catch {
    /* no window */
  }
}

/**
 * Mirror the ACTIVE tier's hidden set onto the document root.
 *
 * Always writes the attribute, including when the set is empty: an absent
 * attribute and an empty one both fail every `~=` match, and always writing it
 * means the state after "hide workspace" → "show workspace" is reached by
 * overwriting rather than by removing, so a stale value cannot survive.
 *
 * `root` is a parameter for the same reason `applyAvatarMotionPreference` has
 * one: the stamp is the assertion, and a test needs to read it without a
 * browser.
 */
export function applyBadgeHiddenAttribute(
  root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
  tier: ViewportTier = currentViewportTier(),
): BadgeOptionalField[] {
  const hidden = loadBadgeHiddenTiers()[tier]
  if (root) root.setAttribute(BADGE_HIDDEN_ATTRIBUTE, hidden.join(' '))
  return hidden
}

function persist(next: BadgeHiddenTiers): BadgeHiddenTiers {
  const clean = cacheBadgeHiddenTiers(next)
  applyBadgeHiddenAttribute()
  dispatchChanged()
  void saveUserPrefs({ values: { [BADGE_HIDDEN_FIELDS_PREF_KEY]: badgeHiddenTiersToWire(clean) } })
  return clean
}

/** Switch one field on one tier, and write the whole map in one PATCH. */
export function saveBadgeFieldHidden(
  tier: ViewportTier,
  field: BadgeOptionalField,
  hidden: boolean,
): BadgeHiddenTiers {
  const current = loadBadgeHiddenTiers()
  const set = new Set(normalizeBadgeOptionalFields(current[tier]))
  if (hidden) set.add(field)
  else set.delete(field)
  const next: BadgeHiddenTiers = { ...current, [tier]: [...set] }
  return persist(next)
}

/** Put every tier back to "every field on". */
export function resetBadgeHiddenTiers(): BadgeHiddenTiers {
  return persist(emptyBadgeHiddenTiers())
}

/** Adopt the server bag's map. The server wins, as it does everywhere else. */
export function applyBadgeHiddenTiersFromUserPrefs(
  prefs: UserPrefs | null | undefined,
): BadgeHiddenTiers {
  const next = cacheBadgeHiddenTiers(parseBadgeHiddenTiers(prefs ?? {}))
  applyBadgeHiddenAttribute()
  dispatchChanged()
  return next
}
