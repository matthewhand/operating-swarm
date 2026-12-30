import { describe, expect, it } from 'vitest'
import { apiModelOptionsFromProfiles } from '../../../lib/cliAgentContext'
const MIXED_PAYLOAD = {
  profiles: [
    { id: 'orchestration', name: 'User chat', source: 'config', namespace: 'api', model: 'litellm/orchestration' },
    { id: 'codex', name: 'codex', source: 'cli', namespace: 'cli', model: 'gpt-5-codex' },
    { id: 'gpt-5-codex', name: 'gpt-5-codex', source: 'list_models', namespace: 'cli' },
  ],
  default_llm_profile: 'orchestration',
  default_llm_ready: true,
}

describe('API model selector catalogue', () => {
  it('offers API rows without CLI namespace collisions', () => {
    const rows = apiModelOptionsFromProfiles(MIXED_PAYLOAD.profiles)
    expect(rows.map(row => row.id)).toEqual(['orchestration', 'litellm/orchestration'])
    expect(rows[0].label).toBe('User chat')
  })
  it('keeps unmarked profiles and rejects a CLI-only default', () => {
    expect(apiModelOptionsFromProfiles([{id: 'chat'}])).toEqual([{id:'chat', label:'chat'}])
    expect(apiModelOptionsFromProfiles(MIXED_PAYLOAD.profiles.slice(1))).toEqual([])
  })
})
