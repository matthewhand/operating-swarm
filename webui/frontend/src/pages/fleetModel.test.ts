import { describe, expect, it } from 'vitest'
import type { LlmProfile, RemoteConnection } from '../lib/api'
import { MAX_FUTURE_CLOCK_SKEW_MS, type RemoteHealthObservation } from '../lib/remoteHealth'
import { FLEET_HEALTH_FRESH_MS, fleetCounts, fleetProviders, fleetProviderStatus, fleetRemotes, fleetVerdict } from './fleetModel'

const remote = { id: 'trueforge', title: 'TrueForge', base_url: 'http://localhost:8791' } as RemoteConnection

describe('fleet dashboard status', () => {
  it('does not call a remote online before a health probe answers', () => {
    expect(fleetVerdict(remote, 'pending')).toBe('checking')
    expect(fleetVerdict(remote, 'ok')).toBe('online')
    expect(fleetVerdict(remote, 'failed')).toBe('offline')
  })

  it('distinguishes a missing configuration from an outage', () => {
    expect(fleetVerdict({ ...remote, configured: false }, 'pending')).toBe('unconfigured')
    expect(fleetVerdict({ ...remote, base_url_placeholder: true }, 'pending')).toBe('unconfigured')
    expect(fleetVerdict(remote, 'unconfigured')).toBe('unconfigured')
  })

  it('does not render a removed or placeholder remote online from stale cached health', () => {
    expect(fleetVerdict({ ...remote, configured: false }, 'ok')).toBe('unconfigured')
    expect(fleetVerdict({ ...remote, configured: false }, 'failed')).toBe('unconfigured')
    expect(fleetVerdict({ ...remote, base_url_placeholder: true }, 'ok')).toBe('unconfigured')
    expect(fleetVerdict({ ...remote, base_url_placeholder: true }, 'failed')).toBe('unconfigured')
    expect(fleetVerdict({ ...remote, configured: true, base_url_placeholder: false }, 'ok')).toBe('online')
    expect(fleetVerdict({ ...remote, configured: true, base_url_placeholder: false }, 'failed')).toBe('offline')
  })

  it('counts only supported, observed status values', () => {
    expect(fleetCounts(['online', 'offline', 'checking', 'unconfigured', 'online'])).toEqual({
      total: 5, online: 2, offline: 1, checking: 1, unconfigured: 1,
    })
  })

  it('uses real catalog rows, with the configured-list fallback', () => {
    expect(fleetRemotes({ object: 'list', data: [remote] })).toEqual([remote])
    expect(fleetRemotes({ object: 'list', configured: [remote] })).toEqual([remote])
    expect(fleetRemotes({ object: 'list', data: [] })).toEqual([])
    expect(fleetRemotes(undefined)).toEqual([])
  })
})

const profile = (id: string, extra: Partial<LlmProfile> = {}): LlmProfile => ({
  id, object: 'llm_profile', source: 'config', owned_by: 'example', ...extra,
})
const NOW = 1_800_000_000_000
const observation = (extra: Partial<RemoteHealthObservation> = {}): RemoteHealthObservation => ({
  status: 'ok', latestStatus: 'ok', checkedAt: NOW, lastSeenAt: NOW, inventory: null, ...extra,
})

describe('configured provider projection', () => {
  it('shows one tile per stored connection, not per model or shared endpoint', () => {
    const tiles = fleetProviders({ profiles: [
      profile('primary/model-a', { connection_id: 'primary', removable: false }),
      profile('primary', { connection_id: 'primary', name: 'Primary', removable: true, base_url: 'https://shared.invalid' }),
      profile('primary/model-b', { connection_identity: 'primary::upstream-b', removable: false }),
      profile('secondary', { connection_id: 'secondary', base_url: 'https://shared.invalid' }),
      profile('model-only', { connection_identity: 'third::upstream-c', removable: false }),
    ] }, undefined, undefined)
    expect(tiles.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: 'api:primary', title: 'Primary' }, { id: 'api:secondary', title: 'secondary' }, { id: 'api:third', title: 'third' },
    ])
  })

  it('keeps disabled connections and filters namespaces and unbound catalog models', () => {
    const data = { profiles: [
      profile('api-legacy'),
      profile('missing-source', { source: '' }),
      profile('cli-model', { namespace: 'cli', connection_id: 'not-api' }),
      profile('old-cli', { source: 'list_models' }),
      profile('remote-model', { source: 'remote' }),
      profile('model-catalog', { source: 'config', removable: false }),
      profile('discovered', { source: 'models' }),
      profile(''),
    ], disabled_profiles: [profile('disabled', { connection_id: 'disabled', enabled: false })],
    hidden_models: [profile('withdrawn-model', { connection_id: 'hidden-model-is-not-a-connection' })] }
    const tiles = fleetProviders(data, undefined, undefined)
    expect(tiles.map(({ id }) => id)).toEqual(['api:api-legacy', 'api:missing-source', 'api:disabled'])
    expect(tiles[2]).toMatchObject({ kind: 'api', disabled: true })
  })

  it('uses only configured runtimes, preserves explicit empty lists, and never invents activity counts', () => {
    const clis = { configured: ['claude', 'claude', ''], discovered: ['not-configured'], rail: [
      { id: 'bound', object: 'cli.agent' as const, name: 'Configured bot', kind: 'cli' as const, cli: 'claude', description: '', installed: true },
    ] }
    const declared = { ...remote, id: 'sample-runtime', configured: true, agents: [{ id: 'one', name: 'Bound agent' }] }
    const tiles = fleetProviders(undefined, clis, { object: 'list', data: [{ ...remote, id: 'catalog-default' }], configured: [declared] })
    expect(tiles.map(({ id }) => id)).toEqual(['cli:claude', 'remote:sample-runtime'])
    expect(tiles.map(({ configuredBindings }) => configuredBindings)).toEqual([1, 1])
    expect(tiles.every((tile) => tile.activeAgents === null && tile.idleAgents === null)).toBe(true)
    expect(fleetProviders(undefined, undefined, { object: 'list', data: [declared], configured: [] })).toEqual([])
    expect(fleetProviders(undefined, undefined, { object: 'list', data: [declared, remote] }).map(({ id }) => id)).toEqual(['remote:sample-runtime'])
  })

  it('distinguishes unknown configured bindings from an explicitly empty inventory', () => {
    const rows = [remote, { ...remote, id: 'explicit-empty', agents: [] }]
    const tiles = fleetProviders(undefined, { configured: ['claude'] }, { object: 'list', configured: rows })
    expect(tiles.map(({ configuredBindings }) => configuredBindings)).toEqual([null, null, 0])
    expect(tiles.map(({ activeAgents, idleAgents }) => [activeAgents, idleAgents])).toEqual([[null, null], [null, null], [null, null]])
  })
})

describe('dated provider status', () => {
  const remoteTile = () => fleetProviders(undefined, undefined, { object: 'list', configured: [remote] })[0]
  const apiTile = (extra: Partial<LlmProfile> = {}) => fleetProviders({ profiles: [profile('primary', extra)] }, undefined, undefined)[0]

  it('makes healthy observations stale by their server time and keeps last seen', () => {
    const seen = NOW - FLEET_HEALTH_FRESH_MS - 1
    expect(fleetProviderStatus(remoteTile(), observation(), NOW)).toMatchObject({ state: 'online', lastSeenAt: NOW, lastSeenScope: 'session' })
    expect(fleetProviderStatus(remoteTile(), observation({ checkedAt: seen, lastSeenAt: seen }), NOW)).toMatchObject({ state: 'stale', lastSeenAt: seen })
    expect(fleetProviderStatus(remoteTile(), observation({ latestStatus: 'pending', checkedAt: NOW, lastSeenAt: seen }), NOW)).toMatchObject({ state: 'unknown', lastSeenAt: seen })
    expect(fleetProviderStatus(remoteTile(), observation({ status: 'failed', latestStatus: 'failed', lastSeenAt: seen }), NOW)).toMatchObject({ state: 'offline', lastSeenAt: seen })
  })

  it('does not claim online without a valid observation clock and tolerates minor skew', () => {
    expect(fleetProviderStatus(remoteTile(), observation({ checkedAt: NOW + 5_000 }), NOW).state).toBe('online')
    expect(fleetProviderStatus(apiTile({ health: { state: 'ok', checked_at: NOW + 5_000 } }), null, NOW).state).toBe('checked-ok')
    for (const checkedAt of [null, 0, Number.NaN, NOW + MAX_FUTURE_CLOCK_SKEW_MS + 1, 1e18]) {
      expect(fleetProviderStatus(remoteTile(), observation({ checkedAt }), NOW).state).toBe('unknown')
    }
    expect(fleetProviderStatus(apiTile({ health: { state: 'ok' } }), null, NOW).state).toBe('unknown')
    for (const checked_at of [NOW + MAX_FUTURE_CLOCK_SKEW_MS + 1, 1e18]) {
      expect(fleetProviderStatus(apiTile({ health: { state: 'ok', checked_at } }), null, NOW)).toMatchObject({ state: 'unknown', checkedAt: null, lastSeenAt: null })
    }
  })

  it('uses saved API checks without claiming timeless uptime or CLI installation as health', () => {
    expect(fleetProviderStatus(apiTile({ health: { state: 'ok', checked_at: NOW } }), null, NOW)).toMatchObject({ state: 'checked-ok', label: 'Last check passed', lastSeenScope: 'saved' })
    expect(fleetProviderStatus(apiTile({ health: { state: 'ok', checked_at: NOW - FLEET_HEALTH_FRESH_MS - 1 } }), null, NOW).state).toBe('stale')
    expect(fleetProviderStatus(apiTile({ health: { state: 'warn', checked_at: NOW } }), null, NOW).state).toBe('checked-warning')
    expect(fleetProviderStatus(apiTile({ health: { state: 'error', checked_at: NOW } }), null, NOW)).toMatchObject({ state: 'checked-failed', lastSeenAt: null })
    expect(fleetProviderStatus(apiTile({ health: { state: 'not_checked' } }), null, NOW).state).toBe('unknown')
    const cli = fleetProviders(undefined, { configured: ['claude'] }, undefined)[0]
    expect(fleetProviderStatus(cli, observation(), NOW).state).toBe('unknown')
  })

  it('lets disabled, changed configuration and missing instances override previous success', () => {
    expect(fleetProviderStatus(apiTile({ enabled: false, health: { state: 'ok', checked_at: NOW } }), null, NOW).state).toBe('disabled')
    expect(fleetProviderStatus(apiTile({ health: { state: 'stale', checked_at: NOW } }), null, NOW)).toMatchObject({ state: 'stale', lastSeenAt: null })
    const missing = fleetProviders(undefined, undefined, { object: 'list', configured: [{ ...remote, base_url_placeholder: true }] })[0]
    expect(fleetProviderStatus(missing, observation(), NOW).state).toBe('unconfigured')
  })

  it('surfaces live normalized inventory only when fresh and complete', () => {
    expect(
      fleetProviderStatus(
        remoteTile(),
        observation({
          inventory: { total: 5, active: 2, idle: 1, attention: 1, complete: true, scope: 'local', reason: 'ok' },
        }),
        NOW,
      ),
    ).toMatchObject({
      state: 'online',
      totalAgents: 5,
      activeAgents: 2,
      idleAgents: 1,
      attentionAgents: 1,
      inventoryComplete: true,
      inventoryScope: 'local',
    })

    // Complete empty inventory is genuine zero.
    expect(
      fleetProviderStatus(
        remoteTile(),
        observation({
          inventory: { total: 0, active: 0, idle: 0, attention: 0, complete: true, scope: 'local', reason: 'ok' },
        }),
        NOW,
      ),
    ).toMatchObject({ totalAgents: 0, activeAgents: 0, idleAgents: 0, attentionAgents: 0, inventoryComplete: true })

    // Incomplete inventory keeps counts null.
    expect(
      fleetProviderStatus(
        remoteTile(),
        observation({
          inventory: { total: null, active: null, idle: null, attention: null, complete: false, scope: 'local', reason: 'scope_incomplete' },
        }),
        NOW,
      ),
    ).toMatchObject({ totalAgents: null, activeAgents: null, idleAgents: null, attentionAgents: null, inventoryComplete: false, inventoryReason: 'scope_incomplete' })

    // Stale or offline clears counts to null.
    const stale = NOW - FLEET_HEALTH_FRESH_MS - 1
    expect(
      fleetProviderStatus(
        remoteTile(),
        observation({
          checkedAt: stale,
          lastSeenAt: stale,
          inventory: { total: 2, active: 2, idle: 0, attention: 0, complete: true },
        }),
        NOW,
      ),
    ).toMatchObject({ state: 'stale', totalAgents: null, activeAgents: null, idleAgents: null, attentionAgents: null })
  })

  it('keeps an API connection enabled when only secondary catalog models are disabled', () => {
    const tiles = fleetProviders(
      {
        profiles: [
          { id: 'primary/default', object: 'llm_profile', owned_by: 'user', name: 'Primary', connection_id: 'primary', namespace: 'api', source: 'config', enabled: true },
        ],
        disabled_profiles: [
          { id: 'primary/legacy', object: 'llm_profile', owned_by: 'user', name: 'Legacy', connection_id: 'primary', namespace: 'api', source: 'config', enabled: false },
        ],
      },
      null,
      null,
    )
    expect(tiles).toHaveLength(1)
    expect(tiles[0]).toMatchObject({ kind: 'api', disabled: false })
  })
})
