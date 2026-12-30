/**
 * What the floating agent badge may stop painting, and what it may not.
 *
 * A census, because the request for these toggles arrived with a guessed field
 * list ("folder / repo / branch / agent name / role badge / status") and a
 * guessed list is how a control ends up offering a field the badge never had.
 * The badge is `.os-agent-pill` — see `features/chat/ChatHeader.tsx`, which is
 * its only renderer. Walking it top to bottom, it paints seven things:
 *
 *   1. the seat's FACE          `.os-chat-header__avatar-btn` → `AgentAvatar`
 *   2. the seat's NAME          `.os-navbar-identity-label` (`role="group"` name)
 *   3. the profile TITLE        `.os-navbar-identity-title`
 *   4. the `role@rig` ADDRESS   `.os-agent-pill__address`
 *   5. the selected MEMBER      `.os-agent-pill__bottom`
 *   6. the WORKSPACE line       `.os-navbar-identity-subtitle` (repo · branch · folder)
 *   7. the action CLUSTER       `.os-agent-pill__actions` (pencil, folder picker)
 *
 * Of those seven, three are toggleable, and the other four are not. That split
 * is the whole content of this module.
 *
 * The floor — 1, 2, and 5 — cannot be switched off
 * ------------------------------------------------
 * The badge's job is one sentence: *which seat am I talking to.* A badge with
 * the face and the name removed is a floating rounded rectangle that answers
 * that sentence with nothing, and it would still be overlapping the centre of
 * the navbar (#1879) and swallowing clicks meant for it. So the floor is not a
 * convention this module documents and the UI politely observes — it is
 * structural. {@link resolveBadgeVisibility} hard-codes the floor's members to
 * visible and the floor is deliberately NOT a member of
 * {@link BADGE_OPTIONAL_FIELDS}, so there is no stored value, however corrupt,
 * that can name it and switch it off. The test asserts that with a value that
 * tries.
 *
 * 5 is on the floor for a different reason than 1 and 2, and the reason is
 * matrix-shaped rather than general. On a team seat or a remote bridge the
 * bottom row is the only thing naming the SELECTED MEMBER (the group's own top
 * label names the group), and on a dedicated `?session=` chat it is the only
 * thing naming that chat. Turn it off and those seats become indistinguishable
 * from each other — which is the same answer the badge gives for two ordinary
 * seats, so the badge has stopped being able to say its one sentence.
 *
 * `role@rig` (4) IS toggleable, and that is a decision not to move colour
 * --------------------------------------------------------------------
 * `AGENTS.md` §3 puts role colour on `.os-agent-role-badge` and nowhere else,
 * and this change keeps it exactly there: the field is removed whole, so no
 * colour moves onto the badge, the rail, or any other element. A toggle that
 * *relocated* the role colour instead of removing the row would have been the
 * tempting reading of "role badge" and would have broken the invariant. The
 * cost of removing the whole row is that `role@rig` is then only on the
 * `title` and the badge's accessible name, which is where it is already
 * carried for every seat that suppresses the row today.
 *
 * The action cluster (7) is not toggleable
 * ----------------------------------------
 * Those are CONTROLS, not displayed information, and a toggle that unmounts a
 * control removes a route rather than a word. `agentPillChrome` exists because
 * the pencil used to be gated on a provider-shaped blueprint id that a remote
 * seat never resolves, which cost that seat the only affordance that opens the
 * editor where its provider can be changed at all. A view filter is the wrong
 * instrument for that failure, and the badge's folder picker is offered only
 * when no folder is bound — so hiding the workspace line (6) never strands the
 * route to changing it, because the pencil beside it still opens the editor
 * that owns the folder control.
 *
 * The working indicator is not a display preference
 * --------------------------------------------------
 * The badge carries no working state of its own. The seat's busy/idle state is
 * the avatar's (`AgentAvatar`'s `active` / `status`), and it is the only signal
 * anywhere on the badge that a seat is busy. It is therefore not a field in
 * {@link BADGE_OPTIONAL_FIELDS} and cannot be switched off: a toggle that could
 * silence it would be a display preference over an operational fact. What that
 * exemption *does* require is that the indicator survive a user who asks for
 * reduced motion, and today it does not — the pulse is an animation whose only
 * reduced-motion rule is `animation: none !important` — so the exemption would
 * be vacuous for exactly those users. The non-colour fallback that makes it
 * real is a badge-level rule, `index.css`, driven off the same
 * `data-avatar-active` the avatar already stamps.
 *
 * Shape of the preference
 * -----------------------
 * One pref, not one pref per field. Three booleans per tier are nine values,
 * and nine independently-persisted values can represent combinations that mean
 * nothing ("role off, workspace off, profile title unknown") which then have to
 * be defended one at a time. A single per-tier SET cannot: a toggle rewrites
 * the set atomically, so every stored value is a real state of the badge.
 *
 * The set holds the fields that are switched OFF, and it is stored in
 * {@link BADGE_OPTIONAL_FIELDS} order. Both choices exist so that "the operator
 * has never touched this" is the same stored value as "every field is on", and
 * so a field added to the badge LATER reads as on for an operator who has
 * already configured the others. An enabled-set would do neither: the fourth
 * field would arrive switched off for everyone who had set up the first three,
 * which is a silent behaviour change delivered by a taxonomy addition.
 *
 * Two distinct non-empty states, and the control reaches both
 * ---------------------------------------------------------
 * The shipped default — an empty set on every tier — is the badge as it is
 * today, with all three optional rows painted. "Everything off" — all three ids
 * listed — is a different state, and it leaves 1, 2 and 5: the floor. Both are
 * reachable from the settings pane, and neither is a blank badge.
 *
 * What is NOT true is that the empty set means "everything off", which is worth
 * stating because it is the reading that would make this a behaviour change
 * rather than a setting: an operator who opened the pane and did nothing would
 * have to undo it to get their badge back. {@link resolveBadgeVisibility} is
 * where the floor is enforced rather than asserted in prose — no input,
 * including an empty array and an array naming the floor, produces a badge with
 * nothing to say.
 */

import { VIEWPORT_TIERS, type ViewportTier } from './responsivePrefs'

/**
 * The badge's toggleable fields, in the order the badge PAINTS them.
 *
 * One array for two consumers — the settings rows and the stored value — so
 * the control's row order and the badge's own order cannot drift, and a new
 * field has exactly one place to be declared.
 */
export const BADGE_OPTIONAL_FIELDS = ['profileTitle', 'roleAddress', 'workspace'] as const

export type BadgeOptionalField = (typeof BADGE_OPTIONAL_FIELDS)[number]

/**
 * The floor: the badge's meaning, which no preference can remove.
 *
 * Kept as data (rather than only prose) so the floor has something to be
 * asserted against. `face` and `name` are the seat; `member` is the only label
 * that distinguishes one group session or one `?session=` chat from another.
 */
export const BADGE_FLOOR_FIELDS = ['face', 'name', 'member'] as const

export type BadgeFloorField = (typeof BADGE_FLOOR_FIELDS)[number]

/** Everything the badge can show, floor included. */
export type BadgeField = BadgeOptionalField | BadgeFloorField

/** Which of the badge's fields are painted, for the active seat's state. */
export type BadgeVisibility = Record<BadgeField, boolean>

/** The per-tier set of OPTIONAL fields that are switched off. */
export type BadgeHiddenTiers = Record<ViewportTier, BadgeOptionalField[]>

/** Nothing hidden, on any tier. The shipped default, and the only empty state. */
export const DEFAULT_BADGE_HIDDEN_TIERS: BadgeHiddenTiers = {
  mobile: [],
  tablet: [],
  desktop: [],
}

/** A fresh copy, so a caller cannot mutate the shared default. */
export function emptyBadgeHiddenTiers(): BadgeHiddenTiers {
  return { mobile: [], tablet: [], desktop: [] }
}

function isOptionalField(value: unknown): value is BadgeOptionalField {
  return (
    typeof value === 'string' &&
    (BADGE_OPTIONAL_FIELDS as readonly string[]).includes(value)
  )
}

/**
 * One tier's list, canonicalised.
 *
 * Three things happen here and all three are load-bearing:
 *
 *  - UNKNOWN ids are dropped rather than passed through. A field name from a
 *    future build, or a typo, must not become a stored value that no reader
 *    can interpret — and must not become a way to spell the floor, which is why
 *    `isOptionalField` is the only membership test.
 *  - DUPLICATES are dropped, so the stored bytes are a function of the set
 *    rather than of how many times it was written.
 *  - The result is in {@link BADGE_OPTIONAL_FIELDS} order regardless of input
 *    order, so two clients that hid the same two fields write the same string.
 */
export function normalizeBadgeOptionalFields(raw: unknown): BadgeOptionalField[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<BadgeOptionalField>()
  for (const entry of raw) {
    if (isOptionalField(entry)) seen.add(entry)
  }
  return BADGE_OPTIONAL_FIELDS.filter((field) => seen.has(field))
}

/**
 * A whole per-tier map, canonicalised per tier.
 *
 * A tier whose value is not a list normalises to "nothing hidden on that tier"
 * rather than taking the other tiers' value or failing the load: a corrupt
 * entry costs the operator one tier's setting, and the other two still work.
 * A missing or non-object map is all-three-defaults, which is also what an
 * operator who never opened the pane gets.
 */
export function normalizeBadgeHiddenTiers(raw: unknown): BadgeHiddenTiers {
  const rec =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  const out = emptyBadgeHiddenTiers()
  for (const tier of VIEWPORT_TIERS) {
    out[tier] = normalizeBadgeOptionalFields(rec[tier])
  }
  return out
}

/** The stored map as a plain object, for the wire. Key order is the tier order. */
export function badgeHiddenTiersToWire(tiers: BadgeHiddenTiers): Record<string, BadgeOptionalField[]> {
  const out: Record<string, BadgeOptionalField[]> = {}
  for (const tier of VIEWPORT_TIERS) {
    out[tier] = normalizeBadgeOptionalFields(tiers[tier])
  }
  return out
}

/**
 * Which fields paint, given one tier's hidden set.
 *
 * The floor is applied HERE and not by the caller, which is what makes it a
 * guarantee rather than a habit: this is the only function the render path and
 * the settings pane both go through, and it hard-codes the floor visible. A
 * stored set naming `name`, `face` or `member` normalises to nothing (they are
 * not optional fields), so the floor cannot be reached from a preference at
 * all.
 */
export function resolveBadgeVisibility(hidden: readonly BadgeOptionalField[]): BadgeVisibility {
  const off = new Set(normalizeBadgeOptionalFields(hidden))
  const out = {} as BadgeVisibility
  for (const field of BADGE_OPTIONAL_FIELDS) out[field] = !off.has(field)
  for (const field of BADGE_FLOOR_FIELDS) out[field] = true
  return out
}

/** The visibility for one tier of a stored map. */
export function badgeVisibilityForTier(
  tiers: BadgeHiddenTiers,
  tier: ViewportTier,
): BadgeVisibility {
  return resolveBadgeVisibility(tiers[tier])
}
