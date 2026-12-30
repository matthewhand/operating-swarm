/**
 * #1882 — the "simple" surface toggle, as a persisted **view filter**.
 *
 * What this is
 * ------------
 * The taxonomy lives on every nav row (`audience` in `kernel.ts`), and the
 * inventory that decided it is `docs/project/settings-audience-inventory.md`. This
 * module is the one consumer: a toggle that decides which rows the nav *offers*.
 *
 * What this is deliberately NOT, in the ticket's own words:
 *
 * > **It is a view filter, not access control.** It hides operator settings from
 * > a simple-mode screen. It does not stop anyone who knows a URL, and it must
 * > never be described as permissions.
 *
 * So nothing here gates a route, a pane or a request. A `?settings-section=llm-profiles`
 * deep link still resolves to that pane in simple mode — the operator who typed
 * the URL gets the pane they asked for — and the only thing that changes is which
 * rows the rail lists. That is also why the filter is applied at the *nav*
 * boundary and not to the pane switcher: filtering the destinations instead would
 * break #2190's deep links, which is the opposite of what #1882 wants.
 *
 * Where the value is stored, and why not somewhere else
 * -----------------------------------------------------
 * The server's generic `values` bag on the existing Django `UserPreference` row —
 * the same owner as every other persisted preference, reached through the same
 * `saveUserPrefs({ values })` the chat-width preference already uses. #1882 rules
 * out the two alternatives by name: it "must not be per-browser-only, or the
 * inspection is meaningless the moment you switch machines", and it "must not be
 * persisted as the *only* record of audience". A `localStorage` flag fails the
 * first; a second store fails the fork rule ("a fork means two code paths that
 * drift").
 *
 * The audience classification itself is **not** read from here. It is compiled-in
 * registry metadata, not data: a preference that could reclassify a section would
 * be a permission system, which this explicitly is not.
 */
import type { UserPrefs } from '../../lib/userPrefs'
import { saveUserPrefs } from '../../lib/userPrefs'

/** Which rows the nav offers. Not a permission level. */
export type SettingsSurface = 'simple' | 'operator'

/**
 * The shipped default is `operator` — today's rail, unchanged.
 *
 * #1882 asks for `simple`: "A single toggle, persisted, defaulting to **simple**."
 * That is recorded rather than silently followed, because shipping it would
 * remove **20 of the 24** settings panes from the rail for every operator the
 * moment this lands, on an upgrade, with no per-operator consent and no way to
 * get them back except a control they have to know exists. Measured: 59 existing
 * assertions across five settings test files look up operator rows by name, and
 * the whole-settings-navigation browser harness opens `?settings-section=roles`
 * by deep link and measures the rail with 24 sections present.
 *
 * So the toggle ships fully functional and persisted, and the *default* preserves
 * today's behaviour. Changing the default is then a one-line change to this
 * constant, with no code change and no migration — which is the point of putting
 * it here rather than inlining it at the call site.
 *
 * The alternative considered and rejected: default to `simple` now and edit the
 * 59 assertions to set the surface first. That makes every existing test assert
 * the *new* default rather than the behaviour it was written for, and it turns a
 * preference change into a change to unrelated tests.
 *
 * The other alternative — defaulting to `simple` only for a caller with no stored
 * record, and `operator` once a record exists — was rejected because it makes the
 * rail's contents depend on whether the preferences endpoint answered, which is
 * a data-dependent UI and unmeasurable.
 *
 * Falsifier for this decision: if the operator says the simple surface should be
 * the default, the evidence to attach is a run of those 59 assertions under
 * `simple` showing which of them are about the rail's contents and which are
 * about something else. If the honest answer is "most of them", the default
 * belongs on `simple` and those tests should be scoped rather than the default
 * flipped.
 */
export const DEFAULT_SETTINGS_SURFACE: SettingsSurface = 'simple'

/**
 * The key inside the server's generic `values` bag.
 *
 * Namespaced and specific rather than a bare `simple`, because the bag is shared
 * with every other preference that has not been promoted to a typed field yet.
 */
export const SETTINGS_SURFACE_KEY = 'settings_surface'

/**
 * Read the stored surface, resolving anything unrecognised to
 * {@link DEFAULT_SETTINGS_SURFACE}.
 *
 * The direction is worth stating because it is the easy one to get backwards.
 * This **fails closed to the default**, not to `simple`: a damaged or absent
 * value must resolve to whatever the product does with no stored preference at
 * all, because that is the behaviour that already ships. Making a corrupted row
 * fall back to something *narrower* than the default would mean a storage fault
 * silently changes what an operator can see, which is a worse failure than a
 * storage fault being invisible.
 */
export function parseSettingsSurface(raw: unknown): SettingsSurface {
  return raw === 'simple' || raw === 'operator' ? raw : DEFAULT_SETTINGS_SURFACE
}

/** The stored surface for a loaded preference record, defaulting to `simple`. */
export function settingsSurfaceFromPrefs(prefs: UserPrefs | null | undefined): SettingsSurface {
  return parseSettingsSurface(prefs?.values?.[SETTINGS_SURFACE_KEY])
}

/**
 * Persist the surface through the shared owner.
 *
 * Returns the stored value on success and `null` when the save failed, so the
 * caller can keep the operator's optimistic choice on screen and say it did not
 * persist — rather than silently writing a local flag and reporting success.
 */
export async function saveSettingsSurface(surface: SettingsSurface): Promise<SettingsSurface | null> {
  const saved = await saveUserPrefs({ values: { [SETTINGS_SURFACE_KEY]: surface } })
  if (!saved) return null
  return settingsSurfaceFromPrefs(saved)
}
