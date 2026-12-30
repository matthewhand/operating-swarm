/**
 * One seat vocabulary, not four.
 *
 * The frontend declared the seat kinds in four places — the API wire types,
 * the routing module, the health store and the health transport — and the
 * copies disagreed. The two health ones omitted `team`, so a team seat could
 * not be handed to the health store at all, and any health or availability
 * check written against them silently never fired for a team: a dead roster
 * looked exactly like a working one. The routing and health modules also
 * exported the same name (`SeatKind`) for two different sets, so an import
 * read as agreement when it was a mismatch.
 *
 * What is pinned here:
 *
 *  - `SEAT_KINDS` is the runtime list and `SeatKind` is derived from it, so
 *    the type and the list cannot drift apart.
 *  - Its members are exactly the four first-class kinds the backend
 *    enumerates (`kind_bases.KIND_*`, which `core.seat_kind.SEAT_KINDS`
 *    re-derives). `blueprint` is a catalog *row label*, not a seat: the backend
 *    maps it onto `api` and refuses it as a routing kind.
 *  - Every module's seat kind is the *same* type, so no module can hold a
 *    narrower copy again. Proven by assignment, not by reading source.
 *  - A team seat is representable in the health store, is keyed and labelled
 *    from a real turn failure, and is never sent to the probe endpoint —
 *    because the backend has no team probe and answers `unknown seat kind`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SEAT_KINDS, SEAT_KIND_NAMES, isSeatKind, type SeatKind } from '../api'
import { parseSeatOffer } from '../blueprintSeats'
import { parallelFanOutKindFor } from '../seatCapabilities'
import type { SeatKind as HealthSeatKind, SeatRef } from '../seatHealth'
import {
  __setSeatHealthProber,
  isProbeableSeatKind,
  noteTurnFailure,
  noteTurnSuccess,
  resetSeatHealth,
  seatHealth,
  seatIsBroken,
  trackSeatHealth,
} from '../seatHealth'
import {
  SEAT_KIND_PARAM,
  hydrateSeatFromSearchParams,
  isValidHeaderSeatKey,
  type SeatKind as RoutingSeatKind,
} from '../seatRouting'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('the seat vocabulary is defined once', () => {
  it('lists exactly the four first-class kinds the backend enumerates', () => {
    expect([...SEAT_KINDS]).toEqual(['api', 'cli', 'remote', 'team'])
  })

  it('narrows a wire string without a cast, and refuses the non-seats', () => {
    for (const kind of SEAT_KINDS) expect(isSeatKind(kind)).toBe(true)
    // `blueprint` is the recipe a catalog row publishes, not a harness a turn
    // runs on: `seat_kind.normalize_seat_kind('blueprint')` is None and
    // `seat_kind_from_stored('blueprint')` is 'api'.
    for (const notASeat of ['blueprint', 'design', 'chat', 'herdr', 'llm', '']) {
      expect(isSeatKind(notASeat)).toBe(false)
    }
  })

  it('gives every seat kind a routing param, so none can be dropped', () => {
    expect(Object.keys(SEAT_KIND_PARAM).sort()).toEqual([...SEAT_KINDS].sort())
  })

  it('publishes the five catalog wire names as the one seat kind plus blueprint', () => {
    expect([...SEAT_KIND_NAMES]).toEqual(['api', 'cli', 'remote', 'team', 'blueprint'])
  })

  it('is the same type in the routing module and the health store', () => {
    // Compile-time identity. A module that re-declared a narrower union would
    // fail here, which is the whole point: `team` cannot be routed in one
    // module and un-healthable in another.
    const routed: RoutingSeatKind = 'team'
    const healthy: HealthSeatKind = routed
    const canonical: SeatKind = healthy
    expect(isSeatKind(canonical)).toBe(true)
  })

  it('routes and validates a team seat through the canonical params', () => {
    expect(hydrateSeatFromSearchParams({ team: 'office' })).toMatchObject({
      kind: 'team',
      id: 'office',
    })
    expect(SEAT_KIND_PARAM.team).toBe('team')
    expect(isValidHeaderSeatKey('team:office')).toBe(true)
  })

  it('reads a team catalog row as a team seat, not as an unknown row', () => {
    const offer = parseSeatOffer({ id: 'office' } as never)
    expect(offer.kind).toBe('other')
    const teamRow = parseSeatOffer({
      id: 'office',
      seat_kind: 'team',
    } as never)
    expect(teamRow.kind).toBe('team')
  })

  it('reports the fan-out gating kind for a team seat as a canonical seat kind', () => {
    expect(parallelFanOutKindFor({ teamId: 'office' })).toBe('team')
    expect(isSeatKind(parallelFanOutKindFor({ teamId: 'office' }))).toBe(true)
  })
})

describe('a team seat in the health store', () => {
  const probeMock = vi.fn()

  beforeEach(() => {
    resetSeatHealth()
    probeMock.mockReset()
    __setSeatHealthProber((seats) => probeMock(seats))
  })

  afterEach(() => {
    resetSeatHealth()
    __setSeatHealthProber(null)
  })

  it('is representable as a SeatRef — the narrow union could not express it', () => {
    // No cast: this assignment is the type-level proof. With a three-member
    // health union `kind: 'team'` does not compile.
    const team: SeatRef = { kind: 'team', seatId: 'office' }
    expect(team.kind).toBe('team')
  })

  it('declares that the backend has no probe for it', () => {
    // `seat_health.VALID_KINDS` is api/cli/remote. Posting a team asks the
    // batch endpoint for a verdict it cannot give, and it answers
    // `unknown seat kind 'team'` on every tick.
    expect(isProbeableSeatKind('team')).toBe(false)
    expect(isProbeableSeatKind('api')).toBe(true)
    expect(isProbeableSeatKind('cli')).toBe(true)
    expect(isProbeableSeatKind('remote')).toBe(true)
  })

  it('is never sent to the probe endpoint, but does not stop the probe', async () => {
    probeMock.mockResolvedValue([])
    trackSeatHealth([
      { kind: 'api', seatId: 'support' },
      { kind: 'team', seatId: 'office' },
      { kind: 'cli', seatId: 'codey' },
    ])
    await flush()
    const sent: SeatRef[] = probeMock.mock.calls.flatMap((batch) => batch[0])
    expect(sent.map((s) => `${s.kind}:${s.seatId}`)).toEqual(['api:support', 'cli:codey'])
  })

  it('keeps a real team turn failure as a verdict the label can show', () => {
    const team = { kind: 'team', seatId: 'office' } as const
    expect(seatIsBroken(team)).toBe(false)
    noteTurnFailure(team, 'member grok did not answer')
    expect(seatIsBroken(team)).toBe(true)
    expect(seatHealth(team).reason).toBe('member grok did not answer')
    noteTurnSuccess(team)
    expect(seatIsBroken(team)).toBe(false)
  })

  it('does not let an unprobed team overwrite a real turn verdict', async () => {
    const team = { kind: 'team', seatId: 'office' } as const
    noteTurnFailure(team, 'team turn failed')
    probeMock.mockResolvedValue([
      {
        seat_id: 'office',
        kind: 'team',
        state: 'unknown',
        reason: "unknown seat kind 'team'",
        latency_ms: 0,
        checked_at: Date.now(),
        broken: false,
      },
    ])
    trackSeatHealth([{ kind: 'team', seatId: 'office' }])
    await flush()
    expect(seatIsBroken(team)).toBe(true)
  })
})
