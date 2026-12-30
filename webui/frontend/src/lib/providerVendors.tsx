/**
 * #1827 — the vendor catalogue the backend serves.
 *
 * There is deliberately **no vendor list in this file**. Five used to exist (the
 * backend's chat-provider froverset, the profile-provider `<Select>`, the in-chat
 * preset pills, two icon tables, the model-palette prefix table), all hand-kept,
 * all disagreeing. `GET /v1/providers/catalog/` is the only one now:
 * `swarm.core.provider_vendors` is the single source and this endpoint renders
 * it, so "add a vendor" is one edit in Python.
 *
 * Every accessor below is derived from the fetched payload. There is no
 * fallback copy to drift, which is the point: a consumer that needed its own
 * list is the bug this module removes.
 *
 * Delivery is a React **context** rather than a `useQuery` call inside each
 * consumer, and that is deliberate. The routing pill is rendered by `ChatPage`,
 * whose component tests render `App` bare — with no `QueryClientProvider` in
 * scope. A leaf chrome component that owns a fetch would have made every one of
 * those tests a client harness, for a value none of them assert. The provider
 * sits at the app root, where the client already is, and a consumer with no
 * provider reads an *empty* catalogue: no vendors to offer, which is the honest
 * state, and every derived surface falls back to its stated default.
 *
 * Nothing here is a secret. `apiKeyEnvHint` is an environment variable **name** —
 * the credential reference OpenRig stores — never a value.
 */
import { createContext, createElement, useContext, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
// Static, not `await import()`. A dynamic import of a module this app already
// imports statically is what rolldown's INEFFECTIVE_DYNAMIC_IMPORT names, and the
// measured-layout harnesses build with warnings-as-errors — so the lazy form
// fails gates the ordinary `npm run build` passes. No cycle: nothing under
// `lib/api/` imports this module.
import { fetchProviderCatalog } from './api/settings'
import type { ProviderVendor, ProviderVendorCatalog, LlmModelType } from './api/types'

export type { ProviderVendor, ProviderVendorCatalog }
export type VendorGroup = ProviderVendor['group']

export const VENDOR_CATALOG_QUERY_KEY = ['providers', 'catalog'] as const

/**
 * What a caller renders before the fetch resolves — and what a caller with no
 * provider mounted reads. **Empty, not guessed.**
 *
 * A caller that fell back to a hardcoded list while the request was in flight
 * would be showing a second source of truth for exactly as long as the network is
 * slow, which is the drift this ticket removes.
 */
export const EMPTY_VENDOR_CATALOG: ProviderVendorCatalog = {
  object: 'provider_vendor_catalog',
  vendors: [],
  icon_fallback: 'api',
  groups: ['cloud', 'local'],
  model_types: ['chat', 'categorizer'] as LlmModelType[],
}

const VendorCatalogContext = createContext<ProviderVendorCatalog>(EMPTY_VENDOR_CATALOG)

/**
 * Mount once, at the app root, inside a `QueryClientProvider`.
 *
 * Stale-while-revalidate: the vendor list changes when the operator deploys, not
 * while they look at it, so a refetch must not blank a provider picker
 * mid-session. A failed fetch degrades to the empty catalogue, which every
 * consumer already handles — a settings pane that cannot enumerate vendors shows
 * its empty state rather than inventing one.
 */
export function VendorCatalogProvider({ children }: { children: ReactNode }) {
  const query = useQuery<ProviderVendorCatalog>({
    queryKey: VENDOR_CATALOG_QUERY_KEY,
    queryFn: fetchProviderCatalog,
    staleTime: 5 * 60 * 1000,
  })
  return createElement(
    VendorCatalogContext.Provider,
    { value: query.data ?? EMPTY_VENDOR_CATALOG },
    children,
  )
}

/** The catalogue for any consumer. Never throws, never guesses. */
export function useVendorCatalog(): ProviderVendorCatalog {
  return useContext(VendorCatalogContext)
}

/**
 * Reduce a surface's provider id to a catalogue slug.
 *
 * Provider surfaces hand out composite ids — `provider/openai`, `cli:claude`,
 * `api:gpt-4o` — and a bare model string names no vendor at all. This strips
 * the namespace prefix only. Taking a *head segment* is a second step, done by
 * :func:`vendorByKey` after an exact match, because several vendor ids are
 * themselves hyphenated (`lite-llm`, `azure-openai`, `open-webui`, `vertex-ai`)
 * and splitting on `-` first would reduce them to `lite`.
 */
export function providerSlug(id: string | null | undefined): string {
  const raw = (id || '').trim().toLowerCase()
  if (!raw) return ''
  return raw
    .replace(/^provider\//, '')
    .replace(/^(cli|remote|team|blueprint|api|llm):/, '')
}

/** Head segment of a slug, for a model string that names no vendor. */
function slugHead(slug: string): string {
  return slug.split(/[\s/:_-]+/)[0] ?? ''
}

export function vendorByKey(
  catalog: ProviderVendorCatalog | null | undefined,
  key: string,
): ProviderVendor | null {
  const rows = catalog?.vendors ?? []
  const slug = providerSlug(key)
  if (!slug) return null
  // Exact first: `lite-llm` and `vertex-ai` are ids, not `lite` / `vertex` plus a
  // suffix. Then the head segment, so `grok-4` and `gemini-2.0-flash` resolve.
  return (
    rows.find((vendor) => vendor.key === slug) ??
    rows.find((vendor) => (vendor.aliases ?? []).includes(slug)) ??
    rows.find((vendor) => vendor.key === slugHead(slug)) ??
    rows.find((vendor) => (vendor.aliases ?? []).includes(slugHead(slug))) ??
    null
  )
}

/** Canonical key for a slug/alias, or the slug itself when nobody declares it. */
export function canonicalVendorKey(
  catalog: ProviderVendorCatalog | null | undefined,
  key: string,
): string {
  return vendorByKey(catalog, key)?.key ?? providerSlug(key)
}

export function vendorLabel(
  catalog: ProviderVendorCatalog | null | undefined,
  key: string,
): string {
  const found = vendorByKey(catalog, key)
  if (found) return found.label
  const raw = (key || '').trim().toLowerCase()
  return raw ? raw.replace(/_/g, '-') : ''
}

/**
 * The glyph key for a vendor, or the catalogue's stated fallback.
 *
 * Returning a *key* rather than a component is deliberate: this module must not
 * import icon components, or the icon tables and the catalogue would be coupled
 * in the wrong direction. `providerIcons.tsx` owns the key → component map and
 * always has an entry for the fallback, so an unknown vendor renders a generic
 * gateway mark and never a broken image or an empty box.
 */
export function vendorIconKey(
  catalog: ProviderVendorCatalog | null | undefined,
  key: string,
): string {
  const found = vendorByKey(catalog, key)
  if (found) return found.icon_key
  return catalog?.icon_fallback ?? EMPTY_VENDOR_CATALOG.icon_fallback
}

/** Env var **name** for a vendor's credential. Empty when undeclared. */
export function vendorEnvHint(
  catalog: ProviderVendorCatalog | null | undefined,
  key: string,
): string {
  return vendorByKey(catalog, key)?.api_key_env_hint ?? ''
}

export function vendorGroup(
  catalog: ProviderVendorCatalog | null | undefined,
  key: string,
): VendorGroup {
  return vendorByKey(catalog, key)?.group ?? 'cloud'
}

export function vendorBaseUrl(
  catalog: ProviderVendorCatalog | null | undefined,
  key: string,
): string {
  return vendorByKey(catalog, key)?.default_base_url ?? ''
}

export function enabledVendors(
  catalog: ProviderVendorCatalog | null | undefined,
): ProviderVendor[] {
  return (catalog?.vendors ?? []).filter((vendor) => vendor.enabled !== false)
}

/** Vendors that need a credential — the ones a "which API key?" picker offers. */
export function keyedVendors(
  catalog: ProviderVendorCatalog | null | undefined,
): ProviderVendor[] {
  return enabledVendors(catalog).filter((vendor) => vendor.needs_key)
}

export function vendorsInGroup(
  catalog: ProviderVendorCatalog | null | undefined,
  group: VendorGroup,
): ProviderVendor[] {
  return enabledVendors(catalog).filter((vendor) => vendor.group === group)
}

/**
 * Model → owning vendor, used only when a model carries no provider of its own.
 *
 * Built from the catalogue's `modelPrefixes`, so the prefixes live on the server
 * in one place. A profile's own `provider` always wins: a vLLM-served
 * `llama-3.1-70b` groups under its configured vendor, not under Ollama.
 */
export function modelVendorByPrefix(
  catalog: ProviderVendorCatalog | null | undefined,
  modelId: string,
): string | null {
  const lower = (modelId || '').trim().toLowerCase()
  if (!lower) return null
  for (const { prefix, vendor } of vendorPrefixTable(catalog)) {
    if (lower.startsWith(prefix)) return vendor
  }
  return null
}

/**
 * Every (prefix → vendor) pair the catalogue declares, longest prefix first.
 *
 * Longest-first matters: `o1` must not shadow a longer prefix that also matches.
 */
export function vendorPrefixTable(
  catalog: ProviderVendorCatalog | null | undefined,
): Array<{ prefix: string; vendor: string }> {
  const rows: Array<{ prefix: string; vendor: string }> = []
  for (const vendor of catalog?.vendors ?? []) {
    for (const prefix of vendor.model_prefixes ?? []) {
      rows.push({ prefix, vendor: vendor.key })
    }
  }
  return rows.sort((a, b) => b.prefix.length - a.prefix.length)
}