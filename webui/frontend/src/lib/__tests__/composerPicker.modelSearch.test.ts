/**
 * The stage-1 filter must be able to SEE models.
 *
 * Stage 1 lists providers; stage 2 lists each provider's options (models,
 * sessions, remote agents). The filter ran against `label`/`id` of the
 * *provider row only*, so typing a model name — `gpt-4` — matched nothing at
 * all and the dialog answered "No matches", even though the API gateway right
 * above it offered `gpt-4o`. A picker that hides the model you can name is not
 * searchable.
 *
 * `filterProvidersAcrossStages` is the cross-stage read: a provider survives if
 * it matches on its own row OR if any of its stage-2 options match. It is a
 * sibling of `filterProviders` rather than a change to it, because the dialog's
 * empty query still needs the plain pass and the existing callers depend on
 * that signature.
 */
import { describe, expect, it } from 'vitest'
import {
  buildComposerProviders,
  composerOptionsForProvider,
  type ComposerSources,
} from '../composerSources'
import { filterProviders, filterProvidersAcrossStages } from '../composerPicker'
import type { ModelSearchOption } from '../modelSearch'

const SOURCES: ComposerSources = {
  api: { profiles: [{ id: 'litellm/gpt-4o', label: 'GPT-4o' }] },
  clis: [{ name: 'codex', models: ['o3-mini'] }],
  remotes: [{ id: 'openmousbot', label: 'openmousbot', agents: [{ id: 'omb:planner', label: 'planner' }] }],
}

const providers = buildComposerProviders(SOURCES)
const getOptions = (p: (typeof providers)[number]): readonly ModelSearchOption[] =>
  composerOptionsForProvider(SOURCES, p)

describe('stage-1 filter searches the models behind each provider', () => {
  it('a model id typed at stage 1 keeps the provider that offers it', () => {
    const rows = filterProvidersAcrossStages(providers, 'gpt-4', getOptions)
    expect(rows.map((r) => r.id)).toEqual(['api'])
  })

  it('a model LABEL typed at stage 1 keeps its provider', () => {
    // The stage-1 filter used to match the row's own label/id only, so a
    // human-typed model name emptied the list.
    expect(filterProviders(providers, 'gpt-4o').map((r) => r.id)).toEqual([])
    const rows = filterProvidersAcrossStages(providers, 'gpt-4o', getOptions)
    expect(rows.map((r) => r.id)).toEqual(['api'])
  })

  it('reaches a CLI model id and a remote agent id too, not just the gateway', () => {
    expect(filterProvidersAcrossStages(providers, 'o3-mini', getOptions).map((r) => r.id)).toEqual([
      'cli:codex',
    ])
    expect(
      filterProvidersAcrossStages(providers, 'omb:planner', getOptions).map((r) => r.id),
    ).toEqual(['remote:openmousbot'])
  })

  it('still matches the provider row itself, on label and on id', () => {
    expect(filterProvidersAcrossStages(providers, 'codex', getOptions).map((r) => r.id)).toEqual([
      'cli:codex',
    ])
    // `remote:openmousbot` is the row's id even though its label is bare.
    expect(
      filterProvidersAcrossStages(providers, 'remote:openmousbot', getOptions).map((r) => r.id),
    ).toEqual(['remote:openmousbot'])
  })

  it('an empty query returns every provider, options unread', () => {
    let reads = 0
    const counting = (p: (typeof providers)[number]) => {
      reads += 1
      return getOptions(p)
    }
    const rows = filterProvidersAcrossStages(providers, '   ', counting)
    expect(rows).toHaveLength(providers.length)
    // The empty query is the common case (the dialog opens on it); it must not
    // walk every provider's option list to answer.
    expect(reads).toBe(0)
  })

  it('a query nothing matches still empties the list — no invented rows', () => {
    expect(filterProvidersAcrossStages(providers, 'zzz-not-a-thing', getOptions)).toEqual([])
  })

  it('is case-insensitive across both dimensions', () => {
    expect(filterProvidersAcrossStages(providers, 'GPT-4O', getOptions).map((r) => r.id)).toEqual([
      'api',
    ])
  })

  it('a provider whose options are still pending is not dropped by a model query', () => {
    // A CLI mid-fetch has an empty option list; matching on rows only would
    // hide it for any model query until the probe lands.
    const pending = buildComposerProviders({ clis: [{ name: 'claude', optionsPending: true }] })
    const rows = filterProvidersAcrossStages(pending, 'sonnet', () => [])
    expect(rows).toEqual([])
    // …and the row itself is still findable by name while its list loads.
    expect(filterProvidersAcrossStages(pending, 'claude', () => []).map((r) => r.id)).toEqual([
      'cli:claude',
    ])
  })
})
