import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  __setSeatHealthProber,
  isProbeableSeatKind,
  resetSeatHealth,
  seatHealth,
  trackSeatHealth,
  type SeatRef,
} from '../seatHealth'

describe('automatic API seat status is passive at the server boundary', () => {
  const prober = vi.fn(async (_seats: SeatRef[]) => [])

  beforeEach(() => {
    resetSeatHealth()
    prober.mockClear()
    __setSeatHealthProber(prober)
  })
  afterEach(() => {
    resetSeatHealth()
    __setSeatHealthProber(null)
  })

  it('preserves shared status polling; backend alone decides whether model calls are allowed', async () => {
    expect(isProbeableSeatKind('api')).toBe(true)
    trackSeatHealth([
      { kind: 'api', seatId: 'paid-model-seat' },
      { kind: 'remote', seatId: 'local-remote' },
    ])
    await vi.waitFor(() => expect(prober).toHaveBeenCalled())
    const seats: SeatRef[] = prober.mock.calls.flatMap(([values]) => values)
    expect(seats.map((s) => s.kind)).toEqual(['api', 'remote'])
    expect(seatHealth({ kind: 'api', seatId: 'paid-model-seat' }).state).toBe('unknown')
  })
})
