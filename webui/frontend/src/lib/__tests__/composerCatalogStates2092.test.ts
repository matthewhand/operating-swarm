/**
 * The opening stage's own states: pending, error, empty, no-match.
 *
 * The composer's chip opens on the current provider's option stage, so the
 * FIRST thing an operator can see there is a provider whose catalogue has not
 * answered yet. `buildComposerProviders` already stamps `optionsPending` on a
 * `cli:`/`remote:` row while its probe runs; nothing read it, so that stage
 * rendered a lone "Use default" row and looked like a provider with exactly one
 * option. These tests are the pure half of that defect: the stage must be able
 * to SAY which of the four states it is in.
 *
 * A status row exists only when there is something to report. When the
 * declared default id is not one of the real options, stage 2 leads with
 * that accept row and then the options, and still reports no status.
 */
import { describe, expect, it } from 'vitest'
import {
  composerProviderRowLabel,
  stage2Rows,
  type ComposerProviderOption,
  type ComposerStage2StatusRow,
} from '../composerPicker'
import { buildComposerProviders, type ComposerSources } from '../composerSources'
import type { ModelSearchOption } from '../modelSearch'

const cli = (over: Partial<ComposerProviderOption> = {}): ComposerProviderOption => ({
  id: 'cli:grok',
  label: 'grok',
  kind: 'cli',
  defaultOptionId: 'grok',
  ...over,
})

/** The single status row, or undefined when the stage has nothing to report. */
function status(
  provider: ComposerProviderOption,
  options: readonly ModelSearchOption[] = [],
  query = '',
): ComposerStage2StatusRow | undefined {
  const rows = stage2Rows(provider, options, query)
  const found = rows.filter((r) => r.row === 'status')
  expect(found.length).toBeLessThanOrEqual(1)
  return found[0]
}

describe('a provider whose catalogue has not answered yet says so', () => {
  it('pending is a row, not an empty list', () => {
    const row = status(cli({ optionsPending: true }))
    expect(row).toMatchObject({ row: 'status', status: 'pending' })
    // Named for the provider, so "nothing here" is not read as "nothing here is
    // broken" — the two have different remedies.
    expect(row!.label).toBe(`Loading options for ${composerProviderRowLabel(cli())}…`)
  })

  it('a pending row never hides the rows that DID arrive', () => {
    const rows = stage2Rows(cli({ optionsPending: true }), [
      { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' },
    ])
    expect(rows.map((r) => r.row)).toEqual(['option', 'status'])
    expect(rows[0]).toMatchObject({ id: 'grok-4.6' })
  })

  it('the default row is never replaced by a status row', () => {
    // Accepting the provider's own default is a valid decision at every one of
    // these states, so the row that expresses it stays.
    const rows = stage2Rows(cli({ optionsPending: true }), [])
    expect(rows[0]).toMatchObject({ row: 'status', status: 'pending' })
  })
})

describe('a provider whose catalogue failed says so, in the failure own words', () => {
  it('the transport message is what the operator reads', () => {
    const row = status(cli({ optionsError: 'grok list: connection refused' }))
    expect(row).toMatchObject({ row: 'status', status: 'error' })
    expect(row!.label).toBe('grok list: connection refused')
  })

  it('an error with no message still gets a sentence', () => {
    const row = status(cli({ optionsError: '' }))
    expect(row).toMatchObject({ row: 'status', status: 'error' })
    expect(row!.label).toContain('Grok CLI')
  })

  it('pending outranks error: a probe in flight has not failed', () => {
    const row = status(cli({ optionsPending: true, optionsError: 'boom' }))
    expect(row).toMatchObject({ status: 'pending' })
  })
})

describe('a provider with genuinely nothing to offer says that too', () => {
  it('an empty catalogue is its own state', () => {
    const row = status(cli())
    expect(row).toMatchObject({ row: 'status', status: 'empty' })
    expect(row!.label).toBe(`No options for ${composerProviderRowLabel(cli())}`)
  })

  it('a query that matches nothing is NOT the same as an empty catalogue', () => {
    // Different remedies, so different words: one is "this provider has
    // nothing", the other is "you typed something else".
    expect(status(cli(), [{ id: 'm', label: 'm' }], 'nope')).toMatchObject({ status: 'no-match' })
    expect(status(cli())).toMatchObject({ status: 'empty' })
  })

  it('a provider with options reports no status, and an unlisted default is an accept row', () => {
    const rows = stage2Rows(cli(), [
      { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' },
      { id: 'grok-4.5', label: 'grok-4.5', tag: 'model' },
    ])
    expect(rows.map((r) => r.row)).toEqual(['default', 'option', 'option'])
    expect(rows.some((r) => r.row === 'status')).toBe(false)
  })

  it('the always-on default row survives a query that matches nothing', () => {
    const rows = stage2Rows(cli(), [{ id: 'm', label: 'm' }], 'nope')
    expect(rows[0]).toMatchObject({ row: 'status', status: 'no-match' })
  })
})

describe('the metadata the sources already carry reaches the provider row', () => {
  const sources = (over: Partial<ComposerSources> = {}): ComposerSources => ({
    clis: [{ name: 'grok' }],
    ...over,
  })

  it('a CLI probe in flight stamps optionsPending, as before', () => {
    const row = buildComposerProviders(
      sources({ clis: [{ name: 'grok', optionsPending: true }] }),
    ).find((p) => p.id === 'cli:grok')
    expect(row).toMatchObject({ optionsPending: true })
  })

  it('a CLI probe that FAILED stamps optionsError — the flag that had no reader', () => {
    const row = buildComposerProviders(
      sources({ clis: [{ name: 'grok', optionsError: 'grok: exit 1' }] }),
    ).find((p) => p.id === 'cli:grok')
    expect(row).toMatchObject({ optionsError: 'grok: exit 1' })
  })

  it('a remote roster that failed stamps the same flag on its own row', () => {
    const row = buildComposerProviders({
      remotes: [{ id: 'hermes', label: 'Hermes', optionsError: 'remote list: timeout' }],
    }).find((p) => p.id === 'remote:hermes')
    expect(row).toMatchObject({ optionsError: 'remote list: timeout' })
  })

  it('a settled provider carries neither flag', () => {
    const row = buildComposerProviders(sources({ clis: [{ name: 'grok', models: ['grok-4.6'] }] }))
      .find((p) => p.id === 'cli:grok')
    expect(row?.optionsPending).toBeUndefined()
    expect(row?.optionsError).toBeUndefined()
  })
})