/**
 * The picker must never let a host CLI read as an API model.
 *
 * A CLI is catalogued under its product brand — `claude`, `gemini`, `grok` —
 * and those are also the API model families the same dialog offers one row
 * away. Painted bare, "claude" next to "API gateway" is a model, or looks like
 * one, and the kind tag beside it (a 12px uppercase tint on the far edge) is
 * far too quiet to settle the question. The row therefore names what it is:
 * "Claude CLI".
 *
 * These are display assertions on purpose. The routing keys — `provider.id`
 * and `provider.defaultOptionId` — must survive the retag verbatim, because the
 * pick resolves to them and the persisted binding stores them.
 */
import { describe, expect, it } from 'vitest'
import {
  composerProviderRowLabel,
  filterProvidersAcrossStages,
  stage2Rows,
  type ComposerProviderOption,
} from '../composerPicker'
import type { ModelSearchOption } from '../modelSearch'

const cli = (name: string): ComposerProviderOption => ({
  id: `cli:${name}`,
  label: name,
  kind: 'cli',
  defaultOptionId: name,
})

describe('a host CLI row is retagged so it cannot read as an API model', () => {
  it('names the tool it is: a brand row gains the word CLI', () => {
    expect(composerProviderRowLabel(cli('claude'))).toBe('Claude CLI')
    expect(composerProviderRowLabel(cli('gemini'))).toBe('Gemini CLI')
    expect(composerProviderRowLabel(cli('grok'))).toBe('Grok CLI')
  })

  it('humanises a slug catalogue name on the way', () => {
    expect(composerProviderRowLabel(cli('claude-code'))).toBe('Claude Code CLI')
    expect(composerProviderRowLabel(cli('openai_codex'))).toBe('Openai Codex CLI')
  })

  it('never doubles the word when the name already carries it', () => {
    expect(composerProviderRowLabel(cli('gemini-cli'))).toBe('Gemini Cli')
    expect(composerProviderRowLabel(cli('cli'))).toBe('Cli')
  })

  it('a name a human chose survives verbatim apart from the suffix', () => {
    // Mixed case is not a slug, so the humaniser leaves it alone.
    expect(composerProviderRowLabel(cli('Hermes'))).toBe('Hermes CLI')
  })

  it('only the CLI kind is retagged — a gateway, remote or rig already reads as itself', () => {
    expect(
      composerProviderRowLabel({ id: 'api', label: 'API gateway', kind: 'api' }),
    ).toBe('API gateway')
    expect(
      composerProviderRowLabel({ id: 'remote:hermes', label: 'hermes', kind: 'remote' }),
    ).toBe('hermes')
    expect(
      composerProviderRowLabel({ id: 'custom_blueprint', label: 'Custom Blueprint', kind: 'blueprint' }),
    ).toBe('Custom Blueprint')
  })

  it('the routing keys are untouched — the retag is paint only', () => {
    const provider = cli('claude')
    composerProviderRowLabel(provider)
    expect(provider.id).toBe('cli:claude')
    expect(provider.label).toBe('claude')
    expect(provider.defaultOptionId).toBe('claude')
  })

  it('the empty status sentence names the same row the provider list paints', () => {
    const rows = stage2Rows(cli('grok'), [])
    const accept = rows.find((row) => row.row === 'default')
    const status = rows.find((row) => row.row === 'status')
    expect(accept).toMatchObject({ label: 'Grok CLI' })
    expect(status?.label).toBe('No options for Grok CLI')
  })
})

describe('the filter matches what the row paints', () => {
  const providers: ComposerProviderOption[] = [
    { id: 'api', label: 'API gateway', kind: 'api' },
    cli('claude'),
  ]
  const getOptions = (): readonly ModelSearchOption[] => []

  it('either half of the retagged name finds the row', () => {
    // The paint is "Claude CLI", so both halves are what the operator can type.
    expect(filterProvidersAcrossStages(providers, 'claude', getOptions).map((r) => r.id)).toEqual([
      'cli:claude',
    ])
    expect(filterProvidersAcrossStages(providers, 'cli', getOptions).map((r) => r.id)).toEqual([
      'cli:claude',
    ])
  })

  it('the retag never invents a match on a row that is not there', () => {
    expect(filterProvidersAcrossStages(providers, 'gemini', getOptions)).toEqual([])
  })
})