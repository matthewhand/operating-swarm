/**
 * #1249 — the provider / CLI mark components, and **one** slug → brand resolver.
 *
 * These are deliberately compact, `currentColor`-driven geometric takes on each
 * provider's public mark (a flower for OpenAI, an asterisk for Anthropic, a
 * four-point spark for Gemini, …). They stay license-safe: no trademark artwork
 * is copied verbatim, only the recognisable silhouette is evoked so the routing
 * pill and provider palette read as the concrete provider rather than a generic
 * Lucide glyph.
 *
 * #1827 — this file used to carry a *second* slug table, `PROVIDER_BRANDS`,
 * alongside `lib/providerIcons.tsx`'s `PROVIDER_KEYS`. The two disagreed and
 * nothing noticed: 13 slugs resolved, 6 resolved here only, 18 only there, and
 * no test asserted they agreed. There is now one table — the backend catalogue
 * (`GET /v1/providers/catalog/`), reached through `providerVendors.ts` — plus
 * the remote-harness kind table in `providerIcons.tsx`, which is a different
 * vocabulary (a remote *harness*, not an inference vendor) and stays local.
 *
 * Icon ownership, from #1813: provider marks are legal on **provider chrome
 * only** — the composer routing pill, the composer picker's provider rows,
 * provider rows in Settings, the provider nav section. They must never be
 * auto-derived for an agent avatar; avatars are blob-theme only. Anything
 * reaching for a brand from an agent's model string is crossing that line.
 *
 * `providerIconFor` always returns a component. An undeclared slug renders the
 * neutral gateway mark, so a missing icon is a real icon and never a broken
 * image or an empty box.
 */
import type { ComponentType, ReactNode, SVGProps } from 'react'

import {
  EMPTY_VENDOR_CATALOG,
  vendorIconKey,
  type ProviderVendorCatalog,
} from '../../lib/providerVendors'

export type ProviderIconProps = SVGProps<SVGSVGElement>

function BrandSvg({ children, ...props }: ProviderIconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  )
}

/** OpenAI — six-petal rosette. */
export function OpenAIIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      {[0, 60, 120, 180, 240, 300].map((angle) => (
        <path
          key={angle}
          d="M12 3.4c1.9 1.9 1.9 4.8 0 6.7-1.9-1.9-1.9-4.8 0-6.7Z"
          transform={`rotate(${angle} 12 12)`}
        />
      ))}
    </BrandSvg>
  )
}

/** Anthropic / Claude — six-spoke asterisk. */
export function AnthropicIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <path d="M12 3.5v17" />
      <path d="M4.6 7.75 19.4 16.25" />
      <path d="M19.4 7.75 4.6 16.25" />
    </BrandSvg>
  )
}

/** Google / Gemini — four-point spark. */
export function GoogleIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <path
        d="M12 2.4 14.1 9.9 21.6 12 14.1 14.1 12 21.6 9.9 14.1 2.4 12 9.9 9.9Z"
        fill="currentColor"
        stroke="none"
      />
    </BrandSvg>
  )
}

/** xAI / Grok — slashed X. */
export function XAIIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <path d="M4 4 20 20" />
      <path d="M20 4 4 20" />
    </BrandSvg>
  )
}

/** OpenCode — terminal prompt. */
export function OpenCodeIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="M7.5 10 10.5 12.5 7.5 15" />
      <path d="M13 15h4" />
    </BrandSvg>
  )
}

/** DeepSeek — whale. */
export function DeepSeekIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <path d="M3.2 13.4c.7-3.3 4.2-6 8.3-6 2.6 0 4.9 1 6.4 2.6.9.9 1.6 1.6 2.1 1.2.1 2.6-1.9 4.8-4.7 4.8H7.9c-2.6 0-4.7-1.1-4.7-2.6Z" />
      <circle cx="8.2" cy="12.4" r="0.9" fill="currentColor" stroke="none" />
    </BrandSvg>
  )
}

/** Mistral — stepped pixel bars. */
export function MistralIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <rect x="3" y="4.5" width="18" height="3.4" rx="0.6" fill="currentColor" stroke="none" />
      <rect x="3" y="10.3" width="12.5" height="3.4" rx="0.6" fill="currentColor" stroke="none" />
      <rect x="8.5" y="16.1" width="12.5" height="3.4" rx="0.6" fill="currentColor" stroke="none" />
    </BrandSvg>
  )
}

/** Meta / Llama — interlocking loops. */
export function MetaIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <circle cx="9" cy="12" r="4.6" />
      <circle cx="15" cy="12" r="4.6" />
    </BrandSvg>
  )
}

/** Ollama — llama face. */
export function OllamaIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <path d="M9 4v2.5" />
      <path d="M13 4v2.5" />
      <path d="M8 6.5h6v3.5h1.5A2.5 2.5 0 0 1 18 12.5V18a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-5.5A2.5 2.5 0 0 1 7.5 10H8Z" />
      <circle cx="10" cy="14" r="0.8" fill="currentColor" stroke="none" />
      <circle cx="14" cy="14" r="0.8" fill="currentColor" stroke="none" />
    </BrandSvg>
  )
}

/** LiteLLM — routing gateway. */
export function LiteLLMIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="M7.5 9h9" />
      <path d="M7.5 15h9" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </BrandSvg>
  )
}

/** Groq — bolt in a rounded tile. Also stands in for the GPU gateways that
 *  share its silhouette (Together, Fireworks, vLLM): a distinct mark each would
 *  be three more glyphs for three rows nobody can tell apart at pill size. */
export function GroqIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <path d="M13.5 8 9 13h4l-1.5 4 5-5.5h-4Z" fill="currentColor" stroke="none" />
    </BrandSvg>
  )
}

/** OpenRouter — routing chevrons. */
export function OpenRouterIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <path d="M5 8l6 4-6 4" />
      <path d="M13 8l6 4-6 4" />
    </BrandSvg>
  )
}

/** Neutral fallback — a gateway cube for unknown providers and for the vendors
 *  the catalogue marks `icon_key: "api"` (LocalAI, Bedrock, System1). This is the
 *  *stated* fallback, and it is a real mark: no vendor ever renders nothing. */
export function GenericProviderIcon(props: ProviderIconProps) {
  return (
    <BrandSvg {...props}>
      <path d="M12 3 20 7.5v9L12 21 4 16.5v-9Z" />
      <path d="M4 7.5 12 12l8-4.5" />
      <path d="M12 12v9" />
    </BrandSvg>
  )
}

/**
 * Every brand glyph, keyed by the `icon_key` the backend catalogue publishes.
 *
 * A catalogue row whose `icon_key` is missing here renders
 * :data:`FALLBACK_BRAND` rather than crashing — the resolver's contract is
 * "always a component", and this map is the half of it that does not need the
 * network. `tests/.../providerIcons795.test.tsx` and the catalogue test pin that
 * every published `icon_key` has an entry.
 */
const BRAND_ICONS: Record<string, ComponentType<ProviderIconProps>> = {
  openai: OpenAIIcon,
  anthropic: AnthropicIcon,
  google: GoogleIcon,
  xai: XAIIcon,
  opencode: OpenCodeIcon,
  deepseek: DeepSeekIcon,
  mistral: MistralIcon,
  meta: MetaIcon,
  ollama: OllamaIcon,
  litellm: LiteLLMIcon,
  groq: GroqIcon,
  openrouter: OpenRouterIcon,
}

/** The brand an unresolvable slug gets. Mirrors the catalogue's `icon_fallback`. */
export const FALLBACK_BRAND = 'api'

/** The component for a brand key. Always a component, never `undefined`. */
export function providerIconComponentFor(
  iconKey: string | null | undefined,
): ComponentType<ProviderIconProps> {
  return BRAND_ICONS[(iconKey || '').trim()] ?? GenericProviderIcon
}

/**
 * The brand *key* a surface's provider id resolves to, from the catalogue.
 *
 * A bare vendor id and no catalogue means "no brand to be had": the fallback,
 * not a guess. The seat-aware resolver in `lib/providerIcons.tsx` layers remote
 * harness kinds on top of this; this one is for surfaces that genuinely carry a
 * vendor id and nothing else.
 */
export function providerBrandFor(
  id: string | null | undefined,
  catalog: ProviderVendorCatalog | null | undefined,
): string {
  return vendorIconKey(catalog ?? EMPTY_VENDOR_CATALOG, id || '')
}

/**
 * The brand *mark* for a surface's provider id. Always a component.
 *
 * Accepts composite ids (`provider/openai`, `cli:claude`, `api:gpt-4o`) and
 * versioned ones (`grok-4`), because `providerSlug` reduces them to the
 * catalogue slug first. Anything undeclared — `acme-corp`, `remote:herdr`, `''` —
 * gets the neutral gateway mark. It never throws and never returns nothing.
 */
export function providerIconFor(
  id: string | null | undefined,
  catalog: ProviderVendorCatalog | null | undefined,
): ComponentType<ProviderIconProps> {
  return providerIconComponentFor(providerBrandFor(id, catalog))
}