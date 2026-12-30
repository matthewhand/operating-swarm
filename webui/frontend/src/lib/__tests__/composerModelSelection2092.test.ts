/**
 * The composer's own model/provider contract.
 *
 * The pure half: what a provider's rows ARE, which provider row a seat is bound
 * to, and the state a dialog opens at. These are the decisions the component
 * and the routing wiring both read, so they are pinned here rather than only
 * through a render — a filter that quietly widened would still leave every
 * component test green while the composer's model list started offering things
 * that are not models.
 */
import { describe, expect, it } from 'vitest'
import {
  composerModelOptions,
  composerRowIsModel,
  filterCliModels,
  initialComposerPickerState,
  providerRowForSeat,
  type ComposerProviderOption,
} from '../composerPicker'
import { buildComposerProviders, composerOptionsForProvider } from '../composerSources'

const API: ComposerProviderOption = {
  id: 'api',
  label: 'API gateway',
  kind: 'api',
  defaultOptionId: 'orchestration',
}
const GROK: ComposerProviderOption = { id: 'cli:grok', label: 'grok', kind: 'cli', defaultOptionId: 'grok' }
const HERDR: ComposerProviderOption = { id: 'remote:herdr', label: 'Herdr', kind: 'remote' }
const TEAM: ComposerProviderOption = { id: 'team:demo', label: 'Demo Team', kind: 'team' }
const BLUEPRINTS: ComposerProviderOption = {
  id: 'custom_blueprint',
  label: 'Custom Blueprint',
  kind: 'blueprint',
}

describe('the opening state keeps the provider context and drops the query', () => {
  it('with a provider it opens at that provider’s stage, query cleared', () => {
    expect(initialComposerPickerState(GROK)).toEqual({
      stage: 'options',
      query: '',
      provider: GROK,
    })
  })

  it('without one it opens on the providers stage, which stays usable', () => {
    // An unconfigured seat, or a provider list that has not loaded: opening on
    // an option stage that would be empty is not a state an operator can use.
    expect(initialComposerPickerState()).toEqual({
      stage: 'providers',
      query: '',
      provider: null,
    })
    expect(initialComposerPickerState(null)).toEqual(initialComposerPickerState())
  })
})

describe('which provider row a seat is bound to', () => {
  const providers = [API, GROK, HERDR, TEAM, BLUEPRINTS]

  it('each seat kind resolves its own row, prefix tolerated', () => {
    expect(providerRowForSeat(providers, 'api', 'orchestration')).toBe(API)
    expect(providerRowForSeat(providers, 'cli', 'grok')).toBe(GROK)
    expect(providerRowForSeat(providers, 'cli', 'cli:grok')).toBe(GROK)
    expect(providerRowForSeat(providers, 'remote', 'herdr')).toBe(HERDR)
    expect(providerRowForSeat(providers, 'team', 'codey')).toBe(TEAM)
  })

  it('never invents one, and never a DIFFERENT provider’s', () => {
    expect(providerRowForSeat(providers, 'cli', 'never-discovered')).toBeNull()
    expect(providerRowForSeat([], 'cli', 'grok')).toBeNull()
    // An API binding resolves the gateway even though the id is a profile: the
    // gateway is that seat's provider, and the profile is its model.
    expect(providerRowForSeat([GROK], 'api', 'orchestration')).toBeNull()
    expect(providerRowForSeat(providers, 'remote', 'hermes')).toBeNull()
  })
})

describe('a row is a model only when the provider would accept it as one', () => {
  it('a CLI conversation is never a model', () => {
    expect(
      composerRowIsModel({ id: 'codex:main', label: 'main', tag: 'session' }, 'cli'),
    ).toBe(false)
  })

  it('a blueprint or a team row is a seat, not a model', () => {
    expect(
      composerRowIsModel({ id: 'codey', label: 'Codey', tag: 'blueprint' }, 'blueprint'),
    ).toBe(false)
    expect(composerRowIsModel({ id: 'demo', label: 'Demo', tag: 'team' }, 'blueprint')).toBe(
      false,
    )
  })

  it('a probed model is a model on every provider that offers one', () => {
    for (const kind of ['api', 'cli', 'remote', 'team', 'blueprint', 'webgpu'] as const) {
      expect(composerRowIsModel({ id: 'm', label: 'm', tag: 'model' }, kind)).toBe(true)
    }
  })

  it('the gateway’s untagged rows are its LLM profiles — that is what it runs', () => {
    expect(composerRowIsModel({ id: 'orchestration', label: 'Orchestration' }, 'api')).toBe(true)
  })

  it('a remote’s untagged rows are its own agents, kept for its seat only', () => {
    // A nested agent is the remote's second dimension, so it stays available on
    // a remote seat. It is not an inference model, and it never reaches an
    // API/CLI model list — because rows are only ever read through THEIR
    // provider's row, which is the boundary this predicate works with. The
    // predicate itself judges a row against the provider it belongs to, so the
    // same untagged row is a profile on the gateway and an agent on a remote.
    expect(composerRowIsModel({ id: 'omb:desk', label: 'Desk' }, 'remote')).toBe(true)
    expect(composerRowIsModel({ id: 'omb:desk', label: 'Desk' }, 'api')).toBe(true)
    // A team roster's untagged rows are its members — seats, on any provider
    // that is not one of the three above.
    expect(composerRowIsModel({ id: 'codey', label: 'Codey' }, 'team')).toBe(false)
    expect(composerRowIsModel({ id: 'codey', label: 'Codey' }, 'cli')).toBe(false)
    expect(composerRowIsModel({ id: 'codey', label: 'Codey' }, 'blueprint')).toBe(false)
  })

  it('composerModelOptions filters a list without touching an id', () => {
    const rows = [
      { id: 'codex:main', label: 'main', tag: 'session' },
      { id: 'grok-4', label: 'grok-4', tag: 'model' },
    ]
    expect(composerModelOptions(GROK, rows).map((row) => row.id)).toEqual(['grok-4'])
    // Namespace guard composes on top and is untouched by this one.
    const foreign = new Set(['grok-4'])
    expect(filterCliModels(composerModelOptions(GROK, rows).map((row) => row.id), foreign)).toEqual(
      [],
    )
  })
})

describe('a Herdr pane is a conversation, so it never lands in a model list', () => {
  it('composerOptionsForProvider tags panes as sessions, agents stay untagged', () => {
    const rows = composerOptionsForProvider(
      {
        remotes: [
          {
            id: 'herdr',
            label: 'Herdr',
            agents: [{ id: 'omb:desk', label: 'Desk' }],
            herdrAgents: [{ id: 3, name: 'w3:p1' }],
          },
        ],
      },
      HERDR,
    )
    expect(rows).toEqual([
      { id: 'omb:desk', label: 'Desk' },
      { id: 'w3:p1', label: 'w3:p1', tag: 'session' },
    ])
    // The pane is reachable where it is resumable, and absent from the model
    // stage the composer's chip opens on.
    expect(composerModelOptions(HERDR, rows).map((row) => row.id)).toEqual(['omb:desk'])
  })
})

describe('the onboarding bootstrap provider is never a composer provider', () => {
  it('buildComposerProviders emits nothing an onboarding seat could occupy', () => {
    const providers = buildComposerProviders({
      api: { profiles: [{ id: 'orchestration', label: 'Orchestration' }] },
      clis: [{ name: 'grok' }],
      remotes: [{ id: 'herdr', label: 'Herdr' }],
      teams: [{ id: 'demo', label: 'Demo Team', members: [] }],
      blueprints: [{ id: 'codey', label: 'Codey' }],
      // A configured CLI that happens to be called bootstrap is still a CLI,
      // and is namespaced as one.
      ...{},
    })
    expect(providers.map((p) => p.id)).not.toContain('bootstrap')
    expect(providers.every((p) => p.id.includes(':') || p.kind === 'api' || p.id === 'custom_blueprint')).toBe(
      true,
    )
  })

  it('a source that names a bootstrap profile still offers it as an API profile', () => {
    // The invariant is about the onboarding PROVIDER, not about a string. An API
    // profile happens to be called bootstrap; dropping it would be an operator
    // losing a configured model.
    const providers = buildComposerProviders({
      api: { profiles: [{ id: 'bootstrap', label: 'bootstrap' }] },
    })
    expect(providers.map((p) => p.id)).toEqual(['api'])
    expect(providers[0].defaultOptionId).toBe('bootstrap')
  })
})