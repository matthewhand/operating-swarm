/**
 * Grouping taxonomy — the relation model the view renders from.
 *
 * These assert the properties the issue is actually about, in the terms the
 * backend uses, so a future edit that flattens the three relations back into a
 * member list fails here rather than shipping a taxonomy that teaches nothing.
 */
import { describe, expect, it } from 'vitest'
import {
  GROUPING_RELATIONS,
  RELATION_DISPLAY,
  relationForRoster,
  relationHasEdges,
  relationHasOrder,
  parseRosterForGrouping,
  parseSectionForGrouping,
  reorderMembers,
  sequentialOrder,
  unconfiguredRelationReason,
} from '../groupingTaxonomy'
import { buildRigTopology } from '../rigTopology'

/**
 * #1904 — each grouping behaviour gets its own name, and none of them is the
 * bare word that three unrelated surfaces used to share.
 *
 * These read `RELATION_DISPLAY`, the map the pane renders from, rather than the
 * file's text. The backend declares the same three names in
 * `src/swarm/core/grouping.py` (`RELATION_NAMES`), with the relation each
 * behaviour implements and the existing name it takes over; both sides pin the
 * same three strings, so a one-sided rename shows up as a failing suite rather
 * than as a product that calls one thing two names.
 */
describe('every grouping behaviour has its own name', () => {
  it('names each relation, and no two relations share a name', () => {
    const names = GROUPING_RELATIONS.map((relation) => RELATION_DISPLAY[relation].name)
    expect(names).toEqual(['Section', 'Concurrent group', 'Sequential group'])
    expect(new Set(names).size).toBe(names.length)
  })

  it('names each relation with a distinct short label too', () => {
    // The short label is what a compact header renders, so two relations
    // colliding there is the same bug one level down.
    const shorts = GROUPING_RELATIONS.map((relation) => RELATION_DISPLAY[relation].short)
    expect(new Set(shorts).size).toBe(shorts.length)
  })

  it('never names a grouping with the bare word "Group"', () => {
    // "Group" was one exported constant shared by this taxonomy's two roster
    // relations and by the LLM-profile alias registry — an alias has one seat
    // behind it and groups nothing. `lib/rigLabels.ts` no longer exports it, and
    // the registry sheet reads "Profiles", which is what lets this hold.
    const bare = ['group', 'groups']
    const offenders = GROUPING_RELATIONS.filter((relation) =>
      bare.includes(RELATION_DISPLAY[relation].name.trim().toLowerCase()),
    )
    expect(offenders).toEqual([])
  })

  it('gives every relation a summary that says what its members do', () => {
    for (const relation of GROUPING_RELATIONS) {
      expect(RELATION_DISPLAY[relation].summary.trim().length).toBeGreaterThan(0)
    }
  })
})

function roster(over: Record<string, unknown> = {}) {
  return {
    id: 'squad',
    name: 'Squad',
    members: [
      { id: 'lead', name: 'Lead', kind: 'api', role: 'chief_of_staff', source: 'blueprint:lead' },
      { id: 'second', name: 'Second', kind: 'api', role: 'default', source: 'blueprint:second' },
    ],
    wires: { handoff: false, as_tool: false },
    ...over,
  }
}

describe('the relation comes from the stored data, not from a choice', () => {
  it('reads an absent sequential flag as concurrent — what the executor does', () => {
    // `normalize_sequential` defaults to false and `execute_roster` gathers the
    // members, so an existing roster really does answer at once. Rendering it
    // as anything else would reclassify a working group.
    const parsed = parseRosterForGrouping(roster())
    expect(parsed.relation).toBe('concurrent')
    expect(parsed.unconfigured).toBe(false)
  })

  it('reads sequential: true as a chain', () => {
    const parsed = parseRosterForGrouping(
      roster({ sequential: true, tools: [{ type: 'handoff', to: 'second' }] }),
    )
    expect(parsed.relation).toBe('sequential')
    expect(sequentialOrder(parsed).map((m) => m.id)).toEqual(['lead', 'second'])
  })

  it('treats a roster that is not an object as unconfigured rather than empty-and-fine', () => {
    const parsed = parseRosterForGrouping('not a roster')
    expect(parsed.unconfigured).toBe(true)
    expect(parsed.problems.length).toBeGreaterThan(0)
  })
})

describe('only a sequential group has an order, and only a sequential group has edges', () => {
  it('gives a Section neither', () => {
    // A Section has no edges, so an order control on one is a lie about what
    // the thing is. This is the assertion that keeps a future "just add reorder
    // everywhere" from being a small, reasonable-looking change.
    expect(relationHasOrder('none')).toBe(false)
    expect(relationHasEdges('none')).toBe(false)
  })

  it('gives a concurrent group no order — nothing reads it', () => {
    // Fan-out is `asyncio.gather`; members array order is not consulted.
    expect(relationHasOrder('concurrent')).toBe(false)
    expect(relationHasEdges('concurrent')).toBe(false)
  })

  it('gives a sequential group both', () => {
    expect(relationHasOrder('sequential')).toBe(true)
    expect(relationHasEdges('sequential')).toBe(true)
  })

  it('names exactly three relations', () => {
    expect([...GROUPING_RELATIONS]).toEqual(['none', 'concurrent', 'sequential'])
  })
})

describe('availability and configured wiring are separate', () => {
  it('keeps sequential relay order without declared tool wiring', () => {
    const parsed = parseRosterForGrouping(roster({ sequential: true }))
    expect(parsed.edges).toEqual([])
    expect(parsed.unconfigured).toBe(false)
    expect(sequentialOrder(parsed).map(member => member.id)).toEqual(['lead', 'second'])
  })

  it('does NOT flag a concurrent roster for having no edges', () => {
    // Simultaneity is not expressed as arrows, so demanding edges would mark
    // every correct concurrent group as broken.
    const parsed = parseRosterForGrouping(roster())
    expect(parsed.edges).toEqual([])
    expect(parsed.unconfigured).toBe(false)
  })

  it('flags any group with no members', () => {
    const parsed = parseRosterForGrouping(roster({ members: [], sequential: true }))
    expect(parsed.unconfigured).toBe(true)
    expect(parsed.unconfiguredReason).toMatch(/no runnable members/i)
  })
})

describe('edges keep the distinction the store went out of its way to keep', () => {
  it('maps handoff to delegates_to and as_tool to collaborates_with', () => {
    // `rig_topology.py` makes exactly this mapping. A view that flattened both
    // into "connected to" would discard the derived booleans
    // `team_rosters.py` preserves for old readers.
    const parsed = parseRosterForGrouping(
      roster({
        sequential: true,
        tools: [
          { type: 'handoff', to: 'second' },
          { type: 'as_tool', agent: 'second' },
        ],
      }),
    )
    expect(parsed.edges).toEqual([
      { from: 'lead', to: 'second', kind: 'delegates_to', channel: 'handoff' },
      { from: 'lead', to: 'second', kind: 'collaborates_with', channel: 'as_tool' },
    ])
    expect(parsed.unconfigured).toBe(false)
  })

  it('does not double-count when tools and legacy wires are both present', () => {
    // Mirrors rig_topology: tools win, and the legacy booleans are consulted
    // only when a roster declares no tools at all.
    const parsed = parseRosterForGrouping(
      roster({
        sequential: true,
        wires: { handoff: true, as_tool: true },
        tools: [{ type: 'handoff', to: 'second' }],
      }),
    )
    expect(parsed.edges).toHaveLength(1)
    expect(parsed.edges[0].channel).toBe('handoff')
  })

  it('falls back to legacy wires for a roster that predates Tools slots', () => {
    const parsed = parseRosterForGrouping(
      roster({ sequential: true, wires: { handoff: true, as_tool: false } }),
    )
    expect(parsed.edges).toEqual([
      { from: 'lead', to: 'second', kind: 'delegates_to', channel: 'handoff' },
    ])
  })

  it('produces no edge for an mcp slot — a server grant is not a member relation', () => {
    const parsed = parseRosterForGrouping(
      roster({ sequential: true, tools: [{ type: 'mcp', server: 'example', agents: [] }] }),
    )
    expect(parsed.edges).toEqual([])
    expect(parsed.unconfigured).toBe(false)
  })

  it('ignores an edge that names a member not on the roster', () => {
    // The view never invents a node, so a dangling edge is dropped rather than
    // drawn pointing at nothing.
    const parsed = parseRosterForGrouping(
      roster({ sequential: true, tools: [{ type: 'handoff', to: 'ghost' }] }),
    )
    expect(parsed.edges).toEqual([])
  })
})

describe('unknown keys are rejected, not ignored', () => {
  it('names an unrecognised roster field', () => {
    // A typo that silently no-ops is worse than an error: the operator would
    // believe they configured something that does not exist.
    const parsed = parseRosterForGrouping(roster({ seqeuntial: true }))
    expect(parsed.problems).toContain('seqeuntial: unknown key')
  })

  it('does not apply the value of a mis-spelled field', () => {
    // The failure mode this rules out: the typo is reported AND the real
    // setting stays off, instead of the typo being quietly honoured.
    const parsed = parseRosterForGrouping(roster({ seqeuntial: true }))
    expect(parsed.relation).toBe('concurrent')
  })

  it('reports an unknown tool type without throwing', () => {
    const parsed = parseRosterForGrouping(
      roster({ sequential: true, tools: [{ type: 'telepathy', to: 'second' }] }),
    )
    expect(parsed.problems.join(' ')).toMatch(/unknown tool type/i)
    expect(parsed.unconfigured).toBe(false)
  })

  it('reports an unknown key inside a tool slot', () => {
    const parsed = parseRosterForGrouping(
      roster({ sequential: true, tools: [{ type: 'handoff', to: 'second', too: 'second' }] }),
    )
    expect(parsed.problems.join(' ')).toMatch(/handoff\]\.too/)
  })

  it('reports an unknown key on a member row', () => {
    const parsed = parseRosterForGrouping(
      roster({
        members: [{ id: 'solo', name: 'Solo', kind: 'api', role: 'default', nicknam: 'x' }],
      }),
    )
    expect(parsed.problems.join(' ')).toMatch(/members\[\]\.nicknam/)
  })

  it('accepts every key the roster schema actually publishes', () => {
    // The counterpart to the rejection tests: a row the backend legitimately
    // sends must not be reported as damaged, or every real group would show a
    // false warning.
    const parsed = parseRosterForGrouping(
      roster({
        object: 'team_roster',
        chief_of_staff_id: 'lead',
        chief_of_staff_instructions: 'Coordinate.',
        blueprint_id: 'bp',
        persona_count: 2,
        personas: [{ name: 'A' }],
        tools: [{ type: 'handoff', to: 'second', from: 'lead' }],
      }),
    )
    expect(parsed.problems).toEqual([])
  })
})

describe('a Section projects onto grouping and nothing else', () => {
  it('reads members and names the relation none', () => {
    const parsed = parseSectionForGrouping({
      id: 'sec-1',
      name: 'Frontend',
      members: ['codey'],
    })
    expect(parsed.relation).toBe('none')
    expect(parsed.members.map((m) => m.id)).toEqual(['codey'])
  })

  it('uses a known display name for a member when the caller supplies one', () => {
    const parsed = parseSectionForGrouping(
      { id: 'sec-1', name: 'Frontend', members: ['codey'] },
      { codey: { name: 'Codey', kind: 'api' } },
    )
    expect(parsed.members[0].name).toBe('Codey')
  })

  it('de-duplicates a repeated member rather than drawing it twice', () => {
    const parsed = parseSectionForGrouping({ id: 's', name: 'S', members: ['a', 'a', 'b'] })
    expect(parsed.members.map((m) => m.id)).toEqual(['a', 'b'])
  })
})

describe('reordering moves one seat and stops at the ends', () => {
  it('moves a member later', () => {
    expect(reorderMembers(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c'])
  })

  it('moves a member earlier', () => {
    expect(reorderMembers(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b'])
  })

  it('does not wrap at either end', () => {
    // A silently wrapping list looks like a working reorder while moving the
    // wrong seat, so the ends are no-ops.
    expect(reorderMembers(['a', 'b', 'c'], 0, -1)).toEqual(['a', 'b', 'c'])
    expect(reorderMembers(['a', 'b', 'c'], 2, 1)).toEqual(['a', 'b', 'c'])
  })

  it('does not mutate the input', () => {
    const ids = ['a', 'b', 'c']
    reorderMembers(ids, 0, 2)
    expect(ids).toEqual(['a', 'b', 'c'])
  })

  it('returns no chain for a relation that has no order', () => {
    // Guards the caller: a concurrent group cannot be rendered as a chain even
    // if something asks for one.
    expect(sequentialOrder(parseRosterForGrouping(roster()))).toEqual([])
  })
})

/**
 * #1905 — one derivation, two callers.
 *
 * The relation is not stored anywhere new. `sequential` is the stored flag,
 * `normalize_sequential` (`src/swarm/core/team_rosters.py:71`) is what coerces
 * it, and `execute_roster` reads that same flag and nothing else. So the
 * frontend's job is to coerce it the same way — and the coercion is where the
 * two used to disagree.
 */
describe('#1905 relationForRoster mirrors normalize_sequential', () => {
  it('reads a stored boolean', () => {
    expect(relationForRoster({ sequential: true })).toBe('sequential')
    expect(relationForRoster({ sequential: false })).toBe('concurrent')
  })

  it('reads an absent flag as concurrent, which is what the backend stores', () => {
    // Off is the default on purpose: a roster that predates the toggle keeps
    // fanning out, so relabelling it would change what it does.
    expect(relationForRoster({})).toBe('concurrent')
    expect(relationForRoster({ sequential: null })).toBe('concurrent')
  })

  it('reads the string "false" as OFF, where JavaScript truthiness would read it as ON', () => {
    // `normalize_sequential` accepts only {"1","true","yes","on","sequential"}.
    // `Boolean("false")` is `true`, so a truthiness test would draw a chain for
    // a roster the executor fans out — the view disagreeing with the behaviour.
    expect(relationForRoster({ sequential: 'false' })).toBe('concurrent')
    expect(relationForRoster({ sequential: 'FALSE' })).toBe('concurrent')
    expect(relationForRoster({ sequential: ' no ' })).toBe('concurrent')
    // And the words it does accept.
    for (const on of ['1', 'true', 'TRUE', ' yes ', 'on', 'sequential']) {
      expect(relationForRoster({ sequential: on })).toBe('sequential')
    }
  })

  it('reads a number the way normalize_sequential does', () => {
    expect(relationForRoster({ sequential: 1 })).toBe('sequential')
    expect(relationForRoster({ sequential: 0 })).toBe('concurrent')
  })

  it('refuses to invent a relation out of something that is not a roster', () => {
    // A Section is not a roster, so `none` cannot come out of here. Anything
    // unrecognised reports the behaviour the executor would give it: fan-out.
    expect(relationForRoster(null)).toBe('concurrent')
    expect(relationForRoster(undefined)).toBe('concurrent')
    expect(relationForRoster('sequential')).toBe('concurrent')
    expect(relationForRoster([{ sequential: true }])).toBe('concurrent')
  })

  it('is what the parser derives from, so the pane and the editor cannot diverge', () => {
    // The composer previously used JavaScript truthiness on the same flag. One
    // function, so there is no second answer to drift.
    expect(parseRosterForGrouping({ sequential: 'false' }).relation).toBe(
      relationForRoster({ sequential: 'false' }),
    )
    expect(parseRosterForGrouping({ sequential: 'false' }).relation).toBe('concurrent')
  })
})

describe('#1905 unconfiguredRelationReason is relation-specific', () => {
  it('calls a sequential group with no declared direction unconfigured', () => {
    expect(unconfiguredRelationReason('sequential', 3, 0)).toMatch(/handoff or as-tool slot/)
  })

  it('does not call a concurrent group with no edges unconfigured', () => {
    // The opposite failure: simultaneity is not expressed as arrows, so demanding
    // them would flag every correct concurrent group as broken.
    expect(unconfiguredRelationReason('concurrent', 3, 0)).toBeUndefined()
  })

  it('calls any relation with no members unconfigured', () => {
    expect(unconfiguredRelationReason('none', 0, 0)).toMatch(/no members/i)
    expect(unconfiguredRelationReason('concurrent', 0, 0)).toMatch(/no members/i)
  })

  it('accepts a sequential group that declared a direction', () => {
    expect(unconfiguredRelationReason('sequential', 3, 2)).toBeUndefined()
  })

  it('distinguishes the settings relay from the topology editor’s wiring state', () => {
    const raw = { name: 'Squad', members: roster().members, sequential: true }
    expect(parseRosterForGrouping(raw).unconfigured).toBe(false)
    expect(buildRigTopology(raw).unconfiguredReason).toBeTruthy()
  })
})
