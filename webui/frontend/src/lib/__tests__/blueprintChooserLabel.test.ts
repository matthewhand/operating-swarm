import { describe, expect, it } from 'vitest'
import { catalogPickerLabel } from '../agentRoles'
import { blueprintChooserOptions } from '../blueprintChooserLabel'

describe('blueprint chooser labels', () => {
  it('keeps a unique friendly name and commits the original id', () => {
    const [only] = blueprintChooserOptions([
      { id: 'orchard-cli', name: 'Orchard', role: 'default', kind: 'cli', source: 'discovery' },
    ])
    expect(only.label).toBe(catalogPickerLabel({ id: 'orchard-cli', name: 'Orchard', role: 'default' }))
    expect(only.label).not.toContain('orchard-cli')
    expect(only.id).toBe('orchard-cli')
  })

  it('distinguishes a repeated friendly name with catalog metadata, then the id', () => {
    const items = [
      { id: 'orchard-cli', name: 'Orchard', kind: 'cli', source: 'discovery', description: 'tends trees' },
      { id: 'orchard-api', name: 'Orchard', kind: 'api', source: 'user', description: 'sells fruit' },
    ]
    expect(catalogPickerLabel(items[0])).toBe(catalogPickerLabel(items[1]))
    const options = blueprintChooserOptions(items)
    expect(new Set(options.map((option) => option.label)).size).toBe(2)
    expect(options.map((option) => option.id)).toEqual(['orchard-cli', 'orchard-api'])
    expect(options[0].label).toContain('cli')
    expect(options[0].label).toContain('discovery')
    expect(options[1].label).toContain('api')
    expect(options[1].label).toContain('user')
    expect(options[0].label).not.toContain('orchard-api')
  })

  it('appends the canonical id when kind, source, and description still match', () => {
    const options = blueprintChooserOptions([
      { id: 'alpha', name: 'Twin', kind: 'cli', source: 'user', description: 'same card' },
      { id: 'beta', name: 'Twin', kind: 'cli', source: 'user', description: 'same card' },
    ])
    expect(options[0].label).toContain('alpha')
    expect(options[1].label).toContain('beta')
    expect(options[0].label).not.toBe(options[1].label)
  })
})
