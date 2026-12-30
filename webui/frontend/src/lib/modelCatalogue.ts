/**
 * The agent-config model catalogue: what a row says, and which rows are on offer.
 *
 * What this module is for
 * -----------------------
 * The REQ this file implements is the model catalog on **agent config**. Two
 * thirds of its machinery already existed and was not rebuilt here:
 *
 *   - **which provider owns a model** is `modelProviderGroup` in `modelSearch.ts`,
 *     with its precedence (recorded `provider`, then a `vendor/`-prefixed id,
 *     then the backend catalogue's prefix table) and its `vendorDriftGuard1827`
 *     and `providerVendors1827` pins. This module never re-derives an owner and
 *     never holds a prefix table; it only *passes* `provider` through, so the
 *     one grouping algorithm in the tree is still the only one.
 *   - **search** is `filterModelOptions`, and **group order** is
 *     `groupModelOptions`. Both are called from the palette with these rows.
 *
 * So the only thing here that is new is the row's own metadata: the vendor the
 * server recorded, the declared traits, and the honest answer to "is there
 * anything to pick at all?" — the four states the REQ asks to be distinguishable
 * rather than collapsed into a blank dropdown.
 *
 * Why the rows are metadata and not routing
 * ------------------------------------------
 * `ModelSearchOption.tag` and `ModelSearchOption.traits` are descriptive. The
 * id in `ModelSearchOption.id` is the only field a selection carries, and it is
 * the same id the editor's `llmOverride` holds. A tag that could be selected, or
 * a trait that could be routed on, would be a second input where there is one
 * axis; see `modelSearch.ts` for the same rule on the provider side.
 *
 * Why "unknown" renders as words, not as nothing and never as a number
 * ------------------------------------------------------------------
 * The server publishes a 0..1 vector from the first of these that answers:
 * the profile's own axes, the backend catalogue, the CLI table, a **substring
 * of the model id**, or a neutral 0.5 fallback — and since #1833 it says which,
 * in `traits_declared` / `traits_source`. Only the first three are a
 * measurement. So this module drops the numeric axes when `traits_declared` is
 * false and the palette renders the REQ's own words, "Capabilities unknown", in
 * their place. A badge reading "speed 85%" for a model nobody measured is a
 * claim, and an absent declaration is `unknown` — not `false`, and never an
 * optimistic default. `null` from `declaredTraits` means *nothing at all* is
 * known; an object with one key means exactly one thing is known. The same
 * three-way distinction holds per axis for `declaredCapabilities`: declared yes,
 * declared no, or not stated.
 */

import type {
  ModelCapabilityFlags,
  ModelSearchOption,
  ModelTraits,
} from './modelSearch'

export type { ModelTraits, ModelCapabilityFlags }

/**
 * The shape a `/v1/llm-profiles/` row needs. Structurally typed rather than
 * imported so a caller can pass the wire type, a subset, or a fixture without
 * this module owning the profile schema — and so adding a field to
 * `LlmProfile` is not a breaking change here.
 */
export interface CatalogueProfileInput {
  id?: string
  name?: string
  model?: string
  source?: string
  namespace?: string
  model_type?: string
  /** The server's recorded owner: the profile's `provider`, or its inferred vendor. */
  owned_by?: string
  base_url?: string
  intelligence?: number
  speed?: number
  cost?: number
  context_length?: number
  context_window?: number
  max_context?: number
  /**
   * #1833 — the backend's provenance for the three axes above. `false` means the
   * vector was inferred (from a substring of the model id, or from the neutral
   * default) and must not be rendered as a percentage. Absent means an older
   * server, which only ever published declared values.
   */
  traits_declared?: boolean
  traits_source?: string
  /** #1833 — the operator's per-model capability declaration, if any. */
  capabilities?: ModelCapabilityFlags
  capabilities_declared?: boolean
}

/** Rows the API Model control must not offer — the same set it excludes today. */
const FOREIGN_API_PROFILE_SOURCES = new Set(['cli', 'remote', 'list_models'])

/** A System1 gate is not a chat model. */
const CATEGORIZER = 'categorizer'

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The declared 0..1 axes, dropping every axis the server did not declare.
 *
 * #1833: and dropping **all three** when the server says the vector is an
 * inference. A profile that declared nothing may still arrive with
 * `intelligence: 0.3` because the model id contains `instruct`; before the
 * provenance flag existed the catalog printed that as a confident badge. A
 * context window is a different fact from a trait vector — it is read off the
 * profile, not inferred from a name — so it survives.
 */
export function declaredTraits(profile: CatalogueProfileInput | null | undefined): ModelTraits | null {
  if (!profile) return null
  const out: ModelTraits = {}
  // Three names for the same window, because the server has used all three. The
  // first one it actually declared wins; an undeclared alias is never consulted,
  // so a stale `max_context` cannot outrank a live `context_length`.
  for (const key of ['context_length', 'context_window', 'max_context'] as const) {
    const raw = profile[key]
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      out.contextLength = raw
      break
    }
  }
  if (profile.traits_declared !== false) {
    for (const axis of ['intelligence', 'speed', 'cost'] as const) {
      const raw = profile[axis]
      if (typeof raw === 'number' && Number.isFinite(raw)) out[axis] = raw
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

/** #1833 — the three axes the REQ names, in the order it names them. */
export const CAPABILITY_AXES = ['vision', 'tools', 'citations'] as const
export type CapabilityAxis = (typeof CAPABILITY_AXES)[number]

export interface DeclaredCapabilities {
  /** Did the operator declare anything at all about this model? */
  declared: boolean
  /** Per axis: `true`/`false` when stated, absent when not stated. */
  axes: ModelCapabilityFlags
}

/**
 * #1833 — what the operator declared about a model's capabilities, and nothing
 * else.
 *
 * Three states per axis and they are kept apart on purpose, because collapsing
 * any two of them is the bug this REQ exists to stop:
 *
 * - `{ vision: false }` — the operator said **no**. The UI says "No vision".
 * - `{ vision: true }`  — the operator said **yes**. The UI says "Vision".
 * - `{}` or no declaration at all — **unknown**. The UI says "Capabilities
 *   unknown" and must not imply either answer.
 *
 * There is deliberately no brand-, name- or provider-derived fallback here. A
 * catalogue that guessed `vision: true` for everything behind a known vendor
 * would be reintroducing the exact `?? true` default the ticket names.
 */
export function declaredCapabilities(
  profile: CatalogueProfileInput | null | undefined,
): DeclaredCapabilities {
  if (!profile) return { declared: false, axes: {} }
  const raw = profile.capabilities
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { declared: false, axes: {} }
  }
  const axes: ModelCapabilityFlags = {}
  let declared = false
  for (const axis of CAPABILITY_AXES) {
    const value = (raw as Record<string, unknown>)[axis]
    if (typeof value === 'boolean') {
      axes[axis] = value
      declared = true
    }
  }
  return { declared, axes }
}

export const CAPABILITY_LABELS: Record<
  CapabilityAxis,
  { short: string; long: string; off: string }
> = {
  vision: { short: 'Vision', long: 'vision', off: 'No vision' },
  tools: { short: 'Tools', long: 'tool use', off: 'No tools' },
  citations: { short: 'Citations', long: 'citations', off: 'No citations' },
}

/**
 * #1833 — the assignment-time warning, as copy that names the capability.
 *
 * Returns `null` for both of the cases that must stay quiet, and they are
 * different cases: a model that declares everything it is asked about, and a
 * model that says nothing at all. The second one is quiet **here** and loud
 * elsewhere — the row is badged "Capabilities unknown" — because warning an
 * operator about every model they have not annotated would train them to ignore
 * the warning.
 *
 * `required` is a set of axes this seat demonstrably needs. It is never
 * populated from a vendor name.
 */
export function unmetCapabilityWarning(
  profile: CatalogueProfileInput | null | undefined,
  required: readonly CapabilityAxis[],
): string | null {
  const unmet: string[] = []
  if (required.length === 0) return null
  const { declared, axes } = declaredCapabilities(profile)
  if (!declared) return null
  for (const axis of required) {
    if (axes[axis as CapabilityAxis] === false) unmet.push(axis)
  }
  if (unmet.length === 0) return null
  const named = unmet.map((axis) => CAPABILITY_LABELS[axis as CapabilityAxis].long).join(', ')
  return `This model declares no ${named}.`
}

/**
 * A row's provider, as the server recorded it.
 *
 * `modelProviderGroup` decides the *group* from this string plus the catalogue;
 * this returns the string and nothing else. Keeping them apart is what lets the
 * grouping test keep its premise: a caller can see which owner a row was handed
 * and cannot see a second opinion about it.
 */
export function rowProvider(profile: CatalogueProfileInput | null | undefined): string {
  return trimmed(profile?.owned_by)
}

/** An API-namespace profile, by the backend `namespace` marker or legacy `source`. */
function isApiProfile(profile: CatalogueProfileInput): boolean {
  const namespace = trimmed(profile.namespace).toLowerCase()
  if (namespace) return namespace === 'api'
  return !FOREIGN_API_PROFILE_SOURCES.has(trimmed(profile.source).toLowerCase())
}

/** A routing label that is never a model an operator can choose. */
function isHiddenRoutingLabel(id: string): boolean {
  const lower = id.trim().toLowerCase()
  if (!lower) return true
  return lower === 'default' || lower.startsWith('${') || lower.startsWith('none')
}

export interface CatalogueRowsInput {
  profiles?: readonly CatalogueProfileInput[] | null
  /**
   * Ids to offer besides the profiles' own rows. The installation default is
   * the case that matters: an operator's model can be the default without being
   * a profile row, and a catalog that hides it cannot show what is in effect.
   */
  extraIds?: readonly string[]
  /** Ruled out before they reach the catalog — blueprint ids, in practice. */
  excludedIds?: readonly string[]
  /** Rows whose id only routes, never describes. Hidden unless kept. */
  includeRoutingLabels?: boolean
}

/**
 * Every API model an agent may be given, as catalogue rows.
 *
 * A profile contributes its own id **and** its `model` id when they differ,
 * because the editor's routing slot holds either: `useAgentModelDefault`'s table
 * says so, and offering only one of the pair would make the other unreachable
 * for a seat that already routes on it.
 */
export function catalogueRows(input: CatalogueRowsInput = {}): ModelSearchOption[] {
  const out: ModelSearchOption[] = []
  const seen = new Set<string>()
  const excluded = new Set(
    (input.excludedIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean),
  )
  const push = (id: string, label: string | undefined, profile: CatalogueProfileInput | undefined) => {
    const value = id.trim()
    if (!value || seen.has(value)) return
    if (excluded.has(value.toLowerCase())) return
    if (!input.includeRoutingLabels && isHiddenRoutingLabel(value)) return
    seen.add(value)
    const provider = rowProvider(profile)
    const traits = declaredTraits(profile)
    // #1833 — the provenance rides the row so the palette can decide whether a
    // percentage may be drawn at all, and `traitsDeclared: false` is carried even
    // when `traits` came back null (an inferred vector that was correctly dropped)
    // — that is precisely the case the palette has to render as unknown.
    const traitsDeclared = profile?.traits_declared !== false
    const capabilities = declaredCapabilities(profile)
    const row: ModelSearchOption = {
      id: value,
      label: (label || value).trim() || value,
      ...(trimmed(profile?.model) === value ? { isConcreteModel: true } : {}),
      // `provider` is the ownership fact `modelProviderGroup` reads. Absent on a
      // row with no recorded owner, which is exactly the case its prefix
      // fallback exists for.
      ...(provider ? { provider } : {}),
      ...(traits ? { traits } : {}),
      traitsDeclared,
      ...(profile?.traits_source ? { traitsSource: profile.traits_source } : {}),
      // Only a real declaration becomes a `capabilities` object. Absent stays
      // absent, so "nobody declared" and "declared nothing" cannot be told apart
      // from "declared no" downstream.
      ...(capabilities.declared ? { capabilities: capabilities.axes } : {}),
    }
    const name = trimmed(profile?.name)
    const description = name && name !== row.label ? name : undefined
    if (description) row.description = description
    out.push(row)
  }

  for (const profile of input.profiles ?? []) {
    if (!isApiProfile(profile)) continue
    if (trimmed(profile.model_type).toLowerCase() === CATEGORIZER) continue
    if (profile.id) push(profile.id, profile.name || profile.id, profile)
    // The model row describes the same profile, so it inherits that profile's
    // recorded owner and declared traits rather than being re-inferred from the
    // model name — which is the `llama`-under-Ollama bug #1827 removed, arriving
    // by a different door.
    if (profile.model && profile.model !== profile.id) push(profile.model, undefined, profile)
  }
  for (const extra of input.extraIds ?? []) push(extra, undefined, undefined)
  return out
}

/** The CLI models a seat can be given, as catalogue rows. */
export function cliCatalogueRows(
  models: readonly string[] | null | undefined,
  input: Pick<CatalogueRowsInput, 'excludedIds'> = {},
): ModelSearchOption[] {
  return catalogueRows({ ...input, extraIds: models ?? [] })
}

/**
 * Why the catalog is offering nothing, as a state rather than as prose.
 *
 * The REQ names four and they are genuinely different problems with different
 * remedies, so they are four values here and four copy strings at the one place
 * that renders them:
 *
 * | state          | what is true                                        | remedy        |
 * |----------------|-----------------------------------------------------|---------------|
 * | `unavailable`  | the chosen profile has no endpoint, or names no such profile | Settings → providers |
 * | `no-models`    | the scope resolved, and it publishes zero models     | add a model   |
 * | `failed`       | the request did not answer                           | retry         |
 * | `no-match`     | the scope resolved and has models, none matched the query | edit the query |
 *
 * `ready` is the only state with rows. `no-match` is deliberately computed by
 * the caller rather than here, because it is a function of the query and this
 * module never sees one.
 */
export type CatalogueState = 'ready' | 'unavailable' | 'no-models' | 'failed' | 'no-match'

export interface CatalogueStatusInput {
  /** The load itself failed. Wins over everything: we do not know the size. */
  failed?: boolean
  /** The chosen provider/profile resolved to nothing usable. */
  unavailable?: boolean
  /** Rows the scope publishes, before the query narrows them. */
  rowCount: number
  /** Rows left after the query. */
  matchCount: number
}

export function catalogueStatus(input: CatalogueStatusInput): CatalogueState {
  if (input.failed) return 'failed'
  if (input.unavailable) return 'unavailable'
  if (input.rowCount === 0) return 'no-models'
  if (input.matchCount === 0) return 'no-match'
  return 'ready'
}
