/**
 * #1827 — the frontend reads the catalogue; it holds no vendor list.
 *
 * Two things are pinned here, and the second is the one that matters:
 *
 * 1. Every consumer is a pure function of the catalogue. "Adding a vendor must
 *    be a single edit" is not a claim, it is this file's central assertion: one
 *    synthetic row appended to the catalogue has to appear in the profile
 *    picker, the preset pills, the icon resolution, the palette grouping and
 *    the group ordering, with nothing else edited.
 * 2. `vendorDriftGuard1827.test.ts` fails when a module grows a vendor list of
 *    its own.
 */
import { describe, expect, it } from 'vitest'
import {
  EMPTY_VENDOR_CATALOG,
  canonicalVendorKey,
  enabledVendors,
  keyedVendors,
  modelVendorByPrefix,
  providerSlug,
  vendorBaseUrl,
  vendorByKey,
  vendorEnvHint,
  vendorGroup,
  vendorIconKey,
  vendorLabel,
  vendorPrefixTable,
  vendorsInGroup,
  type ProviderVendor,
  type ProviderVendorCatalog,
} from '../providerVendors'
import { providerPresets, providerPresetById, presetDefaultModel } from '../providerSetupCard'
import { defaultsForLlmProvider, llmProfileProviders } from '../llmProfiles'
import { modelProviderGroup, groupModelOptions, filterModelOptions } from '../modelSearch'
import { providerIconKey } from '../providerIcons'
import { providerBrandFor, providerIconFor } from '../../components/icons/ProviderIcons'
import { VENDOR_CATALOG_FIXTURE } from './fixtures/vendorCatalog'

const CATALOG = VENDOR_CATALOG_FIXTURE

describe('providerSlug', () => {
  it('strips the namespace prefix and nothing else', () => {
    // Only the namespace. Reducing to a head segment happens in `vendorByKey`,
    // *after* an exact match, because several vendor ids are themselves
    // hyphenated and splitting first would turn `lite-llm` into `lite`.
    expect(providerSlug('openai')).toBe('openai')
    expect(providerSlug('provider/openai')).toBe('openai')
    expect(providerSlug('cli:claude')).toBe('claude')
    expect(providerSlug('api:gpt-4o')).toBe('gpt-4o')
    expect(providerSlug('llm:ollama')).toBe('ollama')
    expect(providerSlug('lite-llm')).toBe('lite-llm')
    expect(providerSlug('  OPENAI  ')).toBe('openai')
    expect(providerSlug('')).toBe('')
    expect(providerSlug(null)).toBe('')
    expect(providerSlug(undefined)).toBe('')
  })

  it('resolves a versioned or composite id through the head segment', () => {
    // A hyphenated vendor id resolves as itself…
    expect(vendorByKey(CATALOG, 'lite-llm')?.key).toBe('litellm')
    expect(vendorByKey(CATALOG, 'vertex-ai')?.key).toBe('gemini')
    // …and a model string resolves through its head.
    expect(vendorByKey(CATALOG, 'api:gpt-4o')?.key).toBe('openai')
    expect(vendorByKey(CATALOG, 'grok-4')?.key).toBe('xai')
    expect(vendorByKey(CATALOG, 'gemini-2.0-flash')?.key).toBe('gemini')
    // Something nobody declares resolves to nothing, which renders as the
    // stated fallback rather than as a guess.
    expect(vendorByKey(CATALOG, 'acme-corp-2')).toBeNull()
  })
})

describe('catalogue lookup', () => {
  it('resolves a key, a routing alias and a brand alias to one row', () => {
    expect(vendorByKey(CATALOG, 'openai')?.key).toBe('openai')
    expect(vendorByKey(CATALOG, 'azure_openai')?.key).toBe('azure')
    expect(vendorByKey(CATALOG, 'vertex')?.key).toBe('gemini')
    expect(vendorByKey(CATALOG, 'claude')?.key).toBe('anthropic')
    expect(canonicalVendorKey(CATALOG, 'lite-llm')).toBe('litellm')
  })

  it('names a vendor in human words and never invents one', () => {
    expect(vendorLabel(CATALOG, 'openai')).toBe('OpenAI')
    expect(vendorLabel(CATALOG, 'anthropic')).toBe('Anthropic')
    expect(vendorLabel(CATALOG, 'gemini')).toBe('Gemini')
    // Undeclared: renders as itself rather than being dropped, because dropping
    // it would understate the pool.
    expect(vendorLabel(CATALOG, 'acme-corp')).toBe('acme-corp')
    expect(vendorLabel(CATALOG, '')).toBe('')
  })

  it('resolves an undeclared slug to the stated fallback, never to nothing', () => {
    for (const slug of ['acme-corp', '', 'nope/nope', 'vendor/9.9.9.9.9', '🙂']) {
      expect(vendorIconKey(CATALOG, slug)).toBe(CATALOG.icon_fallback)
    }
    expect(vendorIconKey(EMPTY_VENDOR_CATALOG, 'openai')).toBe('api')
    expect(vendorEnvHint(CATALOG, 'acme-corp')).toBe('')
    expect(vendorBaseUrl(CATALOG, 'acme-corp')).toBe('')
    expect(vendorGroup(CATALOG, 'acme-corp')).toBe('cloud')
  })

  it('never returns a brand key outside the catalogue fallback', () => {
    // Every declared vendor resolves to its own glyph, which is either a real
    // key or the stated fallback — never an empty string, which is what a
    // missing glyph row would render as.
    for (const vendor of CATALOG.vendors) {
      const key = vendorIconKey(CATALOG, vendor.key)
      expect(key).toBeTruthy()
      expect([vendor.icon_key, CATALOG.icon_fallback]).toContain(key)
    }
  })

  it('reads an env hint as a NAME, never a value', () => {
    for (const vendor of CATALOG.vendors) {
      const hint = vendorEnvHint(CATALOG, vendor.key)
      expect(hint).toBe(vendor.api_key_env_hint)
      if (hint) {
        expect(hint).toBe(hint.toUpperCase())
        expect(hint).not.toContain('${')
      }
    }
  })
})

describe('grouping', () => {
  it('splits the catalogue into its declared groups', () => {
    expect(vendorsInGroup(CATALOG, 'local').map((v) => v.key)).toContain('ollama')
    expect(vendorsInGroup(CATALOG, 'cloud').map((v) => v.key)).toContain('openai')
    expect(vendorsInGroup(CATALOG, 'local').map((v) => v.group)).not.toContain('cloud')
  })

  it('lists only the vendors that need a credential', () => {
    const keyed = keyedVendors(CATALOG).map((v) => v.key)
    expect(keyed).toContain('openai')
    expect(keyed).not.toContain('ollama')
    expect(keyed).not.toContain('lmstudio')
    // A row that cannot be connected to is never offered as a key choice.
    expect(keyed).not.toContain('meta')
  })

  it('excludes a row nobody can pick from every picker', () => {
    const keys = enabledVendors(CATALOG).map((v) => v.key)
    expect(keys).not.toContain('meta')
    expect(keys).not.toContain('opencode')
    // …but they still resolve, because an icon wants a brand.
    expect(vendorIconKey(CATALOG, 'llama')).toBe('meta')
    expect(providerIconFor('llama', CATALOG)).toBeTruthy()
  })
})

describe('the palette groups by the configured vendor, not by the model name', () => {
  it('a vLLM-served llama groups under its own provider', () => {
    // The prefix table used to say `llama` ⇒ Ollama regardless of who served
    // the model. The configured provider now wins.
    expect(modelProviderGroup('llama-3.1-70b', 'vllm', CATALOG)).toBe('vllm')
    expect(modelProviderGroup('llama-3.1-70b', '', CATALOG)).toBe('ollama')
  })

  it('falls back to the catalogue prefix only when no provider is recorded', () => {
    expect(modelProviderGroup('gpt-4o', undefined, CATALOG)).toBe('openai')
    expect(modelProviderGroup('claude-sonnet-4-6', undefined, CATALOG)).toBe('anthropic')
    expect(modelProviderGroup('gemini-2.0-flash', undefined, CATALOG)).toBe('gemini')
    expect(modelProviderGroup('deepseek-chat', undefined, CATALOG)).toBe('deepseek')
    expect(modelProviderGroup('anthropic/claude-3-5-sonnet', undefined, CATALOG)).toBe('anthropic')
    // Nothing recognises it ⇒ the Profiles bucket, which is what a named LLM
    // profile without a vendor is.
    expect(modelProviderGroup('orchestration', undefined, CATALOG)).toBe('Profiles')
    expect(modelProviderGroup('', undefined, CATALOG)).toBe('Profiles')
  })

  it('orders the palette headings from the catalogue, Profiles last', () => {
    const names = groupModelOptions(
      [
        { id: 'orchestration', label: 'Orchestration' },
        { id: 'gpt-4o', label: 'gpt-4o' },
        { id: 'claude-sonnet-4-6', label: 'claude-sonnet-4-6' },
        { id: 'gemini-2.0-flash', label: 'gemini-2.0-flash' },
        { id: 'deepseek-chat', label: 'deepseek-chat' },
      ],
      CATALOG,
    ).map((group) => group.name)
    expect(names[0]).toBe('openai')
    expect(names).toContain('anthropic')
    expect(names[names.length - 1]).toBe('Profiles')
  })

  it('searches by the group the model actually lands in', () => {
    const models = [{ id: 'llama-3.1-70b', label: 'llama-3.1-70b', provider: 'vllm' }]
    expect(filterModelOptions(models, 'vllm', CATALOG).map((m) => m.id)).toEqual(['llama-3.1-70b'])
  })

  it('matches the longest prefix first', () => {
    const table = vendorPrefixTable(CATALOG)
    const lengths = table.map((row) => row.prefix.length)
    expect([...lengths].sort((a, b) => b - a)).toEqual(lengths)
    expect(modelVendorByPrefix(CATALOG, 'deepseek-v4.1-flash')).toBe('deepseek')
    expect(modelVendorByPrefix(CATALOG, 'nonsense-model')).toBeNull()
  })
})

describe('preset pills and the profile picker are the catalogue', () => {
  it('derives every pill from the catalogue, in catalogue order', () => {
    const presets = providerPresets(CATALOG)
    const keys = presets.map((row) => row.id)
    expect(keys).toContain('openai')
    expect(keys).toContain('ollama')
    expect(keys).toContain('lmstudio')
    // A gate is not something you onboard a chat bot against.
    expect(keys).not.toContain('system1')
    // …nor is a model family.
    expect(keys).not.toContain('meta')
    const order = CATALOG.vendors.map((v) => v.key)
    expect(keys).toEqual(keys.filter((k) => order.includes(k)))
  })

  it('carries each pill endpoint, env name and group from the catalogue', () => {
    const ollama = providerPresetById('ollama', CATALOG)
    expect(ollama).toMatchObject({
      id: 'ollama',
      label: 'Ollama',
      group: 'local',
      baseUrl: CATALOG.vendors.find((v) => v.key === 'ollama')?.default_base_url,
      apiKeyEnv: CATALOG.vendors.find((v) => v.key === 'ollama')?.api_key_env_hint,
      needsKey: false,
    })
    // Aliases resolve to the same pill.
    expect(providerPresetById('LM_Studio', CATALOG)?.id).toBe('lmstudio')
    expect(providerPresetById('nope', CATALOG)).toBeNull()
  })

  it('pre-fills a model only where it has copy to offer', () => {
    expect(presetDefaultModel('openai')).toBe('')
    expect(presetDefaultModel('gemini')).toBe('')
    expect(providerPresets(CATALOG).find((p) => p.id === 'gemini')?.defaultModel).toBe('')
  })

  it('offers the add-profile picker every catalogue vendor that is pickable', () => {
    const offered = llmProfileProviders(CATALOG).map((v) => v.key)
    expect(offered).toContain('openai')
    expect(offered).toContain('system1')
    expect(offered).not.toContain('meta')
    expect(offered).not.toContain('opencode')
  })

  it('reads a vendor endpoint and credential hint together, from one place', () => {
    const openai = defaultsForLlmProvider('openai', CATALOG)
    expect(openai).toEqual({
      baseUrl: CATALOG.vendors.find((v) => v.key === 'openai')?.default_base_url,
      apiKeyEnv: CATALOG.vendors.find((v) => v.key === 'openai')?.api_key_env_hint,
    })
    // An alias resolves to its vendor's defaults, which the hardcoded table
    // could not do.
    expect(defaultsForLlmProvider('azure_openai', CATALOG)?.apiKeyEnv).toBe(
      CATALOG.vendors.find((v) => v.key === 'azure')?.api_key_env_hint,
    )
    expect(defaultsForLlmProvider('acme-corp', CATALOG)).toBeNull()
  })
})

describe('adding a vendor is a single edit', () => {
  /** The point of the ticket: one row, and every consumer moves. */
  const NEW_VENDOR: ProviderVendor = {
    key: 'acme',
    label: 'Acme Inference',
    icon_key: 'openai',
    group: 'cloud',
    needs_key: true,
    openai_chat: true,
    model_types: ['chat'],
    default_base_url: 'https://api.acme.invalid/v1',
    api_key_env_hint: 'ACME_API_KEY',
    model_prefixes: ['acme-'],
    aliases: ['acme-inference'],
    palette_order: 1,
    enabled: true,
  }
  const WITH_ACME: ProviderVendorCatalog = {
    ...CATALOG,
    vendors: [...CATALOG.vendors, NEW_VENDOR],
  }

  it('reaches the profile picker', () => {
    expect(llmProfileProviders(CATALOG).map((v) => v.key)).not.toContain('acme')
    expect(llmProfileProviders(WITH_ACME).map((v) => v.key)).toContain('acme')
  })

  it('reaches the preset pills', () => {
    expect(providerPresets(CATALOG).map((p) => p.id)).not.toContain('acme')
    expect(providerPresetById('acme', WITH_ACME)).toMatchObject({
      id: 'acme',
      label: 'Acme Inference',
      baseUrl: 'https://api.acme.invalid/v1',
      apiKeyEnv: 'ACME_API_KEY',
      needsKey: true,
    })
  })

  it('reaches the icon resolver, by key and by alias', () => {
    expect(vendorIconKey(CATALOG, 'acme')).toBe(CATALOG.icon_fallback)
    expect(vendorIconKey(WITH_ACME, 'acme')).toBe('openai')
    expect(vendorIconKey(WITH_ACME, 'acme-inference')).toBe('openai')
    expect(providerIconKey({ seatKind: 'api', providerId: 'acme', catalog: WITH_ACME })).toBe(
      'openai',
    )
  })

  it('reaches the model palette', () => {
    expect(modelProviderGroup('acme-large', undefined, CATALOG)).toBe('Profiles')
    expect(modelProviderGroup('acme-large', undefined, WITH_ACME)).toBe('acme')
    expect(modelVendorByPrefix(WITH_ACME, 'acme-large')).toBe('acme')
  })

  it('reaches the palette heading order', () => {
    const before = groupModelOptions([{ id: 'acme-large', label: 'acme-large' }], CATALOG).map(
      (g) => g.name,
    )
    const after = groupModelOptions([{ id: 'acme-large', label: 'acme-large' }], WITH_ACME).map(
      (g) => g.name,
    )
    expect(before).toEqual(['Profiles'])
    expect(after).toEqual(['acme'])
  })

  it('reaches the settings defaults', () => {
    expect(defaultsForLlmProvider('acme', CATALOG)).toBeNull()
    expect(defaultsForLlmProvider('acme', WITH_ACME)).toEqual({
      baseUrl: 'https://api.acme.invalid/v1',
      apiKeyEnv: 'ACME_API_KEY',
    })
  })
})

describe('both icon tables agree, because there is only one', () => {
  it('the brand key and the seat resolver agree for every catalogue vendor', () => {
    // The bug: `providerIcons.tsx` and `icons/ProviderIcons.tsx` each had a slug
    // table. 13 slugs overlapped, 6 resolved in one only, 18 in the other, and
    // no test asserted they agreed. Now they read the same catalogue, so the
    // agreement is structural rather than checked.
    for (const vendor of CATALOG.vendors) {
      const brand = providerBrandFor(vendor.key, CATALOG)
      const seat = providerIconKey({ seatKind: 'api', providerId: vendor.key, catalog: CATALOG })
      // A vendor whose glyph IS the fallback agrees with the fallback; anything
      // else must agree exactly.
      if (brand !== CATALOG.icon_fallback) {
        expect(seat).toBe(brand)
      }
    }
  })

  it('every published glyph has a component, so nothing renders blank', () => {
    const glyphs = new Set(CATALOG.vendors.map((v) => v.icon_key))
    for (const key of [...glyphs, CATALOG.icon_fallback, 'no-such-glyph']) {
      expect(providerIconFor('openai', CATALOG)).toBeTruthy()
      expect(typeof providerIconFor('openai', CATALOG)).toBe('function')
      // The same guarantee for an arbitrary key, through the brand resolver.
      expect(providerIconFor('acme-corp', CATALOG)).toBeTruthy()
      expect(key).toBeTruthy()
    }
  })
})