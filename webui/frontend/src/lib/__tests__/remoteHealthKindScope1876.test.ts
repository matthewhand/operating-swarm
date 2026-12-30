/**
 * #1876 — a remote seat's health verdict must reach the surfaces that only know
 * the harness KIND, without ever hiding a seat that is genuinely down.
 *
 * The fleet this was filed against, with the verdicts `check_health` actually
 * returned for each (probed directly; `state`, not the badge):
 *
 * | remote id  | harness kind | base_url                       | verdict                |
 * |------------|--------------|--------------------------------|------------------------|
 * | `rakazo`   | `rakazo`     | http://198.51.100.32:3100          | DOWN — tcp refused      |
 * | `trueforge`| `trueforge`  | http://127.0.0.1:8791          | UP — http 200 on /healthz |
 * | `trueforge-2` | `trueforge` | http://198.51.100.36:8791        | DOWN — tcp refused      |
 * | `nemohermes` | `hermes`   | http://127.0.0.1:8642          | DOWN — tcp refused      |
 * | `hermes`   | `hermes`     | http://198.51.100.36:18642         | DEGRADED (no verdict)   |
 *
 * Two bugs meet here, and they point opposite ways, so both directions are
 * pinned:
 *
 *  1. `remoteHealth`'s store is written with remote INSTANCE ids (that is what
 *     `POST /v1/seats/health` is asked for, and what a rail remote row reads),
 *     but an agent row and a pinned agent tile only know the harness KIND.
 *     `trueforge` and `trueforge-2` are both kind `trueforge`, so asking by
 *     kind happened to land on the instance whose id equals the kind — the
 *     HEALTHY the first instance one. The the second instance instance refusing TCP was
 *     therefore invisible on every kind-`trueforge` surface. A false negative
 *     on a seat that is genuinely down is the one outcome an operator cannot
 *     recover from.
 *  2. `nemohermes` is kind `hermes`, and it never resolves to a key at all, so
 *     the down localhost instance was silent for the same reason.
 *
 * The rule this file pins: a seat that is genuinely unreachable reads broken at
 * BOTH scopes. The kind-scoped read is an aggregate — ANY configured instance
 * of that kind being offline lights it — because a surface holding only a kind
 * cannot claim its seat is reachable while a sibling of that kind is refusing
 * TCP. It never widens into "make the badge more permissive": no verdict, an
 * unknown state, and an unconfigured seat all stay not-broken.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  __resetRemoteHealthForTests,
  __setRemoteHealthProber,
  isRemoteKindOffline,
  isRemoteOffline,
  startRemoteHealthPolling,
  stopRemoteHealthPolling,
  type RemoteHealthStatus,
} from '../remoteHealth'
import { remoteHealthStatus } from '../remoteHealth'
import type { SeatHealthRow } from '../api/seatHealth'

/** Bounded wait, not a sleep: one macrotask is enough for the store's chain. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

interface Fixture {
  id: string
  /** The harness kind, as `swarm.core.remotes.load_remote` resolved it. */
  kind: string
  state: 'ok' | 'broken' | 'unknown'
}

/**
 * The fleet above, verbatim. `remote_kind` rides the row because the server
 * resolves the id→kind mapping from config and the client cannot: `nemohermes`
 * carries no kind in its id, and nothing in the SPA can derive `hermes` from it.
 */
const FLEET: Fixture[] = [
  { id: 'rakazo', kind: 'rakazo', state: 'broken' },
  { id: 'trueforge', kind: 'trueforge', state: 'ok' },
  { id: 'trueforge-2', kind: 'trueforge', state: 'broken' },
  { id: 'nemohermes', kind: 'hermes', state: 'broken' },
  { id: 'hermes', kind: 'hermes', state: 'unknown' },
]

function rowFor(f: Fixture): SeatHealthRow {
  return {
    seat_id: f.id,
    kind: 'remote',
    state: f.state,
    reason: f.state === 'broken' ? 'tcp refused/timed out' : '',
    latency_ms: 1,
    checked_at: Date.now(),
    broken: f.state === 'broken',
    ...(f.kind ? { remote_kind: f.kind } : {}),
  }
}

function driveFleet(fleet: Fixture[] = FLEET) {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  __setRemoteHealthProber(async (ids: string[]) =>
    ids
      .map((id) => fleet.find((f) => f.id === id))
      .filter((f): f is Fixture => Boolean(f))
      .map(rowFor),
  )
  startRemoteHealthPolling(
    fleet.map((f) => f.id),
    'sidebar',
  )
  return settle()
}

describe('#1876 remote health — the verdict reaches a surface that only knows the kind', () => {
  beforeEach(() => {
    __resetRemoteHealthForTests()
  })
  afterEach(() => {
    __resetRemoteHealthForTests()
    __setRemoteHealthProber(null)
    stopRemoteHealthPolling('sidebar')
    vi.useRealTimers()
  })

  it('a genuinely unreachable remote still reads broken — by instance id', async () => {
    await driveFleet()
    // The assertion the whole change must not trade away: these two harnesses
    // refuse TCP, so the badge has to say so. Nothing about a kind-scoped read
    // may soften this.
    expect(isRemoteOffline('rakazo')).toBe(true)
    expect(isRemoteOffline('nemohermes')).toBe(true)
    expect(remoteHealthStatus('rakazo')).toBe('failed')
    expect(remoteHealthStatus('nemohermes')).toBe('failed')
  })

  it('a genuinely unreachable remote still reads broken — by harness kind', async () => {
    await driveFleet()
    expect(isRemoteKindOffline('rakazo')).toBe(true)
    // `nemohermes` never shares a key with the kind it answers to, which is
    // exactly why it used to be silent.
    expect(isRemoteKindOffline('hermes')).toBe(true)
  })

  it('a healthy instance of a kind with a dead sibling keeps its own seat-level verdict', async () => {
    await driveFleet()
    // `trueforge` is the first instance and answers HTTP 200. Its seat row must not
    // borrow its sibling's outage: the kind aggregate lights the kind, never
    // the seat.
    expect(isRemoteOffline('trueforge')).toBe(false)
    expect(remoteHealthStatus('trueforge')).toBe('ok')
    expect(isRemoteOffline('trueforge-2')).toBe(true)
  })

  it('a kind with one dead instance is offline for a surface that only knows the kind', async () => {
    await driveFleet()
    // Regression for the reported false negative: the second instance (trueforge-2)
    // refuses TCP, and it must not be hidden behind its healthy the first instance
    // sibling sharing the id-shaped key.
    expect(isRemoteKindOffline('trueforge')).toBe(true)
  })

  it('a kind whose every instance is healthy reads online', async () => {
    await driveFleet([
      { id: 'anythingllm', kind: 'anythingllm', state: 'ok' },
      { id: 'omb', kind: 'omb', state: 'ok' },
    ])
    expect(isRemoteKindOffline('anythingllm')).toBe(false)
    expect(isRemoteKindOffline('omb')).toBe(false)
  })

  it('a kind no verdict has ever reached is not offline — absence is not a fault', async () => {
    await driveFleet()
    expect(isRemoteKindOffline('n8n')).toBe(false)
    expect(isRemoteKindOffline('')).toBe(false)
    expect(isRemoteKindOffline('team')).toBe(false)
  })

  it('a probe that said nothing leaves the last verdict alone rather than lighting the kind', async () => {
    await driveFleet()
    // `hermes` on 198.51.100.36 is DEGRADED: the gateway answers TCP but the health
    // GET hangs, so there is no verdict. UNKNOWN must not become `failed`.
    expect(remoteHealthStatus('hermes') as RemoteHealthStatus).not.toBe('failed')
    vi.useRealTimers()
    __setRemoteHealthProber(async () => [])
    // An empty batch says nothing about anyone.
    startRemoteHealthPolling(['hermes'], 'popup')
    await settle()
    expect(remoteHealthStatus('hermes')).not.toBe('failed')
  })

  it('an unconfigured remote is not offline — nothing was probed', async () => {
    __setRemoteHealthProber(async (ids: string[]) =>
      ids.map((id) => ({
        seat_id: id,
        kind: 'remote',
        state: 'unknown' as const,
        reason: 'not configured — no instance URL',
        latency_ms: 0,
        checked_at: Date.now(),
        broken: false,
        gap: 'remote_base_url_placeholder',
        remote_kind: 'herdr',
      })),
    )
    startRemoteHealthPolling(['herdr'], 'sidebar')
    await settle()
    expect(isRemoteOffline('herdr')).toBe(false)
    expect(isRemoteKindOffline('herdr')).toBe(false)
    stopRemoteHealthPolling('sidebar')
  })
})