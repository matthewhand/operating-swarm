import { describe, expect, it } from 'vitest'
import * as rigLabels from '../rigLabels'

/**
 * The registry surface is named "Profile", and the word "Group" is gone from
 * this module entirely.
 *
 * `RIG` / `RIGS` / `rigWord` used to be one display term for both the
 * LLM-profile alias registry and a grouping, which is the collision #1904
 * exists to close: a "Group" on screen could be an alias with one seat behind
 * it or a set of seats that answer together. So the assertions are two-sided —
 * the new term is there, and the shared one is *no longer exported*, read off
 * the module namespace rather than off the file's text.
 */
describe('#1222 / #1362 / #1904 display vocabulary', () => {
  it('names the LLM-profile alias registry "Profile" in singular and plural', () => {
    expect(rigLabels.PROFILE).toBe('Profile')
    expect(rigLabels.PROFILES).toBe('Profiles')
    expect(rigLabels.profileWord(1)).toBe('Profile')
    expect(rigLabels.profileWord(2)).toBe('Profiles')
    expect(rigLabels.profileWord(1, { lower: true })).toBe('profile')
    expect(rigLabels.profileWord(0, { lower: true })).toBe('profiles')
  })

  it('exports no shared word for "a grouping" any more', () => {
    // The absence is the assertion. Before the rename these were all exported
    // and read "Group", which is why one word named a profile alias and both
    // roster relations. A grouping is named by its relation instead — see
    // `lib/groupingTaxonomy.ts` and `src/swarm/core/grouping.py`.
    expect('RIG' in rigLabels).toBe(false)
    expect('RIGS' in rigLabels).toBe(false)
    expect('RIG_LOWER' in rigLabels).toBe(false)
    expect('RIGS_LOWER' in rigLabels).toBe(false)
    expect('rigWord' in rigLabels).toBe(false)
    expect('RigWordOptions' in rigLabels).toBe(false)
  })

  it('names the OpenRig edge kinds 1:1', () => {
    expect([...rigLabels.RIG_EDGE_KINDS]).toEqual([
      'delegates_to',
      'collaborates_with',
      'can_observe',
    ])
    expect(rigLabels.RIG_EDGE_LABEL.delegates_to).toBe('delegates to')
    expect(rigLabels.RIG_EDGE_LABEL.collaborates_with).toBe('collaborates with')
    expect(rigLabels.RIG_EDGE_LABEL.can_observe).toBe('can observe')
  })
})