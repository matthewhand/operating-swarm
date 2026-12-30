/**
 * #1882 — the settings inventory, and the two buckets it splits into.
 *
 * The question this ticket actually asks
 * --------------------------------------
 * "Are the settings currently split between admin and every-user?" The recorded
 * answer was **no**: there were three unrelated `Advanced` disclosures, they
 * disagreed about what belonged in the advanced half, and nothing carried the
 * label to the user. The ticket's fix is not a nicer page — it is a *taxonomy*:
 * "list every setting, classify it, and show the operator bucket for review",
 * with the classification "a property of the setting, declared where it is
 * defined, so it cannot drift between surfaces".
 *
 * So the artefact under test is the classification, and these assertions are
 * about its shape rather than about any UI:
 *
 *  - **Every** section is classified. The field is required, so `tsc` already
 *    refuses an unclassified row; this pins it from the other side, so a section
 *    cannot be quietly classified as `''` or `undefined` to satisfy the type.
 *  - Both buckets are non-empty, because a taxonomy with one bucket is a rename.
 *  - The named preferences are every-user and the named product-wide ones are
 *    operator, by name. That is the ticket's own list, so a later edit that
 *    moves `retention` into the simple surface has to update this contract.
 *    Model providers are discoverable in both surfaces.
 *  - A section cannot be in both buckets, and the ids are unique.
 *
 * The falsifier is in the file's sibling commit: adding a 25th nav row with no
 * `audience` fails `tsc --noEmit` with `Property 'audience' is missing`, and
 * flipping one row's audience makes `the named preferences` red. Both are
 * recorded in the leaf's commit message rather than re-run here, because they
 * mutate product source rather than this file.
 *
 * What this does NOT claim: that a "simple" surface exists. #1882 asks for the
 * toggle to be persisted and not per-browser, and the one owner that can hold it
 * is the shared Django `UserPreference` record — a second store would be the
 * fork the ticket rules out. The taxonomy lands first and the view consumes it.
 */
import { describe, expect, it } from 'vitest'
import {
  SETTINGS_NAV,
  SETTING_AUDIENCE_VALUES,
  type SettingAudience,
} from '../../components/settings/kernel'

/** #1882 question 3: "Is it about how *this person* likes their own experience?" */
const NAMED_EVERY_USER = ['aesthetics', 'about-me', 'rail', 'blueprint', 'llm-profiles'] as const

/** #1882 questions 1 and 2, named in the ticket's own words. */
const NAMED_OPERATOR = [
  // "Seat wiring, provider credentials, rate limits, the exposed ports"
  'remotes',
  'grouping',
  'definition',
  'roles',
  'mcp',
  'cli-agents',
  // "Model routing, system prompt, memory retention"
  'retention',
  'general',
  // the host and the box itself
  'hostname',
  'system',
] as const

const audienceOf = (id: string): SettingAudience | undefined =>
  SETTINGS_NAV.find((item) => item.id === id)?.audience

describe('#1882 — the settings audience taxonomy', () => {
  it('classifies every section, with no bucket outside the two the ticket allows', () => {
    expect(SETTINGS_NAV.length).toBeGreaterThan(0)
    const unclassified = SETTINGS_NAV.filter((item) => !SETTING_AUDIENCE_VALUES.includes(item.audience))
    expect(
      unclassified.map((item) => item.id),
      'every settings section is classified every-user or operator; two buckets, not three',
    ).toEqual([])
  })

  it('gives every section exactly one id, so a section cannot be listed twice', () => {
    const ids = SETTINGS_NAV.map((item) => item.id)
    expect(ids.length).toBe(new Set(ids).size)
  })

  it('leaves both buckets non-empty — a taxonomy with one bucket is a rename', () => {
    const counts = SETTING_AUDIENCE_VALUES.map(
      (audience) => [audience, SETTINGS_NAV.filter((item) => item.audience === audience).length] as const,
    )
    for (const [audience, count] of counts) {
      expect(count, `${audience} has at least one section`).toBeGreaterThan(0)
    }
    // The split is a minority/majority one, not a coin toss: a simple surface
    // that offered half the settings would not be the shorter list #1882 wants.
    const everyUser = counts.find(([audience]) => audience === 'every-user')![1]
    expect(
      everyUser,
      'the every-user bucket is the shorter list, which is the point of a simple surface',
    ).toBeLessThan(SETTINGS_NAV.length / 2)
  })

  it('puts the named preferences in the every-user bucket', () => {
    for (const id of NAMED_EVERY_USER) {
      expect(audienceOf(id), `${id} is every-user`).toBe('every-user')
    }
  })

  it('puts the named product-wide and host sections in the operator bucket', () => {
    for (const id of NAMED_OPERATOR) {
      expect(audienceOf(id), `${id} is operator`).toBe('operator')
    }
  })

  it('leaves no section unclassified by omission, including the read-only feeds', () => {
    // The two audit feeds are the easiest rows to leave out of an inventory
    // because they configure nothing. They still ship to whoever can see them,
    // so a simple surface must decide about them rather than inherit them.
    expect(audienceOf('backend-audit')).toBe('operator')
    expect(audienceOf('operator-activity')).toBe('operator')
    expect(audienceOf('experimental')).toBe('operator')
  })
})
