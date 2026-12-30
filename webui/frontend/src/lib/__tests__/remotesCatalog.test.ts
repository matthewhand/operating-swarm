import { describe, expect, it, vi, afterEach } from 'vitest'
import {
  OPENMOUSBOT_LABEL,
  fetchConfiguredRemotes,
  parseRailRemotes,
  parseRemote,
  remoteDisplayName,
} from '../remotesCatalog'

describe('remotesCatalog (REQ-68)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('labels OpenMousBot, never OMB, and ignores default catalog rows', () => {
    expect(remoteDisplayName({ id: 'omb', title: 'OpenMausBot' })).toBe(OPENMOUSBOT_LABEL)
    expect(remoteDisplayName({ id: 'omb', title: 'OMB' })).toBe(OPENMOUSBOT_LABEL)
    expect(remoteDisplayName({ id: 'hermes', title: 'Hermes' })).toBe('Hermes')
    const rail = parseRailRemotes({
      object: 'list',
      data: [
        { id: 'hermes', object: 'remote', title: 'Hermes', source: 'default' },
        { id: 'omb', object: 'remote', title: 'OMB', source: 'default' },
        {
          id: 'omb',
          title: 'OMB',
          configured: true,
          agents: [
            { id: 'cos', name: 'CoS', started_at: '2026-09-03T00:00:00Z' },
            { id: 'w1', name: 'Worker 1', started_at: '2026-09-03T00:00:01Z' },
          ],
        },
        {
          id: 'lab-swarm',
          kind: 'open-swarm',
          title: 'Lab swarm',
          configured: true,
          agents: [{ id: 'nested-cos', name: 'CoS' }],
        },
      ],
    })
    expect(rail.map((row) => row.id)).toEqual(['omb', 'lab-swarm'])
    expect(rail.map((row) => row.title)).not.toContain('Hermes')
    expect(rail.map((row) => row.title)).toContain(OPENMOUSBOT_LABEL)
    expect(JSON.stringify(rail)).not.toMatch(/\bOMB\b/)
  })

  it('does not pin unconfigured Hermes (catalog placeholder, issue #430)', () => {
    const rail = parseRailRemotes({
      object: 'list',
      data: [{ id: 'hermes', object: 'remote', title: 'Hermes', source: 'default' }],
    })
    expect(rail).toEqual([])
  })

  it('parses a configured-only list payload used by Settings / RemoteSelect', () => {
    const rail = parseRailRemotes({
      object: 'list',
      configured: [
        {
          id: 'omb',
          kind: 'omb',
          title: 'OpenMousBot',
          source: 'config',
        },
      ],
    })
    expect(rail.map((row) => row.id)).toEqual(['omb'])
    expect(rail[0]?.configured).toBe(true)
  })

  it('ignores blueprint-shaped GET payloads so a mixed mock cannot poison the rail', () => {
    expect(
      parseRailRemotes({
        object: 'list',
        data: [{ id: 'codey', object: 'blueprint', name: 'Codey' }],
      }),
    ).toEqual([])
  })

  it('fetchConfiguredRemotes is GET list only and empty on failure', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({}),
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchConfiguredRemotes()).resolves.toEqual([])
    // #800: requests may carry caller-provenance headers alongside Accept.
    expect(fetchMock).toHaveBeenCalledWith(
      '/remotes_catalog.json',
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: 'application/json' }),
      }),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/remotes/',
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: 'application/json' }),
      }),
    )
    expect(fetchMock.mock.calls.map((call) => String(call[0])).join(' ')).not.toMatch(
      /health|operate/,
    )
  })
})


describe('remote send capability normalization', () => {
  it.each([
    ['unspecified', { health: true }, undefined],
    ['supported', { send: true }, true],
    ['unsupported', { send: false }, false],
  ] as const)('preserves %s send without changing the other capability defaults', (_label, capabilities, expected) => {
    const row = parseRemote({ id: 'sample', kind: 'hermes', configured: true, capabilities })
    expect(row).not.toBeNull()
    expect(row?.capabilities?.send).toBe(expected)
    expect(row?.capabilities).toMatchObject({ sessions: false, tasks: false, list: false })
  })
})

it('keeps named configured remotes when the general catalog is empty or partial', () => {
  const configured = [
    { id: 'east', kind: 'rakazo', configured: true, title: 'East' },
    { id: 'west', kind: 'hermes', configured: true, title: 'West' },
  ]
  expect(parseRailRemotes({ data: [], configured }).map(row => row.id)).toEqual(['east', 'west'])
  const data = [
    { id: 'default', source: 'default' },
    { id: 'east', configured: true, title: 'Old' },
    { id: 'pinned', agents: [{ id: 'a' }] },
  ]
  expect(parseRailRemotes({ data, configured }).map(row => row.id)).toEqual(['east', 'pinned', 'west'])
  expect(parseRailRemotes({ data, configured })[0].title).toBe('East')
})
