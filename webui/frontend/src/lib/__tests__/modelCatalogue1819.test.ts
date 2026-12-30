/**
 * #1819 — the catalogue rows, and the four (really five) reasons a catalog can
 * be offering nothing.
 *
 * What is under test is the *boundary*, because that is where this file could
 * have quietly become a second grouping algorithm. `providerVendors1827.test.ts`
 * already pins which provider owns a model and fails if the prefix table drifts;
 * if `catalogueRows` ever derived an owner itself, those tests would still pass
 * and this file's would too, unless something here says so structurally. So the
 * first block asserts the derivation through the ONE grouping function and nothing
 * else, and the second block asserts the properties the REQ actually asks for.
 */
import { describe, expect, it } from 'vitest'
import {
  catalogueRows,
  catalogueStatus,
  cliCatalogueRows,
  declaredTraits,
  rowProvider,
  type CatalogueProfileInput,
} from '../modelCatalogue'
import { groupModelOptions, modelProviderGroup } from '../modelSearch'
import { VENDOR_CATALOG_FIXTURE } from './fixtures/vendorCatalog'

const CATALOG = VENDOR_CATALOG_FIXTURE

/** A profile the way the backend publishes one: an owner and a window. */
function profile(over: Partial<CatalogueProfileInput> = {}): CatalogueProfileInput {
  return { id: 'p', source: 'config', namespace: 'api', owned_by: 'vllm', ...over }
}

describe('the rows carry the owner the server recorded, and nothing else', () => {
  it('a vLLM-served llama inherits the profile owner rather than a prefix guess', () => {
    // The bug #1827 removed, arriving by a different door: `owned_by` is put on
    // the row verbatim and the grouping function reads it, so a model named
    // `llama-…` under a vLLM profile cannot land under Ollama even though the
    // catalogue's prefix table would put it there.
    const rows = catalogueRows({ profiles: [profile({ id: 'local', model: 'llama-3.1-70b' })] })
    const model = rows.find((row) => row.id === 'llama-3.1-70b')
    expect(model?.provider).toBe('vllm')
    expect(groupModelOptions(rows, CATALOG).map((g) => g.name)).toEqual(['vllm'])
    expect(modelProviderGroup('llama-3.1-70b', model?.provider, CATALOG)).toBe('vllm')
  })

  it('a row with no recorded owner is left unowned, not guessed at', () => {
    // The honest-unowned case: `provider` absent means the prefix fallback in
    // `modelProviderGroup` may answer. Deciding here would be a second opinion
    // about ownership, which is the one thing this module must never have.
    const rows = catalogueRows({ profiles: [profile({ id: 'bare', owned_by: '' })] })
    const row = rows.find((r) => r.id === 'bare')
    expect(row).toBeTruthy()
    expect('provider' in row!).toBe(false)
    // And the grouping function is what supplies the answer.
    expect(modelProviderGroup(row!.id, row!.provider, CATALOG)).toBe('Profiles')
    expect(modelProviderGroup(row!.id, row!.provider, null)).toBe('Profiles')
  })

  it('`rowProvider` trims and never invents', () => {
    expect(rowProvider(profile({ owned_by: '  openai ' }))).toBe('openai')
    expect(rowProvider(profile({ owned_by: undefined }))).toBe('')
    expect(rowProvider(null)).toBe('')
  })
})

describe('declared traits, and what is not declared', () => {
  it('reports only the axes the server published', () => {
    expect(declaredTraits({ speed: 0.8, cost: 0.1 })).toEqual({ speed: 0.8, cost: 0.1 })
  })

  it('null means nothing was declared, which is not the same as zero', () => {
    // The REQ's explicit rule. A model with no measurement must render no badge,
    // and a catalogue that substituted 0.5 for silence would be asserting a
    // measurement nobody made.
    expect(declaredTraits({})).toBeNull()
    expect(declaredTraits({ speed: 0, cost: 0 })).toEqual({ speed: 0, cost: 0 })
    expect(declaredTraits(null)).toBeNull()
    expect(declaredTraits({ speed: Number.NaN, context_length: 0 })).toBeNull()
  })

  it('reads the window under whichever of its three names was declared', () => {
    expect(declaredTraits({ context_length: 200000 })?.contextLength).toBe(200000)
    expect(declaredTraits({ context_window: 8000 })?.contextLength).toBe(8000)
    expect(declaredTraits({ max_context: 4096 })?.contextLength).toBe(4096)
    // A zero or negative window is not a window; it is an unset field.
    expect(declaredTraits({ context_length: 0, speed: 0.2 })?.contextLength).toBeUndefined()
  })

  it('a model row inherits its profile window instead of being re-inferred', () => {
    const rows = catalogueRows({
      profiles: [profile({ id: 'cfg', model: 'some-model', context_length: 128000 })],
    })
    expect(rows.find((r) => r.id === 'some-model')?.traits?.contextLength).toBe(128000)
    // The profile row itself, whose id names the profile rather than a model.
    expect(rows.find((r) => r.id === 'cfg')?.traits?.contextLength).toBe(128000)
  })

  it('a model id that names nothing declared carries no traits at all', () => {
    const rows = catalogueRows({ profiles: [profile({ id: 'cfg' })] })
    expect(rows).toHaveLength(1)
    expect(rows[0].traits).toBeUndefined()
  })
})

describe('which profiles reach the catalog', () => {
  it('offers a profile row and its model row when they differ', () => {
    // Both are routing ids the editor's model slot accepts, so hiding either
    // makes the other unreachable for a seat already routed on it.
    const rows = catalogueRows({
      profiles: [profile({ id: 'orchestration', model: 'a-real-model', name: 'Orchestration' })],
    })
    expect(rows.map((r) => r.id)).toEqual(['orchestration', 'a-real-model'])
    expect(rows[1].label).toBe('a-real-model')
    // The second row says which profile it came from.
    expect(rows[1].description).toBe('Orchestration')
  })

  it('excludes CLI, remote and live-probe rows, and System1 gates', () => {
    const rows = catalogueRows({
      profiles: [
        profile({ id: 'api-one', namespace: 'api' }),
        profile({ id: 'cli-one', namespace: 'cli' }),
        profile({ id: 'remote-one', namespace: 'remote' }),
        profile({ id: 'probe', source: 'list_models', namespace: '' }),
        profile({ id: 'gate', model_type: 'categorizer' }),
      ],
    })
    expect(rows.map((r) => r.id)).toEqual(['api-one'])
  })

  it('never offers a routing label or an unset interpolation', () => {
    const rows = catalogueRows({
      profiles: [profile({ id: 'default' }), profile({ id: '  ' }), profile({ id: '${MODEL}' })],
      extraIds: ['none', 'ok-model'],
    })
    expect(rows.map((r) => r.id)).toEqual(['ok-model'])
  })

  it('keeps a routing label when the caller asks, and says why it exists', () => {
    // `apiModelOptionsFromProfiles` offers `default` today and AgentEditor keeps
    // using it, so "inherits" stays reachable by id as well as by clearing.
    const rows = catalogueRows({ profiles: [profile({ id: 'default' })], includeRoutingLabels: true })
    expect(rows.map((r) => r.id)).toEqual(['default'])
  })

  it('excludes the ids the caller rules out, case-insensitively', () => {
    // Blueprint ids, in practice: they are `/v1/models` entries and a seat must
    // not be told to route on one.
    const rows = catalogueRows({
      profiles: [profile({ id: 'Orchestration', model: 'Blue-Print' })],
      excludedIds: ['orchestration', 'blue-print'],
    })
    expect(rows).toEqual([])
  })

  it('de-duplicates an id reached twice', () => {
    const rows = catalogueRows({
      profiles: [profile({ id: 'x', model: 'y' }), profile({ id: 'y', owned_by: 'openai' })],
    })
    expect(rows.filter((r) => r.id === 'y')).toHaveLength(1)
  })

  it('offers the installation default even with no profiles at all', () => {
    // An operator's model can be the default without being a profile row; a
    // catalog that hid it could not show what is actually in effect.
    const rows = catalogueRows({ extraIds: ['installed-default'] })
    expect(rows.map((r) => r.id)).toEqual(['installed-default'])
  })

  it('CLI rows are the plain ids, with no owner invented', () => {
    const rows = cliCatalogueRows(['a', 'b', 'a'])
    expect(rows.map((r) => r.id)).toEqual(['a', 'b'])
    expect(rows.every((r) => r.provider === undefined)).toBe(true)
  })
})

describe('why the catalog is offering nothing', () => {
  it('a failed load outranks every other answer', () => {
    // We do not know the size, so no claim about it — including "there are none".
    expect(catalogueStatus({ failed: true, rowCount: 0, matchCount: 0 })).toBe('failed')
    expect(catalogueStatus({ failed: true, rowCount: 7, matchCount: 7 })).toBe('failed')
  })

  it('a dangling provider outranks an empty catalog', () => {
    // "The profile you named is gone" and "that provider has no models" have
    // different remedies, and the operator is only confused if told the wrong one.
    expect(catalogueStatus({ unavailable: true, rowCount: 0, matchCount: 0 })).toBe('unavailable')
  })

  it('separates an empty catalog from an empty search', () => {
    expect(catalogueStatus({ rowCount: 0, matchCount: 0 })).toBe('no-models')
    expect(catalogueStatus({ rowCount: 5, matchCount: 0 })).toBe('no-match')
    expect(catalogueStatus({ rowCount: 5, matchCount: 2 })).toBe('ready')
  })

  it('four states plus ready, and no others', () => {
    // An unlisted state would render no copy at all, which is the blank dropdown
    // the REQ opens against.
    const seen = new Set([
      catalogueStatus({ failed: true, rowCount: 1, matchCount: 1 }),
      catalogueStatus({ unavailable: true, rowCount: 1, matchCount: 1 }),
      catalogueStatus({ rowCount: 0, matchCount: 0 }),
      catalogueStatus({ rowCount: 3, matchCount: 0 }),
      catalogueStatus({ rowCount: 3, matchCount: 3 }),
    ])
    expect([...seen].sort()).toEqual(['failed', 'no-match', 'no-models', 'ready', 'unavailable'])
  })
})
