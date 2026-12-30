/**
 * A profile LABEL is not a profile id.
 *
 * The API gateway's stage-2 rows emitted `label: p.label` verbatim, so a
 * profile whose label is a slug (`software_dev`) put that slug in front of the
 * operator with a `default` tag beside it. `humanizeAgentSlug` is deliberately
 * conservative — lowercase slug-shaped input only — so `CoS`, `Hermes` and
 * anything with spaces or mixed case is untouched, and a slug reads as words.
 *
 * The `id` never changes: it is the routing key the pick resolves to and the
 * value a persisted binding stores.
 */
import { describe, expect, it } from 'vitest'
import {
  buildComposerProviders,
  composerOptionsForProvider,
  type ComposerApiSource,
} from '../composerSources'

function apiRows(profiles: ComposerApiSource['profiles']) {
  const sources = { api: { profiles } }
  const providers = buildComposerProviders(sources)
  return composerOptionsForProvider(sources, providers[0])
}

describe('composer API profile labels are humanised', () => {
  it('a slug-shaped label reads as words', () => {
    expect(apiRows([{ id: 'prof-a', label: 'software_dev' }])).toEqual([
      { id: 'prof-a', label: 'Software Dev' },
    ])
    expect(apiRows([{ id: 'p', label: 'general-assistant' }])[0].label).toBe('General Assistant')
  })

  it('a name a human chose survives verbatim', () => {
    for (const label of ['CoS', 'Hermes', 'GPT-4o', 'Nightly Build', 'claude-sonnet-4-5']) {
      expect(apiRows([{ id: 'p', label }])[0].label).toBe(label)
    }
  })

  it('the id is never rewritten', () => {
    // The pick resolves to the id and the binding persists it, so a humanised
    // label must not leak into the routing key.
    const rows = apiRows([{ id: 'litellm/gpt-4o', label: 'GPT-4o' }])
    expect(rows[0].id).toBe('litellm/gpt-4o')
    const slugged = apiRows([{ id: 'litellm/software_dev', label: 'software_dev' }])
    expect(slugged[0].id).toBe('litellm/software_dev')
    expect(slugged[0].label).toBe('Software Dev')
  })
})
