/**
 * #2169 — the Stop control's description is the seat's declared effect.
 *
 * The control has been on every streaming row since #1371 with one universal
 * sentence and no capability behind it. The backend now declares, per kind,
 * that a stop is **cooperative** and what it actually reaches — which differs
 * by kind. These are the assertions that keep the two in step:
 *
 * 1. the published row wins over anything this module would invent;
 * 2. an unpublished row keeps the control exactly as it was (an older backend
 *    must never take a working control away);
 * 3. a declared `enabled: false` is obeyed;
 * 4. the resolved description is the declared one, so the operator reads what
 *    stop really does.
 */
import { describe, expect, it } from 'vitest'

import {
  INTERRUPT,
  INTERRUPT_FALLBACK_REASON,
  interruptControlTitle,
  parallelFanOutKindFor,
  seatOffersInterrupt,
} from '../seatCapabilities'

const API_EFFECT =
  "Stop is cooperative: OpenRig stops streaming this turn's answer. " +
  'The model call already in flight runs to its own end.'
const CLI_EFFECT =
  "Stop is cooperative: OpenRig stops reading this CLI turn. It is not the " +
  "rail's Terminate — the CLI process ends on its own timeout or when the " +
  "turn's connection closes."
const REMOTE_EFFECT =
  'Stop is cooperative: OpenRig stops polling this remote turn. ' +
  "The remote's own generation keeps running on the remote provider."

describe('seatOffersInterrupt (#2169)', () => {
  it('reads the published row for the seat kind', () => {
    const declared = { [INTERRUPT]: { enabled: true, reason: API_EFFECT } }
    expect(seatOffersInterrupt({ kind: 'api', declared })).toEqual({
      enabled: true,
      reason: API_EFFECT,
    })
  })

  it('reports the kind-specific effect, not one universal sentence', () => {
    const cli = seatOffersInterrupt({
      kind: 'cli',
      declared: { [INTERRUPT]: { enabled: true, reason: CLI_EFFECT } },
    })
    const remote = seatOffersInterrupt({
      kind: 'remote',
      declared: { [INTERRUPT]: { enabled: true, reason: REMOTE_EFFECT } },
    })
    expect(cli.reason).toBe(CLI_EFFECT)
    expect(remote.reason).toBe(REMOTE_EFFECT)
    // The whole point: three kinds, three different claims.
    expect(new Set([API_EFFECT, cli.reason, remote.reason]).size).toBe(3)
  })

  it('keeps the control when the backend publishes no interrupt row', () => {
    // An older backend says nothing at all. The control worked before #2169 and
    // must still be there — the fallback is the pre-existing sentence.
    const resolved = seatOffersInterrupt({ kind: 'api' })
    expect(resolved.enabled).toBe(true)
    expect(resolved.reason).toBe(INTERRUPT_FALLBACK_REASON)
  })

  it('keeps the control when the row exists but has no boolean enabled', () => {
    const resolved = seatOffersInterrupt({
      kind: 'api',
      declared: { [INTERRUPT]: { reason: 'hi' } as never },
    })
    expect(resolved.enabled).toBe(true)
  })

  it('obeys a declared "this seat cannot be stopped"', () => {
    const resolved = seatOffersInterrupt({
      kind: 'api',
      declared: {
        [INTERRUPT]: { enabled: false, reason: 'This seat runs unattended' },
      },
    })
    expect(resolved.enabled).toBe(false)
    expect(resolved.reason).toBe('This seat runs unattended')
  })

  it('coerces a non-string reason rather than rendering an object', () => {
    const resolved = seatOffersInterrupt({
      kind: 'api',
      declared: { [INTERRUPT]: { enabled: true, reason: 7 as never } },
    })
    expect(resolved.reason).toBe('7')
  })
})

describe('interruptControlTitle (#2169)', () => {
  it('is the declared effect sentence', () => {
    expect(interruptControlTitle({ enabled: true, reason: API_EFFECT })).toBe(
      API_EFFECT,
    )
  })

  it('falls back when there is no declaration or no text in it', () => {
    expect(interruptControlTitle(undefined)).toBe(INTERRUPT_FALLBACK_REASON)
    expect(interruptControlTitle(null)).toBe(INTERRUPT_FALLBACK_REASON)
    expect(interruptControlTitle({ enabled: true, reason: '   ' })).toBe(
      INTERRUPT_FALLBACK_REASON,
    )
  })

  it('never renders an empty title attribute', () => {
    const title = interruptControlTitle({ enabled: true, reason: '' })
    expect(title.trim().length).toBeGreaterThan(0)
  })
})

describe('which published row describes the seat on screen (#2169)', () => {
  it('a team reads the team row, a remote-backed team the remote row', () => {
    expect(parallelFanOutKindFor({ teamId: 'roster-1' })).toBe('team')
    expect(
      parallelFanOutKindFor({ teamId: 'roster-1', isRemoteBackedTeam: true }),
    ).toBe('remote')
  })

  it('a plain conversation reads its own kind row', () => {
    expect(parallelFanOutKindFor({ isCli: true })).toBe('cli')
    expect(parallelFanOutKindFor({ isRemote: true })).toBe('remote')
    expect(parallelFanOutKindFor({})).toBe('api')
  })
})