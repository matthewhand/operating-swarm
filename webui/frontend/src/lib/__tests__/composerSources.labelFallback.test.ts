/**
 * Humanising a profile label must never erase it.
 *
 * The API gateway's stage-2 rows paint `option.label`. Humanising a slug turns
 * `software_dev` into `Software Dev`, which is the point — but the stage-2 row
 * has no fallback: if the label comes back EMPTY the row paints a blank line
 * with no id and no accessible name, so the operator sees a gap in the list and
 * a screen reader announces an option with no name at all. That is worse than
 * the slug the humaniser replaced.
 *
 * A whitespace-only profile name is the realistic route here: the catalog maps
 * `p.name || p.id`, and a name of `"   "` is truthy, so it survives that `||`
 * and then humanises to nothing.
 *
 * The `id` is the routing key and is never rewritten — here it is only read, as
 * the last resort for what to PRINT.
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

describe('a humanised profile label is never blank', () => {
  it('a whitespace-only label falls back to the id instead of painting nothing', () => {
    const rows = apiRows([{ id: 'litellm/orchestration', label: '   ' }])
    expect(rows[0].label).toBe('litellm/orchestration')
    expect(rows[0].label).not.toBe('')
  })

  it('an empty label falls back to the id too', () => {
    const rows = apiRows([{ id: 'litellm/orchestration', label: '' }])
    expect(rows[0].label).toBe('litellm/orchestration')
  })

  it('a real label still wins over the id — the fallback is a last resort', () => {
    // Otherwise every profile would be filed under its routing key, which is
    // exactly the machine-handle read the humaniser exists to remove.
    const rows = apiRows([{ id: 'litellm/orchestration', label: 'Orchestration' }])
    expect(rows[0].label).toBe('Orchestration')
  })

  it('the humanised label still wins over the id', () => {
    const rows = apiRows([{ id: 'litellm/software_dev', label: 'software_dev' }])
    expect(rows[0].label).toBe('Software Dev')
  })
})