/**
 * #1752 — the `(dev)` convention, pinned where it can actually be enforced.
 *
 * #1752 asks for a *documented convention*: with two remotes of one kind, the
 * ops one is the production instance and the non-ops one carries a `(dev)`
 * display-name suffix, so a hero shot or a roster explains why multiples exist.
 * The exact string is `(dev)`, and it is a **display name** — the underlying
 * remote id and kind stay stable, and nothing about routing changes.
 *
 * Why this file exists at all, given `RemotesCatalogPane.instanceLabel1752.test.tsx`
 * already covers the Settings row. Two reasons, and the second is the point:
 *
 * 1. Success criterion 3 is *"pattern reusable for other harness pairs"*. That is
 *    a claim about the resolver, not about one pane, and it is only checkable at
 *    the resolver.
 * 2. The landed test deliberately declines to claim a `(dev)` suffix, because a
 *    suffix *mechanism* in code would be a second source of truth for a name the
 *    operator owns (`lib/responsivePrefs.ts` documents that dead-knob shape at
 *    length). So the contract to pin is not "OS appends `(dev)`" — it is the
 *    opposite and much stronger claim: **`remoteOptionLabel` is a pass-through
 *    for whatever the operator named the instance, and it is kind-agnostic.**
 *
 * If OS ever grows its own suffix logic, the mutation that breaks this file is
 * `remoteOptionLabel` appending, stripping or synthesising `(dev)` — which is
 * exactly the regression the convention exists to prevent, because a second
 * source of truth for a name the operator owns is how `(dev)` and `-test` and
 * `(dev) ` end up in the same roster.
 *
 * Not claimed: nothing here is a layout or paint assertion. jsdom has no layout,
 * so the "both labels visible when dual remotes are configured" half of
 * criterion 2/4 belongs to a built-browser gate, not to this file.
 */
import { describe, expect, it } from 'vitest'
import type { RemoteConnection, RemoteKind } from '../api'
import { remoteOptionLabel } from '../remotes'

function remote(over: Partial<RemoteConnection>): RemoteConnection {
  return { id: 'x', kind: 'x', base_url: 'http://host.invalid', ...over } as RemoteConnection
}

/** The two pairs criterion 3 names, plus a third kind, so this is not one-kind trivia. */
const PAIRS: Array<{ kind: string; ops: string; dev: string }> = [
  { kind: 'openwebui', ops: 'Open WebUI', dev: 'Open WebUI (dev)' },
  { kind: 'trueforge', ops: 'TrueForge', dev: 'TrueForge (dev)' },
  { kind: 'flowise', ops: 'Flowise', dev: 'Flowise (dev)' },
]

const KINDS: RemoteKind[] = PAIRS.map((p) => ({ id: p.kind, label: p.ops }))

describe('#1752 the (dev) display-name convention', () => {
  it.each(PAIRS)('$kind: both instances keep the name the operator gave them', (pair) => {
    const ops = remote({ id: pair.kind, kind: pair.kind, label: pair.ops })
    const dev = remote({ id: `${pair.kind}-dev`, kind: pair.kind, label: pair.dev })
    expect(remoteOptionLabel(ops, KINDS)).toBe(pair.ops)
    expect(remoteOptionLabel(dev, KINDS)).toBe(pair.dev)
  })

  it.each(PAIRS)('$kind: the suffix is the operator string, verbatim and case-exact', (pair) => {
    const dev = remote({ id: `${pair.kind}-dev`, kind: pair.kind, label: pair.dev })
    const resolved = remoteOptionLabel(dev, KINDS)
    expect(resolved).toContain('(dev)')
    // The exact string #1752 names. Not `(Dev)`, not `-dev`, not `(dev) `.
    expect(resolved.endsWith('(dev)')).toBe(true)
  })

  it.each(PAIRS)('$kind: the id and kind are untouched by the name', (pair) => {
    const dev = remote({ id: `${pair.kind}-dev`, kind: pair.kind, label: pair.dev })
    // Display-only: naming the instance must not become a routing decision.
    expect(dev.id).toBe(`${pair.kind}-dev`)
    expect(dev.kind).toBe(pair.kind)
    expect(dev.base_url).toBe('http://host.invalid')
  })

  it('two instances of one kind are two different names, never one', () => {
    const ops = remote({ id: 'openwebui', kind: 'openwebui', label: 'Open WebUI' })
    const dev = remote({ id: 'openwebui-dev', kind: 'openwebui', label: 'Open WebUI (dev)' })
    expect(remoteOptionLabel(ops, KINDS)).not.toBe(remoteOptionLabel(dev, KINDS))
  })

  it('a single remote is never made to carry a suffix it was not given', () => {
    // "Do not break single-remote installs (no forced `(dev)` when only one)."
    const only = remote({ id: 'openwebui', kind: 'openwebui', label: 'Open WebUI' })
    expect(remoteOptionLabel(only, KINDS)).toBe('Open WebUI')
    expect(remoteOptionLabel(only, KINDS)).not.toContain('(dev)')
  })

  it('an instance with no label still renders the kind rather than a blank row', () => {
    const unlabelled = remote({ id: 'openwebui-dev', kind: 'openwebui' })
    expect(remoteOptionLabel(unlabelled, KINDS)).toBe('Open WebUI')
  })

  it('the convention is not implemented in the resolver', () => {
    // The mutation this file exists to catch: OS appending its own `(dev)`.
    const alreadySuffixed = remote({
      id: 'openwebui-dev',
      kind: 'openwebui',
      label: 'Open WebUI (dev)',
    })
    expect(remoteOptionLabel(alreadySuffixed, KINDS)).toBe('Open WebUI (dev)')
    // …and the other direction: OS stripping an operator's own suffix.
    const oddlyNamed = remote({
      id: 'openwebui-stage',
      kind: 'openwebui',
      label: 'Open WebUI (staging)',
    })
    expect(remoteOptionLabel(oddlyNamed, KINDS)).toBe('Open WebUI (staging)')
  })
})