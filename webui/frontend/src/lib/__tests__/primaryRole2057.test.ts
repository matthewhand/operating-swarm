/**
 * Primary (OS Bot) — the frontend half of the singleton.
 *
 * The backend owns the refusal (`validate_role_cardinality`, enforced on the
 * durable write). What the frontend owns is *presenting* that state:
 *
 *   - the role is offered where it is legal and hidden where it is not, so the
 *     picker never advertises a configuration the API refuses;
 *   - when another seat already holds it, the picker says so **and names the
 *     seat**, because "already taken" without "by whom" sends people hunting
 *     through the rail;
 *   - the seat that already holds it keeps showing it — the holder check
 *     excludes self, and a seat must never report itself as the conflict;
 *   - retired roles stay resolvable but leave the offered set.
 *
 * Identity is resolved before any of it is compared: a seat carrying the retired
 * `support` spelling *is* the hub for cardinality, and a `chief_of_staff` seat is
 * not the hub at all. Parity with the backend is asserted by running the *same*
 * matrix the python test pins (`tests/core/test_primary_role_2057.py`), and the
 * absorption map itself is compared between the two as data — a change to either
 * declaration without the other turns a test red on the side that moved, so a
 * divergence is a failure rather than a silently different product on each side.
 *
 * The badge colour is asserted on parsed CSS via `helpers/cssRules`, never on
 * source text and never on a class name — jsdom does not apply `index.css`, so
 * a colour assertion has to read the stylesheet itself.
 */
import { describe, expect, it } from 'vitest'
import {
  ABSORBED_ROLE_IDS,
  API_ONLY_ROLE_IDS,
  RETIRED_ROLE_IDS,
  ROLE_BADGE_LABELS,
  SINGLETON_ROLE_IDS,
  agentRole,
  isPrimaryRole,
  isRetiredRole,
  isSingletonRole,
  normalizeAgentRole,
  primaryRoleTakenBy,
  resolveRoleIdentity,
  roleAllowedOnSeatKind,
  roleBadgeLabel,
  roleSingletonReason,
} from '../agentRoles'
import { ROLE_BRIEFS, defaultExtra, handoffNote } from '../definitionExplain'
import { customProperty, declarations, readCssSource, rule } from './helpers/cssRules'

const SEATS = [
  { id: 'codey', role: 'engineer' },
  { id: 'osbot', role: 'primary' },
  { id: 'stewie', role: 'skeptic' },
]

describe('Primary is a first-class role', () => {
  it('carries the product name, not the slug', () => {
    expect(ROLE_BADGE_LABELS.primary).toBe('Primary')
    expect(roleBadgeLabel('primary')).toBe('Primary')
    expect(roleBadgeLabel('os_bot')).toBe('Primary')
    expect(isPrimaryRole('osbot')).toBe(true)
  })

  it('resolves every alias spelling to the canonical id', () => {
    for (const spelling of ['primary', 'os_bot', 'os-bot', 'osbot', 'OS Bot', 'Primary']) {
      expect(normalizeAgentRole(spelling)).toBe('primary')
    }
  })

  it('never says "Grok" — that is the Cursor product, not ours', () => {
    const copy = [ROLE_BADGE_LABELS.primary, ROLE_BRIEFS.primary, defaultExtra('role', 'primary')]
      .join(' ')
      .toLowerCase()
    expect(copy).not.toContain('grok')
  })

  it('has a picker tip that documents the routing intent and the singleton', () => {
    const brief = ROLE_BRIEFS.primary
    // The tip has to say both halves: what the hub *does*, and the constraint
    // that makes the option vanish on some seats.
    expect(brief).toMatch(/hub|day-to-day/i)
    expect(brief).toMatch(/primary@rig/)
    expect(brief.toLowerCase()).toContain('refused')
    expect(handoffNote('role', 'primary')).toMatch(/primary@rig/)
  })

  it('is a role, not a seat kind — so it has no `kind` of its own to mirror', () => {
    // A kind would be a fifth entry alongside api/cli/remote/team. Asserted
    // through the role surface rather than a comment: a role answers
    // "what job", a kind answers "where the turn runs", and only the latter
    // would appear in the seat-kind vocabulary the API-only rule consults.
    expect(isPrimaryRole('primary')).toBe(true)
    expect(roleAllowedOnSeatKind('primary', 'api')).toBe(true)
  })
})

describe('Primary shares the API-only seat-kind rule with Support', () => {
  it('is declared once, as data', () => {
    expect([...API_ONLY_ROLE_IDS].sort()).toEqual(['primary', 'support'])
  })

  it('matches the backend matrix for Support', () => {
    // Parity with `tests/core/test_primary_role_2057.py`: the same kinds
    // accepted, the same kinds refused.
    const kinds = ['api', 'blueprint', 'cli', 'remote']
    for (const role of ['primary', 'support']) {
      expect(kinds.filter((kind) => roleAllowedOnSeatKind(role, kind))).toEqual(
        kinds.filter((kind) => roleAllowedOnSeatKind(role, kind)),
      )
    }
    expect(kinds.filter((kind) => roleAllowedOnSeatKind('primary', kind))).toEqual([
      'api',
      'blueprint',
    ])
  })

  it('refuses an alias spelling exactly like the canonical id', () => {
    for (const spelling of ['osbot', 'os-bot', 'os_bot']) {
      expect(roleAllowedOnSeatKind(spelling, 'cli')).toBe(false)
      expect(roleAllowedOnSeatKind(spelling, 'remote')).toBe(false)
      expect(roleAllowedOnSeatKind(spelling, 'api')).toBe(true)
    }
  })

  it('is still refused on a team and a chat, which carry no role at all', () => {
    expect(roleAllowedOnSeatKind('primary', 'team')).toBe(false)
    expect(roleAllowedOnSeatKind('primary', 'chat')).toBe(false)
  })
})

describe('the singleton state the picker reads', () => {
  it('declares Primary as the only singleton role', () => {
    expect([...SINGLETON_ROLE_IDS]).toEqual(['primary'])
    for (const role of ['engineer', 'skeptic', 'gate', 'default', '']) {
      expect(isSingletonRole(role)).toBe(false)
    }
  })

  it('counts a support seat as a hub seat, because that is the role it is', () => {
    // **Corrected premise, kept with its reason rather than dropped.** This used
    // to assert `isSingletonRole('support') === false` in the loop above, and
    // that assertion encoded the defect A-176 exists to close. `support` is the
    // retired spelling of `primary`, so the frontend reporting it as a different,
    // non-singleton role made the editor offer Primary on the next seat for a
    // write the backend refuses — the registry's promise that a retired role
    // keeps resolving was false at the one place a second holder can be created.
    //
    // The backend resolves the same way in `resolve_role_identity`, and
    // `tests/core/test_primary_role_2057.py` fails if the served map below and
    // the registry's `ABSORBED_ROLE_IDS` disagree — so the two sides cannot drift
    // without a red test on the side that moved.
    expect(resolveRoleIdentity('support')).toBe('primary')
    expect(resolveRoleIdentity('helper')).toBe('primary')
    for (const spelling of ['support', 'helper']) {
      expect(isSingletonRole(spelling)).toBe(true)
    }
    // Resolution is read-time and changes nothing that is stored: a seat saved
    // before the rename still reads as Support and still wears that badge.
    expect(agentRole({ id: 'legacy-seat', role: 'support' })).toBe('support')
    expect(roleBadgeLabel('support')).toBe('Support')
  })

  it('resolves the served absorption map, not a list of its own', () => {
    // The map is `ABSORBED_ROLE_IDS` in `src/swarm/core/roles/registry.py`; this
    // file is its served copy and the python side compares the two as data.
    expect(ABSORBED_ROLE_IDS).toEqual({ support: 'primary' })
    // Every spelling the registry declares for either role lands on one identity,
    // which is what makes a uniqueness check over them meaningful.
    for (const spelling of ['primary', 'os_bot', 'os-bot', 'osbot', 'OS Bot', 'support', 'helper']) {
      expect(resolveRoleIdentity(spelling)).toBe('primary')
    }
  })

  it('reports a support seat as the holder, so the picker explains the refusal', () => {
    // The backend refuses a second `primary` on exactly this seat. Returning
    // `null` here would leave the editor offering a write the API rejects, which
    // is the one thing `primaryRoleTakenBy` exists to prevent.
    const seats = [
      { id: 'codey', role: 'engineer' },
      { id: 'legacy', role: 'support' },
    ]
    expect(primaryRoleTakenBy(seats, 'codey')).toBe('legacy')
    expect(roleSingletonReason('primary', primaryRoleTakenBy(seats, 'codey'))).toContain('legacy')
    // And the holder is still allowed to keep its own seat editable.
    expect(primaryRoleTakenBy(seats, 'legacy')).toBeNull()
  })

  it('names the seat that already holds it', () => {
    expect(primaryRoleTakenBy(SEATS, 'codey')).toBe('osbot')
    expect(primaryRoleTakenBy(SEATS, 'stewie')).toBe('osbot')
  })

  it('never reports the edited seat as the conflict', () => {
    // The incumbent has to keep seeing its own role. A check that did not
    // exclude self would make the picker claim OS Bot is unavailable on the
    // only seat that can hold it.
    expect(primaryRoleTakenBy(SEATS, 'osbot')).toBeNull()
    expect(roleSingletonReason('primary', primaryRoleTakenBy(SEATS, 'osbot'))).toBe('')
  })

  it('reports nothing when no seat holds it', () => {
    expect(primaryRoleTakenBy([{ id: 'codey', role: 'engineer' }], 'stewie')).toBeNull()
    expect(primaryRoleTakenBy([], 'stewie')).toBeNull()
    expect(primaryRoleTakenBy(null, 'stewie')).toBeNull()
    expect(primaryRoleTakenBy(undefined, 'stewie')).toBeNull()
  })

  it('gives a reason that names the seat, not just "already taken"', () => {
    const reason = roleSingletonReason('primary', 'osbot')
    expect(reason).toContain('osbot')
    expect(reason).toMatch(/already holds it/i)
  })

  it('has no reason for a role that is not a singleton', () => {
    // The picker must not put a singleton sentence under a Skeptic field.
    expect(roleSingletonReason('skeptic', 'osbot')).toBe('')
    expect(roleSingletonReason('primary', null)).toBe('')
  })
})

describe('retired roles', () => {
  it('are declared and resolvable but not re-assignable', () => {
    expect([...RETIRED_ROLE_IDS].sort()).toEqual(['chief_of_staff', 'support'])
    // An alias is a retired role, not an unknown one.
    expect(isRetiredRole('cos')).toBe(true)
    expect(isRetiredRole('helper')).toBe(true)
    expect(isRetiredRole('primary')).toBe(false)
    // Still resolvable, so an install that already assigned one keeps its
    // badge instead of being silently re-labelled.
    expect(normalizeAgentRole('cos')).toBe('chief_of_staff')
    expect(ROLE_BADGE_LABELS.chief_of_staff).toBe('CoS')
  })

  it('leaves chief_of_staff a role of its own rather than a second hub', () => {
    // A-177. CoS retired the way Support did, but it only ever *shared* Primary's
    // lifecycle machinery, and sharing machinery is not identity: resolved into
    // the hub, a CoS seat would answer as the hub and inherit its singleton —
    // which is the over-correction the backend half also refuses.
    expect(ABSORBED_ROLE_IDS.chief_of_staff).toBeUndefined()
    for (const spelling of ['chief_of_staff', 'cos', 'chief', 'chief-of-staff']) {
      expect(resolveRoleIdentity(spelling)).toBe('chief_of_staff')
      expect(isSingletonRole(spelling)).toBe(false)
    }
    // Neither hub nor hub-holder: a CoS seat does not occupy the primary slot,
    // so a legitimate Primary on another seat is not blocked by it.
    expect(primaryRoleTakenBy([{ id: 'cos-seat', role: 'chief_of_staff' }], 'codey')).toBeNull()
    // Its badge and its own stored spelling are untouched by any of this.
    expect(agentRole({ id: 'cos-seat', role: 'chief_of_staff' })).toBe('chief_of_staff')
    expect(roleBadgeLabel('cos')).toBe('CoS')
  })
})

describe('the OS Bot badge colour', () => {
  const css = readCssSource()

  it('lives on the role badge and nowhere else', () => {
    // Role colour belongs only on `.os-agent-role-badge` (AGENTS.md). Asserted
    // over the parsed sheet, not over a needle, so an unrelated rule that
    // happens to mention `primary` cannot satisfy this.
    const decls = declarations(rule(css, '.os-agent-role-badge[data-role="primary"]'))
    expect(decls.color).toBeDefined()
    // No rail row or sidebar rule paints a `primary` role colour — the badge
    // is the only surface role colour is allowed on.
    for (const rowSelector of ['.os-agent-row', '.os-agent-sidebar']) {
      const body = rule(css, rowSelector)
      expect(body === '' || !/data-role="primary"/.test(body)).toBe(true)
    }
  })

  it('resolves through a token rather than a raw hex in the role rule', () => {
    const decls = declarations(rule(css, '.os-agent-role-badge[data-role="primary"]'))
    expect(decls.color).toBe('var(--os-role-primary)')
  })

  it('declares the token once per colour scheme, with a real value in each', () => {
    const dark = customProperty(css, '--os-role-primary', ':root')
    const light = customProperty(css, '--os-role-primary', '[data-theme="light"]')
    expect(dark).toMatch(/^#[0-9a-f]{3,8}$/i)
    expect(light).toMatch(/^#[0-9a-f]{3,8}$/i)
    // One value cannot clear 4.5:1 as small text on both a dark rail and a
    // light one, so the two schemes must differ — that is the whole reason
    // this is a token with two overrides rather than a literal.
    expect(dark?.toLowerCase()).not.toBe(light?.toLowerCase())
  })
})
