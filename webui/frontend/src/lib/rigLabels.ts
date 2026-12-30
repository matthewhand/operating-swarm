/**
 * Operator-facing display vocabulary.
 *
 * Two vocabularies live here, and keeping them apart is the point.
 *
 * **The relationship vocabulary** (`RIG_EDGE_KINDS` / `RIG_EDGE_LABEL`) is
 * OpenRig wire vocabulary (https://github.com/mvschwarz/openrig). The roster
 * already declares these relationships: a `handoff` tool → `delegates_to`, an
 * `as_tool` tool → `collaborates_with`. `can_observe` is part of the OpenRig
 * vocabulary but no current roster store declares an observer edge, so it is
 * defined here for labels only — the topology view never invents an edge the
 * data does not carry.
 *
 * **The registry vocabulary** (`PROFILE` / `PROFILES`) names the Django
 * `/teams/` + `/v1/teams/` LLM-profile alias registry. It is *not* a grouping.
 *
 * Why there is no single word for "a grouping" any more
 * ----------------------------------------------------
 * This module used to export `RIG = 'Group'` as the shared display term, and
 * `rigWord()` to pluralise it. That was one word doing two unrelated jobs: the
 * alias sheet rendered it, and the grouping taxonomy
 * (`lib/groupingTaxonomy.ts`) renders "… group" for both roster relations. So a
 * "Group" on screen could be a thread several seats answer at once, a relay,
 * or a named model profile with exactly one seat behind it — three objects an
 * operator cannot tell apart and, worse, cannot tell *is not* a grouping.
 *
 * `docs/GLOSSARY.md` had already resolved the alias registry to **Profile**
 * ("Prefer calling that surface Profiles in new copy. Do not call those aliases
 * a Team."); the UI had not caught up. That is now fixed here.
 *
 * Each grouping behaviour has its own name, and it is not a word this module
 * exports. `lib/groupingTaxonomy.ts` owns those, keyed by relation — a Section,
 * a Concurrent group, a Sequential group — because the relation between members
 * is what decides behaviour, so it is what a name has to distinguish. The
 * backend declaration of the same taxonomy, with the relation each behaviour
 * implements and the existing name it takes over, is
 * `src/swarm/core/grouping.py`.
 *
 * The rename is **display-only**: code identifiers, API routes
 * (`/v1/team-rosters/`), Python/TS type names (`TeamRoster`, `TeamKindBase`)
 * and persisted data keys stay `team`. Only copy the operator reads says
 * "Profile". Import these constants instead of hardcoding the term so
 * singular / plural stays consistent.
 */

// The operator-facing term for the LLM-profile alias registry is "Profile".
// Identifiers/routes stay `team`; only the copy changes.
export const PROFILE = 'Profile'
export const PROFILES = 'Profiles'
export const PROFILE_LOWER = 'profile'
export const PROFILES_LOWER = 'profiles'

export interface ProfileWordOptions {
  /** Lowercase (`profile` / `profiles`) — for mid-sentence copy. */
  lower?: boolean
}

/** Singular/plural display term for a registered alias. */
export function profileWord(count: number, options: ProfileWordOptions = {}): string {
  const one = count === 1
  if (options.lower) return one ? PROFILE_LOWER : PROFILES_LOWER
  return one ? PROFILE : PROFILES
}

/**
 * OpenRig wire vocabulary (https://github.com/mvschwarz/openrig).
 *
 * The roster already declares these relationships:
 *   - a `handoff` tool → `delegates_to`
 *   - an `as_tool` tool → `collaborates_with`
 *
 * `can_observe` is part of the OpenRig vocabulary but no current roster store
 * declares an observer edge, so it is defined here for labels only — the
 * topology view never invents an edge the data does not carry.
 */
export const RIG_EDGE_KINDS = [
  'delegates_to',
  'collaborates_with',
  'can_observe',
] as const
export type RigEdgeKind = (typeof RIG_EDGE_KINDS)[number]

export const RIG_EDGE_LABEL: Record<RigEdgeKind, string> = {
  delegates_to: 'delegates to',
  collaborates_with: 'collaborates with',
  can_observe: 'can observe',
}