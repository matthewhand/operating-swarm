import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SeatHealthRow } from '../api/seatHealth'
import type { RemoteConnection } from '../api'
import {
  MAX_FUTURE_CLOCK_SKEW_MS, REMOTE_HEALTH_CHANGED_EVENT, __resetRemoteHealthForTests, __setRemoteHealthProber,
  isRemoteKindOffline, refreshRemoteHealth, remoteHealthObservation, remoteHealthSnapshot,
  remoteHealthStatus, retryRemoteHealth, startRemoteHealthPolling, syncRemoteHealthConfigurations,
} from '../remoteHealth'

const FIRST = 1_800_000_000_000
const probe = vi.fn()
const row = (extra: Partial<SeatHealthRow> = {}): SeatHealthRow => ({
  seat_id: 'runtime', kind: 'remote', remote_kind: 'example', state: 'ok', reason: '',
  latency_ms: 1, checked_at: FIRST, broken: false, ...extra,
})

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(FIRST + 180_000)
  __resetRemoteHealthForTests()
  probe.mockReset()
  __setRemoteHealthProber((ids) => probe(ids))
})
afterEach(() => {
  __setRemoteHealthProber(null)
  __resetRemoteHealthForTests()
  vi.restoreAllMocks()
})

describe('shared remote observation history', () => {
  it('keeps the shared first poll when the app rail starts before Fleet binds the initial config', async () => {
    let resolveFirst: (rows: SeatHealthRow[]) => void = () => {}
    probe.mockImplementationOnce(() => new Promise<SeatHealthRow[]>((resolve) => { resolveFirst = resolve }))
    refreshRemoteHealth(['runtime'])
    const configuration: RemoteConnection = { id: 'runtime', title: 'Runtime', kind: 'example', base_url: 'http://first.invalid', configured: true }
    syncRemoteHealthConfigurations([configuration])
    resolveFirst([row()])
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(remoteHealthObservation('runtime', configuration)).toEqual({ status: 'ok', latestStatus: 'ok', checkedAt: FIRST, lastSeenAt: FIRST, inventory: null })
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('adopts an already-completed rail observation and kind on initial bind without clearing it', async () => {
    probe.mockResolvedValueOnce([row({
      state: 'ok',
      remote_kind: 'orca',
      checked_at: FIRST,
      inventory: { total: 3, active: 2, idle: 1, attention: 0, complete: true, scope: 'local', reason: 'ok' },
    })])
    await retryRemoteHealth('runtime')
    const configuration: RemoteConnection = { id: 'runtime', title: 'Runtime', kind: 'orca', base_url: '', configured: true }
    syncRemoteHealthConfigurations([configuration])
    expect(remoteHealthObservation('runtime', configuration)).toEqual({
      status: 'ok',
      latestStatus: 'ok',
      checkedAt: FIRST,
      lastSeenAt: FIRST,
      inventory: { total: 3, active: 2, idle: 1, attention: 0, complete: true, scope: 'local', reason: 'ok' },
    })

    // Subsequent replacement still clears the old observation and bumps generation.
    syncRemoteHealthConfigurations([{ ...configuration, kind: 'example', base_url: 'http://replacement.invalid' }])
    expect(remoteHealthObservation('runtime', { ...configuration, kind: 'example', base_url: 'http://replacement.invalid' })).toEqual({
      status: 'pending', latestStatus: 'pending', checkedAt: null, lastSeenAt: null, inventory: null,
    })
  })

  it('emits a newer success even when the verdict stays ok, but a cached row never advances last seen', async () => {
    const changed = vi.fn()
    window.addEventListener(REMOTE_HEALTH_CHANGED_EVENT, changed)
    try {
      probe.mockResolvedValueOnce([row()])
      await retryRemoteHealth('runtime')
      expect(remoteHealthObservation('runtime')).toEqual({ status: 'ok', latestStatus: 'ok', checkedAt: FIRST, lastSeenAt: FIRST, inventory: null })
      expect(changed).toHaveBeenCalledTimes(1)
      probe.mockResolvedValueOnce([row()])
      await retryRemoteHealth('runtime')
      expect(changed).toHaveBeenCalledTimes(1)
      expect(remoteHealthObservation('runtime').lastSeenAt).toBe(FIRST)
      probe.mockResolvedValueOnce([row({ checked_at: FIRST + 60_000 })])
      await retryRemoteHealth('runtime')
      expect(changed).toHaveBeenCalledTimes(2)
      expect(remoteHealthObservation('runtime')).toEqual({ status: 'ok', latestStatus: 'ok', checkedAt: FIRST + 60_000, lastSeenAt: FIRST + 60_000, inventory: null })
      expect(remoteHealthSnapshot()).toEqual({ runtime: 'ok' })
    } finally {
      window.removeEventListener(REMOTE_HEALTH_CHANGED_EVENT, changed)
    }
  })

  it('retains last success through explicit unknown, failure and a transport error without inventing a newer time', async () => {
    probe.mockResolvedValueOnce([row()])
    await retryRemoteHealth('runtime')
    probe.mockResolvedValueOnce([row({ state: 'unknown', checked_at: FIRST + 60_000 })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime')).toEqual({ status: 'ok', latestStatus: 'pending', checkedAt: FIRST + 60_000, lastSeenAt: FIRST, inventory: null })
    expect(remoteHealthStatus('runtime')).toBe('ok')
    probe.mockResolvedValueOnce([row({ state: 'broken', broken: true, checked_at: FIRST + 120_000 })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime')).toEqual({ status: 'failed', latestStatus: 'failed', checkedAt: FIRST + 120_000, lastSeenAt: FIRST, inventory: null })
    probe.mockRejectedValueOnce(new Error('synthetic transport failure'))
    await expect(retryRemoteHealth('runtime')).rejects.toThrow('synthetic transport failure')
    expect(remoteHealthObservation('runtime')).toEqual({ status: 'failed', latestStatus: 'failed', checkedAt: FIRST + 120_000, lastSeenAt: FIRST, inventory: null })
  })

  it('does not invent an observation time from arrival time or a missing timestamp', async () => {
    const missingTime = row()
    delete (missingTime as Partial<SeatHealthRow>).checked_at
    probe.mockResolvedValueOnce([missingTime])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime')).toEqual({ status: 'ok', latestStatus: 'ok', checkedAt: null, lastSeenAt: null, inventory: null })
    probe.mockResolvedValueOnce([row({ checked_at: Number.NaN })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime').lastSeenAt).toBeNull()
  })

  it('rejects far-future and out-of-Date-range success stamps, then accepts minor skew and current observations', async () => {
    for (const checked_at of [Date.now() + MAX_FUTURE_CLOCK_SKEW_MS + 1, 1e18]) {
      probe.mockResolvedValueOnce([row({ checked_at })])
      await retryRemoteHealth('runtime')
      expect(remoteHealthObservation('runtime')).toMatchObject({ checkedAt: null, lastSeenAt: null })
    }
    const skewed = Date.now() + 5_000
    probe.mockResolvedValueOnce([row({ checked_at: skewed })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime')).toMatchObject({ checkedAt: skewed, lastSeenAt: skewed })
    vi.mocked(Date.now).mockReturnValue(skewed + 10_000)
    probe.mockResolvedValueOnce([row({ checked_at: Date.now() })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime')).toMatchObject({ checkedAt: Date.now(), lastSeenAt: Date.now() })
  })

  it('clears history for same-ID replacement and rejects an old in-flight reply', async () => {
    const first: RemoteConnection = { id: 'runtime', title: 'Runtime', kind: 'example', base_url: 'http://first.invalid', configured: true }
    const replacement = { ...first, base_url: 'http://replacement.invalid' }
    syncRemoteHealthConfigurations([first])
    probe.mockResolvedValueOnce([row()])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime', first).lastSeenAt).toBe(FIRST)
    // Even before the effect syncs a fresh catalog, a render using the new
    // configuration cannot borrow the old instance's observation.
    expect(remoteHealthObservation('runtime', replacement).lastSeenAt).toBeNull()
    let resolveOld: (rows: SeatHealthRow[]) => void = () => {}
    probe.mockImplementationOnce(() => new Promise<SeatHealthRow[]>((resolve) => { resolveOld = resolve }))
    refreshRemoteHealth(['runtime'])
    const replacementTime = Date.now()
    syncRemoteHealthConfigurations([replacement])
    expect(remoteHealthStatus('runtime')).toBe('pending')
    resolveOld([row({ checked_at: FIRST + 60_000 })])
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(remoteHealthObservation('runtime', replacement)).toEqual({ status: 'pending', latestStatus: 'pending', checkedAt: null, lastSeenAt: null, inventory: null })
    vi.mocked(Date.now).mockReturnValue(replacementTime + 60_000)
    probe.mockResolvedValueOnce([row({ checked_at: replacementTime + 60_000 })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime', replacement).lastSeenAt).toBe(replacementTime + 60_000)
    syncRemoteHealthConfigurations([{ ...replacement, title: 'New display label' }])
    expect(remoteHealthObservation('runtime', replacement).lastSeenAt).toBe(replacementTime + 60_000)
  })

  it('rejects old endpoint cache even on a new request after configuration replacement', async () => {
    const first: RemoteConnection = { id: 'runtime', title: 'Runtime', kind: 'example', base_url: 'http://first.invalid', configured: true }
    syncRemoteHealthConfigurations([first])
    probe.mockResolvedValueOnce([row()])
    await retryRemoteHealth('runtime')
    const changedAt = Date.now()
    const replacement = { ...first, base_url: 'http://second.invalid' }
    syncRemoteHealthConfigurations([replacement])
    // The server's ID-keyed cache can answer a NEW request with this old row.
    probe.mockResolvedValueOnce([row()])
    await expect(retryRemoteHealth('runtime')).resolves.toBe('pending')
    expect(remoteHealthObservation('runtime', replacement)).toEqual({ status: 'pending', latestStatus: 'pending', checkedAt: null, lastSeenAt: null, inventory: null })
    vi.mocked(Date.now).mockReturnValue(changedAt + 60_000)
    probe.mockResolvedValueOnce([row({ checked_at: changedAt + 60_000 })])
    await expect(retryRemoteHealth('runtime')).resolves.toBe('ok')
    expect(remoteHealthObservation('runtime', replacement).lastSeenAt).toBe(changedAt + 60_000)
  })

  it('does not restore removed/recreated instance history from an old response', async () => {
    const configuration: RemoteConnection = { id: 'runtime', title: 'Runtime', kind: 'example', base_url: 'http://same.invalid', configured: true }
    syncRemoteHealthConfigurations([configuration])
    probe.mockResolvedValueOnce([row()])
    await retryRemoteHealth('runtime')
    let resolveOld: (rows: SeatHealthRow[]) => void = () => {}
    probe.mockImplementationOnce(() => new Promise<SeatHealthRow[]>((resolve) => { resolveOld = resolve }))
    refreshRemoteHealth(['runtime'])
    syncRemoteHealthConfigurations([])
    syncRemoteHealthConfigurations([configuration])
    resolveOld([row({ checked_at: FIRST + 60_000 })])
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(remoteHealthObservation('runtime', configuration)).toEqual({ status: 'pending', latestStatus: 'pending', checkedAt: null, lastSeenAt: null, inventory: null })
    expect(remoteHealthSnapshot()).toEqual({})
  })

  it('keeps a new other-owner retry usable after removal without borrowing removed history', async () => {
    const configuration: RemoteConnection = { id: 'runtime', title: 'Runtime', kind: 'example', base_url: 'http://same.invalid', configured: true }
    syncRemoteHealthConfigurations([configuration])
    probe.mockResolvedValueOnce([row()])
    await retryRemoteHealth('runtime')
    syncRemoteHealthConfigurations([])
    vi.mocked(Date.now).mockReturnValue(Date.now() + 60_000)
    probe.mockResolvedValueOnce([row({ checked_at: Date.now() })])
    await expect(retryRemoteHealth('runtime')).resolves.toBe('ok')
    expect(remoteHealthStatus('runtime')).toBe('ok')
    expect(remoteHealthObservation('runtime').lastSeenAt).toBeNull()
    expect(remoteHealthObservation('runtime', configuration)).toEqual({ status: 'pending', latestStatus: 'pending', checkedAt: null, lastSeenAt: null, inventory: null })
    syncRemoteHealthConfigurations([configuration])
    expect(remoteHealthObservation('runtime').lastSeenAt).toBeNull()
    expect(remoteHealthStatus('runtime')).toBe('pending')
  })

  it('does not carry a different server-reported kind\'s success into a failure', async () => {
    probe.mockResolvedValueOnce([row()])
    await retryRemoteHealth('runtime')
    probe.mockResolvedValueOnce([row({ state: 'broken', broken: true, remote_kind: 'replacement-kind', checked_at: FIRST + 60_000 })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime')).toMatchObject({ status: 'failed', lastSeenAt: null })
    expect(isRemoteKindOffline('replacement-kind')).toBe(true)
    expect(isRemoteKindOffline('example')).toBe(false)
  })

  it('keeps unknown-only observations out of the legacy definitive snapshot', async () => {
    probe.mockResolvedValueOnce([row({ state: 'unknown' })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthStatus('runtime')).toBe('pending')
    expect(remoteHealthSnapshot()).toEqual({})
    expect(remoteHealthObservation('runtime')).toEqual({ status: 'pending', latestStatus: 'pending', checkedAt: FIRST, lastSeenAt: null, inventory: null })
  })

  it('rejects an older cached observation, including its kind, on a newer request', async () => {
    probe.mockResolvedValueOnce([row({ state: 'broken', broken: true, remote_kind: 'current', checked_at: FIRST + 60_000 })])
    await retryRemoteHealth('runtime')
    probe.mockResolvedValueOnce([row({ remote_kind: 'obsolete' })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime')).toEqual({ status: 'failed', latestStatus: 'failed', checkedAt: FIRST + 60_000, lastSeenAt: null, inventory: null })
    expect(isRemoteKindOffline('current')).toBe(true)
    expect(isRemoteKindOffline('obsolete')).toBe(false)
  })

  it.each(['unknown', 'broken'] as const)('guards all metadata when an old poll resolves after a newer %s retry', async (state) => {
    // Establish a failed routing verdict so a kind overwrite is observable.
    probe.mockResolvedValueOnce([row({ state: 'broken', broken: true, remote_kind: 'current' })])
    await retryRemoteHealth('runtime')
    let resolveOld: (rows: SeatHealthRow[]) => void = () => {}
    probe.mockImplementationOnce(() => new Promise<SeatHealthRow[]>((resolve) => { resolveOld = resolve }))
    refreshRemoteHealth(['runtime'])
    probe.mockResolvedValueOnce([row({ state, broken: state === 'broken', remote_kind: 'current', checked_at: FIRST + 60_000 })])
    await retryRemoteHealth('runtime')
    // Even a larger timestamp cannot rescue an older request sequence.
    resolveOld([row({ remote_kind: 'obsolete', checked_at: FIRST + 120_000 })])
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(remoteHealthObservation('runtime')).toEqual({
      status: 'failed', latestStatus: state === 'unknown' ? 'pending' : 'failed',
      checkedAt: FIRST + 60_000, lastSeenAt: null, inventory: null,
    })
    expect(isRemoteKindOffline('current')).toBe(true)
    expect(isRemoteKindOffline('obsolete')).toBe(false)
  })

  it('stores validated inventory only on fresh ok observations and clears it on failure or invalid payloads', async () => {
    probe.mockResolvedValueOnce([row({
      remote_kind: 'orca',
      inventory: { total: 4, active: 2, idle: 1, attention: 1, complete: true, scope: 'local', reason: 'ok' },
    })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime').inventory).toEqual({
      total: 4, active: 2, idle: 1, attention: 1, complete: true, scope: 'local', reason: 'ok',
    })

    // Malformed negative count or complete=true with null count is rejected cleanly.
    probe.mockResolvedValueOnce([row({
      checked_at: FIRST + 30_000,
      inventory: { total: -1, active: 1, idle: 0, attention: 0, complete: true },
    })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime').inventory).toBeNull()

    probe.mockResolvedValueOnce([row({
      checked_at: FIRST + 40_000,
      inventory: { total: 1, active: null, idle: 1, attention: 0, complete: true },
    })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime').inventory).toBeNull()

    // Restores valid, then clears on broken/unknown.
    probe.mockResolvedValueOnce([row({
      checked_at: FIRST + 60_000,
      inventory: { total: 1, active: 0, idle: 1, attention: 0, complete: true, scope: 'local', reason: 'ok' },
    })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime').inventory?.idle).toBe(1)

    probe.mockResolvedValueOnce([row({ state: 'broken', broken: true, checked_at: FIRST + 90_000 })])
    await retryRemoteHealth('runtime')
    expect(remoteHealthObservation('runtime').inventory).toBeNull()
  })

  it('flushes newly added polling IDs once an in-flight batch settles', async () => {
    let resolveFirst!: (rows: SeatHealthRow[]) => void
    probe
      .mockImplementationOnce(() => new Promise<SeatHealthRow[]>((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce([
        row({ seat_id: 'a', state: 'ok', checked_at: FIRST }),
        row({ seat_id: 'b', state: 'ok', checked_at: FIRST }),
      ])
    startRemoteHealthPolling(['a'], 'sidebar')
    startRemoteHealthPolling(['a', 'b'], 'fleet')
    expect(probe).toHaveBeenCalledTimes(1)
    resolveFirst([row({ seat_id: 'a', state: 'ok', checked_at: FIRST })])
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(probe).toHaveBeenCalledTimes(2)
    expect(remoteHealthStatus('b')).toBe('ok')
  })
})
