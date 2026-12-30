/**
 * #1834 — the three client stores collapsed to one reader and one writer.
 *
 * Each legacy store is seeded through its OWN writer — the dropdown bag through
 * `saveLocalAgentDropdown`, the agent store through `setAgentLlmProfile`, the
 * edits store through `saveAgentEdit` — so no test can pass by seeding a value
 * through the new code and reading it back through the same code.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  migrateLegacyAgentModelDefault,
  readAgentModelDefault,
  writeAgentModelDefault,
} from '../agentModelStore'
import { useAgentStore } from '../agent-store'
import { loadAgentEdit, saveAgentEdit } from '../agentEdits'
import { AGENT_DROPDOWNS_STORAGE_KEY, loadAgentDropdownChoice, saveLocalAgentDropdown } from '../agentSettings'

type FetchCall = { url: string; method: string; body: Record<string, unknown> | null }

const calls: FetchCall[] = []
/** What the settings endpoint echoes back, so "did the server confirm" is testable. */
let echoed = { default_model: '', default_model_provider: '' }
/** When set, the PATCH rejects — the offline case. */
let patchFails = false

function ok(body: Record<string, unknown>): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

function settingsBody(agent_id: string): Record<string, unknown> {
  return {
    object: 'agent_settings',
    agent_id,
    new_chat_per_task: false,
    use_suggestions: false,
    command_allowlist: { allow: [], deny: [], ask: [] },
    mcp_tool_grants: [],
    mcp_tool_grants_set: false,
    ...echoed,
  }
}

beforeEach(() => {
  localStorage.clear()
  calls.length = 0
  echoed = { default_model: '', default_model_provider: '' }
  patchFails = false
  useAgentStore.setState({ llmProfileByAgent: {} })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = String(init?.method || 'GET').toUpperCase()
      let body: Record<string, unknown> | null = null
      if (typeof init?.body === 'string' && init.body) {
        body = JSON.parse(init.body) as Record<string, unknown>
      }
      calls.push({ url, method, body })
      if (method === 'PATCH') {
        if (patchFails) throw new Error('offline')
        echoed = {
          default_model: String(body?.default_model ?? ''),
          default_model_provider: String(body?.default_model_provider ?? ''),
        }
        return ok(settingsBody('worker'))
      }
      return ok({})
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readAgentModelDefault — one reader over three stores', () => {
  it('reads a value that exists only in the legacy agent_llm_profiles key', () => {
    // Store 2, written only through its own store writer. The reported rung is
    // `dropdown` rather than `store` because the two share one localStorage
    // key: `agentSettings.ts` seeds its bag from `agent_llm_profiles` on load.
    // So these were never two records — they were two whole-record writers to
    // one key. What matters is that the value is still found, and that it is
    // reported as inherited rather than as an explicit default.
    useAgentStore.getState().setAgentLlmProfile('worker', 'legacy-store-pick')
    expect(JSON.parse(localStorage.getItem('agent_llm_profiles') || '{}')).toEqual({
      worker: 'legacy-store-pick',
    })
    const got = readAgentModelDefault('worker', null)
    expect(got.model).toBe('legacy-store-pick')
    expect(got.explicit).toBe(false)
  })

  it('a value only the agent store holds is readable when the bag already has content', () => {
    // The seed is skipped once the bag has content of its own, so this is the
    // one shape where the two rungs genuinely differ.
    saveLocalAgentDropdown('other-agent', { cli: 'codex' })
    useAgentStore.getState().setAgentLlmProfile('worker', 'legacy-store-pick')
    const got = readAgentModelDefault('worker', null)
    expect(got.model).toBe('legacy-store-pick')
    expect(got.source).toBe('store')
    // The bag's own agent is untouched by the store's write.
    expect(loadAgentDropdownChoice('other-agent')).toEqual({ cli: 'codex' })
  })

  it('reads a value that exists only in the agent-edits store', () => {
    saveAgentEdit('worker', { llmOverride: 'legacy-edit-pick' })
    expect(loadAgentEdit('worker').llmOverride).toBe('legacy-edit-pick')
    expect(readAgentModelDefault('worker', null).source).toBe('edits')
    expect(readAgentModelDefault('worker', null).model).toBe('legacy-edit-pick')
  })

  it('reads a value that exists only in the agent_dropdowns bag', () => {
    saveLocalAgentDropdown('worker', { api: 'legacy-dropdown-pick' })
    expect(JSON.parse(localStorage.getItem(AGENT_DROPDOWNS_STORAGE_KEY) || '{}')).toEqual({
      worker: { api: 'legacy-dropdown-pick' },
    })
    expect(readAgentModelDefault('worker', null).source).toBe('dropdown')
  })

  it('the server home outranks all three legacy stores at once', () => {
    saveLocalAgentDropdown('worker', { api: 'from-dropdown' })
    useAgentStore.getState().setAgentLlmProfile('worker', 'from-store')
    saveAgentEdit('worker', { llmOverride: 'from-edits' })
    expect(
      readAgentModelDefault(
        'worker',
        { default_model: 'from-server', default_model_provider: 'vendor-a' },
        'from-installation',
      ),
    ).toEqual({
      provider: 'vendor-a',
      model: 'from-server',
      source: 'agent',
      explicit: true,
    })
  })

  it('the installation default answers only when every store is empty', () => {
    expect(readAgentModelDefault('worker', null, 'from-installation').source).toBe('installation')
    useAgentStore.getState().setAgentLlmProfile('worker', 'from-store')
    const got = readAgentModelDefault('worker', null, 'from-installation')
    expect(got.source).not.toBe('installation')
    expect(got.model).toBe('from-store')
  })

  it('a caller that never loaded settings is not shown a cache as the home', () => {
    // `undefined`, not a settings object with blanks: the server was never
    // asked, and the first cache must not be presented as its answer.
    useAgentStore.getState().setAgentLlmProfile('worker', 'from-store')
    const got = readAgentModelDefault('worker')
    expect(got.model).toBe('from-store')
    expect(got.explicit).toBe(false)
  })

  it('the dropdown bag seeds itself from the agent store key, so both stay readable', () => {
    // The two legacy stores share one localStorage key: the routing picker
    // writes `agent_llm_profiles` and `agentSettings.ts` seeds its own bag from
    // it. That is why a value written through only one of them is still found
    // by a reader of either — the property this collapse must not break.
    useAgentStore.getState().setAgentLlmProfile('worker', 'from-store')
    expect(loadAgentDropdownChoice('worker')).toEqual({ api: 'from-store' })
    expect(JSON.parse(localStorage.getItem(AGENT_DROPDOWNS_STORAGE_KEY) || '{}').worker).toEqual({
      api: 'from-store',
    })
    expect(readAgentModelDefault('worker').model).toBe('from-store')
  })
})

describe('migrateLegacyAgentModelDefault — one way, once, never over', () => {
  it('promotes a legacy store pick into the server home', async () => {
    useAgentStore.getState().setAgentLlmProfile('worker', 'legacy-store-pick')
    await expect(migrateLegacyAgentModelDefault('worker', null)).resolves.toBe(
      'legacy-store-pick',
    )
    const patch = calls.find((call) => call.method === 'PATCH')
    expect(patch?.url).toContain('/v1/agents/worker/settings/')
    expect(patch?.body).toMatchObject({ default_model: 'legacy-store-pick' })
  })

  it('refuses to overwrite a default the server already holds', async () => {
    // "The server has no opinion" and "the server says something else" are
    // different states, and only the first is a migration.
    useAgentStore.getState().setAgentLlmProfile('worker', 'legacy-store-pick')
    await expect(
      migrateLegacyAgentModelDefault('worker', {
        default_model: 'already-chosen',
        default_model_provider: '',
      }),
    ).resolves.toBeNull()
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0)
  })

  it('does not promote the installation default — that is not a per-agent choice', async () => {
    await expect(
      migrateLegacyAgentModelDefault('worker', null, 'installation-pick'),
    ).resolves.toBeNull()
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0)
  })

  it('reports failure rather than claiming the value is stored', async () => {
    useAgentStore.getState().setAgentLlmProfile('worker', 'legacy-store-pick')
    patchFails = true
    await expect(migrateLegacyAgentModelDefault('worker', null)).resolves.toBeNull()
  })
})

describe('the settings resource carries the home', () => {
  it('a GET hands the pair to the reader as the explicit rung', async () => {
    const { fetchAgentSettings } = await import('../agentSettings')
    useAgentStore.getState().setAgentLlmProfile('worker', 'legacy-store-pick')
    const settings = await fetchAgentSettings('worker')
    expect(settings.default_model).toBe('')
    expect(settings.default_model_provider).toBe('')
    expect(readAgentModelDefault('worker', settings).source).not.toBe('agent')
  })

  it('a blank pair parses as blank, not as a missing field', async () => {
    // "Inherits" and "the endpoint said nothing" are different states; parsing
    // both as `undefined` would make them one value.
    const { fetchAgentSettings } = await import('../agentSettings')
    const settings = await fetchAgentSettings('worker')
    expect(settings.default_model).toBe('')
    expect(settings.default_model_provider).toBe('')
  })

  it('a GET the server answered with a pair hands it over as explicit', async () => {
    const { fetchAgentSettings } = await import('../agentSettings')
    echoed = { default_model: 'from-server', default_model_provider: 'vendor-a' }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ok(settingsBody('worker'))),
    )
    useAgentStore.getState().setAgentLlmProfile('worker', 'legacy-store-pick')
    const settings = await fetchAgentSettings('worker')
    expect(readAgentModelDefault('worker', settings)).toEqual({
      provider: 'vendor-a',
      model: 'from-server',
      source: 'agent',
      explicit: true,
    })
  })
})

describe('writeAgentModelDefault — the server is where the write lands', () => {
  it('PATCHes the settings resource with both halves', async () => {
    const got = await writeAgentModelDefault('worker', {
      provider: 'vendor-a',
      model: 'chosen',
    })
    const patch = calls.find((call) => call.method === 'PATCH')
    expect(patch?.url).toContain('/v1/agents/worker/settings/')
    expect(patch?.body).toMatchObject({
      default_model: 'chosen',
      default_model_provider: 'vendor-a',
    })
    expect(got).toEqual({
      provider: 'vendor-a',
      model: 'chosen',
      source: 'agent',
      explicit: true,
    })
  })

  it('mirrors into the two local caches so their readers keep answering', async () => {
    await writeAgentModelDefault('worker', { model: 'chosen' })
    expect(
      JSON.parse(localStorage.getItem(AGENT_DROPDOWNS_STORAGE_KEY) || '{}').worker,
    ).toEqual({ api: 'chosen' })
    expect(useAgentStore.getState().llmProfileByAgent.worker).toBe('chosen')
  })

  it('never writes the edits store, because that re-scopes the seat', async () => {
    // `loadInferenceList` feeds `providerScopeForAgent`, the #1812 boundary: an
    // `llm:` seat written here would move a seat off its own declared kind onto
    // `api:api` as a side effect of choosing a model.
    await writeAgentModelDefault('worker', { model: 'chosen' })
    expect(loadAgentEdit('worker').llmOverride).toBeUndefined()
    expect(JSON.parse(localStorage.getItem('swarm_agent_edits') || '{}').worker).toBeUndefined()
  })

  it('a failed save leaves both caches untouched and does not claim success', async () => {
    useAgentStore.getState().setAgentLlmProfile('worker', 'previous-pick')
    patchFails = true
    await expect(writeAgentModelDefault('worker', { model: 'chosen' })).rejects.toThrow(/not stored/i)
    expect(useAgentStore.getState().llmProfileByAgent.worker).toBe('previous-pick')
    expect(
      JSON.parse(localStorage.getItem(AGENT_DROPDOWNS_STORAGE_KEY) || '{}').worker,
    ).toBeUndefined()
  })

  it('mirroring one agent never drops another agent the bag knew about', async () => {
    // Both legacy writers rewrite a whole record. The bag is the more complete
    // of the two and seeds the other key on load, so a mirror that kept only
    // the in-memory map would silently lose every agent it had never seen.
    saveLocalAgentDropdown('other-agent', { api: 'other-pick' })
    await writeAgentModelDefault('worker', { model: 'chosen' })
    expect(loadAgentDropdownChoice('other-agent').api).toBe('other-pick')
    expect(readAgentModelDefault('other-agent', null).model).toBe('other-pick')
    expect(loadAgentDropdownChoice('worker').api).toBe('chosen')
  })

  it('an echoed value that is not what was written is treated as not stored', async () => {
    // A server that answers 200 with a different model did not store this one.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), method: String(init?.method || 'GET'), body: null })
        return ok(settingsBody('worker'))
      }),
    )
    await expect(writeAgentModelDefault('worker', { model: 'chosen' })).rejects.toThrow(
      /not stored/i,
    )
    expect(useAgentStore.getState().llmProfileByAgent.worker).toBeUndefined()
  })
})
