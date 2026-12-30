/**
 * Declared (openai-agents) roster faces must carry the runtime's working
 * state.
 *
 * A single-active team answers with one participant, so the panes that show
 * the roster have to be able to say which one it was. They could not: the
 * declared faces were rebuilt from the static persona parse at the draw site
 * and arrived with no working state and no seat to resolve one against, so
 * neither the sidepane nor the chat header lit a single member.
 */
import { describe, expect, it } from 'vitest'
import {
  declaredRosterForTeam,
  declaredSeatForPersona,
  facesFromDeclaredRoster,
} from '../declaredRoster'

const catalog = [
  {
    id: 'sdlc_handoff',
    persona_count: 3,
    personas: [{ name: 'BA' }, { name: 'Engineer' }, { name: 'Tester' }],
  },
]

// The shipped single-active roster: persona names and member ids agree.
const sdlcTeam = {
  id: 'demo-sdlc-pipeline',
  blueprintId: 'sdlc_handoff',
  members: [
    { id: 'cos', name: 'Chief of Staff' },
    { id: 'ba', name: 'BA' },
    { id: 'engineer', name: 'Engineer' },
    { id: 'tester', name: 'Tester' },
  ],
}

describe('declaredRosterForTeam seats', () => {
  it('carries the roster members so a face can bind to a running seat', () => {
    const roster = declaredRosterForTeam(sdlcTeam, catalog)
    expect(roster?.seats.map((seat) => seat.id)).toEqual([
      'cos',
      'ba',
      'engineer',
      'tester',
    ])
  })

  it('is empty when the roster has not loaded its members', () => {
    const roster = declaredRosterForTeam({ id: 'squad', blueprintId: 'sdlc_handoff' }, catalog)
    expect(roster?.seats).toEqual([])
  })
})

describe('declaredSeatForPersona', () => {
  it('binds on an agreeing member id', () => {
    expect(declaredSeatForPersona('Engineer', [{ id: 'engineer' }])?.id).toBe('engineer')
  })

  it('binds on an agreeing member name', () => {
    expect(
      declaredSeatForPersona('Chief of Staff', [{ id: 'cos', name: 'Chief of Staff' }])?.id,
    ).toBe('cos')
  })

  it('invents no binding when nothing agrees', () => {
    expect(declaredSeatForPersona('Tester', [{ id: 'qa-bot' }])).toBeNull()
    expect(declaredSeatForPersona('Tester', [])).toBeNull()
  })
})

describe('facesFromDeclaredRoster working state', () => {
  const roster = declaredRosterForTeam(sdlcTeam, catalog)!

  it('marks only the seat the runtime reports as running', () => {
    const faces = facesFromDeclaredRoster(roster, 'demo-sdlc-pipeline', (seat) => seat === 'ba')
    expect(faces.map((face) => [face.name, face.working])).toEqual([
      ['BA', true],
      ['Engineer', false],
      ['Tester', false],
    ])
  })

  it('marks every running seat under a fan-out', () => {
    const faces = facesFromDeclaredRoster(roster, 'demo-sdlc-pipeline', (seat) =>
      seat === 'ba' || seat === 'tester',
    )
    expect(faces.filter((face) => face.working).map((face) => face.name)).toEqual([
      'BA',
      'Tester',
    ])
  })

  it('binds each face to the seat it names', () => {
    const faces = facesFromDeclaredRoster(roster, 'demo-sdlc-pipeline')
    expect(faces.map((face) => face.agentId)).toEqual(['ba', 'engineer', 'tester'])
  })

  it('leaves an unbound face without a seat so it cannot animate', () => {
    const mixed = declaredRosterForTeam(
      {
        id: 'demo-bridge',
        blueprintId: 'sdlc_handoff',
        members: [
          { id: 'grok-cli', name: 'Grok CLI' },
          { id: 'hermes-remote', name: 'Hermes Remote' },
        ],
      },
      catalog,
    )!
    const faces = facesFromDeclaredRoster(mixed, 'demo-bridge', () => true)
    expect(faces.every((face) => face.agentId === undefined)).toBe(true)
    expect(faces.every((face) => face.working === false)).toBe(true)
  })

  it('is unchanged when no predicate is supplied', () => {
    const faces = facesFromDeclaredRoster(roster, 'demo-sdlc-pipeline')
    expect(faces.map((face) => face.id)).toEqual([
      'demo-sdlc-pipeline:ba',
      'demo-sdlc-pipeline:engineer',
      'demo-sdlc-pipeline:tester',
    ])
    expect(faces.every((face) => !face.working)).toBe(true)
  })

  it('keeps the generic fallback for an unparsable roster', () => {
    const junk = declaredRosterForTeam(
      { id: 'bad', blueprintId: 'junk', members: [{ id: 'x', name: 'X' }] },
      [{ id: 'junk', persona_count: 1, personas: [] }],
    )!
    const faces = facesFromDeclaredRoster(junk, 'bad', () => true)
    expect(faces).toHaveLength(1)
    expect(faces[0]?.id).toBe('bad:generic')
    expect(faces[0]?.working).toBeUndefined()
  })
})