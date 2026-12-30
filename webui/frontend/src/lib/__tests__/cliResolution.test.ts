import { describe, expect, it } from 'vitest'
import {
  resolveCurrentCli,
  type CliResolution,
} from '../cliAgentContext'

const PREFERRED_FIRST = (discovered: string[]) => discovered[0] ?? ''

describe('#566 resolveCurrentCli — one chain for labels, sends, and the audit', () => {
  it('resolves a remote seat to NO CLI even with CLIs installed (the misreport fix)', () => {
    // The acceptance case: remote seat, empty cli param, empty persisted value,
    // no declared CLI. It must never present an installed CLI as its own.
    const result = resolveCurrentCli({
      isCliSeat: false,
      param: '',
      persisted: '',
      declared: '',
      discovered: ['qwen', 'pi'],
      preferred: PREFERRED_FIRST,
    })
    expect(result).toEqual<CliResolution>({ cli: '', source: 'none' })
  })

  it('keeps the param level first for a real CLI seat', () => {
    const result = resolveCurrentCli({
      isCliSeat: true,
      param: 'pi',
      persisted: 'qwen',
      declared: 'omp',
      discovered: ['qwen'],
      preferred: PREFERRED_FIRST,
    })
    expect(result).toEqual({ cli: 'pi', source: 'param' })
  })

  it('falls through to persisted, then declared', () => {
    expect(
      resolveCurrentCli({
        isCliSeat: true,
        param: '',
        persisted: 'qwen',
        declared: 'omp',
        discovered: [],
        preferred: PREFERRED_FIRST,
      }),
    ).toEqual({ cli: 'qwen', source: 'persisted' })
    expect(
      resolveCurrentCli({
        isCliSeat: true,
        param: '',
        persisted: '',
        declared: 'omp',
        discovered: [],
        preferred: PREFERRED_FIRST,
      }),
    ).toEqual({ cli: 'omp', source: 'declared' })
  })

  it('marks the fallback pick as inferred, never as fact', () => {
    const result = resolveCurrentCli({
      isCliSeat: true,
      param: '',
      persisted: '',
      declared: '',
      discovered: ['qwen', 'pi'],
      preferred: PREFERRED_FIRST,
    })
    expect(result).toEqual({ cli: 'qwen', source: 'inferred' })
  })

  it('a CLI seat with nothing installed resolves nothing', () => {
    const result = resolveCurrentCli({
      isCliSeat: true,
      param: '',
      persisted: '',
      declared: '',
      discovered: [],
      preferred: PREFERRED_FIRST,
    })
    expect(result).toEqual({ cli: '', source: 'none' })
  })
})

describe('named AGY route stays AGY without a verified switch', () => {
  it('ignores stale Grok prefs and a missing catalogue', () => {
    expect(resolveCurrentCli({
      isCliSeat: true, param: '', persisted: 'grok', declared: '',
      discovered: ['grok'], preferred: PREFERRED_FIRST, namedSeatCli: 'agy',
    })).toEqual({ cli: 'agy', source: 'declared' })
  })
  it('ignores a stale Grok query param unless an approved switch is present', () => {
    const options = {
      isCliSeat: true, param: 'grok', persisted: 'grok', declared: 'agy',
      discovered: ['grok'], preferred: PREFERRED_FIRST, namedSeatCli: 'agy',
    }
    expect(resolveCurrentCli(options)).toEqual({ cli: 'agy', source: 'declared' })
    for (const switchId of ['false', '0', 'expired']) {
      expect(resolveCurrentCli({...options, switchId, conversationId: 'a', seatId: 'agy_agent'}))
        .toEqual({ cli: 'agy', source: 'declared' })
    }
    const verified = { id: 'verified-123', target: 'grok', model: 'grok-4', conversationId: 'a', agentId: 'agy_agent' }
    const receipt = {...options, conversationId: 'a', seatId: 'agy_agent', switchId: 'verified-123', approvedSwitch: verified}
    expect(resolveCurrentCli(receipt)).toEqual({ cli: 'grok', source: 'param' })
    expect(resolveCurrentCli({...receipt, conversationId: 'b'})).toEqual({ cli: 'agy', source: 'declared' })
    expect(resolveCurrentCli({...receipt, seatId: 'other'})).toEqual({ cli: 'agy', source: 'declared' })
    expect(resolveCurrentCli({...receipt, param: 'codex'})).toEqual({ cli: 'agy', source: 'declared' })
  })
})
