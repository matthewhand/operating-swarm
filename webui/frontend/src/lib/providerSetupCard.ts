/**
 * #894 — parse the bootstrap agent's in-chat provider setup card.
 *
 * The deterministic bootstrap Admin/Support seat (#893) emits a fenced JSON
 * block in its reply (same pattern as REQ-158's NL-blueprint cards):
 *
 * ```swarm-provider-setup
 * {"type": "provider_setup", "default_provider": "openai"}
 * ```
 *
 * The bubble splits the fence out of the prose and renders the interactive
 * {@link ../components/ProviderSetupCard} in its place. Malformed JSON, a
 * missing type, or a foreign `type` never yields a card — the fence then
 * renders as plain text rather than a broken form.
 *
 * #1827 — the preset **rows** are derived from the backend vendor catalogue, so
 * this module no longer holds a vendor list. A preset is a catalogue row's
 * presentation, not a claim about which model its configured endpoint serves.
 */
import {
  canonicalVendorKey,
  enabledVendors,
  vendorEnvHint,
  type ProviderVendorCatalog,
} from './providerVendors'

export const PROVIDER_SETUP_FENCE = 'swarm-provider-setup'

const FENCE_RE = /```swarm-provider-setup\s*\n([\s\S]*?)```/i

export interface ProviderSetupCardSpec {
  type: 'provider_setup'
  defaultProvider?: string
}

export interface ProviderPreset {
  id: string
  label: string
  group: 'cloud' | 'local'
  baseUrl: string
  defaultModel: string
  apiKeyEnv: string
  needsKey: boolean
}

/**
 * No model is defaulted merely by selecting a vendor. An operator must choose
 * a model from the live endpoint or enter a known exact model ID.
 */
export function presetDefaultModel(_vendorKey: string): string {
  return ''
}

/**
 * Preset pills, derived from the backend catalogue.
 *
 * #1827: this replaces a hand-kept ten-row array that had drifted from the
 * backend's vendor list (it listed `lmstudio`, which the backend did not know,
 * and omitted vendors the backend did). The order is the catalogue's, so the
 * two halves of the card cannot disagree about which vendors exist.
 */
export function providerPresets(
  catalog: ProviderVendorCatalog | null | undefined,
): ProviderPreset[] {
  return enabledVendors(catalog)
    // A gate is not a provider you onboard a chat bot against; System1 owns its
    // own credential path and has no model for this form to pre-fill.
    .filter((vendor) => !vendor.model_types.includes('categorizer'))
    .map((vendor) => ({
      id: vendor.key,
      label: vendor.label,
      group: vendor.group,
      baseUrl: vendor.default_base_url,
      defaultModel: presetDefaultModel(vendor.key),
      apiKeyEnv: vendorEnvHint(catalog, vendor.key),
      needsKey: vendor.needs_key,
    }))
}

export function providerPresetById(
  id: string,
  catalog: ProviderVendorCatalog | null | undefined,
): ProviderPreset | null {
  const needle = canonicalVendorKey(catalog, id)
  return providerPresets(catalog).find((preset) => preset.id === needle) ?? null
}

export function parseProviderSetupFence(text: string): {
  prose: string
  card: ProviderSetupCardSpec | null
} {
  const source = String(text ?? '')
  const match = source.match(FENCE_RE)
  if (!match) {
    return { prose: source, card: null }
  }
  let card: ProviderSetupCardSpec | null = null
  try {
    const data = JSON.parse(match[1] || '') as Record<string, unknown>
    if (String(data.type || '') === 'provider_setup') {
      card = {
        type: 'provider_setup',
        defaultProvider:
          typeof data.default_provider === 'string' && data.default_provider.trim()
            ? data.default_provider.trim().toLowerCase()
            : 'openai',
      }
    }
  } catch {
    card = null
  }
  const prose = card
    ? `${source.slice(0, match.index)}${source.slice((match.index || 0) + match[0].length)}`
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    : source
  return { prose, card }
}
