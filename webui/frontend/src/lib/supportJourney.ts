/**
 * REQ-137: first-run Support journey chips (Chat empty state + Agent Router).
 * Labels match backend `swarm.core.support_journey.SUPPORT_KICKSTART_CANNED`
 * — that tuple is the single chip owner; this array is its UI mirror, and
 * `tests/core/test_support_journey.py` pins the two together.
 *
 * The last two chips TEACH the concepts the seat owns. Rigs and roles are the
 * grouping taxonomy (`core/grouping.py`, `core/rig_addresses.py`); harnesses are
 * the four first-class seat kinds (`core/kind_bases.py`). "Add a remote" and
 * "Wire a CLI" were demoted from the starters, not removed: they live in
 * Settings → Remotes and on a CLI seat, and typed text still routes to them.
 */

export const SUPPORT_JOURNEY_FIXTURE = 'ONBOARD_JOURNEY_CLI_API_REMOTE'

export const SUPPORT_JOURNEY_KICKSTART = [
  'Create a team',
  'Create a BA → Engineer → Tester workflow',
  'How do I use rigs and roles?',
  'How do I connect my various harnesses?',
] as const

export function isSupportJourneyConsumer(id: string | null | undefined): boolean {
  const ident = (id || '').trim().toLowerCase()
  return ident === 'support' || ident === 'starter-support'
}

export function supportJourneyKickstart(): string[] {
  return [...SUPPORT_JOURNEY_KICKSTART]
}
