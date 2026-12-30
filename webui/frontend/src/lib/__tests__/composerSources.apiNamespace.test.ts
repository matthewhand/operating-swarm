/**
 * The API gateway must not list another namespace's rows.
 *
 * `/v1/llm-profiles/` returns the connected CLIs and remotes ALONGSIDE the API
 * profiles. An unfiltered gateway therefore offers a CLI's probed models and a
 * remote's agents as though the API gateway served them — and it does not:
 * the pick goes straight to the gateway, which has no such route. That is the
 * "CLI/remotes mashed in with the API models" defect, and it is a routing
 * failure, not a cosmetic one.
 *
 * A row that declares no namespace at all is KEPT: that is an older server
 * that never shipped the marker, and dropping its profiles would empty the
 * gateway outright — a far worse answer than listing one extra row.
 */
import { describe, expect, it } from 'vitest'
import {
  buildComposerProviders,
  composerOptionsForProvider,
  type ComposerApiSource,
} from '../composerSources'

function sources(profiles: ComposerApiSource['profiles'], defaultProfileId?: string) {
  return { api: { profiles, defaultProfileId } }
}

function apiProvider(src: ReturnType<typeof sources>) {
  return buildComposerProviders(src).find((row) => row.kind === 'api')!
}

describe('the API provider offers only API-namespace profiles', () => {
  it('drops the cli-namespace rows the payload mixes in', () => {
    const src = sources([
      { id: 'orchestration', label: 'User chat', namespace: 'api', source: 'config' },
      { id: 'codex', label: 'codex', namespace: 'cli', source: 'cli' },
      { id: 'gpt-5-codex', label: 'gpt-5-codex', namespace: 'cli', source: 'list_models' },
    ])
    const rows = composerOptionsForProvider(src, apiProvider(src))
    expect(rows.map((r) => r.id)).toEqual(['orchestration'])
  })

  it('drops the remote-namespace rows too', () => {
    const src = sources([
      { id: 'orchestration', label: 'User chat', namespace: 'api', source: 'config' },
      { id: 'hermes', label: 'hermes', namespace: 'remote', source: 'remote' },
    ])
    expect(composerOptionsForProvider(src, apiProvider(src)).map((r) => r.id)).toEqual([
      'orchestration',
    ])
  })

  it('falls back to `source` when a row carries no namespace marker', () => {
    // Older servers only set `source`, and the predicate already knows that
    // shape — a row that says nothing at all must still be judged on it.
    const src = sources([
      { id: 'orchestration', label: 'User chat', source: 'config' },
      { id: 'codex', label: 'codex', source: 'cli' },
    ])
    expect(composerOptionsForProvider(src, apiProvider(src)).map((r) => r.id)).toEqual([
      'orchestration',
    ])
  })

  it('keeps rows that declare nothing at all, so an old server is not emptied', () => {
    const src = sources([{ id: 'orchestration', label: 'User chat' }])
    expect(composerOptionsForProvider(src, apiProvider(src)).map((r) => r.id)).toEqual([
      'orchestration',
    ])
  })

  it('the "Use default" row cannot resolve to a foreign row either', () => {
    // A default that points at a CLI id sends the whole seat to a namespace
    // the gateway does not serve. The categorizer guard already reasoned this
    // way for gates; a foreign namespace is the same argument.
    const src = sources(
      [
        { id: 'orchestration', label: 'User chat', namespace: 'api' },
        { id: 'codex', label: 'codex', namespace: 'cli' },
      ],
      'codex',
    )
    expect(buildComposerProviders(src).find((row) => row.kind === 'api')?.defaultOptionId).toBe(
      'orchestration',
    )
  })

  it('a gateway left with no API profiles still exists, honestly empty', () => {
    // Dropping the rows must not fabricate replacements.
    const src = sources([{ id: 'codex', label: 'codex', namespace: 'cli' }])
    expect(composerOptionsForProvider(src, apiProvider(src))).toEqual([])
  })
})