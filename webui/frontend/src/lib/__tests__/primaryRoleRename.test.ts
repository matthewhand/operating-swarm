/**
 * #2096 — the `support` role is now `primary`, and recognition has to survive
 * that rename instead of depending on a field the rename edits.
 *
 * `isSupportAgent` used to be
 *
 *     agentId(agent) === SUPPORT_AGENT_ID || agentName(agent) === 'support'
 *
 * — a comparison against a **display name**. The seat's name is now `Primary`,
 * so that clause is false on the renamed seat, and the id clause only ever
 * matched a directory-discovered blueprint id rather than a renamed seat. Every
 * surface that special-cases the day-to-day seat would have gone quiet on the
 * day of the rename, with nothing raised anywhere.
 *
 * The three things this file pins:
 *
 *  1. **Rename-proof recognition.** `renameSeatInSettings` is the operator's own
 *     edit — the row's name becomes `Primary` and its role becomes `primary` —
 *     and every recogniser has to still answer yes. The old recogniser answers
 *     no, and that is the falsifier.
 *  2. **A stored assignment keeps resolving.** `roles/registry.py` keeps the
 *     retired role registered precisely so an install that already assigned it
 *     is not silently re-labelled. A seat still carrying `support` must keep its
 *     badge, keep its lifecycle tools, and still be recognised as the hub — while
 *     its *badge word* is unchanged, because re-labelling it is the thing the
 *     registry says must not happen.
 *  3. **One declaration.** `supportAgent` declares the role id and its retired
 *     spellings; `agentRoles` re-exports rather than re-spells.
 */
import { describe, expect, it } from 'vitest'
import {
  PRIMARY_ROLE_ID,
  PRIMARY_SEAT_ROLE_SPELLINGS,
  SUPPORT_AGENT_ID,
  SYNTHETIC_SUPPORT,
  isPrimarySeatRole,
  isSupportAgent,
  resolvePrimaryRole,
} from '../supportAgent'
import {
  API_ONLY_ROLE_IDS,
  RETIRED_ROLE_IDS,
  ROLE_PRIMARY,
  SINGLETON_ROLE_IDS,
  agentRole,
  exampleRoleAgents,
  fallbackBlueprintSource,
  isExampleRole,
  isRetiredRole,
  isSingletonRole,
  normalizeAgentRole,
  primaryRoleTakenBy,
  resolveRoleIdentity,
  roleBadgeLabel,
  showsBlueprintEdit,
} from '../agentRoles'
import { isSupportAgent as starterIsSupportAgent, starterAgents } from '../starter-agents'
import { agentRole as toneRole, isSupportAgent as toneIsSupportAgent, roleTone } from '../supportAgents'

/** The operator renames the seat in Settings. This is the whole hazard. */
function renameSeatInSettings<T extends { name?: string | null; role?: unknown }>(row: T): T {
  return { ...row, name: 'Primary', role: PRIMARY_ROLE_ID }
}

describe('#2096 · recognition survives the operator renaming the seat', () => {
  it('the renamed seat is still recognised, and its name is genuinely not `support`', () => {
    const renamed = renameSeatInSettings({ id: 'my-primary-seat', name: 'Support', role: 'support' })
    expect(renamed.name).not.toBe('support')
    expect(renamed.name.toLowerCase()).not.toBe('support')
    expect(isSupportAgent(renamed)).toBe(true)
  })

  it('every recogniser agrees on the renamed seat', () => {
    const renamed = renameSeatInSettings({ id: 'my-primary-seat', name: 'Support', role: 'support' })
    expect(isSupportAgent(renamed)).toBe(true)
    expect(starterIsSupportAgent({ agent_id: renamed.id, role: renamed.role })).toBe(true)
    expect(toneIsSupportAgent({ id: renamed.id, role: renamed.role })).toBe(true)
    expect(roleTone({ id: renamed.id, role: renamed.role })).toBe(PRIMARY_ROLE_ID)
    expect(agentRole({ id: renamed.id, role: PRIMARY_ROLE_ID })).toBe(PRIMARY_ROLE_ID)
    expect(showsBlueprintEdit({ id: renamed.id, role: PRIMARY_ROLE_ID })).toBe(true)
    // Still leads the example-role list after the rename.
    expect(exampleRoleAgents([{ id: 'codey' } as never])[0]?.id).toBe(SYNTHETIC_SUPPORT.id)
  })

  it('recognition does not depend on the display name at all', () => {
    const renamed = renameSeatInSettings({ id: 'my-primary-seat', name: 'Support', role: 'support' })
    const blanked = { ...renamed, name: '' }
    const otherName = { ...renamed, name: 'Zaphod' }
    expect(isSupportAgent(blanked)).toBe(true)
    expect(isSupportAgent(otherName)).toBe(true)
  })

  it('a different seat is not recognised, however it is spelled', () => {
    for (const other of ['', 'codey', 'starter-admin', 'support-bot']) {
      expect(isSupportAgent({ id: other, name: 'Primary' })).toBe(false)
      expect(isSupportAgent({ id: other, name: 'Support' })).toBe(false)
      expect(isSupportAgent({ id: other, name: 'Primary', role: 'gate' })).toBe(false)
    }
  })

  it('the synthetic catalog stub carries the canonical role', () => {
    expect(SYNTHETIC_SUPPORT.role).toBe(PRIMARY_ROLE_ID)
    expect(SYNTHETIC_SUPPORT.name).toBe('OS Bot')
    expect(isSupportAgent(SYNTHETIC_SUPPORT)).toBe(true)
  })

  it('the starter seed carries the canonical role and the new name', () => {
    const seeded = starterAgents()[0]!
    expect(seeded.agent_id).toBe('starter-support')
    expect(seeded.role).toBe(PRIMARY_ROLE_ID)
    expect(seeded.name).toBe('OS Bot')
    expect(starterIsSupportAgent(seeded)).toBe(true)
  })
})

describe('#2096 · a stored `support` assignment keeps resolving', () => {
  it('is still recognised as the hub, on every spelling', () => {
    for (const role of ['support', 'helper', PRIMARY_ROLE_ID, 'osbot', 'os_bot', 'os-bot', 'OS Bot']) {
      expect(isPrimarySeatRole(role)).toBe(true)
      expect(isSupportAgent({ id: 'a-seat', role })).toBe(true)
      expect(starterIsSupportAgent({ agent_id: 'a-seat', role })).toBe(true)
      expect(toneIsSupportAgent({ id: 'a-seat', role })).toBe(true)
      expect(isExampleRole(role)).toBe(true)
    }
  })

  it('keeps its badge word — the registry promises no silent re-labelling', () => {
    // `roles/registry.py`: "Removing them from the registry instead would
    // silently re-label every seat that still carries one". So a stored
    // `support` still READS as Support, and only a seat re-saved after the rename
    // wears the Primary badge. Both spellings have to keep a label, and they are
    // not the same label.
    expect(roleBadgeLabel('support')).toBe('Support')
    expect(roleBadgeLabel(PRIMARY_ROLE_ID)).not.toBe('')
    expect(roleBadgeLabel(PRIMARY_ROLE_ID)).not.toBe('Support')
  })

  it('is still refused for NEW assignment, and still API-only', () => {
    expect(isRetiredRole('support')).toBe(true)
    expect(isRetiredRole(PRIMARY_ROLE_ID)).toBe(false)
    expect(API_ONLY_ROLE_IDS).toContain('support')
    expect(API_ONLY_ROLE_IDS).toContain(PRIMARY_ROLE_ID)
  })

  it('resolves identity before answering the singleton question, in step with the server', () => {
    // **Corrected premise, kept with its reason rather than dropped.** This test
    // used to assert `isSingletonRole('support') === false` and to justify it:
    // "the backend's `validate_role_cardinality` compares the canonical id, so
    // widening this would refuse a write the server permits", with the hole left
    // open on purpose. That premise *was* the defect. The backend resolves a
    // role's identity before it compares it, which is exactly why a seat storing
    // `support` and a seat holding `primary` could both land and leave
    // `primary@rig` failing closed as ambiguous on every ask. Resolving here too
    // is what makes the editor refuse precisely what the server refuses.
    expect(isSingletonRole(PRIMARY_ROLE_ID)).toBe(true)
    expect(isSingletonRole('support')).toBe(true)
    expect(isSingletonRole('helper')).toBe(true)
    expect(isSingletonRole('osbot')).toBe(true)
    expect(resolveRoleIdentity('support')).toBe(PRIMARY_ROLE_ID)
    // And the rename still does not rewrite anything stored: a seat that carries
    // the retired spelling keeps reading as Support, badge and all.
    expect(normalizeAgentRole('support')).toBe('support')
    expect(SINGLETON_ROLE_IDS).toEqual([PRIMARY_ROLE_ID])
  })

  it('names the seat that already holds it, on the canonical spelling', () => {
    expect(primaryRoleTakenBy([{ id: 'other-seat', role: PRIMARY_ROLE_ID }], 'this-seat')).toBe(
      'other-seat',
    )
    expect(primaryRoleTakenBy([{ id: 'this-seat', role: PRIMARY_ROLE_ID }], 'this-seat')).toBeNull()
  })

  it('still offers the seat its Blueprint editor, from either spelling', () => {
    for (const role of ['support', PRIMARY_ROLE_ID]) {
      expect(fallbackBlueprintSource('support', role as never)).toContain('Socratic')
    }
  })

  it('Chief of Staff is retired but was never an example role — and is not promoted', () => {
    expect(isRetiredRole('chief_of_staff')).toBe(true)
    expect(isPrimarySeatRole('chief_of_staff')).toBe(false)
    expect(isExampleRole('chief_of_staff')).toBe(false)
    expect(showsBlueprintEdit({ id: 'cos', name: 'Pat', role: 'chief_of_staff' })).toBe(false)
  })

  it('the tone module resolves the retired spelling without rewriting the stored one', () => {
    // `toneRole` reads a stored `support` as the hub so the icon still resolves…
    expect(toneRole({ id: 'a-seat', role: 'support' })).toBe(PRIMARY_ROLE_ID)
    // …while `agentRoles.agentRole`, which feeds `roleBadgeLabel`, leaves the
    // stored spelling alone so the badge is not silently re-labelled.
    expect(agentRole({ id: 'a-seat', role: 'support' })).toBe('support')
  })
})

describe('#2096 · the role is declared once', () => {
  it('agentRoles re-exports the role id rather than re-spelling it', () => {
    expect(ROLE_PRIMARY).toBe(PRIMARY_ROLE_ID)
    expect(SINGLETON_ROLE_IDS).toEqual([PRIMARY_ROLE_ID])
    expect(API_ONLY_ROLE_IDS).toContain(PRIMARY_ROLE_ID)
    expect(RETIRED_ROLE_IDS as readonly string[]).toContain('support')
  })

  it('every recognition spelling is one `ROLE_ALIASES` already knows', () => {
    // The recognition vocabulary and the role vocabulary are separate lists and
    // have to agree: a spelling the recogniser accepts but `normalizeAgentRole`
    // does not map would be recognised in one module and read as `default` in
    // another, which is the same split this rename is fixing.
    for (const spelling of PRIMARY_SEAT_ROLE_SPELLINGS) {
      expect(isPrimarySeatRole(spelling)).toBe(true)
      expect(isPrimarySeatRole(normalizeAgentRole(spelling))).toBe(true)
      expect(normalizeAgentRole(spelling)).not.toBe('default')
    }
  })

  it('the retired spelling still normalises to ITSELF, so nothing is re-labelled', () => {
    // `roles/registry.py`: "Removing them from the registry instead would
    // silently re-label every seat that still carries one". The FE mirror is
    // `ROLE_ALIASES.support === 'support'`, and this is the assertion that says
    // the rename did not quietly change it to `primary`.
    expect(normalizeAgentRole('support')).toBe('support')
    expect(normalizeAgentRole('helper')).toBe('support')
    expect(isPrimarySeatRole('support')).toBe(true)
  })

  it('resolvePrimaryRole answers with an identity, not a verdict', () => {
    for (const spelling of PRIMARY_SEAT_ROLE_SPELLINGS) {
      expect(resolvePrimaryRole(spelling)).toBe(PRIMARY_ROLE_ID)
    }
    expect(resolvePrimaryRole('  PRIMARY ')).toBe(PRIMARY_ROLE_ID)
    expect(resolvePrimaryRole('OS Bot')).toBe(PRIMARY_ROLE_ID)
    expect(resolvePrimaryRole('gate')).toBe('gate')
    expect(resolvePrimaryRole('')).toBe('')
  })

  it('the blueprint-id namespace is untouched and still distinct from the role', () => {
    // `SUPPORT_AGENT_ID` is a directory-discovered blueprint id — neither the
    // seat id nor the role. Consolidating the three namespaces is its own change;
    // what this asserts is that renaming the ROLE did not quietly repoint it.
    expect(SUPPORT_AGENT_ID).toBe('support')
    expect(SUPPORT_AGENT_ID).not.toBe(PRIMARY_ROLE_ID)
    expect(SUPPORT_AGENT_ID).not.toBe('starter-support')
  })
})
