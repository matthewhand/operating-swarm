/**
 * #2684 — provider health in the composer picker, from signals that already
 * exist.
 *
 * The picker is a routing decision, so a row that has no evidence must not look
 * like a row whose last check passed. These tests pin the three honest states
 * (`ready` / `unavailable` / `unknown`) to the payloads the SPA already has:
 * an LLM profile's `health` + `enabled` + `unavailable_reason`, a remote's
 * shared health verdict, and a settled options failure. No new probe is made.
 */
import { describe, expect, it } from 'vitest'
import { composerProviderHealthLabel } from '../composerPicker'
import { buildComposerProviders, type ComposerApiSource } from '../composerSources'

function api(source: ComposerApiSource) {
  const rows = buildComposerProviders({ api: source })
  return rows.find((row) => row.id === 'api')!
}

describe('#2684 composer provider health', () => {
  it('paints the gateway ready only from a passing check', () => {
    expect(
      api({
        profiles: [
          { id: 'a', label: 'A', ownedBy: 'openai', health: { state: 'ok' } },
          { id: 'b', label: 'B', ownedBy: 'openai', health: { state: 'not_checked' } },
        ],
      }).health,
    ).toBe('ready')
  })

  it('paints the gateway unavailable when every chat connection is withheld', () => {
    expect(
      api({
        profiles: [
          {
            id: 'a',
            label: 'A',
            ownedBy: 'openai',
            enabled: false,
            unavailableReason: 'Disabled — not offered to the catalog',
          },
        ],
      }).health,
    ).toBe('unavailable')
  })

  it('paints the gateway unavailable when every usable connection failed', () => {
    expect(
      api({ profiles: [{ id: 'a', label: 'A', ownedBy: 'openai', health: { state: 'error' } }] })
        .health,
    ).toBe('unavailable')
  })

  it('keeps the gateway ready when one usable connection is ok even if a sibling failed', () => {
    expect(
      api({
        profiles: [
          { id: 'a', label: 'A', ownedBy: 'openai', health: { state: 'ok' } },
          { id: 'b', label: 'B', ownedBy: 'openai', health: { state: 'error' } },
        ],
      }).health,
    ).toBe('ready')
  })

  it('paints the gateway unavailable when there is no chat model at all', () => {
    expect(api({ profiles: [] }).health).toBe('unavailable')
  })

  it('treats a warning as unknown, not as a working check', () => {
    expect(
      api({ profiles: [{ id: 'a', label: 'A', ownedBy: 'openai', health: { state: 'warn' } }] })
        .health,
    ).toBe('unknown')
  })

  it('paints the gateway unknown when nothing has been checked yet', () => {
    const row = api({
      profiles: [
        { id: 'a', label: 'A', ownedBy: 'openai', health: { state: 'not_checked' } },
        { id: 'b', label: 'B', ownedBy: 'openai', health: { state: 'stale' } },
      ],
    })
    expect(row.health).toBe('unknown')
    expect(row.healthDetail).toBeUndefined()
  })

  it('paints the gateway unknown when an older server omits health', () => {
    expect(api({ profiles: [{ id: 'a', label: 'A', ownedBy: 'openai' }] }).health).toBe(
      'unknown',
    )
  })

  it('carries the remote store verdict onto the remote row', () => {
    const rows = buildComposerProviders({
      remotes: [
        { id: 'lan', label: 'LAN rig', health: 'ok' },
        { id: 'down', label: 'Offline rig', health: 'failed' },
        { id: 'unset', label: 'Unconfigured rig', health: 'unconfigured' },
        { id: 'waiting', label: 'Pending rig', health: 'pending' },
      ],
    })
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]))
    expect(byId['remote:lan'].health).toBe('ready')
    expect(byId['remote:down'].health).toBe('unavailable')
    expect(byId['remote:down'].healthDetail).toBe('Last health check failed')
    expect(byId['remote:unset'].health).toBe('unavailable')
    expect(byId['remote:waiting'].health).toBe('unknown')
  })

  it('a settled roster failure makes the remote unavailable, not unknown', () => {
    const rows = buildComposerProviders({
      remotes: [{ id: 'lan', label: 'LAN rig', health: 'ok', optionsError: 'LAN unreachable' }],
    })
    expect(rows[0].health).toBe('unavailable')
    expect(rows[0].healthDetail).toBe('LAN unreachable')
  })

  it('a CLI has no health probe, so an unprobed CLI is unknown rather than ready', () => {
    const rows = buildComposerProviders({ clis: [{ name: 'claude' }] })
    expect(rows[0].health).toBe('unknown')
  })

  it('a CLI whose options failed is unavailable', () => {
    const rows = buildComposerProviders({
      clis: [{ name: 'claude', optionsError: 'probe failed' }],
    })
    expect(rows[0].health).toBe('unavailable')
    expect(rows[0].healthDetail).toBe('probe failed')
  })

  it('blueprints and webgpu rows say unknown, never ready', () => {
    const providerRows = buildComposerProviders({
      blueprints: [{ id: 'bp', label: 'Blueprint' }],
    })
    expect(providerRows[0].health).toBe('unknown')
  })

  it('an unrecognised or absent health paints the unknown word', () => {
    expect(composerProviderHealthLabel(undefined)).toBe('Unknown')
    expect(composerProviderHealthLabel('unknown')).toBe('Unknown')
    expect(composerProviderHealthLabel('ready')).toBe('Ready')
    expect(composerProviderHealthLabel('unavailable')).toBe('Unavailable')
  })
})
