/**
 * #2037 — every seat kind names itself, and an unknown one keeps its id.
 *
 * The transcript's attribution line has to name two seats, and the id that lands
 * on it is whatever the runtime recorded: a blueprint slug for an `api` seat, an
 * agent id for a `cli` one, a roster member id for a `team` seat, a remote's own
 * id for a `remote` one. The index used to be built from the first two rosters
 * only, so the other two kinds rendered as `Written by a3f1c9e2`.
 *
 * Two properties are asserted here, and the second is the one that matters:
 *
 *   1. all four kinds resolve;
 *   2. **an id no roster knows renders as itself** — never as the presenter, never
 *      as the page's seat, never as a name borrowed from a similar-looking id.
 *      That is the substitution the whole two-field design refuses, and a
 *      resolver is exactly where it would come back.
 *
 * FAIL-BEFORE: `seatNameIndex` / `seatNameFromIndex` did not exist, and the
 * lookup they replace was a two-roster `useMemo` in `ChatMessageList`. Every
 * case below is therefore either a missing export or, for the team/remote cases,
 * a raw id where a name belongs.
 */
import { describe, expect, it } from 'vitest'
import { SEAT_KINDS, seatNameFromIndex, seatNameIndex } from '../seatNames'

const BLUEPRINTS = [{ id: 'architect', name: 'Architect' }]
const CLI_AGENTS = [{ id: 'codey', name: 'Codey' }]
const TEAM_MEMBERS = [
  { id: 'mira', name: 'Mira', kind: 'api' },
  { id: 'dax', name: 'Dax', kind: 'remote' },
]
const REMOTES = [{ id: 'forge', title: 'Forge', kind: 'trueforge' }]

const ALL_SOURCES = {
  blueprints: BLUEPRINTS,
  cliAgents: CLI_AGENTS,
  teamMembers: TEAM_MEMBERS,
  remotes: REMOTES,
}

const nameOf = seatNameFromIndex(seatNameIndex(ALL_SOURCES))

describe('#2037 the seat-name index covers every seat kind', () => {
  it('declares the four first-class kinds and resolves one seat of each', () => {
    // `AGENTS.md` §3 makes four kinds first class. Naming them in the test means
    // a kind added there without a source here fails here rather than in a
    // transcript, one raw id at a time.
    expect([...SEAT_KINDS]).toEqual(['api', 'cli', 'remote', 'team'])

    expect(nameOf('architect')).toBe('Architect')
    expect(nameOf('codey')).toBe('Codey')
    expect(nameOf('mira')).toBe('Mira')
    expect(nameOf('dax')).toBe('Dax')
    // A remote seat is written down under two ids in this codebase — bare in the
    // chat URL, `remote:`-prefixed in the rail — and both name the same seat.
    expect(nameOf('remote:forge')).toBe('Forge')
    expect(nameOf('forge')).toBe('Forge')
  })

  it('names a seat under both the bare and the prefixed id without duplicating it', () => {
    const index = seatNameIndex(ALL_SOURCES)
    expect(index.get('forge')).toBe('Forge')
    expect(index.get('remote:forge')).toBe('Forge')
    expect(index.size).toBe(6)
  })
})

describe('#2037 an unresolved id keeps its own name', () => {
  it('renders an unknown id as itself, not as anything else on the machine', () => {
    // The case the widening could get wrong. A resolver that reached for the
    // presenter, the page's seat, or a prefix-stripped near-miss would put a
    // confident wrong name on a provenance line.
    expect(nameOf('retired-seat')).toBe('retired-seat')
    expect(nameOf('a3f1c9e2')).toBe('a3f1c9e2')
    // Near misses are not matches. Case and a stripped prefix are two different
    // strings, and neither is the seat that was asked about. (Padding is not in
    // this list on purpose: a padded id IS the same id, and the next case says
    // so.)
    expect(nameOf('Codey')).toBe('Codey')
    expect(nameOf('codey/2')).toBe('codey/2')
    expect(nameOf('remote:')).toBe('remote:')
  })

  it('trims the id it is given, because a padded id resolves to no seat', () => {
    // Same rule the wire boundary applies: `produced_by: '  mira  '` hydrates to
    // `'mira'`, and a resolver that did not trim would miss its own roster.
    expect(nameOf('  mira  ')).toBe('Mira')
  })

  it('answers with nothing at all for a blank id rather than a placeholder', () => {
    for (const blank of ['', '   ', undefined, null]) {
      expect(nameOf(blank as string)).toBe('')
    }
  })
})

describe('#2037 roster precedence', () => {
  it('lets an earlier roster keep an id a later one also claims', () => {
    // `codey` is a CLI agent here and also a configured remote. First-wins is
    // what keeps the two from each overwriting the other into a name that is
    // wrong about one of them.
    const name = seatNameFromIndex(
      seatNameIndex({
        cliAgents: [{ id: 'codey', name: 'Codey' }],
        remotes: [{ id: 'codey', title: 'Codey Remote', kind: 'trueforge' }],
      }),
    )
    expect(name('codey')).toBe('Codey')
    expect(name('remote:codey')).toBe('Codey Remote')
  })

  it('ignores a row with no usable name instead of writing an empty label', () => {
    // An empty name on a provenance line is worse than an id: it looks resolved.
    const index = seatNameIndex({
      blueprints: [{ id: 'nameless', name: '   ' }],
      cliAgents: [{ id: 'codey', name: 'Codey' }],
      teamMembers: [{ id: 'also-nameless' }],
      remotes: [{ id: 'unlabelled-remote' }],
    })
    expect(index.has('nameless')).toBe(false)
    expect(index.has('also-nameless')).toBe(false)
    expect(index.has('unlabelled-remote')).toBe(false)
    expect(index.has('remote:unlabelled-remote')).toBe(false)
  })

  it('survives missing and malformed rosters without inventing entries', () => {
    const empty = seatNameIndex({})
    expect(empty.size).toBe(0)
    const junk = seatNameIndex({
      blueprints: null,
      cliAgents: undefined,
      teamMembers: [null, 'codey', 42] as unknown as [],
      remotes: {} as unknown as [],
    })
    expect(junk.size).toBe(0)
  })

  it('does not mutate the rosters it was handed', () => {
    const rows = [{ id: 'b', name: 'B' }, { id: 'a', name: 'A' }]
    const snapshot = JSON.stringify(rows)
    seatNameIndex({ blueprints: rows })
    expect(JSON.stringify(rows)).toBe(snapshot)
  })
})
