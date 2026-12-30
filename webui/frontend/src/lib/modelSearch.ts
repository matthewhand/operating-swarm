/**
 * Provider grouping + search for the API model palette (#281).
 *
 * LiteLLM-style ids (`anthropic/…`, `gpt-…`, `claude-…`) group by provider;
 * named LLM profiles without a provider prefix land in `Profiles`.
 *
 * #1827 — there is no prefix table here. It was the fifth hand-maintained vendor
 * list and the one that produced the wrong heading: it mapped `llama` to Ollama
 * regardless of who served the model, so a vLLM-served `llama-3.1-70b` grouped
 * under Ollama. The prefixes now come from the backend catalogue
 * (`lib/providerVendors`), and a profile's **own** `provider` always wins.
 */
import {
  type ProviderVendorCatalog,
  vendorPrefixTable,
} from './providerVendors'

/**
 * Declared trait axes for one row, when the surface that built it had any.
 *
 * Declared is the whole word: an axis the server did not publish is absent, not
 * zero and not a midpoint. `swarm.core.inference_profile.TRAITS` is
 * `('intelligence', 'speed', 'cost')` and the context window is separate — the
 * catalogue renders what is here and says nothing at all about what is not.
 */
export interface ModelTraits {
  /** Declared context window, in tokens. */
  contextLength?: number
  /** 0..1 capability vector, in the backend's `TRAITS` order. */
  intelligence?: number
  speed?: number
  cost?: number
}

/**
 * #1833 — the three capability axes the REQ names, as declared.
 *
 * Every field is optional *on purpose*: a missing key is unknown about that one
 * axis. This type has no way to say "unknown" other than by omitting the key,
 * which is the point — it makes `capabilities: { tools: true }` mean exactly
 * "tools yes, everything else not stated" and impossible to read as "nothing
 * else is supported".
 */
export interface ModelCapabilityFlags {
  vision?: boolean
  tools?: boolean
  citations?: boolean
}

export interface ModelSearchOption {
  id: string
  label: string
  /** This API catalogue row is an exact upstream model identifier. */
  isConcreteModel?: boolean
  description?: string
  provider?: string
  tag?: string
  /**
   * Declared traits, for display only. Never an input to grouping — that is
   * `provider`, above — and never an input to search, because a 0..1 number is
   * not something an operator types. Absent means the row declares nothing,
   * which the catalog renders as "Capabilities unknown" rather than as a
   * default (#1833).
   */
  traits?: ModelTraits
  /**
   * #1833 — the backend says whether `traits` is a *declaration* or an
   * inference from the model id. `false` means the vector is not a measurement
   * and no percentage may be rendered from it. Absent means an older server,
   * which did declare — so absence is not read as "unknown".
   */
  traitsDeclared?: boolean
  /** #1833 — which backend table produced the vector. For a reviewer's read. */
  traitsSource?: string
  /**
   * #1833 — the capability axes the operator declared for this model. A key that
   * is absent is **unknown about that axis**, never `false`. Absent `capabilities`
   * entirely means nothing at all was declared for this model.
   */
  capabilities?: ModelCapabilityFlags
  /** #504: declared seat kind of an agent row — cross-kind picks navigate. */
  kind?: 'api' | 'cli' | 'remote' | 'blueprint' | 'team'
}

export interface ModelSearchGroup {
  name: string
  models: ModelSearchOption[]
}

export const PROFILE_GROUP = 'Profiles'

/** Sort key for a group the catalogue gives an explicit palette position. */
const UNORDERED = Number.MAX_SAFE_INTEGER

/**
 * The owning vendor of a model id.
 *
 * Precedence, and it is the whole point of #1827:
 *   1. the profile's recorded `provider` — the fact, when there is one;
 *   2. a `vendor/`-prefixed id, which names its vendor;
 *   3. a catalogue model prefix, as a fallback for a bare model string.
 *
 * A model with no vendor in any of those lands in `Profiles`, which is what a
 * named LLM profile without a vendor is.
 */
export function modelProviderGroup(
  id: string,
  explicit?: string,
  catalog?: ProviderVendorCatalog | null,
): string {
  const fromExplicit = (explicit || '').trim()
  if (fromExplicit) return fromExplicit
  const raw = id.trim()
  if (!raw) return PROFILE_GROUP
  const slash = raw.indexOf('/')
  if (slash > 0) return raw.slice(0, slash)
  if (!catalog) return PROFILE_GROUP
  const lower = raw.toLowerCase()
  for (const { prefix, vendor } of vendorPrefixTable(catalog)) {
    if (lower.startsWith(prefix.toLowerCase())) return vendor
  }
  return PROFILE_GROUP
}

/** Palette position of a group, from the catalogue. Unlisted ⇒ last. */
function palettePosition(catalog: ProviderVendorCatalog | null | undefined, group: string): number {
  const found = (catalog?.vendors ?? []).find((vendor) => vendor.key === group)
  return found?.palette_order ?? UNORDERED
}

export function filterModelOptions(
  models: readonly ModelSearchOption[],
  query: string,
  catalog?: ProviderVendorCatalog | null,
): ModelSearchOption[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...models]
  return models.filter((row) => {
    const group = modelProviderGroup(row.id, row.provider, catalog)
    const hay = [row.id, row.label, row.description || '', row.provider || '', row.tag || '', group]
      .join(' ')
      .toLowerCase()
    if (hay.includes(q)) return true
    if (row.id.toLowerCase().startsWith(q)) return true
    if (`${group}/`.startsWith(q) || `${group}-`.startsWith(q)) return true
    return false
  })
}

export function groupModelOptions(
  models: readonly ModelSearchOption[],
  catalog?: ProviderVendorCatalog | null,
): ModelSearchGroup[] {
  const map = new Map<string, ModelSearchOption[]>()
  for (const row of models) {
    const name = modelProviderGroup(row.id, row.provider, catalog)
    const list = map.get(name) ?? []
    list.push(row)
    map.set(name, list)
  }
  const names = [...map.keys()]
  names.sort((a, b) => {
    if (a === PROFILE_GROUP && b !== PROFILE_GROUP) return 1
    if (b === PROFILE_GROUP && a !== PROFILE_GROUP) return -1
    const pa = palettePosition(catalog, a)
    const pb = palettePosition(catalog, b)
    if (pa !== UNORDERED || pb !== UNORDERED) {
      return (pa === UNORDERED ? UNORDERED : pa) - (pb === UNORDERED ? UNORDERED : pb)
    }
    return a.localeCompare(b)
  })
  return names.map((name) => ({ name, models: map.get(name)! }))
}



