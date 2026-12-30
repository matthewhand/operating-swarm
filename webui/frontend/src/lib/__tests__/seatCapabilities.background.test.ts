import { describe, it, expect } from 'vitest'
import { BACKGROUND, seatOffersBackground } from '../seatCapabilities'

/**
 * The background control's capability comes from the harness's own published
 * declaration. Two properties matter and neither is a substring check:
 *
 * 1. a seat that declares `background` off is offered nothing, with the
 *    service's own reason — so the panel never asks the server to refuse;
 * 2. a payload that omits the axis entirely stays off (doctrine rule 4: a
 *    capability nobody declared is never invented in a client), so an older
 *    backend cannot switch the control on by being silent.
 */
const declared = (background?: { enabled: boolean; reason: string }) =>
  background === undefined ? {} : { [BACKGROUND]: background }

describe('seatOffersBackground', () => {
  it('honours an enabled CLI declaration', () => {
    const capability = seatOffersBackground({
      kind: 'cli',
      declared: declared({ enabled: true, reason: 'A durable turn runs the host CLI in a workspace.' }),
    })
    expect(capability.enabled).toBe(true)
    expect(capability.reason).toContain('durable turn runs the host CLI')
  })

  it('honours an off team declaration with the published reason', () => {
    const capability = seatOffersBackground({
      kind: 'team',
      declared: declared({ enabled: false, reason: 'A roster fans a turn out across members.' }),
    })
    expect(capability.enabled).toBe(false)
    expect(capability.reason).toBe('A roster fans a turn out across members.')
  })

  it('stays off when the axis is absent rather than guessing by kind', () => {
    const capability = seatOffersBackground({ kind: 'api', declared: {} })
    expect(capability.enabled).toBe(false)
    expect(capability.reason).toContain('api')
  })

  it('stays off when nothing at all was published', () => {
    const capability = seatOffersBackground({})
    expect(capability.enabled).toBe(false)
    expect(capability.reason).toContain('this seat kind')
  })

  it('ignores a malformed entry instead of reading it as enabled', () => {
    const capability = seatOffersBackground({
      kind: 'cli',
      declared: { [BACKGROUND]: { reason: 'no boolean here' } } as never,
    })
    expect(capability.enabled).toBe(false)
  })
})