/** #856 slice A — endpoint types (moved verbatim from lib/api.ts). */
import type {
  LlmTaskClass,
} from './llm'
import type { CliSlashCommandSpec } from '../slashMenu'

// ---------------------------------------------------------------------------

export interface ListResponse<T> {
  object: 'list'
  data: T[]
}
/** Visual / wiring role on a Team member (REQ-9 / REQ-25 / REQ-28 / REQ-42 / REQ-75). */
export type AgentRole =
  | 'default'
  | 'admin'
  /** The one day-to-day operator seat — OS Bot, `primary@rig`. Singleton. */
  | 'primary'
  | 'support'
  | 'gate'
  | 'belay'
  | 'skeptic'
  | 'advisor'
  | 'chief_of_staff'
  | 'engineer'
  | 'suggestions'
  /** #1743 — `filter_in@rig` / `filter_out@rig`: boolean gates around a turn. */
  | 'filter_in'
  | 'filter_out'
  | (string & {})
/** Optional openai-agents workflow hint on a blueprint (REQ-75). */
export type BlueprintWorkflow = 'handoff' | 'as_tool'
export interface BlueprintAgent {
  name: string
  role: AgentRole
}
/** GET /v1/blueprints/ (BlueprintsListView) */
export interface Blueprint {
  id: string
  object: 'blueprint'
  name: string
  description: string
  abbreviation: string | null
  required_mcp_servers: string[]
  tags: string[]
  /** Library grouping (blueprint library); optional — plain /v1/blueprints rows may omit it. */
  category?: string | null
  installed: boolean | null
  compiled: boolean | null
  /** First-class role for sidepane highlighting when the API sends it. */
  role?: AgentRole | string | null
  agents?: BlueprintAgent[]
  gate_agent?: string | null
  skeptic_agent?: string | null
  chief_of_staff_agent?: string | null
  suggestions_agent?: string | null
  /** Optional openai-agents workflow hint (handoff / as_tool). Metadata only. */
  workflow?: BlueprintWorkflow | string | null
  /** #932: agent popup inline customisation (API seats). */
  instructions?: string | null
  provider?: string | null
  model?: string | null
  /** Leftover webui/django-chat recipe. Pickers must hide these (REQ-75). */
  webui?: boolean | null
  /** REQ-170: true = AGENTS rail seat. Missing/false = catalog-only. */
  rail?: boolean | null
  kind?: string | null
  /** REQ-171B: first-class CLI command on Add-agent seats (not a code comment). */
  command?: string | null
  cli?: string | null
  source?: string | null
  recipe_origin?: string | null
  recipe_id?: string | null
  user_created?: boolean | null
  urls_module?: string | null
  url_prefix?: string | null
  /** Optional custom face URL. Missing/blank → SPA bland (or Bert) default. */
  avatar_path?: string | null
  /** Declared openai-agents personas from a static source parse (REQ-81). */
  persona_count?: number
  personas?: Array<{ name: string }>
  /** #1317: Company attached when this seat was created as a bot. */
  company_id?: string | null
  company_slug?: string | null
  company_name?: string | null
  /** #843: newest persisted-thread instant for this seat (ISO-8601 or epoch ms). Missing = no activity yet. */
  last_message_at?: string | number | null
  /** #844: newest human-visible turn text (server-derived snippet). Missing = snippet only from local sessions. */
  last_message?: string | null
  /** #1441: ``error`` when that snippet is a failure preview. Absent for ordinary replies. */
  last_message_class?: 'error' | null
  /** Navbar items contributed by this blueprint (e.g. token counter for API agents). */
  navbar_items?: Array<{ id: string; kind: string; label?: string; [key: string]: any }> | null
  /**
   * #1699 / #1700 — the server's admission + readiness verdict for this row.
   *
   * Every field is optional: a backend older than the gate sends none, and a
   * missing field must read as "listed and ready" so an old server never hides
   * a working seat. Read them through `lib/blueprintSeats.ts`, never ad hoc.
   */
  /** Server-resolved seat kind (`api` / `cli` / `remote` / `team` / `blueprint`). */
  seat_kind?: SeatKindName | null
  /** `discovery` (shipped recipe) or `user` (created by the operator). */
  seat_source?: 'discovery' | 'user' | null
  /** false = must not appear as a seat in the rail or the agent picker (#1699). */
  seat_listed?: boolean | null
  /** false = visible but not a silent chat target; read `unavailable_reason` (#1700). */
  chat_ready?: boolean | null
  /** Why the seat cannot run a turn, in operator words. Empty when ready. */
  unavailable_reason?: string | null
  /** In-product routes that repair it (settings deep links). Empty when ready. */
  manage_links?: SeatManageLink[] | null
}

/** #1700: a repair route the UI can act on, not a prose suggestion. */
export interface SeatManageLink {
  href: string
  label: string
}

/**
 * The seat vocabulary — the ONE definition, and the runtime list the type is
 * derived from, so a union and the strings it admits cannot drift apart.
 *
 * A **seat** is one executable address a chat turn can land on, and these four
 * are the first-class kinds the backend declares in `kind_bases.KIND_*`
 * (`ApiKindBase` / `CliKindBase` / `RemoteKindBase` / `TeamKindBase`), which
 * `core.seat_kind.SEAT_KINDS` re-derives and `core.seat_kind_for_agent`
 * resolves ids to.
 *
 * This is the *routing* vocabulary, which is why the stored authoring labels
 * are not members: `blueprint`, `personality`, `swarm`, `builtin` and `llm`
 * are persistence tags that collapse onto `api`, and `herdr` collapses onto
 * `remote`. `seat_kind.normalize_seat_kind` rejects all of them, so accepting
 * one here would type a value the backend refuses to route.
 */
export const SEAT_KINDS = ['api', 'cli', 'remote', 'team'] as const
export type SeatKind = (typeof SEAT_KINDS)[number]

/** Narrow an untrusted wire string to a seat kind without a cast. */
export function isSeatKind(value: unknown): value is SeatKind {
  return (
    typeof value === 'string' && (SEAT_KINDS as readonly string[]).includes(value)
  )
}

/**
 * What a *catalog row* publishes as `Blueprint.seat_kind`: every seat kind,
 * plus `blueprint` for the recipe identity a turn runs on as an `api` seat
 * (`vanilla_seats.KIND_BLUEPRINT`).
 *
 * Derived from {@link SeatKind} rather than spelled out again: `blueprint` is a
 * row label the admission gate emits, never a fifth seat, and a hand-written
 * five-member union is exactly how `team` went missing from the health store.
 */
export const SEAT_KIND_NAMES = [...SEAT_KINDS, 'blueprint'] as const
export type SeatKindName = (typeof SEAT_KIND_NAMES)[number]

/** #1699 / #1700 — the host facts the gate resolved, published once per listing. */
export interface BlueprintHostFacts {
  configured_remotes: string[]
  on_path_clis: string[]
  inference_ready: boolean
  resolved_profiles: string[]
  /** True when the server could not read the host; every gate then fails open. */
  unreadable: boolean
  notes: string[]
}
/** GET /v1/support/context/ — live agents + inference for the System → Support pill. */
export interface SupportChip {
  label: string
  href: string
}
export interface SupportContext {
  object: 'support.context'
  agents: Array<Pick<Blueprint, 'id' | 'name' | 'description' | 'role'>>
  agent_count: number
  inference: {
    configured: boolean
    profiles: string[]
    env_signals: string[]
    quickstart: {
      doc: string
      anchor: string
      settings: string
      profiles: string
      cli: string
    }
  }
  create: Record<string, string>
  chips?: Record<string, SupportChip>
  /** Compressed intel for the System → Support pill popover. */
  briefing?: string
  /** Back-compat alias of briefing. */
  welcome?: string
}
/** GET /v1/models/ (OpenAI-style model list) */
export interface Model {
  id: string
  object: 'model'
  created: number
  owned_by: string
}
/** GET/POST /v1/teams/ and DELETE /v1/teams/<id>/ (swarm/views/teams_api.py) */
export interface Team {
  id: string
  /** Roster label; rail rows prefer `name` and fall back to the slug id. */
  name?: string
  object: 'team'
  description: string
  llm_profile: string
}
export interface CreateTeamRequest {
  name: string
  description?: string
  llm_profile?: string
}
/**
 * GET/POST /v1/library/ and DELETE /v1/library/<name>/
 * (swarm/views/library_api.py). Backed by the same blueprint_library.json
 * used by the server-rendered /blueprint-library/ pages.
 */
export interface LibraryEntry {
  id: string
  object: 'library.blueprint'
  name: string
  description: string
}
/** #1311 — org-shared bot library recipe (not a live computer). */
export type OrgLibraryVisibility = 'org' | 'team' | 'private'
export interface OrgLibraryBot {
  id: string
  object: 'org_library.bot'
  name: string
  description: string
  kind: string
  role: AgentRole | string
  instructions: string
  preset: boolean
  visibility: OrgLibraryVisibility | string
  team_ids: string[]
  source: string
  created_by: string
  updated_at: string
}
export interface OrgLibraryShare {
  object: 'org_library.share'
  scope: 'team'
  team_id: string
  roster_id: string
  bot: OrgLibraryBot
}
export interface OrgLibraryPublishBody {
  id?: string
  name: string
  description?: string
  kind?: string
  role?: string
  instructions?: string
  visibility?: OrgLibraryVisibility | string
  team_id?: string
}

/** #1311 — Mine / Team / Organisation. Default personal keeps the file library. */
export type LibraryScope = 'personal' | 'team' | 'org'
export interface SharedLibraryItem {
  id: string
  object: 'shared_library.item'
  scope: LibraryScope
  kind: 'blueprint' | 'plugin' | 'team'
  item_key: string
  title: string
  owner_principal: string
  owner_team: string
  published: boolean
  payload: Record<string, unknown>
}
export interface RosterPackMember {
  id: string
  name?: string
  kind: string
  role: string
  source?: string
  blueprint_id?: string
}
export interface RosterPackRecord {
  object: 'team_roster_pack' | 'team_roster'
  id: string
  name: string
  members: RosterPackMember[]
  blueprint_ids?: string[]
  mcp_server_ids?: string[]
  skill_ids?: string[]
  needs_configuration?: Array<{ id: string; reason: string }>
  imported?: boolean
}
export interface SharedLibraryImport {
  object: 'shared_library.import'
  imported: boolean
  item: SharedLibraryItem
  roster?: RosterPackRecord
  needs_configuration?: Array<{ id: string; reason: string }>
}
export interface PresetRailSeat {
  id: string
  name: string
  kind: string
  rail: boolean
  provider?: string | null
  model?: string | null
  plugins?: string[]
  preset_id?: string
}
/**
 * #1745 — a model *type*, alongside the `provider` vendor axis. `chat` emits
 * tokens; `categorizer` is a System1 gate (filter-in / filter-out seats) and
 * must never appear on a chat surface.
 */
export type LlmModelType = 'chat' | 'categorizer'
/**
 * #1830 — one stored reference to an LLM profile. The backend enumerates
 * these; the client must not re-derive them (the #642 lock precedent: a count
 * computed in two places is two truths).
 */
export interface LlmProfileDependent {
  /** `default` / `task_class` / `blueprint` / `installation` / `seat`. */
  kind: string
  /** The record the reference names (a task class, a blueprint id, a seat id). */
  ref: string
  /** Human name for the same thing — never a secret, never a key value. */
  label: string
}
export interface LlmProfile {
  id: string
  object: 'llm_profile'
  source: string
  /** Model namespace (`api` / `cli` / `remote`). API seats only offer `api`. */
  namespace?: string
  /** #1745 `chat` / `categorizer`. Absent on older servers ⇒ `chat`. */
  model_type?: LlmModelType
  owned_by: string
  name?: string
  model?: string
  base_url?: string
  intelligence?: number
  speed?: number
  cost?: number
  context_length?: number
  context_window?: number
  max_context?: number
  /**
   * #1830 — a stored profile record exists behind this id and can be removed.
   * Absent/false for the extra catalog rows the backend publishes per profile
   * (a profile's model id), which have no record behind them. The backend is
   * the only thing that knows which is which, so the client renders no Remove
   * control for a row it cannot delete.
   */
  removable?: boolean
  /** #1830 present only while something still names this profile. */
  dependents?: LlmProfileDependent[]
  /**
   * #1828 write-only credential presence: `api_key_env` is the environment
   * variable's **name**, `api_key_set` is whether that variable is set in the
   * server's environment, and `api_key_set_at` is when the operator last set or
   * rotated the reference. There is deliberately no field here that can carry a
   * value; adding one would be the bug this ticket is about.
   */
  api_key_env?: string
  api_key_set?: boolean
  api_key_set_at?: string
  /**
   * #1817 — the operator's enable switch. Absent on a CLI / remote / discovered
   * row, because "switched off" is a fact about a *stored connection* and no other
   * row kind has one. `false` means still editable, still listed, not offered to
   * the catalog and not dispatched to.
   */
  enabled?: boolean
  /** #1817 the stored connection record this row belongs to (`llm.<id>`). */
  connection_id?: string
  /**
   * #1817 `<connection_id>::<upstream model>` — stable across a prefix rename and
   * unique across connections serving one upstream model. Never an upstream id
   * and never sent to a provider; `model` carries that.
   */
  connection_identity?: string
  /**
   * #1817 the display/catalog prefix, normalised to `"<label>/"` or absent.
   * A label only: it does not travel to the provider and is not part of the
   * connection identity.
   */
  prefix?: string
  /**
   * #1817 machine-readable "not available for new work", or absent. Sent as a
   * code rather than a sentence so the client can word it per surface; the
   * label table is `UNAVAILABLE_REASON_LABELS` in `lib/llmProfiles`.
   */
  unavailable_reason?: string
  /**
   * #1817 the upstream model ids this connection is allowed to serve. Absent or
   * empty ⇒ no restriction. Upstream ids, never prefixed catalog ids.
   */
  model_ids?: string[]
  /**
   * #1831 — what the last check of *this connection* found, resolved by the
   * server against the configuration as it stands now. Present on the record row
   * of a stored connection and absent on the extra catalog rows the backend
   * publishes per model id, because one check of a connection says nothing about
   * whether a particular upstream model id is served.
   *
   * It is always present once the row is rendered, including as `not_checked`:
   * a row that omits the field would read as "nothing to say", which is the same
   * silence as a green pill. A `state` of `ok` is a statement about a past
   * moment, not about now — `checked_at` is there so the UI can say so.
   */
  health?: LlmProfileHealth
  /**
   * #1833 — whether `intelligence` / `speed` / `cost` are a **declaration** or an
   * inference. The backend infers a vector from a substring of the model id, and
   * when nothing matches, from a neutral 0.5 fallback; those answers are fine for
   * routing and are not measurements, so the catalog must not draw a percentage
   * from them. Absent means an older server, which only ever published declared
   * values — so absence is *not* read as "unknown".
   */
  traits_declared?: boolean
  /** #1833 which backend table produced the vector (`profile` / `catalog` / …). */
  traits_source?: string
  /**
   * #1833 — the operator's per-model capability declaration. A key that is absent
   * is unknown about that axis; `false` is a real "no". Never inferred from the
   * provider's brand or from the model id.
   */
  capabilities?: { vision?: boolean; tools?: boolean; citations?: boolean }
  /**
   * #1833 — "did anyone declare anything about this model". Always present on a
   * #1833 server, because "nobody told us" and "told us nothing is supported" are
   * different answers and the row has to be able to tell them apart.
   */
  capabilities_declared?: boolean
  /**
   * #1833 — the operator withdrew this model from every picker. Only ever present
   * on the rows in `hidden_models`, so this flag is a reason to display, never a
   * filter to apply: a picker must not be filtering, `collect_catalog` must not be
   * publishing.
   */
  hidden?: boolean
}
/**
 * #1831 — the persisted connection verdict, in five states that are deliberately
 * not collapsible into "up / down":
 *
 * - `not_checked` — never checked. Not a fault, and not a fault's absence either.
 * - `ok` — the last check succeeded.
 * - `warn` — the host answered and the configured model is not on it.
 * - `error` — the last check failed. `reason` is a machine code, never text.
 * - `stale` — a verdict exists but the connection has been edited since, so it
 *   describes a configuration that no longer exists. Carries `checked_at` and
 *   deliberately **not** `reason`: the code belonged to the old configuration.
 *
 * The client adds a sixth, `checking`, while a check is in flight. That one is
 * ephemeral by nature and lives in component state; every other state comes
 * from the server.
 */
export type LlmProfileHealthState = 'not_checked' | 'ok' | 'warn' | 'error' | 'stale'

export interface LlmProfileHealth {
  state: LlmProfileHealthState
  /** The server's clock, epoch ms. Absent when `state` is `not_checked`. */
  checked_at?: number
  /** A code from the probe's taxonomy, safe to map to a sentence. Never text. */
  reason?: string
}
export interface LlmTaskRoute {
  profile: string
  task_class: string
  used_fallback: boolean
  warning: string | null
  override_on: boolean
  source: string
  /** #1745 the resolved profile's model type, so a gate is never read as chat. */
  model_type?: LlmModelType
}

/**
 * #1827 — one vendor, from `GET /v1/providers/catalog/`.
 *
 * Declared here, beside the other wire types; `lib/providerVendors.ts` owns the
 * derived accessors. `api_key_env_hint` is an environment variable **name** — the
 * credential reference OpenRig stores. Never a value, and never returned as one.
 */
export interface ProviderVendor {
  /** Canonical id; also the value a profile's `provider` field holds. */
  key: string
  /** Human name. Settings labels use this, never the slug. */
  label: string
  /** Glyph key; the catalogue's `icon_fallback` when the vendor has no mark. */
  icon_key: string
  group: 'cloud' | 'local'
  needs_key: boolean
  openai_chat: boolean
  model_types: LlmModelType[]
  default_base_url: string
  api_key_env_hint: string
  model_prefixes: string[]
  aliases: string[]
  /** Palette heading position; absent means "after the ordered vendors". */
  palette_order?: number | null
  enabled: boolean
}

/** GET /v1/providers/catalog/ — the vendor list, served by the backend. */
export interface ProviderVendorCatalog {
  object: 'provider_vendor_catalog'
  vendors: ProviderVendor[]
  /** Rendered for a slug with no glyph. A real icon, never a broken image. */
  icon_fallback: string
  groups: Array<'cloud' | 'local'>
  model_types: LlmModelType[]
}

/** GET/POST/PUT/PATCH /v1/llm-profiles/ — named profiles + settings.default_llm_profile SoT. */
export interface LlmProfilesSettings {
  object: 'llm_profiles'
  profiles: LlmProfile[]
  /**
   * #1817 — stored connections the operator has switched off.
   *
   * A **separate key**, not rows appended to `profiles`, and that is the whole
   * design: `profiles` is the pickable set, and every consumer of it is a picker
   * somewhere (Default, the per-task map, the composer, the agent editor). An
   * unavailable row mixed in there would have to be filtered by all of them, and
   * the one that forgets does not fail — it quietly offers a connection nothing
   * dispatches to. Keeping them apart makes "not pickable" structural; only the
   * settings pane reads this key, and it reads it to let the operator switch the
   * connection back on and edit it.
   */
  disabled_profiles?: LlmProfile[]
  /**
   * #1833 — the per-model mirror of `disabled_profiles`: models an operator
   * withdrew from every picker, with `hidden: true` and an `unavailable_reason`.
   * Kept out of `profiles` for the same structural reason, and published rather
   * than write-only so the settings pane can say what is hidden and offer to put
   * it back.
   */
  hidden_models?: LlmProfile[]
  default_llm_profile: string
  default_is_auto: boolean
  override_per_task: boolean
  task_llm_profiles: Partial<Record<LlmTaskClass, string>>
  auto_picks: Partial<Record<LlmTaskClass | 'default', string>>
  aliases_used?: string[]
  warnings: string[]
  routes: Partial<Record<LlmTaskClass, LlmTaskRoute>>
  task_classes: LlmTaskClass[]
  /** #1745 the model types the backend registry knows (`chat` / `categorizer`). */
  model_types?: LlmModelType[]
  persisted_to?: string
  /** req44 when #360 helper is present; stub = /v1/models + fixtures. */
  list_models_source?: 'req44' | 'stub'
  cli_model_lists?: Array<{ cli: string; models: string[]; warning?: string }>
  force_env?: boolean
  /** REQ-853 / #207: effective default profile resolves to a usable LLM endpoint. */
  default_llm_ready?: boolean
  provenance?: {
    default_llm_profile?: import('.././configOwnership').EnvBadge
  }
}
export interface PatchLlmProfilesRequest {
  default_llm_profile?: string
  override_per_task?: boolean
  task_llm_profiles?: Partial<Record<LlmTaskClass, string>>
}
export interface UpsertLlmProfileRequest {
  id: string
  model: string
  base_url?: string
  provider?: string
  /** #1745 omit ⇒ `chat`; `categorizer` registers a System1 gate. */
  model_type?: LlmModelType
  /**
   * #1828 the credential **reference**: the environment variable's name. The
   * `${NAME}` placeholder syntax stays on the server, so a client cannot store
   * `${}` or a bare word by misspelling it. Omit it to keep whatever is stored —
   * an absent key is never a clear.
   */
  api_key_env?: string
  /**
   * #1817 the enable switch. Omit to keep what is stored — the record is replaced
   * wholesale, so an absent key means "not touched", never "off".
   */
  enabled?: boolean
  /**
   * #1817 the upstream model ids this connection may serve. Omit for "no
   * restriction"; send `[]` to clear a stored allowlist. Upstream ids, not
   * prefixed catalog ids.
   */
  model_ids?: string[]
  /**
   * #1817 the display/catalog prefix as the operator typed it. A label, not an
   * identity: renaming it changes the catalog row ids and nothing else. Omit to
   * keep what is stored; send `""` to clear it.
   */
  prefix_id?: string
  /** #1817 request knobs the named endpoint forwards to the stored record. */
  temperature?: number
  max_tokens?: number
  timeout?: number
  set_default?: boolean
}
export type LlmProfileProbeAction = 'test' | 'list_models'
export interface LlmProfileProbeRequest {
  /**
   * #1817 probe a *stored* connection by id instead of spelling its endpoint
   * out. The row's Test control and the form's Test button then run identical
   * code against identical inputs, and a client that half-remembers a stored
   * connection probes what is actually stored.
   */
  profile_id?: string
  base_url?: string
  api_key_env?: string
  api_key_ref?: string
  model?: string
  action?: LlmProfileProbeAction
}
export interface LlmProfileProbeResult {
  object?: 'llm_profile_probe'
  ok: boolean
  latency_ms: number
  error_class: string | null
  hint?: string
  state?: 'ok' | 'warn' | 'error'
  action?: string
  models?: string[]
  /** #1817 when the measurement was taken, epoch ms — `seat_health`'s field. */
  checked_at?: number
  /**
   * #1817 `true` only for a hard error. `state: 'warn'` is
   * reachable-but-model-missing and is emphatically not broken; a broken verdict
   * and a missing model are different facts and a red badge for the second would
   * train the operator to ignore the first.
   */
  broken?: boolean
  /**
   * #1831 — whether the verdict was written onto the stored record. `false` for a
   * check of an unsaved connection (which writes nothing by design) and `false`
   * when the config file refused the write. Either way the operator needs to know
   * that the answer they are looking at will not survive a reload.
   */
  health_persisted?: boolean
}
/** GET/PATCH /v1/rate-limits/ — user-defined provider caps (local config, not Neon). */
export type RateLimitRuleKey =
  | 'messages_per_minute'
  | 'requests_per_minute'
  | 'tokens_per_minute'
  | 'tokens_per_day'
export type RateLimitRules = Record<RateLimitRuleKey, number | null>
export interface ProviderRateLimitRow {
  id: string
  kind: 'cli' | 'llm' | 'remote' | string
  name: string
  object: 'provider_rate_limits'
  rules: RateLimitRules
  settings?: {
    section?: string
    provider_id?: string
    focus?: string
    field_id?: string
  }
}
export interface RateLimitsPayload {
  object: 'provider_rate_limits'
  data: ProviderRateLimitRow[]
  rules?: RateLimitRuleKey[]
  note?: string
  saved?: RateLimitRules
  provider?: string
  persisted_to?: string
  warnings?: string[]
}
/** GET /v1/team-rosters/ — composition contract (not LLM-profile aliases). */
export interface TeamRosterRecord {
  id: string
  object: 'team_roster'
  name: string
  members: Array<{
    id: string
    name?: string
    kind: string
    role: string
    source: string
    team_id?: string
  }>
  wires: { handoff: boolean; as_tool: boolean }
  tools?: Array<
    | { type: 'handoff'; to: string; from?: string }
    | { type: 'as_tool'; agent: string }
    | { type: 'mcp'; server: string; agents: string[] }
  >
  blueprint_id?: string
  persona_count?: number
  personas?: Array<{ name: string }>
  chief_of_staff_id?: string | null
  chief_of_staff_instructions?: string
  /** One member at a time in roster order. Absent/false = concurrent fan-out. */
  sequential?: boolean
}
export interface RoleDescriptor {
  name: string
  label: string
  aliases: string[]
  allow_all: boolean
  mechanism: string
  mechanism_detail: string
  css_class: string
  custom?: boolean
}
export interface CreateRoleRequest {
  name: string
  label?: string
  aliases?: string[]
  allow_all?: boolean
  mechanism?: string
  mechanism_detail?: string
  css_class?: string
}
export interface CreateTeamRosterRequest {
  name: string
  members?: TeamRosterRecord['members']
  wires?: TeamRosterRecord['wires']
  tools?: TeamRosterRecord['tools']
  blueprint_id?: string
  chief_of_staff_id?: string | null
  chief_of_staff_instructions?: string
  /** One member at a time in roster order. Omit to keep the stored value. */
  sequential?: boolean
}
/** GET /v1/team-agents/ — designer palette (REQ-20 / REQ-107). */
export type TeamMemberRole =
  | 'default'
  | 'support'
  | 'gate'
  | 'skeptic'
  | 'chief_of_staff'
  | 'suggestions'
export interface TeamAgent {
  id: string
  name: string
  kind: 'api' | 'cli' | 'remote' | 'team' | 'herdr'
  source: string
  placeholder?: boolean
}
/**
 * GET/POST /v1/remotes/ and POST /v1/remotes/<id>/health|operate/
 * (swarm/views/remotes_api.py). Catalog is opt-in: empty until + Add remote.
 * Kind id ``omb`` is labelled OpenMousBot in UI copy — never OMB.
 * Auth is an env-var *name* only; never send a live token.
 */
export type RemoteKindId =
  | 'hermes'
  | 'anythingllm'
  | 'openwebui'
  | 'flowise'
  | 'n8n'
  | 'omb'
  | 'rakazo'
  | 'herdr'
  | 'open-swarm'
  | 'swarm'
export interface RemoteKind {
  id: string
  label: string
  /** User-facing harness kind. Always ``remote`` (REQ-203). */
  kind?: 'remote' | string
  /** Implementation discriminator under Remote. */
  impl?: string
  transport?: string
  capabilities?: RemoteCapabilities
  title?: string
  complete?: boolean
  fields?: string[]
  list_paths?: string[]
  send_path?: string
  health_path?: string
  api_key_env_default?: string
}
export interface RemoteCapabilities {
  list?: boolean
  send?: boolean
  health?: boolean
  /**
   * There is deliberately no `operate` here. The backend classified
   * OMB / Rakazo with it but never published anything a client could do with
   * it — the computer verb answers `computer_operate_unwired` for every
   * remote (ADR-007 Phase 3 is parked). A key the SPA cannot act on is a
   * promise it cannot keep, so the server dropped it from the payload and the
   * client model follows. Do not re-add it without a control that reads it.
   */
  interrogate?: boolean
  routines?: boolean
  sessions?: boolean
  tasks?: boolean
  native_queue?: boolean
  /**
   * The impl exposes a nested agent roster a navbar picker can offer. Declared
   * `false` by a sessions-only harness whose list rows are conversations, so
   * the SPA unmounts the Agents control instead of offering the operator a list
   * of their own prompt strings. Published, so the client can act on it.
   */
  agents?: boolean
  transport?: string
  server_managed_context?: boolean
  serverManagedContext?: boolean
}
export interface RemoteConnection {
  assigned_chats?: string[]
  id: string
  kind?: string
  label?: string
  title: string
  host_label?: string
  base_url: string
  ui_url?: string
  api_key_env?: string
  api_key_set?: boolean
  cookie_set?: boolean
  /** Operator added this remote (persisted entry or env bootstrap). */
  configured?: boolean
  /** ``base_url`` is a documentation address / discard port — never an instance. */
  base_url_placeholder?: boolean
  /** ``configured`` AND has a probeable address: the one question a seat answers. */
  usable?: boolean
  health_path?: string
  version_path?: string
  notes?: string
  source?: string
  config_removable?: boolean
  added?: boolean
  capabilities?: RemoteCapabilities
  herdr_mode?: 'local' | 'ssh' | string
  ssh_host?: string
  ssh_user?: string
  ssh_port?: number
  ssh_identity_env?: string
  ssh_agent?: boolean
  /** #1317: Company attached when this remote was created as a new bot. */
  company_id?: string
  company_slug?: string
  company_name?: string
  model?: string
  transport?: 'local' | 'ssh' | string
  ssh_shaped?: boolean
  hop_model?: string
  provenance?: {
    base_url?: import('.././configOwnership').EnvBadge
    ui_url?: import('.././configOwnership').EnvBadge
    api_key?: import('.././configOwnership').EnvBadge
  }
}
export interface RemotesListResponse {
  object: 'list'
  /** Server-attested named browser owner; absent on guest/token-only reads. */
  rail_cache_scope?: string
  openrig_setup_allowed?: boolean
  hermes_server_disconnect_allowed?: boolean
  data?: RemoteConnection[]
  kinds?: RemoteKind[]
  configured?: RemoteConnection[]
  team_members?: unknown[]
  vocabulary?: Record<string, string>
}
export interface AddRemoteRequest {
  kind: string
  openrig_rig?: string
  openrig_sender?: string
  openrig_native_inbox?: boolean
  openrig_person?: string
  id?: string
  title?: string
  base_url?: string
  api_key_env?: string
  api_key?: string
  ui_url?: string
  cookie?: string
  herdr_mode?: 'local' | 'ssh' | string
  ssh_host?: string
  ssh_user?: string
  ssh_port?: number | string
  ssh_identity_env?: string
  ssh_agent?: boolean
  source?: string
  company_id?: string
  company?: string
  model?: string
}
export type CreateRemoteRequest = AddRemoteRequest
export interface RemoteHealthResult {
  remote: string
  ok: boolean
  state: string
  detail: string
  http_status?: number | null
  version?: unknown
  latency_ms?: number | null
  url?: string
  /**
   * Machine-readable "nothing was probed" code from `HealthResult.gap`.
   * `remote_not_added` / `remote_base_url_placeholder` mean the seat has no
   * instance to reach, so it must read as *not configured*, never as offline.
   */
  gap?: string
}
export interface RemoteOperateResult {
  remote: string
  op: string
  ok: boolean
  detail: string
  http_status?: number | null
  data?: unknown
  gap?: string
  /** #494: machine-readable remedy for a classified failure (absent otherwise). */
  action?: {
    kind: 'settings'
    section: 'remotes'
    remote?: string
    field?: string
  } | null
}
export interface TestRemoteCandidateParams {
  kind: string
  id?: string
  base_url?: string
  api_key?: string
  api_key_env?: string
  herdr_mode?: string
  ssh_target?: string
  ssh_host?: string
  ssh_user?: string
  ssh_port?: string
  ssh_identity_env?: string
  ssh_agent?: boolean
}
export interface OperateRemoteOptions {
  timeoutMs?: number
  signal?: AbortSignal
}
export interface RemoteRoutineLastRun {
  id?: string
  name?: string
  scheduled_for?: string
  status?: 'scheduled' | 'triggered' | 'failed' | string
}
export interface RemoteRoutine {
  id?: string
  name: string
  agent?: string
  cron?: string
  timezone?: string
  task?: string
  status?: string
  created_at?: string
  last_run?: RemoteRoutineLastRun | null
}
export interface RemoteRoutinesResult {
  remote: string
  op: string
  ok: boolean
  detail: string
  http_status?: number | null
  data?: {
    routines?: RemoteRoutine[]
  }
}
/**
 * GET/POST /v1/herdr-agents/ and DELETE /v1/herdr-agents/<id>/
 * (swarm/views/herdr_api.py). DaisyUI settings sheet is not in this tree
 * (ADR-001); Django /settings/ and admin list/add/remove these rows.
 * Empty `remote` means localhost (no `herdr --remote`).
 */
export interface HerdrAgent {
  id: number
  object: 'herdr.agent'
  kind: 'herdr'
  name: string
  remote: string
  created_at: string
  updated_at: string
}
export interface HerdrDiscoverMember {
  object: 'herdr.member'
  kind: 'herdr'
  name: string
  remote: string
  source: 'agent' | 'workspace'
  state: string | null
  added?: boolean
}
export interface CreateHerdrAgentRequest {
  name: string
  remote?: string
}
/** Validation report returned by generate/validate (BlueprintCodeValidator). */
export interface CodeValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
  syntax_valid: boolean
  structure_valid: boolean
  lint_clean: boolean
}
/** POST /agent-creator/generate/ request body (name/description/instructions required). */
export interface GenerateAgentRequest {
  name: string
  description: string
  instructions: string
  personality?: string
  expertise?: string[]
  communication_style?: string
  tags?: string[]
}
export interface GenerateAgentResponse {
  success: boolean
  code: string
  validation: CodeValidationResult
}
export interface ValidateAgentResponse {
  success: boolean
  validation: CodeValidationResult
}
// ---------------------------------------------------------------------------

export interface CustomBlueprint {
  id: string
  name: string
  description: string
  category: string
  tags: string[]
  requirements: string
  code: string
  required_mcp_servers: string[]
  env_vars: string[]
  /** REQ-171B: Add-agent CLI/API seats persist kind + command + rail. */
  kind?: 'cli' | 'api' | string
  command?: string
  cli?: string
  rail?: boolean
  source?: string
  /** Issue #180: optional remote serve endpoint for opencode/kilocode. */
  remote?: {
    host?: string
    port?: number
    username?: string
    password_env?: string
    box?: string
  }
  /** #1317: Company attached when this row is a new bot. */
  company_id?: string
  company_slug?: string
  company_name?: string
  model?: string
}

/** GET /v1/companies/ — Company model policy (#1315) + bot attach (#1317). */
export interface CompanyModelPolicy {
  mode: 'allow_all' | 'allowlist' | 'denylist' | string
  allowed_models: string[]
  denied_models: string[]
  default_model: string
}
export interface Company {
  object: 'company'
  id: string
  name: string
  slug: string
  model_policy: CompanyModelPolicy
  default_model: string
  created_at?: string | null
  updated_at?: string | null
}
export interface CreateCustomBlueprintRequest {
  id?: string
  name: string
  description?: string
  code?: string
  category?: string
  tags?: string[]
  kind?: 'cli' | 'api' | 'blueprint'
  command?: string
  rail?: boolean
  source?: string
  company_id?: string
  company?: string
  model?: string
  remote?: {
    host?: string
    port?: number
    username?: string
    password_env?: string
    box?: string
  }
}
/** One entry inside a settings group (SettingsManager.collect_all_settings). */
export interface ServerSettingEntry {
  value: unknown
  env_var: string | null
  type: string
  description: string
  category: string
  sensitive: boolean
}
export interface ServerSettingsGroup {
  title: string
  description: string
  icon: string
  settings: Record<string, ServerSettingEntry>
}
/** GET /settings/api/ */
export interface ServerSettingsResponse {
  success: boolean
  settings: Record<string, ServerSettingsGroup>
}
/** GET /settings/environment/ */
export interface EnvironmentVariablesResponse {
  success: boolean
  environment_variables: Record<string, string>
  count: number
}
/** GET /v1/system/ — Settings System section (REQ-56). Read-only local store facts. */
export interface LocalStoreFacts {
  path: string
  size_bytes: number
  size_label: string
  created: boolean
  conversation_count: number
  message_count: number
}
/**
 * GET /v1/system/build/ — the existing install-profile owner
 * (swarm.core.build_info). `source_revision` is null when the process is not
 * running from a checkout; `frontend` is null when nothing is built. Both are
 * absent-able facts rather than invented defaults, so the panel can say "not
 * built" instead of printing a revision it does not have.
 */
export interface BuildProfile {
  distribution: string
  version: string | null
  python: string
  extras: string[]
  missing_required: string[]
  source_revision?: string | null
  frontend?: BuildFingerprint | null
  manifest?: ReleaseManifest | null
}
export interface BuildFingerprint {
  index_sha256: string | null
  assets: string[]
}
export interface ReleaseLockRecord {
  name: string
  present: boolean
  sha256: string | null
}
export interface ReleaseManifest {
  contract: string
  source_revision?: string | null
  source_revision_full?: string | null
  revision_state: 'known' | 'unknown'
  locks: Record<string, ReleaseLockRecord>
  installed_code: { sha256: string | null; origin: 'checkout' | 'distribution' | 'unknown' }
  frontend?: BuildFingerprint | null
  distribution_version?: string | null
  dist?: { status: 'compatible' | 'mismatch' | 'unknown'; sha256: string | null; payload?: string; files: number }
  coherence?: { status: 'compatible' | 'mismatch' | 'unknown'; reasons: string[] }
}
/**
 * GET/PATCH /v1/image-gen/ and POST /v1/agents/<id>/avatar/generate/
 * (swarm/views/image_gen_api.py). Opt-in OpenAI-compat image endpoint.
 * Auth is an env-var *name* only; never send a live token.
 */
export interface ImageGenSettings {
  object?: 'image_gen'
  configured: boolean
  base_url: string
  model: string
  api_key_env: string
  api_key_set?: boolean
  status?: string
  detail?: string
  avatars?: Record<string, string>
  source?: string
}
export interface ImageGenPatchRequest {
  base_url?: string
  model?: string
  api_key_env?: string
}
export interface GeneratedAgentAvatar {
  object?: 'agent_avatar'
  agent_id: string
  avatar_path: string
  still: boolean
  prompt?: string
}
/**
 * GET/PATCH /v1/speech/ plus custom transcribe/speak (REQ-77 / #422).
 * Auth is an env-var *name* only; never send a live token.
 */
export type SpeechSource = 'system' | 'custom'
export interface SpeechEndpointSettings {
  kind?: 'stt' | 'tts'
  source: SpeechSource
  configured: boolean
  base_url: string
  model: string
  api_key_env: string
  api_key_set?: boolean
  status?: string
  detail?: string
}
/** Optional server inventory. Configuration alone never proves service health. */
export interface SpeechRealtimeService {
  provider: 'pipecat'
  configured: boolean
  status: 'off' | 'unknown' | 'invalid'
}
export interface SpeechServices {
  realtime: SpeechRealtimeService
}
export interface SpeechSettings {
  object?: 'speech'
  services?: SpeechServices
  stt: SpeechEndpointSettings
  tts: SpeechEndpointSettings
}
export interface SpeechEndpointPatch {
  source?: SpeechSource
  base_url?: string
  model?: string
  api_key_env?: string
}
export interface SpeechPatchRequest {
  stt?: SpeechEndpointPatch
  tts?: SpeechEndpointPatch
}
export interface SpeechTranscription {
  object?: 'transcription'
  text: string
  path: 'custom'
}
export type SpeakSpeechOpts = {
  signal?: AbortSignal
  voice?: string
  instruction?: string
  agentId?: string
}
/** GET/PUT /v1/blueprints/<id>/source — blueprint source (file list + content). */
export interface BlueprintSource {
  id: string
  files: { name: string; path: string }[]
  primary: string | null
  selected: string | null
  content: string
  persona_count?: number
  personas?: Array<{ name: string }>
  /** REQ-211: user-dir / custom-library rows are writable; bundled / marketplace are not. */
  editable?: boolean
  origin?: 'user' | 'custom' | 'bundled' | 'marketplace' | string | null
  readonly_reason?: string | null
}
/** GET /v1/blueprints/<id>/personas — declared openai-agents roster (REQ-81). */
export interface BlueprintPersonas {
  object: 'blueprint.personas'
  id: string
  count: number
  personas: Array<{ name: string }>
  parsed?: boolean
}
/** GET /v1/cli-agents/ — CLI catalog + native (built-in) consensus capability. */
export interface CliRailAgent {
  id: string
  object: 'cli.agent'
  name: string
  cli: string
  kind: 'cli' | 'api'
  description: string
  installed: boolean
}
export interface CliAgentsInfo {
  clis: string[]
  known?: string[]
  /** Opt-in names from swarm_config.cli_agents — empty until the user adds. */
  configured?: string[]
  /** PATH / known-location seed. No auth check. */
  discovered?: string[]
  /** Alias of discovered (chat dropdown / older clients). */
  installed?: string[]
  /** Absolute executable path per discovered CLI (name -> path). */
  paths?: Record<string, string>
  /** Discovered-minus-configured catalog entries for one-click add. */
  suggestions?: Record<string, Record<string, unknown>>
  default_cli?: string
  /** CLI-first product modes (#151). Missing → client treats as legacy all-on. */
  modes?: {
    cli?: boolean
    api?: boolean
    blueprint?: boolean
    team?: boolean
    remote?: boolean
  }
  mode_limitations?: Record<string, string>
  native_consensus: Record<string, string[]>
  catalog: Record<string, Record<string, unknown>>
  rail?: CliRailAgent[]
  /** Argv table for list-models probes — not live model ids. */
  list_models?: Record<string, string[]>
  list_sessions?: Record<string, unknown>
  /** Per-CLI provider-declared native slash commands. */
  slash_commands?: Record<string, CliSlashCommandSpec[]>
  /** Per-CLI provider-native compact hooks (argv templates). */
  cli_compact?: Record<string, string>
  /** Per-kind seat capability declarations — the gate
   * channel for attach/compact/plugins/routines/parallel_fan_out.
   * Absent capability = not offered. */
  seat_capabilities?: Record<string, Record<string, { enabled: boolean; reason: string }>>
  /** Per-CLI remote/headless capability (serve / ssh / api / none). */
  remote?: Record<string, {
    capability?: string
    how?: string
    serve_cmd?: string[] | null
    attach_flag?: string | null
    default_port?: number | null
    default_hostname?: string | null
    auth?: string | null
    notes?: string
  }>
  remote_boxes?: Array<{
    id?: string
    host?: string
    port?: number
    username?: string
    password_env?: string
    box?: string
  }>
  /** Per-CLI ACP probe: acp / raw / adapter_missing. */
  acp?: Record<string, AcpProbeRow>
  acpx?: {
    installed?: boolean
    version?: string
    install?: string
  }
}
export type AcpProbeStatus = 'acp' | 'raw' | 'adapter_missing'
export type AcpSeatMode = 'auto' | 'acp' | 'raw'
export interface AcpProbeRow {
  name?: string
  status: AcpProbeStatus
  launch?: string[] | null
  reason?: string
  warning?: string
  loadSession?: boolean | null
  mcpCapabilities?: Record<string, boolean>
  sessionCapabilities?: Record<string, unknown>
  probed?: boolean
}
export interface CliCandidatesResult {
  name: string
  candidates: string[]
}
export interface CliProbeResult {
  ok: boolean
  version?: string
  message?: string
}
export interface CliDriverDescriptor {
  name: string
  display_name: string
  default_binary: string
  list_capability: string
  candidates: string[]
}
export interface ChatRetentionChatRow {
  agent_id: string
  message_count: number
  updated_at: string
}
export interface ChatRetentionTrashRow {
  agent_id: string
  message_count: number
  filename: string
}
export interface ChatRetentionStats {
  store_dir: string
  format: string
  active_count: number
  trash_count: number
  bytes_used: number
  bytes_label: string
  max_age_days: number
  auto_archive_enabled: boolean
  chats: ChatRetentionChatRow[]
  trash: ChatRetentionTrashRow[]
  env_dir?: string
  env_max_age?: string
}
/** One designer-created agent (Agent Router design, router_designs.json). */
export interface RouterDesign {
  agent_id: string
  name: string
  kind: string
  agent_type?: string
  specialty?: string
  description?: string
  color?: string
  icon?: string
  group?: string
  cli?: string
  framework?: string
}
export interface CliRunStatus {
  object: 'cli_run_status'
  agent: string
  running: boolean
  count?: number
}
export interface CliRunTerminateResult {
  object: 'cli_run_terminate'
  agent: string
  status: 'terminated' | 'not_running'
  running: boolean
}
export interface CliModelsResponse {
  cli: string
  models: string[]
  warning?: string
}
/** A 0..1 capability/priority vector over inference traits. */
export type TraitVector = Record<string, number>
/** GET /v1/config-options/ — everything the Builder needs to configure the
 *  skills / inference-profile / tool-capability decoupling features. */
export interface SkillRecord {
  name: string
  id?: string
  description: string
  path?: string
  assets: string[]
  instructions?: string
  found?: boolean
  error?: string
}
export interface SkillsList {
  object: 'list'
  data: SkillRecord[]
}

/** Per-agent prose skill (#1392 / #1393). Description is the when-to-use hint. */
export type AgentSkillSource = 'authored' | 'library' | 'pack'

export interface AgentSkillRecord {
  name: string
  description: string
  instructions: string
  source?: AgentSkillSource | string
  first_run?: boolean
  agent_id?: string
  object?: 'agent_skill'
}

export interface AgentGettingStarted {
  skill: string
}

export interface AgentSkillsList {
  object: 'agent_skill_list'
  agent_id: string
  skills: AgentSkillRecord[]
  gettingStarted: AgentGettingStarted | null
  first_run_pending: boolean
}

export interface AgentPackSkill {
  name: string
  description: string
  instructions: string
}

export interface AgentPack {
  object: 'agent_pack'
  kind: 'swarm-agent-pack'
  skills: AgentPackSkill[]
  gettingStarted: AgentGettingStarted
}
export interface ConfigOptions {
  skills: SkillRecord[]
  inference: {
    traits: string[]
    cli_traits: Record<string, TraitVector>
    model_traits: Record<string, TraitVector>
    model_flags: Record<string, string>
  }
  tools: {
    capabilities: string[]
    mcp_catalog: {
      name: string
      provides: string[]
      command: string
      args: string[]
      needs_auth: boolean
      auth_env: string[]
      note: string
    }[]
  }
}
/** GET /v1/blueprints/<id>/tools — a blueprint's capability requirements
 *  resolved to concrete MCP providers (non-auth preferred, auto-provisioned). */
export interface BlueprintTools {
  blueprint: string
  requirements: Record<string, 'mandatory' | 'optional'>
  servers: Record<string, { command: string; args: string[]; provides?: string[] }>
  satisfied: Record<string, string>
  missing_mandatory: string[]
  skipped_optional: string[]
  ok: boolean
}
/** GET /v1/mcp-plugins/ — #502 Plugins manage (redacted MCP servers + tools). */
export interface McpPluginTool {
  name: string
  description: string
}
export interface McpPluginServer {
  name: string
  label?: string
  kind: 'local' | 'remote'
  source?: 'generic' | 'openapi'
  enabled: boolean
  command: string
  args: string[]
  url: string
  openapi_spec_url?: string
  type?: string
  cwd?: string
  env: Record<string, string>
  headers: Record<string, string>
  provides: string[]
  note: string
  tools: McpPluginTool[]
}
export interface McpPluginsPayload {
  object: 'mcp_plugins'
  scope: string
  servers: McpPluginServer[]
}
export interface McpPluginDiscoverPayload {
  object: 'mcp_plugin_tools'
  name: string
  kind: 'local' | 'remote'
  source?: 'generic' | 'openapi'
  tools: McpPluginTool[]
}
/** GET /v1/agents/<id>/plugins/pack/ — ids only, no tokens (#1396 / #1397). */
export interface AgentPluginIdRow {
  pluginId: string
  name: string
  description: string
}
export type AgentPluginHostStatus =
  | 'enabled'
  | 'missing'
  | 'missing-auth'
  | 'missing-plugin'
export interface AgentPluginStatusRow extends AgentPluginIdRow {
  status: AgentPluginHostStatus
  /** Env *names* only. Values never belong here. */
  required_env?: string[]
}
/** Custom MCP that is named in memory, not packed as a plugin id. */
export interface AgentPluginMemoryNamed {
  name: string
  note: string
}
export interface AgentPluginPack {
  object: 'agent_plugin_pack'
  schema: number
  kind: string
  plugins: AgentPluginIdRow[]
  agent_id?: string
  memory_named?: AgentPluginMemoryNamed[]
}
export interface AgentPluginsStatus {
  object: 'agent_plugins' | 'agent_plugin_pack_import'
  agent_id: string
  plugins: AgentPluginStatusRow[]
  enabled: string[]
  missing: string[]
  missing_auth?: string[]
  missing_plugins?: string[]
  memory_named?: AgentPluginMemoryNamed[]
  pack?: {
    object: string
    schema: number
    kind: string
    plugins: AgentPluginIdRow[]
    memory_named?: AgentPluginMemoryNamed[]
  }
}
export type MarketplaceCatalogKind = 'teams' | 'plugins' | 'skills'
export interface MarketplaceCatalogItem {
  id: string
  kind: MarketplaceCatalogKind
  name: string
  summary: string
  source: string
  source_label: string
  external: boolean
  installable: boolean
  installed: boolean
  install_hint?: string
  html_url?: string
  stars?: number
  topics?: string[]
  required_env?: string[]
  tools_provided?: string[]
  danger_notes?: string[]
  plugin?: {
    name?: string
    kind?: 'local' | 'remote'
    command?: string
    args?: string[]
    url?: string
    env?: Record<string, string>
  }
  skill?: Record<string, unknown>
  team?: Record<string, unknown>
}
export interface MarketplaceSourceStatus {
  source: string
  source_label?: string
  enabled?: boolean
  stalled_reason?: string | null
  cached?: boolean
  item_count?: number
}
export interface MarketplaceCatalogResponse {
  object: 'marketplace_catalog'
  kind: MarketplaceCatalogKind
  sources: string[]
  external: boolean
  items: MarketplaceCatalogItem[]
  warnings: string[]
  // #1327: per-source stall reasons so the UI can show why a source stalled
  // instead of silently hiding its results.
  source_status?: MarketplaceSourceStatus[]
  stalled_reason?: string | null
}
export interface MarketplaceInstallResponse {
  object: 'marketplace_install'
  kind: MarketplaceCatalogKind
  id: string
  installed: boolean
  already_installed?: boolean
  health?: 'up' | 'down' | 'unknown'
  message?: string
  required_env?: string[]
  tools?: { name: string; description: string }[]
  skill?: { name: string; assets?: string[] }
  roster?: Record<string, unknown>
  needs_configuration?: { id: string; reason: string }[]
}

/**
 * GET/PATCH `/v1/preferences/` (REQ-144).
 *
 * #1202: `hide_unsupported_agent_picker` / `hide_unsupported_session_picker`
 * let a power user unmount a navbar selector the active seat cannot support
 * instead of leaving it greyed. Both default `false`. The server may surface
 * them top-level or inside the `values` bag (older rows) — read both.
 */
export interface UserPreferences {
  object: 'user_preferences'
  principal: string
  guest: boolean
  empty: boolean
  hide_unsupported_agent_picker?: boolean
  hide_unsupported_session_picker?: boolean
  operator_profile?: {
    name?: string
    timezone?: string
    about?: string
  }
  /** #1323: global operator note injected as [Operator profile]. */
  about_me?: string
  /** #1314: who can read GET /v1/activity/ (off | operator | all). */
  activity_log_visibility?: ActivityLogVisibility
  values?: Record<string, unknown>
}

/** GET/POST /v1/activity/ — operator ActivityEvent feed (#1314). */
export type ActivityLogVisibility = 'off' | 'operator' | 'all'

export interface ActivityEvent {
  id: string
  actor_type: string
  actor_id: string
  action: string
  entity_type: string
  entity_id: string
  agent_id?: string | null
  run_id?: string | null
  responsible_user_id?: string | null
  detail?: Record<string, unknown> | null
  created_at: string
}

export interface ActivityList {
  object: 'activity_list'
  items: ActivityEvent[]
  count: number
  visibility: ActivityLogVisibility
}
