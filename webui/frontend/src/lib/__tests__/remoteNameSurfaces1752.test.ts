/**
 * #1752 — the remaining name-bearing surfaces, pinned where the convention can break.
 *
 * Two files already pin the convention, at the two surfaces a reviewer looks at first:
 * `lib/__tests__/remoteDevSuffix1752.test.ts` (the resolver, `remoteOptionLabel`) and
 * `components/settings/panes/__tests__/RemotesCatalogPane.instanceLabel1752.test.tsx`
 * (the Settings row). Both are pass-through claims: OS does not synthesise `(dev)`, it
 * paints the name the operator gave the instance.
 *
 * This file covers the three surfaces that are neither of those, and each reaches a name
 * through a *distinct* resolver rather than the same one reached from another component —
 * which is why the pass-through property has to be asserted three times instead of once:
 *
 * | surface | resolver | reaches |
 * | --- | --- | --- |
 * | rail row | `remoteDisplayName` | `AgentSidebar`'s rail section names |
 * | composer stage-1 row | `buildComposerProviders` | the composer's provider picker |
 * | rail Alt+Arrow nav | `computeRailNavSequence` | the sequence's `name`, i.e. what is announced |
 * | bound-remote merge | `remotesListForSelect` | the catalog shape `RemoteSelect` reads |
 *
 * The one that is a live defect rather than a claim is the composer row. It reads
 * `remote.label` with **no** fallback at all — not even the `|| remoteKindLabel(...)` that
 * `remoteOptionLabel` carries — so a remote whose label is blank paints a provider row with
 * an id and no visible name. That is the same defect class
 * `composerSources.labelFallback.test.ts` already fixed for the *api* profiles, one branch
 * above, and it was never applied to the remote rows beside them. The fix is one `||` and
 * lives in `composerSources.ts`, not here.
 *
 * What is deliberately NOT claimed: nothing here is a layout or paint assertion. jsdom has
 * no layout, so "both labels visible when dual remotes are configured" (criterion 2/4)
 * belongs to a built-browser gate — `scripts/measure-remote-option-labels-1752.mjs` on this
 * branch and `measure-remote-instance-label-1752.mjs` on #2175's. These are string-contract
 * assertions over real resolvers.
 */
import { describe, expect, it } from 'vitest'

import type { RemoteConnection, RemotesListResponse } from '../api'
import { remotesListForSelect } from '../agentRemote'
import { buildComposerProviders, type ComposerRemoteSource } from '../composerSources'
import { remoteDisplayName } from '../remotesCatalog'
import { computeRailNavSequence, type RailRow } from '../railHotkeys'

const OPS = 'Open WebUI'
const DEV = 'Open WebUI (dev)'

/** #1752 criterion 3's two named pairs, plus a third kind so this is not one-kind trivia. */
const PAIRS = [
  { kind: 'openwebui', ops: OPS, dev: DEV },
  { kind: 'trueforge', ops: 'TrueForge', dev: 'TrueForge (dev)' },
  { kind: 'flowise', ops: 'Flowise', dev: 'Flowise (dev)' },
] as const

function dualRemotes(): ComposerRemoteSource[] {
  return [
    { id: 'openwebui', label: OPS },
    { id: 'openwebui-dev', label: DEV },
  ]
}

/** `RemotesListResponse.configured` is optional; these cases all read a populated list. */
function configuredRows(catalog: RemotesListResponse): RemoteConnection[] {
  const rows = catalog.configured ?? []
  expect(rows.length).toBeGreaterThan(0)
  return rows
}

describe('#1752 the rail row names both instances', () => {
  it.each(PAIRS)('$kind: the title is the operator string, verbatim', (pair) => {
    expect(remoteDisplayName({ id: pair.kind, title: pair.dev })).toBe(pair.dev)
    expect(remoteDisplayName({ id: pair.kind, title: pair.ops })).toBe(pair.ops)
  })

  it('two instances of one kind are two different rail names, never one', () => {
    const names = dualRemotes().map((remote) => remoteDisplayName({ id: remote.id, title: remote.label }))
    expect(new Set(names).size).toBe(2)
  })

  it('a trailing space in the operator name is trimmed, and the trimmed name is what shows', () => {
    // `(dev) ` and `(dev)` are different strings. The rail trims, which is right: the
    // assertion pins the trim so a future "preserve exactly" change is a visible
    // decision rather than an accident.
    expect(remoteDisplayName({ id: 'openwebui-dev', title: 'Open WebUI (dev) ' })).toBe(DEV)
  })

  it('a remote with no name at all falls back rather than painting nothing', () => {
    expect(remoteDisplayName({ id: 'openwebui-dev' })).toBe('openwebui-dev')
  })
})

describe('#1752 the composer provider row names both instances', () => {
  it('the two instances are two rows with two different names', () => {
    const rows = buildComposerProviders({ remotes: dualRemotes() })
    expect(rows.map((row) => row.label)).toEqual([OPS, DEV])
    expect(new Set(rows.map((row) => row.label)).size).toBe(2)
  })

  it('the routing key is the remote id and never the name', () => {
    // A name that leaked into the id would turn a rename into a routing change, which is
    // exactly what #1752's "naming is display/label" constraint forbids.
    expect(buildComposerProviders({ remotes: dualRemotes() }).map((row) => row.id)).toEqual([
      'remote:openwebui',
      'remote:openwebui-dev',
    ])
  })

  it('a blank remote label does not paint a nameless provider row', () => {
    // The defect this leaf found: `label: remote.label`, no fallback. The api branch above
    // already falls back to the id (composerSources.labelFallback.test.ts); the remote
    // branch beside it did not.
    const rows = buildComposerProviders({
      remotes: [{ id: 'openwebui-dev', label: '   ' } as ComposerRemoteSource],
    })
    expect(rows[0].label).toBe('openwebui-dev')
    expect(rows[0].label).not.toBe('')
  })

  it('an empty remote label falls back too', () => {
    const rows = buildComposerProviders({
      remotes: [{ id: 'openwebui-dev', label: '' } as ComposerRemoteSource],
    })
    expect(rows[0].label).toBe('openwebui-dev')
  })

  it('a real remote label still wins over the id — the fallback is a last resort', () => {
    const rows = buildComposerProviders({ remotes: [{ id: 'openwebui-dev', label: DEV }] })
    expect(rows[0].label).toBe(DEV)
  })
})

describe('#1752 the Alt+Arrow sequence announces the operator name', () => {
  function navRows(): RailRow[] {
    return [
      { kind: 'remote', id: 'openwebui', remote: { id: 'openwebui', label: OPS } },
      { kind: 'remote', id: 'openwebui-dev', remote: { id: 'openwebui-dev', label: DEV } },
    ]
  }

  it('both instances appear, with distinct names', () => {
    const sequence = computeRailNavSequence({ visiblePins: [], orderedRows: navRows() })
    expect(sequence.map((target) => target.name)).toEqual([OPS, DEV])
  })

  it('a remote row with no label is named by its id, never by nothing', () => {
    const sequence = computeRailNavSequence({
      visiblePins: [],
      orderedRows: [{ kind: 'remote', id: 'openwebui-dev', remote: { id: 'openwebui-dev' } }],
    })
    expect(sequence[0].name).toBe('openwebui-dev')
    expect(sequence[0].name).not.toBe('')
  })

  it('both hrefs address the remote by id, so the (dev) name is display-only', () => {
    const sequence = computeRailNavSequence({ visiblePins: [], orderedRows: navRows() })
    expect(sequence.map((target) => target.href)).toEqual([
      '/chat?remote=openwebui',
      '/chat?remote=openwebui-dev',
    ])
  })
})

describe('#1752 a bound remote keeps the name the operator gave it', () => {
  it('the merged catalog carries the operator label through to RemoteSelect', () => {
    const catalog = remotesListForSelect(null, [], { id: 'openwebui-dev', title: DEV })
    const row = configuredRows(catalog).find((remote) => remote.id === 'openwebui-dev')
    expect(row?.label).toBe(DEV)
    expect(row?.title).toBe(DEV)
  })

  it('merging does not make two instances of one kind indistinguishable', () => {
    const catalog = remotesListForSelect(
      [
        { id: 'openwebui', kind: 'openwebui', label: OPS, base_url: 'http://ops.invalid' },
        { id: 'openwebui-dev', kind: 'openwebui', label: DEV, base_url: 'http://dev.invalid' },
      ] as never,
    )
    const labels = configuredRows(catalog).map((remote) => remote.label)
    expect(labels).toEqual([OPS, DEV])
    expect(new Set(configuredRows(catalog).map((remote) => remote.id)).size).toBe(2)
  })

  it('a rail entry keeps its own title when it joins the catalog', () => {
    const catalog = remotesListForSelect(null, [
      {
        id: 'openwebui-dev',
        kind: 'openwebui',
        title: DEV,
        // A rail entry only joins the catalog when it is configured, or when it is the
        // agent's own bound remote. Both paths must keep the title.
        configured: true,
        agents: [],
      } as never,
    ])
    const row = configuredRows(catalog).find((remote) => remote.id === 'openwebui-dev')
    expect(row?.label).toBe(DEV)
    expect(row?.title).toBe(DEV)
  })
})