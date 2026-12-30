/**
 * #1249 — brand icon resolver.
 *
 * `providerIconFor(id, catalog)` is slug-keyed: provider surfaces hand it a bare
 * id (`provider/openai`, `opencode-go`, `cli:claude`) and it must resolve the
 * matching brand mark, falling back to the neutral gateway for anything unknown —
 * never throwing.
 *
 * #1827 — this resolver used to own a `PROVIDER_BRANDS` slug table while
 * `lib/providerIcons.tsx` owned `PROVIDER_KEYS`. They overlapped on 13 slugs,
 * 6 resolved here only, 18 there only, and nothing asserted they agreed. The
 * table is gone; the brand now comes from the backend catalogue and the
 * component map below it, so there is one answer to compare against.
 */
import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import {
  AnthropicIcon,
  DeepSeekIcon,
  GenericProviderIcon,
  GoogleIcon,
  GroqIcon,
  LiteLLMIcon,
  MetaIcon,
  MistralIcon,
  OllamaIcon,
  OpenAIIcon,
  OpenCodeIcon,
  OpenRouterIcon,
  XAIIcon,
  providerBrandFor,
  providerIconComponentFor,
  providerIconFor,
} from './ProviderIcons'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'

const CATALOG = VENDOR_CATALOG_FIXTURE

describe('#1249 providerIconFor resolver', () => {
  it('resolves known provider slugs to their brand mark', () => {
    expect(providerIconFor('openai', CATALOG)).toBe(OpenAIIcon)
    expect(providerIconFor('anthropic', CATALOG)).toBe(AnthropicIcon)
    expect(providerIconFor('claude', CATALOG)).toBe(AnthropicIcon)
    expect(providerIconFor('gemini', CATALOG)).toBe(GoogleIcon)
    expect(providerIconFor('google', CATALOG)).toBe(GoogleIcon)
    expect(providerIconFor('grok', CATALOG)).toBe(XAIIcon)
    expect(providerIconFor('xai', CATALOG)).toBe(XAIIcon)
    expect(providerIconFor('opencode', CATALOG)).toBe(OpenCodeIcon)
    expect(providerIconFor('deepseek', CATALOG)).toBe(DeepSeekIcon)
    expect(providerIconFor('mistral', CATALOG)).toBe(MistralIcon)
    expect(providerIconFor('llama', CATALOG)).toBe(MetaIcon)
    expect(providerIconFor('meta', CATALOG)).toBe(MetaIcon)
    expect(providerIconFor('ollama', CATALOG)).toBe(OllamaIcon)
    expect(providerIconFor('litellm', CATALOG)).toBe(LiteLLMIcon)
    expect(providerIconFor('groq', CATALOG)).toBe(GroqIcon)
    expect(providerIconFor('openrouter', CATALOG)).toBe(OpenRouterIcon)
  })

  it('strips the provider/ prefix and handles opencode-go', () => {
    expect(providerIconFor('provider/openai', CATALOG)).toBe(OpenAIIcon)
    expect(providerIconFor('provider/anthropic', CATALOG)).toBe(AnthropicIcon)
    expect(providerIconFor('opencode-go', CATALOG)).toBe(OpenCodeIcon)
  })

  it('strips seat-kind prefixes and version suffixes', () => {
    expect(providerIconFor('cli:claude', CATALOG)).toBe(AnthropicIcon)
    expect(providerIconFor('api:gpt-4o', CATALOG)).toBe(OpenAIIcon)
    expect(providerIconFor('grok-4', CATALOG)).toBe(XAIIcon)
    expect(providerIconFor('gemini-2.0-flash', CATALOG)).toBe(GoogleIcon)
  })

  it('falls back to the neutral mark for unknown ids', () => {
    expect(providerIconFor('acme-corp', CATALOG)).toBe(GenericProviderIcon)
    // A remote harness kind is not an inference vendor, so this *brand* resolver
    // has no mark for it. The seat-aware resolver in `lib/providerIcons.tsx` is
    // where harness chrome resolves, and it layers on top of this one.
    expect(providerIconFor('remote:herdr', CATALOG)).toBe(GenericProviderIcon)
    expect(providerIconFor('', CATALOG)).toBe(GenericProviderIcon)
    expect(providerIconFor(undefined, CATALOG)).toBe(GenericProviderIcon)
    expect(providerBrandFor('acme-corp', CATALOG)).toBe(CATALOG.icon_fallback)
  })

  it('the fallback renders a currentColor svg', () => {
    const { container } = render(<GenericProviderIcon className="w-4 h-4" />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('stroke')).toBe('currentColor')
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
  })

  it('every glyph the catalogue publishes renders an svg, so none is blank', () => {
    // The resolver's contract is "always a component". A catalogue row naming a
    // glyph nobody drew must render the neutral mark, not a hole — and a real
    // one must render its own.
    for (const glyph of new Set([
      ...CATALOG.vendors.map((v) => v.icon_key),
      CATALOG.icon_fallback,
      'no-such-glyph',
    ])) {
      const Glyph = providerIconComponentFor(glyph)
      const { container } = render(<Glyph />)
      const svg = container.querySelector('svg')
      expect(svg, glyph).not.toBeNull()
      expect(svg?.getAttribute('stroke'), glyph).toBe('currentColor')
    }
    // An undeclared vendor, with no catalogue at all, still gets a component.
    expect(providerIconFor('acme-corp', null)).toBe(GenericProviderIcon)
    expect(providerIconFor('openai', undefined)).toBe(GenericProviderIcon)
  })
})