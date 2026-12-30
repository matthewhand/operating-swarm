/**
 * Settings LLM profiles (REQ-43 / #358).
 *
 * Persistence is the server SoT (`settings.default_llm_profile`). This module
 * only types the payload and flags missing picks for the SPA warning.
 */

import {
  LLM_TASK_CLASSES,
  type LlmModelType,
  type LlmProfile,
  type LlmProfileHealth,
  type LlmProfileHealthState,
  type LlmProfilesSettings,
  type LlmTaskClass,
  type UpsertLlmProfileRequest,
} from './api'
import { relativeAge } from './relativeTime'
import {
  canonicalVendorKey,
  enabledVendors,
  providerSlug,
  vendorBaseUrl,
  vendorEnvHint,
  vendorIconKey,
  vendorLabel,
  type ProviderVendor,
  type ProviderVendorCatalog,
} from './providerVendors'

export { LLM_TASK_CLASSES }
export type {
  LlmModelType,
  LlmProfile,
  LlmProfileHealth,
  LlmProfileHealthState,
  LlmProfilesSettings,
  LlmTaskClass,
}

export const TASK_CLASS_LABELS: Record<LlmTaskClass, string> = {
  orchestration: 'User chat / orchestration',
  auxiliary: 'Auxiliary (code summary & session labelling)',
  delegation: 'Delegation (design / coding)',
  tiny: 'Tiny (titles / commit messages)',
  compaction: 'Compaction (long-context summary)',
  autocomplete: 'Autocomplete (inline ghost text)',
}

export function profileIds(settings: LlmProfilesSettings | null | undefined): string[] {
  return (settings?.profiles ?? []).map((profile) => profile.id)
}

export function isKnownProfile(
  id: string | undefined,
  settings: LlmProfilesSettings | null | undefined,
): boolean {
  if (!id) return false
  return profileIds(settings).includes(id)
}

const TICKET_JARGON = /\(?\bREQ-\d+\b\)?|\(?\bIssue\s+#?\d+\b\)?|#\d+\b/gi

/** Strip REQ/Issue ticket jargon from Settings status lines. */
export function sanitizeUiWarning(text: string): string {
  return text
    .replace(TICKET_JARGON, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s;,.–—-]+|[\s;,.–—-]+$/g, '')
    .trim()
}

/** UI-only status lines — never feed these into LLM context. */
export function uiStatusWarnings(warnings: string[] | undefined | null): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of warnings ?? []) {
    const cleaned = sanitizeUiWarning(raw)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

export function missingProfileWarning(
  id: string | undefined,
  settings: LlmProfilesSettings | null | undefined,
  fallback: string,
): string | null {
  if (!id) return null
  if (isKnownProfile(id, settings)) return null
  return `Profile ${id} is not in the connected catalog; falling back to ${fallback}.`
}

export function effectiveTaskProfile(
  taskClass: LlmTaskClass,
  settings: LlmProfilesSettings | null | undefined,
): string {
  const fallback = settings?.default_llm_profile || 'default'
  if (!settings?.override_per_task) return fallback
  return settings.task_llm_profiles?.[taskClass] || fallback
}

// --- #1745 — System1 is a model type, not a hidden OpenAI-compat base URL ---

/** The OpenRig vendor id. A first-class entry, not a custom-endpoint hack. */
export const SYSTEM1_PROVIDER_ID = 'system1'
/** Env *names* only. The System1 Service owns reachability and credentials. */
export const SYSTEM1_BASE_URL_ENV = 'SYSTEM1_BASE_URL'
export const SYSTEM1_API_KEY_ENV = 'SYSTEM1_API_KEY'

/**
 * The providers the add-profile `<Select>` offers, derived from the catalogue.
 *
 * #1827: this replaces a hand-kept eight-slug array. It had drifted — the
 * backend vendored more than the form could name, and the form's list was the
 * one an operator could not add to. System1 is included deliberately: choosing
 * the gate is a first-class choice, not a hidden base-URL hack, and it is what
 * flips the model type (see `LlmProfileAddForm.onModelTypeChange`).
 *
 * Advanced fields (temperature / max tokens / timeout) stay collapsed; this is
 * only the vendor axis.
 */
export function llmProfileProviders(
  catalog: ProviderVendorCatalog | null | undefined,
): ProviderVendor[] {
  return enabledVendors(catalog).filter((vendor) => vendor.key !== 'litellm')
}

export const LLM_MODEL_TYPES: readonly LlmModelType[] = ['chat', 'categorizer']

/**
 * Operator-facing copy. "System1" and "categorizer / gate" both appear, so the
 * row is recognisable whether the operator thinks in OpenRig or in seats.
 */
export const MODEL_TYPE_LABELS: Record<LlmModelType, string> = {
  chat: 'Chat LLM',
  categorizer: 'System1 (categorizer / gate)',
}

export const MODEL_TYPE_DESCRIPTIONS: Record<LlmModelType, string> = {
  chat: 'Emits chat tokens. Serves user chat and task-class jobs.',
  categorizer:
    'Answers a gate question (allow / deny) for filter-in / filter-out seats. Never offered as a chat model.',
}

/** Unknown / missing ⇒ `chat`, mirroring the backend normaliser. */
export function normalizeModelType(value: unknown): LlmModelType {
  const key = String(value ?? '').trim().toLowerCase()
  if (!key) return 'chat'
  if (
    key === 'categorizer' ||
    key === 'system1' ||
    key === 'system-1' ||
    key === 'system_1' ||
    key === 'classifier' ||
    key === 'classify' ||
    key === 'gate' ||
    key === 'gating' ||
    key === 'filter'
  ) {
    return 'categorizer'
  }
  return 'chat'
}

export function isCategorizerModelType(value: unknown): boolean {
  return normalizeModelType(value) === 'categorizer'
}

/** The model type of a `/v1/llm-profiles/` row. */
export function profileModelType(
  profile: { model_type?: unknown; owned_by?: string } | null | undefined,
): LlmModelType {
  if (!profile) return 'chat'
  if (String(profile.model_type ?? '').trim()) {
    return normalizeModelType(profile.model_type)
  }
  // Older servers omit the key; the System1 vendor still means categorizer.
  return String(profile.owned_by ?? '').trim().toLowerCase() === SYSTEM1_PROVIDER_ID
    ? 'categorizer'
    : 'chat'
}

export function isCategorizerProfile(
  profile: { model_type?: unknown; owned_by?: string } | null | undefined,
): boolean {
  return profileModelType(profile) === 'categorizer'
}

/**
 * Every chat surface routes through here: a System1 gate must never be offered
 * as a chat model, not in the composer picker and not in AgentEditor.
 */
export function chatSelectableProfiles<T extends { model_type?: unknown; owned_by?: string }>(
  profiles: readonly T[] | null | undefined,
): T[] {
  return (profiles ?? []).filter((profile) => !isCategorizerProfile(profile))
}

/** Categorizer rows, for the Settings System1 list. */
export function categorizerProfiles(
  profiles: readonly LlmProfile[] | null | undefined,
): LlmProfile[] {
  return (profiles ?? []).filter((profile) => isCategorizerProfile(profile))
}

export function chatProfiles(
  profiles: readonly LlmProfile[] | null | undefined,
): LlmProfile[] {
  return (profiles ?? []).filter((profile) => !isCategorizerProfile(profile))
}

/**
 * Shared preset defaults for a vendor: base URL + credential env-var **name**.
 *
 * #1827: read from the backend catalogue rather than the SPA's preset table, so
 * a vendor's endpoint and env hint are one fact with one home. Never a live key.
 */
export function defaultsForLlmProvider(
  provider: string,
  catalog: ProviderVendorCatalog | null | undefined,
): {
  baseUrl: string
  apiKeyEnv: string
} | null {
  const id = canonicalVendorKey(catalog, provider)
  const baseUrl = vendorBaseUrl(catalog, id)
  const apiKeyEnv = vendorEnvHint(catalog, id)
  if (!baseUrl && !apiKeyEnv) return null
  return { baseUrl, apiKeyEnv }
}

export type LlmProbeErrorClass =
  | 'auth'
  | 'dns'
  | 'timeout'
  | 'bad_model'
  | 'model_missing'
  | 'ssrf'
  | 'unreachable'
  | 'missing_key'
  | 'invalid'

export type LlmProbeState = 'idle' | 'testing' | 'ok' | 'warn' | 'error'

/** TrueForge-style classified hints. Keep ticket jargon out of the copy. */
export const LLM_PROBE_HINTS: Record<LlmProbeErrorClass, string> = {
  auth: 'check key',
  dns: 'could not resolve host',
  timeout: 'is the host up?',
  bad_model: 'model not found',
  model_missing: 'reachable, but that model is not on the provider',
  ssrf: 'that base URL is not allowed',
  unreachable: 'could not reach host',
  missing_key: 'set the API key env var first',
  invalid: 'base URL is required',
}

export function probeHint(
  errorClass: string | null | undefined,
  fallback = '',
): string {
  if (!errorClass) return fallback
  return LLM_PROBE_HINTS[errorClass as LlmProbeErrorClass] || fallback || errorClass
}

export function probeStateFromResult(result: {
  ok?: boolean
  error_class?: string | null
  state?: string
} | null | undefined): LlmProbeState {
  if (!result) return 'idle'
  if (result.state === 'warn' || result.error_class === 'model_missing') return 'warn'
  if (result.ok) return 'ok'
  return 'error'
}

/**
 * #1831 — the connection health pill: what to say about a stored connection's
 * last check, and in what colour.
 *
 * Three rules this exists to enforce, all of them things a component is bad at:
 *
 * 1. **No state claims the present tense.** Every wording is about *the last
 *    check*, and every measured state carries how long ago that was. A pill
 *    reading "Connected" is what made a passing probe from this morning
 *    indistinguishable from a working provider now.
 * 2. **`not_checked` and `stale` are neutral.** Neither is a fault, and both
 *    are the two states an operator is most likely to misread as one. `stale` in
 *    particular must not keep the previous verdict's colour: the previous
 *    verdict described a configuration that no longer exists.
 * 3. **The reason is rendered from a code.** `reason` is machine-readable and
 *    goes through `probeHint`, the table the add form already uses — so a server
 *    cannot put arbitrary text into the pill, and the two surfaces word the same
 *    fault the same way.
 */
export type LlmProfileHealthTone = 'ok' | 'warn' | 'error' | 'neutral'

export type LlmProfilePillState =
  | LlmProfileHealthState
  | 'checking'
  | 'unknown'

export interface LlmProfileHealthLabel {
  state: LlmProfilePillState
  tone: LlmProfileHealthTone
  /** The full line, including the relative stamp. Never colour-only. */
  text: string
}

/** `unknown` is the default so an unrecognised state is treated, not trusted. */
function asPillState(raw: string | undefined): LlmProfilePillState {
  return raw === 'not_checked' ||
    raw === 'ok' ||
    raw === 'warn' ||
    raw === 'error' ||
    raw === 'stale'
    ? raw
    : 'unknown'
}

export function profileHealthLabel(
  health: LlmProfileHealth | null | undefined,
  nowMs: number,
  checking = false,
): LlmProfileHealthLabel {
  // In flight outranks everything: while a check is running, the previous verdict
  // is not the answer and must not be presented as one.
  if (checking) {
    return { state: 'checking', tone: 'neutral', text: 'Checking the connection…' }
  }
  const state = asPillState(health?.state)
  const age = relativeAge(health?.checked_at, nowMs)
  if (state === 'not_checked' || state === 'unknown') {
    return {
      state: state === 'unknown' ? 'unknown' : 'not_checked',
      tone: 'neutral',
      text: 'Not checked yet',
    }
  }
  if (state === 'stale') {
    return {
      state,
      tone: 'neutral',
      text: `Last check is out of date — the connection changed${age ? ` ${age}` : ''}`,
    }
  }
  const hint = probeHint(health?.reason)
  if (state === 'ok') {
    return {
      state,
      tone: 'ok',
      text: `Last check succeeded${age ? ` ${age}` : ''}`,
    }
  }
  if (state === 'warn') {
    return {
      state,
      tone: 'warn',
      text: `Last check: reachable${hint ? `, ${hint}` : ''}${age ? ` ${age}` : ''}`,
    }
  }
  return {
    state,
    tone: 'error',
    text: `Last check failed${hint ? ` — ${hint}` : ''}${age ? ` ${age}` : ''}`,
  }
}

export interface LlmProfileDraft {
  name: string
  provider: string
  model: string
  /** #1745 omit ⇒ `chat`. `categorizer` registers a System1 gate. */
  modelType?: LlmModelType
  apiKeyEnv?: string
  baseUrl?: string
  temperature?: string
  maxTokens?: string
  timeoutSec?: string
  /** #1817 omit ⇒ unchanged. `false` is the operator switching it off. */
  enabled?: boolean
  /** #1817 one per line in the form; sent as an array. Upstream ids. */
  modelIds?: string
  /** #1817 as typed. Sent verbatim; the server normalises and validates. */
  prefixId?: string
}

function optionalNumber(raw: string | undefined): number | undefined {
  const text = (raw || '').trim()
  if (!text) return undefined
  const n = Number(text)
  return Number.isFinite(n) ? n : undefined
}

/**
 * #1817 — split a textarea of upstream model ids into the array the API takes.
 *
 * Newline *or* comma, because both are what an operator pastes, and refusing one
 * of them is how an allowlist ends up containing the literal string
 * `"a, b"` — which then never matches any model and silently forbids everything.
 */
export function parseModelIdList(raw: string | undefined): string[] {
  return (raw || '')
    .split(/[\n,]/)
    .map((row) => row.trim())
    .filter((row) => row.length > 0)
}

/**
 * #1817 — the operator-facing copy for a stored binding or a stored connection
 * that is not available. Served as a *code* so the client words it; the server
 * has no business shipping English into a wire field.
 */
export const UNAVAILABLE_REASON_LABELS: Record<string, string> = {
  disabled: 'Disabled — not offered to the catalog',
  missing: 'Not a configured connection',
  model_not_allowed: 'Model outside this connection’s allowlist',
  ambiguous: 'Ambiguous — several connections serve this id',
}

/**
 * #1817 — `false` only when the backend said so; absent means on.
 *
 * A row from a server older than the switch has no `enabled` key at all, and it
 * is on. Reading absent as off would switch off every connection on the fleet at
 * the moment the field shipped.
 */
export function isConnectionEnabled(
  profile: { enabled?: unknown } | null | undefined,
): boolean {
  return profile?.enabled !== false
}

/** #1817 — "why is this row not offered", from the row's own fields. */
export function unavailableReason(
  profile: Pick<LlmProfile, 'enabled' | 'unavailable_reason'> | null | undefined,
): string {
  const code = String(profile?.unavailable_reason ?? '').trim()
  if (code) return UNAVAILABLE_REASON_LABELS[code] ?? UNAVAILABLE_REASON_LABELS.disabled
  return isConnectionEnabled(profile) ? '' : UNAVAILABLE_REASON_LABELS.disabled
}

/**
 * #1817 — the persist payload for `POST /v1/llm-profiles/`. Never stores a raw key.
 *
 * One builder, one endpoint. The form used to write through
 * `PATCH /v1/config/sections/llm/`, which is the same record with different
 * merge rules — and therefore the same record with two answers to "what happens
 * to a field the form did not send". The named endpoint is the one that owns
 * credentials and connection fields, so it is the one that owns the write.
 *
 * Omissions are deliberate and are the whole contract. An absent credential keeps
 * the stored reference; an absent `model_ids` / `prefix_id` keeps the stored
 * allowlist and prefix, which is why the form withholds both until the Advanced
 * section is opened — sending `''` would be a *clear*, and a closed disclosure
 * must not be able to clear anything.
 *
 * `enabled` is the exception and is always sent. The server reads absence as
 * unchanged, but a checkbox has no untouched state: its rendered value is the
 * stored one (the form syncs it when the name matches a stored row), so sending it
 * always is the only way the payload can be true.
 */
export function buildLlmProfileUpsert(
  draft: LlmProfileDraft,
): UpsertLlmProfileRequest {
  const model = (draft.model || '').trim()
  const body: UpsertLlmProfileRequest = {
    id: (draft.name || '').trim(),
    model,
    provider: (draft.provider || 'openai').trim() || 'openai',
    // #1745: the type is stored with the profile, so the operator's choice
    // survives a reload instead of being re-derived from the vendor alone.
    model_type: normalizeModelType(draft.modelType),
  }
  // #1828 — an empty credential field means "keep what is stored", so the key is
  // **omitted**, not defaulted and not sent blank. Two things were wrong here and
  // both lost data: defaulting to `OPENAI_API_KEY` silently repointed every
  // profile whose operator had cleared the field at OpenAI's credential, and the
  // server treated an omitted `api_key` as "erase it" because the profile dict is
  // replaced wholesale. Omitting is now the client half of "an empty submit must
  // not clear a stored secret".
  const envName = (draft.apiKeyEnv || '').trim()
  if (envName) body.api_key_env = envName
  const base = (draft.baseUrl || '').trim()
  if (base) body.base_url = base
  // #1817 — the same omit-to-keep rule for the three connection fields. An
  // absent `enabled` is NOT `false`: the server reads absence as "unchanged",
  // and this form must not be able to switch a connection off by never looking at
  // the toggle.
  if (typeof draft.enabled === 'boolean') body.enabled = draft.enabled
  if (typeof draft.modelIds === 'string') body.model_ids = parseModelIdList(draft.modelIds)
  if (typeof draft.prefixId === 'string') body.prefix_id = draft.prefixId
  const temperature = optionalNumber(draft.temperature)
  if (temperature !== undefined) body.temperature = temperature
  const maxTokens = optionalNumber(draft.maxTokens)
  if (maxTokens !== undefined) body.max_tokens = Math.floor(maxTokens)
  const timeout = optionalNumber(draft.timeoutSec)
  if (timeout !== undefined) body.timeout = timeout
  return body
}

/**
 * #1829 — provider-pane IA derivations: vendor grouping and field validation.
 *
 * These live beside the other Settings-profiles derivations rather than in the
 * pane, for the same reason `profileHealthLabel` does: a component is a bad
 * place to decide what a vendor is called, and two copies of that decision is
 * how the flat list this replaced came to disagree with the registry in the
 * first place.
 *
 * Three rules this section exists to hold:
 *
 * 1. **No vendor list.** Every label and every brand key comes from
 *    `providerVendors` — the backend catalogue — through `vendorByKey` /
 *    `vendorLabel` / `vendorIconKey`. A row whose provider nobody declares is
 *    filed under a stated "Other connections" group, never given a guessed one.
 * 2. **Namespace before vendor.** A `cli`- or `remote`-namespace row is grouped
 *    by where its model ids actually live. Filing `claude-sonnet` under the
 *    Anthropic vendor heading would be the namespace firewall drawn as a
 *    heading: it would read as "this Anthropic connection" for a model id
 *    Anthropic is not serving.
 * 3. **Validation says the rule.** A refusal carries the sentence that fixes it,
 *    because a red field with no reason is the state the ticket is closing.
 *
 * A **shared endpoint is not a duplicate connection**. `persist_named_llm_profile`
 * refuses a *catalog id* collision (409 `model_id_collision`), a malformed
 * credential env name (400 `bad_credential_env`) and an illegal model id prefix
 * (400 `bad_prefix`), and it accepts two connections on one base URL — which is
 * how a second credential, a second model or a staging host beside production is
 * actually configured. So `sharedEndpointNotice` names the siblings and stops
 * there; `checkModelIdPrefix` mirrors the server's own label rule so the form
 * never refuses a save the server would have taken.
 */

/** Non-vendor groups: where a row's model ids actually come from. */
export type LlmProviderGroupKind = 'vendor' | 'cli' | 'remote' | 'other'

export interface LlmProviderGroup {
  /** Canonical registry key, or `''` for a non-vendor group. */
  readonly vendorKey: string
  /** What the operator reads. From the registry, or a stated fallback. */
  readonly label: string
  /** Brand-mark glyph key. The catalogue's own fallback for `other`. */
  readonly iconKey: string
  readonly kind: LlmProviderGroupKind
  readonly rows: LlmProfile[]
}

const CLI_GROUP_LABEL = 'CLI runtimes'
const REMOTE_GROUP_LABEL = 'Remote agents'
const OTHER_GROUP_LABEL = 'Other connections'

/** Model namespace for a row. `source` is the fallback for an older server. */
export function profileNamespace(profile: LlmProfile | null | undefined): string {
  const declared = String(profile?.namespace ?? '').trim().toLowerCase()
  if (declared) return declared
  const source = String(profile?.source ?? '').trim().toLowerCase()
  if (source === 'cli' || source === 'list_models') return 'cli'
  if (source === 'remote') return 'remote'
  return 'api'
}

/**
 * A row's vendor **slug**, from its own declared fields only.
 *
 * `owned_by` is the profile's own `provider` on a `config` row
 * (`config_catalog_entries` publishes `profile["provider"] or infer_vendor(…)`),
 * so this is the declared vendor. A model id is **never** consulted: prefix
 * inference is what put a vLLM-served `llama-3.1-70b` under Ollama.
 *
 * The slug is deliberately **not** the catalogue's canonical key, and that is the
 * load-bearing choice. The catalogue arrives asynchronously, and a group keyed on
 * its canonical key changes identity the moment it resolves — `'gpt'` becomes
 * `'openai'` — which re-parents every row in it: the DOM node is unmounted and a
 * new one mounted. That is invisible until something depends on node identity,
 * and then it is a row that cannot be clicked, a focus that is lost, and a
 * captured reference frozen at the values it had before the fetch landed.
 * Keying on the row's *own* value means the group a row belongs to is decided
 * before any request is made and never changes afterwards; only the label and
 * the brand mark underneath it are resolved from the registry.
 */
/** Settings inventory uses connection identity, never catalogue row count. */
export function isApiConnectionProfile(profile: LlmProfile): boolean {
  return profileNamespace(profile) === 'api' &&
    (profile.connection_id ? profile.connection_id === profile.id : profile.source === 'config')
}

export function profileInventoryKind(profile: LlmProfile): 'connection' | 'runtime' | 'remote' | 'model' {
  if (isApiConnectionProfile(profile)) return 'connection'
  if (profileNamespace(profile) === 'cli' && profile.source === 'cli') return 'runtime'
  if (profileNamespace(profile) === 'remote' && profile.id === profile.owned_by && !profile.model) return 'remote'
  return 'model'
}

export function profileVendorKey(
  profile: LlmProfile | null | undefined,
  _catalog?: ProviderVendorCatalog | null,
): string {
  if (profileNamespace(profile) !== 'api') return ''
  return providerSlug(profile?.owned_by)
}

/**
 * Rows grouped by vendor, in the **catalogue's** order where it knows them.
 *
 * Order is the registry's where the registry has an opinion, because it is the
 * only place that already decides which vendor an operator meets first; a
 * registry it does not know is left in the order the server published the rows,
 * which is stable across refetches. Non-vendor groups come last, namespace before
 * undeclared, because "my CLI runtimes" is a fallback the operator is looking
 * *for*, not a vendor they chose.
 */
export function groupLlmProfilesByVendor(
  profiles: readonly LlmProfile[] | null | undefined,
  catalog: ProviderVendorCatalog | null | undefined,
): LlmProviderGroup[] {
  const rows = profiles ?? []
  if (rows.length === 0) return []

  const vendors: LlmProviderGroup[] = []
  const cli: LlmProfile[] = []
  const remote: LlmProfile[] = []
  const other: LlmProfile[] = []
  const byKey = new Map<string, LlmProviderGroup>()

  for (const row of rows) {
    const namespace = profileNamespace(row)
    if (namespace === 'cli') {
      cli.push(row)
      continue
    }
    if (namespace === 'remote') {
      remote.push(row)
      continue
    }
    const key = profileVendorKey(row, catalog)
    const found = key ? byKey.get(key) : undefined
    if (found) {
      found.rows.push(row)
      continue
    }
    if (!key) {
      other.push(row)
      continue
    }
    const group: LlmProviderGroup = {
      vendorKey: key,
      // Registry label when it has one; the slug is the honest fallback, and it is
      // replaced in place when the catalogue lands rather than by re-parenting.
      label: vendorLabel(catalog, key) || key,
      iconKey: vendorIconKey(catalog, key),
      kind: 'vendor',
      rows: [row],
    }
    byKey.set(key, group)
    vendors.push(group)
  }

  const catalogueOrder = catalog?.vendors ?? []
  const rank = (group: LlmProviderGroup) => {
    const found = catalogueOrder.find(
      (vendor) => vendor.key === group.vendorKey || (vendor.aliases ?? []).includes(group.vendorKey),
    )
    return found ? catalogueOrder.indexOf(found) : -1
  }
  const ordered = [...vendors].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    // A vendor the catalogue has not declared yet sorts after every one it has,
    // rather than jumping to the top on the strength of an index of -1.
    if (ra < 0 || rb < 0) return ra < 0 && rb < 0 ? a.vendorKey.localeCompare(b.vendorKey) : ra < 0 ? 1 : -1
    return ra - rb
  })

  const out: LlmProviderGroup[] = [...ordered]
  if (cli.length) {
    out.push({ vendorKey: '', label: CLI_GROUP_LABEL, iconKey: 'cli', kind: 'cli', rows: cli })
  }
  if (remote.length) {
    out.push({
      vendorKey: '',
      label: REMOTE_GROUP_LABEL,
      iconKey: 'remote',
      kind: 'remote',
      rows: remote,
    })
  }
  if (other.length) {
    out.push({
      vendorKey: '',
      label: OTHER_GROUP_LABEL,
      iconKey: catalog?.icon_fallback ?? 'api',
      kind: 'other',
      rows: other,
    })
  }
  return out
}

/** Everything a row can be found by, lowercased. Never a secret. */
export function providerRowSearchText(
  profile: LlmProfile | null | undefined,
  catalog: ProviderVendorCatalog | null | undefined,
): string {
  if (!profile) return ''
  const vendor = profileVendorKey(profile, catalog)
  return [
    profile.id,
    profile.model,
    profile.base_url,
    profile.api_key_env,
    vendor,
    vendor ? vendorLabel(catalog, vendor) : '',
  ]
    .filter((part): part is string => Boolean(part && String(part).trim()))
    .join(' ')
    .toLowerCase()
}

/** Keep only the rows a query matches. An empty query keeps every row. */
export function filterLlmProfiles(
  profiles: readonly LlmProfile[] | null | undefined,
  query: string,
  catalog: ProviderVendorCatalog | null | undefined,
): LlmProfile[] {
  const q = (query || '').trim().toLowerCase()
  const rows = profiles ?? []
  if (!q) return [...rows]
  return rows.filter((row) => providerRowSearchText(row, catalog).includes(q))
}

export type BaseUrlVerdict = { ok: true; normalized: string } | { ok: false; reason: string }

/** `${NAME}` — the stored form of an endpoint that lives in the environment. */
const ENV_PLACEHOLDER = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/

/**
 * A base URL that can be saved, and why not when it cannot.
 *
 * Accepts an empty value (the vendor's own default endpoint then applies) and an
 * environment placeholder, which is how the System1 gate stores its endpoint and
 * is not a URL at all. Rejects anything without an `http`/`https` scheme and a
 * host, because those are the two shapes that produce a profile the server will
 * accept and the network will never reach.
 */
export function checkBaseUrl(raw: string | null | undefined): BaseUrlVerdict {
  const text = String(raw ?? '').trim()
  if (!text) return { ok: true, normalized: '' }
  if (ENV_PLACEHOLDER.test(text)) return { ok: true, normalized: text }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return {
      ok: false,
      reason:
        'Enter a full endpoint, including https:// and the host, or leave this empty to use the vendor default.',
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return {
      ok: false,
      reason: `Only http:// and https:// endpoints can be reached (got ${url.protocol}//).`,
    }
  }
  if (!url.hostname) {
    return { ok: false, reason: 'The endpoint is missing a host name.' }
  }
  return { ok: true, normalized: text }
}

/**
 * Comparison form for a base URL: host case and trailing slashes are noise.
 *
 * `https://API.OpenAI.com/v1/` and `https://api.openai.com/v1` are one endpoint,
 * and a duplicate check that called them two would let exactly the case it exists
 * to catch through.
 */
export function normalizeBaseUrlForCompare(raw: string | null | undefined): string {
  const text = String(raw ?? '').trim()
  if (!text || ENV_PLACEHOLDER.test(text)) return ''
  try {
    const url = new URL(text)
    const path = url.pathname.replace(/\/+$/, '')
    return `${url.protocol}//${url.host.toLowerCase()}${path}`
  } catch {
    return text.toLowerCase().replace(/\/+$/, '')
  }
}

export interface CredentialEnvVerdict {
  ok: boolean
  /** Present exactly when `ok` is false. */
  reason?: string
}

/**
 * The credential field holds the **name** of an environment variable, never a
 * value, and the server's `credential_env_name` is the rule: a bare name must be
 * upper case, and `${NAME}` / `${NAME:-fallback}` are also accepted. Stated here
 * once so the form and the 400 `bad_credential_env` agree instead of the form
 * accepting something the server will refuse.
 */
export function checkCredentialEnvName(raw: string | null | undefined): CredentialEnvVerdict {
  const text = String(raw ?? '').trim()
  if (!text) return { ok: true }
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}$/.test(text)) return { ok: true }
  if (/^[A-Z_][A-Z0-9_]*$/.test(text)) return { ok: true }
  return {
    ok: false,
    reason:
      'Use uppercase letters, digits and underscores, for example ACME_API_KEY. Paste the name, never the key.',
  }
}

/**
 * #1817 — the catalog row id a connection publishes: `<prefix><model>`.
 *
 * Mirrors `llm_connection_policy.qualified_model_id`, including its trailing
 * slash convention, because this string is what the operator compares when two
 * connections share one gateway. It is the only thing that actually has to
 * differ between them.
 */
export function qualifiedCatalogId(
  prefix: string | null | undefined,
  model: string | null | undefined,
): string {
  const label = String(prefix ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .trim()
  return `${label ? `${label}/` : ''}${String(model ?? '').trim()}`
}

/** `llm_connection_policy.MAX_PREFIX_LEN`. Named so the number is stated once. */
export const MAX_MODEL_ID_PREFIX_LEN = 64

/** `llm_connection_policy._PREFIX_RE`: alphanumeric first, then a closed set. */
const MODEL_ID_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:@+-]*$/

/**
 * #1817 — is this model id prefix one the server will store?
 *
 * The rule is the server's, not a second opinion: `normalize_prefix` strips
 * whitespace and slashes, holds the label to 64 characters, refuses a `${…}`
 * template, and requires an alphanumeric first character so `<prefix><model>`
 * cannot read as part of the model id. Anything this form refuses that the
 * server would have stored is a false refusal, so the two must stay in step —
 * including for the spellings the server is lenient about (`/acme`, `acme me`).
 */
export function checkModelIdPrefix(raw: string | null | undefined): CredentialEnvVerdict {
  const text = String(raw ?? '').trim()
  if (!text) return { ok: true }
  const label = text
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .trim()
  if (!label) return { ok: true }
  if (label.length > MAX_MODEL_ID_PREFIX_LEN) {
    return {
      ok: false,
      reason: `Model id prefix must be ${MAX_MODEL_ID_PREFIX_LEN} characters or fewer.`,
    }
  }
  if (label.startsWith('${') || !MODEL_ID_PREFIX_RE.test(label)) {
    return {
      ok: false,
      reason:
        'Model id prefix is a literal label — letters, digits, spaces, ".", "_", ":", "@", "+" or "-", starting with a letter or digit. It cannot be an environment variable and cannot start with a character that would merge it into the model id.',
    }
  }
  return { ok: true }
}

/**
 * #1817 — which part of a saved connection record the **server** refused.
 *
 * `POST /v1/llm-profiles/` answers a contradictory record with a `code`, and the
 * code is the only thing that says *where* to look: `bad_credential_env` is the
 * credential, `bad_prefix` and `model_id_collision` are the model id namespace,
 * `model_not_allowed` is the allowlist against the model. Flattened into one
 * toast, all four read as "could not save", which is the one answer that tells
 * the operator nothing.
 *
 * A **collision** is separated from a **field** refusal because they recover
 * differently and only one of them is a 409: a field refusal is fixed on that
 * field, and a collision is fixed by changing the namespace — which lives in a
 * disclosure, so the caller has to open it.
 *
 * Duck-typed on `{ status, body, message }` rather than `instanceof ApiError`, so
 * this stays a pure derivation of the wire shape and is testable without an
 * import cycle.
 */
export type SaveRefusal =
  | { kind: 'field'; code: 'bad_credential_env' | 'bad_prefix' | 'model_not_allowed'; message: string }
  | { kind: 'collision'; code: 'model_id_collision'; message: string }
  | { kind: 'other'; code: string; message: string; status: number }

const SAVE_REFUSAL_FIELD_CODES = new Set([
  'bad_credential_env',
  'bad_prefix',
  'model_not_allowed',
])

export function classifySaveRefusal(err: unknown): SaveRefusal {
  const status = Number((err as { status?: unknown } | null)?.status ?? 0) || 0
  const body = (err as { body?: unknown } | null)?.body
  const code =
    body && typeof body === 'object' && typeof (body as { code?: unknown }).code === 'string'
      ? (body as { code: string }).code
      : ''
  // Read `message` structurally as well as via `instanceof Error`: `ApiError` is
  // a real Error, but a refusal that reached this function some other way must
  // still carry the server's sentence instead of a generic one.
  const raw = (err as { message?: unknown } | null)?.message
  const message = typeof raw === 'string' && raw ? raw : 'The request failed.'
  if (code === 'model_id_collision') return { kind: 'collision', code, message }
  if (code && SAVE_REFUSAL_FIELD_CODES.has(code)) {
    return {
      kind: 'field',
      code: code as 'bad_credential_env' | 'bad_prefix' | 'model_not_allowed',
      message,
    }
  }
  return { kind: 'other', code, message, status }
}

/**
 * #1818 — why an empty endpoint is worth saying out loud, or `null`.
 *
 * The old hint read "leave this empty to use the vendor's documented endpoint"
 * **unconditionally**, which is a claim the catalogue may not support: a vendor
 * it does not publish, or one it publishes without a `default_base_url`, has no
 * documented endpoint to inherit. `llm_task_routing.resolve` then publishes the
 * record with `base_url: None`, so requests have nowhere to go unless the
 * client's own library supplies a default for that vendor — which the operator
 * knows and this form does not.
 *
 * So this is an **advisory**, not a refusal: the server accepts the record, and
 * refusing it here would be the same class of over-reach as the shared-endpoint
 * guard. It states the uncertainty instead of resolving it, and it is silent for
 * a typed endpoint, an `${ENV}` placeholder (how the System1 gate stores one) and
 * any vendor the catalogue does declare an endpoint for.
 */
export function missingEndpointNotice(
  provider: string | null | undefined,
  catalog: ProviderVendorCatalog | null | undefined,
  typed: string | null | undefined,
): string | null {
  const text = String(typed ?? '').trim()
  if (text || ENV_PLACEHOLDER.test(text)) return null
  // Silent until the catalogue has actually been read. `VendorCatalogProvider`
  // hands a consumer an **empty** catalogue both while the query is in flight and
  // when the read failed, so "no vendors" cannot be told from "no answer yet"
  // here — and a warning derived from that would accuse every vendor of
  // publishing no endpoint on the first paint. Absence of an answer is not an
  // answer; the base-URL hint still states what an empty field inherits.
  if (!catalog || !(catalog.vendors ?? []).length) return null
  const id = canonicalVendorKey(catalog, String(provider ?? ''))
  if (vendorBaseUrl(catalog, id)) return null
  const label = vendorLabel(catalog, id) || String(provider ?? '').trim() || 'This provider'
  return (
    `No endpoint is stored for this connection, and ${label} does not publish one ` +
    'in the provider catalogue, so there is no documented default to inherit. ' +
    'Enter the full API base URL — including https:// and the host — unless your ' +
    'client library supplies its own default for this provider.'
  )
}

export interface SharedEndpointNotice {
  /**
   * The **connection** ids already publishing this endpoint, deduplicated and
   * never a model row's id. Empty only when `message` is empty.
   */
  readonly connectionIds: string[]
  /** The operator's sentence, including the way out. */
  readonly message: string
  /**
   * Always false, and deliberately typed as the literal so a consumer cannot
   * read this advisory as a verdict. Two connections may legitimately share one
   * gateway — different credentials, different models, different policies — and
   * the server accepts that. The thing that must not collide is the catalog id,
   * and the server refuses that (409 `model_id_collision`).
   */
  readonly blocking: false
}

/**
 * #1817 — connections already on this endpoint, as an **advisory**.
 *
 * Not a refusal, and this is the corrected rule. One gateway routinely fronts
 * several connections: a second credential for the same vendor, a second model
 * behind one prefix namespace, a staging host beside production. The server
 * stores all of them and publishes `<prefix><model>` per connection, so the only
 * genuine collision is a catalog id a sibling already claims — and the server
 * owns that check, because only it can see every enabled sibling.
 *
 * Two facts keep the notice honest. A **model row** of a connection
 * (`<connection>::<upstream model>`) shares its connection's endpoint and is not
 * a second connection, so rows are compared by `connection_id` and never by id.
 * And editing a connection is not a conflict with itself, so `editingId` excludes
 * both that connection's own rows and the row whose id matches it.
 *
 * URL equality is not connection identity. Host case and trailing slashes are
 * normalised so the notice cannot be evaded by spelling, but a match still only
 * ever *advises*.
 */
export function sharedEndpointNotice(
  raw: string | null | undefined,
  stored: readonly LlmProfile[] | null | undefined,
  editingId: string,
): SharedEndpointNotice | null {
  const candidate = normalizeBaseUrlForCompare(raw)
  if (!candidate) return null
  const self = String(editingId || '').trim()
  const selfConnection = String(
    (stored ?? []).find((row) => row.id === self)?.connection_id ?? self,
  ).trim()
  const connectionIds: string[] = []
  for (const row of stored ?? []) {
    if (row.id === self) continue
    const connectionId = String(row.connection_id ?? row.id).trim()
    if (connectionId && connectionId === selfConnection) continue
    if (normalizeBaseUrlForCompare(row.base_url) !== candidate) continue
    const named = connectionId || row.id
    if (named && !connectionIds.includes(named)) connectionIds.push(named)
  }
  if (!connectionIds.length) return null
  const names =
    connectionIds.length === 1
      ? connectionIds[0]
      : `${connectionIds.slice(0, -1).join(', ')} and ${connectionIds[connectionIds.length - 1]}`
  return {
    connectionIds,
    message:
      connectionIds.length === 1
        ? `${names} already uses this endpoint. That is allowed — one gateway can serve several connections. Give this one a distinct model id prefix if the two would otherwise publish the same model id.`
        : `${names} already use this endpoint. That is allowed — one gateway can serve several connections. Give this one a distinct model id prefix if any of them would otherwise publish the same model id.`,
    blocking: false,
  }
}
