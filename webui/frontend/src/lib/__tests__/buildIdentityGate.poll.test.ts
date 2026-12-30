import { expect, it, vi } from 'vitest'

const connection = vi.hoisted(() => ({ emit: (_status: string) => {} }))
vi.mock('../spaSocket', () => ({
  spaStatus: () => 'closed',
  onSpaStatus: (listener: (status: string) => void) => {
    connection.emit = listener
    return { release: () => { connection.emit = () => {} } }
  },
}))

vi.mock('../api/settings', () => ({ fetchBuildProfile: vi.fn() }))

it('ignores responses from polls superseded by a newer successful lookup', async () => {
  vi.useFakeTimers()
  vi.stubEnv('PROD', true)
  const { fetchBuildProfile } = await import('../api/settings')
  const gate = await import('../buildIdentityGate')
  type Profile = Awaited<ReturnType<typeof fetchBuildProfile>>
  let resolveOld!: (profile: Profile) => void
  const old = new Promise<Profile>(resolve => { resolveOld = resolve })
  const profile = (asset: string) => ({ frontend: { assets: [asset] } }) as Profile
  vi.mocked(fetchBuildProfile).mockReturnValueOnce(old)
    .mockResolvedValueOnce({} as Profile)
  const stop = gate.startBuildIdentityWatch()
  try {
    await vi.advanceTimersByTimeAsync(60_001)
    const latest = gate.getBuildIdentitySnapshot()
    expect(latest.reason).toBe('server-bundle-unknown')
    resolveOld(profile('assets/old.js'))
    await vi.advanceTimersByTimeAsync(1)
    expect(gate.getBuildIdentitySnapshot().blockDispatch).toBe(false)
  } finally {
    stop()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    gate.resetBuildIdentityForTests()
  }
})

it('pauses dispatch after reconnect until the new profile is verified', async () => {
  vi.useFakeTimers()
  vi.stubEnv('PROD', true)
  const { fetchBuildProfile } = await import('../api/settings')
  const gate = await import('../buildIdentityGate')
  type Profile = Awaited<ReturnType<typeof fetchBuildProfile>>
  let reconnect!: (profile: Profile) => void
  let previous!: (profile: Profile) => void
  vi.mocked(fetchBuildProfile).mockReset()
  vi.mocked(fetchBuildProfile).mockResolvedValueOnce({} as Profile)
    .mockReturnValueOnce(new Promise(resolve => { previous = resolve }))
    .mockReturnValueOnce(new Promise(resolve => { reconnect = resolve }))
  const stop = gate.startBuildIdentityWatch()
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(gate.buildIdentityBlocksDispatch()).toBe(false)
    connection.emit('open')
    await vi.advanceTimersByTimeAsync(60_000)
    connection.emit('closed')
    connection.emit('open')
    expect(gate.getBuildIdentitySnapshot().reason).toBe('identity-pending')
    expect(gate.buildIdentityBlocksDispatch()).toBe(true)
    previous({} as Profile)
    await vi.advanceTimersByTimeAsync(0)
    expect(gate.buildIdentityBlocksDispatch()).toBe(true)
    reconnect({ manifest: { coherence: { status: 'mismatch' } } } as Profile)
    await vi.advanceTimersByTimeAsync(0)
    expect(gate.getBuildIdentitySnapshot().reason).toBe('release-unverified')
    expect(gate.buildIdentityBlocksDispatch()).toBe(true)
  } finally {
    stop()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    gate.resetBuildIdentityForTests()
  }
})
