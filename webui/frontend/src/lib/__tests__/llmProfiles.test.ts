import { describe, expect, it } from 'vitest'
import { VENDOR_CATALOG_FIXTURE } from './fixtures/vendorCatalog'
import type { LlmProfilesSettings } from '../api'
import {
  LLM_PROBE_HINTS,
  llmProfileProviders,
  SYSTEM1_API_KEY_ENV,
  SYSTEM1_BASE_URL_ENV,
  SYSTEM1_PROVIDER_ID,
  buildLlmProfileUpsert,
  isConnectionEnabled,
  parseModelIdList,
  unavailableReason,
  defaultsForLlmProvider,
  effectiveTaskProfile,
  isKnownProfile,
  missingProfileWarning,
  probeHint,
  probeStateFromResult,
  sanitizeUiWarning,
  uiStatusWarnings,
} from '../llmProfiles'

const settings: LlmProfilesSettings = {
  object: 'llm_profiles',
  profiles: [
    { id: 'gpt-4o-mini', object: 'llm_profile', source: 'config', owned_by: 'openai' },
    { id: 'gpt-5.6-terra', object: 'llm_profile', source: 'config', owned_by: 'openai' },
    { id: 'o3', object: 'llm_profile', source: 'config', owned_by: 'openai' },
  ],
  default_llm_profile: 'gpt-5.6-terra',
  default_is_auto: false,
  override_per_task: true,
  task_llm_profiles: {
    orchestration: 'gpt-5.6-terra',
    auxiliary: 'gpt-4o-mini',
    delegation: 'o3',
  },
  auto_picks: {
    orchestration: 'gpt-5.6-terra',
    auxiliary: 'gpt-4o-mini',
    delegation: 'o3',
    default: 'gpt-5.6-terra',
  },
  warnings: [],
  routes: {},
  task_classes: ['orchestration', 'auxiliary', 'delegation'],
}

describe('llmProfiles helpers', () => {
  it('treats boring ids as known picks', () => {
    expect(isKnownProfile('gpt-5.6-terra', settings)).toBe(true)
    expect(isKnownProfile('missing-slug', settings)).toBe(false)
  })

  it('override off uses Default for every task class', () => {
    const off = { ...settings, override_per_task: false }
    expect(effectiveTaskProfile('auxiliary', off)).toBe('gpt-5.6-terra')
    expect(effectiveTaskProfile('delegation', off)).toBe('gpt-5.6-terra')
  })

  it('override on routes summary to auxiliary and design to delegation', () => {
    expect(effectiveTaskProfile('auxiliary', settings)).toBe('gpt-4o-mini')
    expect(effectiveTaskProfile('delegation', settings)).toBe('o3')
  })

  it('missing slug warns and names the default fallback', () => {
    const warning = missingProfileWarning('missing-slug', settings, 'gpt-5.6-terra')
    expect(warning).toMatch(/missing-slug/)
    expect(warning).toMatch(/gpt-5.6-terra/)
    expect(missingProfileWarning('gpt-4o-mini', settings, 'gpt-5.6-terra')).toBeNull()
  })

  it('lists mistral in the add-profile provider dropdown', () => {
    expect(llmProfileProviders(VENDOR_CATALOG_FIXTURE).map((v) => v.key)).toContain('mistral')
  })

  it('prefills mistral base URL and MISTRAL_API_KEY from shared defaults', () => {
    expect(defaultsForLlmProvider('mistral', VENDOR_CATALOG_FIXTURE)).toEqual({
      baseUrl: 'https://api.mistral.ai/v1',
      apiKeyEnv: 'MISTRAL_API_KEY',
    })
  })

  it('builds a persistable llm upsert from the short add form', () => {
    expect(
      buildLlmProfileUpsert({
        name: 'local',
        provider: 'groq',
        model: 'llama-3.1-8b',
        apiKeyEnv: 'GROQ_API_KEY',
        baseUrl: 'https://api.groq.com/openai/v1',
      }),
    ).toEqual({
      // #1817: the named endpoint takes the record's name in the payload, so
      // the client no longer wraps one in a `upsert.<name>` envelope.
      id: 'local',
      provider: 'groq',
      model: 'llama-3.1-8b',
      // #1745: the model type is persisted with the profile, and a Groq chat
      // model is explicitly `chat` rather than left untyped.
      model_type: 'chat',
      // #1828: the reference crosses the wire as a variable *name*. `${NAME}` is
      // the server's storage spelling, and the server validates the name rather
      // than storing a credential that reads from nowhere.
      api_key_env: 'GROQ_API_KEY',
      base_url: 'https://api.groq.com/openai/v1',
    })
  })

  it('persists a System1 gate as the categorizer type with env-name credentials (#1745)', () => {
    const entry = buildLlmProfileUpsert({
        name: 'local',
      provider: SYSTEM1_PROVIDER_ID,
      model: 'system1-categorizer',
      modelType: 'categorizer',
      apiKeyEnv: SYSTEM1_API_KEY_ENV,
      baseUrl: `\${${SYSTEM1_BASE_URL_ENV}}`,
    })
    expect(entry.model_type).toBe('categorizer')
    expect(entry.api_key_env).toBe(SYSTEM1_API_KEY_ENV)
    expect(entry.base_url).toBe('${SYSTEM1_BASE_URL}')
    expect(JSON.stringify(entry)).not.toMatch(/sk-/)
  })

  it('#1817 omits the connection fields a closed Advanced section never showed', () => {
    // The property this protects: an edit through a form whose Advanced section
    // was closed must not clear a stored prefix or allowlist. The client half is
    // omission; the server half reads an omitted key as "unchanged".
    const closed = buildLlmProfileUpsert({
      name: 'local',
      provider: 'openai',
      model: 'gpt-4o',
    })
    expect(closed).not.toHaveProperty('prefix_id')
    expect(closed).not.toHaveProperty('model_ids')
    // The enable switch is the exception and is sent whenever the caller supplies
    // one: a checkbox has no untouched state, so its value is the whole message.
    expect(closed.enabled).toBeUndefined()

    const opened = buildLlmProfileUpsert({
      name: 'local',
      provider: 'openai',
      model: 'gpt-4o',
      enabled: false,
      prefixId: 'acme',
      modelIds: 'gpt-4o\ngpt-4o-mini',
    })
    expect(opened.enabled).toBe(false)
    expect(opened.prefix_id).toBe('acme')
    expect(opened.model_ids).toEqual(['gpt-4o', 'gpt-4o-mini'])

    // An emptied field, once supplied, is a *clear*, not an omission — otherwise
    // there would be no way to remove a prefix at all.
    const cleared = buildLlmProfileUpsert({
      name: 'local',
      provider: 'openai',
      model: 'gpt-4o',
      prefixId: '',
      modelIds: '   \n  ',
    })
    expect(cleared.prefix_id).toBe('')
    expect(cleared.model_ids).toEqual([])
  })

  it('#1817 splits an allowlist pasted as newlines or commas', () => {
    // Both spellings are what an operator pastes, and storing the literal
    // `"a, b"` as one model id would silently forbid every model on the host.
    expect(parseModelIdList('a\nb')).toEqual(['a', 'b'])
    expect(parseModelIdList('a, b')).toEqual(['a', 'b'])
    expect(parseModelIdList(' a \n\n b ,c ')).toEqual(['a', 'b', 'c'])
    expect(parseModelIdList('')).toEqual([])
    expect(parseModelIdList(undefined)).toEqual([])
  })

  it('#1817 words an unavailable row from the code the server sent', () => {
    expect(unavailableReason({ enabled: false })).toMatch(/Disabled/)
    expect(unavailableReason({ enabled: false, unavailable_reason: 'disabled' })).toMatch(
      /Disabled/,
    )
    // A row from a server older than the switch has no `enabled` at all, and it is
    // on. Reading absent as off would switch off every connection on the fleet the
    // day the field shipped.
    expect(unavailableReason({})).toBe('')
    expect(isConnectionEnabled(undefined)).toBe(true)
    expect(isConnectionEnabled({ enabled: true })).toBe(true)
    expect(isConnectionEnabled({ enabled: false })).toBe(false)
    // Every code the server can send has copy. An unmapped one degrades to the
    // sentence that is true rather than rendering an empty cell.
    for (const code of ['disabled', 'missing', 'model_not_allowed', 'ambiguous']) {
      expect(unavailableReason({ enabled: false, unavailable_reason: code })).not.toBe('')
    }
    expect(unavailableReason({ enabled: false, unavailable_reason: 'brand_new_code' })).not.toBe(
      '',
    )
  })

  it('omits collapsed advanced fields until they have values', () => {
    const core = buildLlmProfileUpsert({
        name: 'local',
      provider: 'openai',
      model: 'gpt-4o-mini',
    })
    expect(core).not.toHaveProperty('temperature')
    expect(core).not.toHaveProperty('max_tokens')
    expect(core).not.toHaveProperty('timeout')
    expect(
      buildLlmProfileUpsert({
        name: 'local',
        provider: 'openai',
        model: 'gpt-4o-mini',
        temperature: '0.2',
        maxTokens: '4096',
        timeoutSec: '60',
      }),
    ).toMatchObject({ temperature: 0.2, max_tokens: 4096, timeout: 60 })
  })

  it('maps probe error classes to TrueForge-style hints', () => {
    expect(probeHint('auth')).toBe('check key')
    expect(probeHint('timeout')).toBe('is the host up?')
    expect(probeHint('dns')).toBe('could not resolve host')
    expect(probeHint('bad_model')).toBe('model not found')
    expect(probeHint('model_missing')).toMatch(/not on the provider/)
    expect(probeHint('ssrf')).toMatch(/not allowed/)
    expect(probeHint(null)).toBe('')
    expect(LLM_PROBE_HINTS.auth).toBe('check key')
    expect(JSON.stringify(LLM_PROBE_HINTS)).not.toMatch(/REQ-\d+|#\d+/)
  })

  it('derives form states from probe results', () => {
    expect(probeStateFromResult(undefined)).toBe('idle')
    expect(probeStateFromResult({ ok: true, error_class: null })).toBe('ok')
    expect(probeStateFromResult({ ok: true, error_class: 'model_missing', state: 'warn' })).toBe(
      'warn',
    )
    expect(probeStateFromResult({ ok: false, error_class: 'auth' })).toBe('error')
    expect(probeStateFromResult({ ok: false, error_class: 'unreachable' })).toBe('error')
  })

  it('strips REQ and Issue numbers from UI status copy', () => {
    const cleaned = sanitizeUiWarning('No connected cli_agents; skipped REQ-44 list-models probe.')
    expect(cleaned).not.toMatch(/REQ-\d+|#\d+|Issue\s+\d+/i)
    expect(cleaned.toLowerCase()).toMatch(/cli/)
    expect(uiStatusWarnings(['skipped REQ-44 list-models probe.', 'No CLI agents connected — add a CLI to list models'])).toEqual([
      'skipped list-models probe',
      'No CLI agents connected — add a CLI to list models',
    ])
  })

  it('offers Mistral as a first-class OpenAI-compatible API engine (#1325)', () => {
    expect(llmProfileProviders(VENDOR_CATALOG_FIXTURE).map((v) => v.key)).toContain('mistral')
    expect(llmProfileProviders(VENDOR_CATALOG_FIXTURE).map((v) => v.key)).toContain('openai')
  })
})
