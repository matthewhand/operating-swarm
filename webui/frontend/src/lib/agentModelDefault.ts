/**
 * One function that answers "which model does this agent use?", and the three
 * client stores that used to answer it independently.
 *
 * The problem: a per-agent default model had **no** server-side home and three
 * competing browser stores —
 *
 * 1. `agentSettings.ts` — the `api` field of the `swarm_agent_dropdowns` bag,
 *    mirrored into the `agent_llm_profiles` localStorage key.
 * 2. `agent-store.ts` — `llmProfileByAgent` under `agent_llm_profiles`.
 * 3. `agentEdits.ts` — `llmOverride` / `profileOverride` (and the `llm:` seat
 *    of `inferenceList`).
 *
 * Two browsers gave two answers, and "the default" was whichever dropdown was
 * picked last. The server-side home is now
 * `default_model_provider` / `default_model` on
 * `GET`/`PATCH /v1/agents/<id>/settings/`, resolved by
 * `swarm.core.agent_model_default`. This module is the client mirror of that
 * ladder, and the three stores are read here **once** rather than by their own
 * readers.
 *
 * Precedence, most specific first — the same order as the server's
 * `MODEL_SOURCES`, with the two editor-local stores named separately so a UI
 * can say where a value came from:
 *
 * | source         | where it came from                                  |
 * | -------------- | --------------------------------------------------- |
 * | `agent`        | the server home (`default_model` / provider)         |
 * | `dropdown`     | store 1, `swarm_agent_dropdowns`                      |
 * | `store`        | store 2, `agent-store.llmProfileByAgent`              |
 * | `edits`        | store 3, `agentEdits` (`llmOverride`/`profileOverride`/inference `llm:` seat) |
 * | `installation` | `llm-profiles.default_llm_profile`                    |
 * | `unset`        | nothing configured                                    |
 *
 * Why `dropdown` before `store`: they are the same localStorage key, and the
 * dropdown bag is the normalised, server-reconciled view of it — it is written
 * back from the preferences row on hydrate. `store` writes the raw record
 * wholesale with no such reconciliation, so its map can be stale for any agent
 * another surface wrote. `edits` ranks last of the three because it is a
 * fallback consulted only by `loadInferenceList`, and its `inferenceList` is a
 * *richer* shape (an ordered multi-seat list) that a single model must never
 * overwrite — see `writeAgentModelDefault`.
 *
 * `explicit` is the whole point of naming the source: "inherits the provider
 * default" and "the operator chose this" are different states, and a picker
 * that cannot tell them apart presents a fallback with the confidence of a
 * choice.
 *
 * Pure module: no network, no storage, no store imports. `readAgentModelDefault`
 * and `writeAgentModelDefault` live in `agentModelStore.ts` so this stays
 * testable without a DOM, and so nothing here can import back into
 * `agentSettings.ts`.
 */

export const AGENT_MODEL_DEFAULT_SOURCES = [
  'agent',
  'dropdown',
  'store',
  'edits',
  'installation',
  'unset',
] as const

export type AgentModelDefaultSource = (typeof AGENT_MODEL_DEFAULT_SOURCES)[number]

export interface AgentModelDefault {
  /** Provider id, or `''` when the source named only a model. */
  provider: string
  /** Model / LLM-profile id. Empty only for `unset`. */
  model: string
  /** Which rung answered. Never inferred by a caller. */
  source: AgentModelDefaultSource
  /** True only for `agent` — the agent's own declared default. */
  explicit: boolean
}

export const UNSET_AGENT_MODEL_DEFAULT: AgentModelDefault = {
  provider: '',
  model: '',
  source: 'unset',
  explicit: false,
}

/** One entry of an ordered inference list (`llm:` / `cli:` / `remote:`). */
export interface AgentModelDefaultSeat {
  id?: string
  kind?: string
}

/** One store's contribution. All fields optional; absent means "no value". */
export interface AgentModelDefaultRungs {
  /** The server home: `default_model_provider` / `default_model`. */
  agent?: { provider?: string | null; model?: string | null } | null
  /** Store 1 — the `api` field of the `swarm_agent_dropdowns` bag. */
  dropdown?: { api?: string | null } | null
  /** Store 2 — `agent-store.llmProfileByAgent[agentId]`. */
  store?: string | null
  /** Store 3 — `agentEdits`. `seats` is the ordered inference list. */
  edits?: {
    seats?: ReadonlyArray<AgentModelDefaultSeat> | null
    profileOverride?: string | null
    llmOverride?: string | null
  } | null
  /** `GET /v1/llm-profiles/` → `default_llm_profile`. */
  installationDefault?: string | null
}

function text(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** The first `llm:` seat of an ordered inference list, or `''`. */
function llmSeatModel(seats: ReadonlyArray<AgentModelDefaultSeat> | null | undefined): string {
  if (!Array.isArray(seats)) return ''
  for (const seat of seats) {
    if (!seat || text(seat.kind).toLowerCase() !== 'llm') continue
    const id = text(seat.id)
    if (id) return id
  }
  return ''
}

/**
 * Walk the rungs most-specific-first and stop at the first that names a model.
 *
 * A rung that names a provider with no model is reported as unset **and** the
 * walk continues: the server side refuses to *store* that pair
 * (`validate_agent_default`), so reaching it here means a hand-edited row, and
 * falling through to the installation default is strictly more useful than
 * answering with a provider that routes nowhere. The server's own specificity
 * rule — an explicit-but-unresolved default keeps its rung and is reported —
 * applies to an explicit *model*, not to a half-written pair.
 */
export function resolveAgentModelDefault(rungs: AgentModelDefaultRungs): AgentModelDefault {
  const agentProvider = text(rungs.agent?.provider)
  const agentModel = text(rungs.agent?.model)
  if (agentModel) {
    return { provider: agentProvider, model: agentModel, source: 'agent', explicit: true }
  }

  const dropdownModel = text(rungs.dropdown?.api)
  if (dropdownModel) {
    return { provider: '', model: dropdownModel, source: 'dropdown', explicit: false }
  }

  const storeModel = text(rungs.store)
  if (storeModel) {
    return { provider: '', model: storeModel, source: 'store', explicit: false }
  }

  const edits = rungs.edits ?? null
  const editsModel =
    llmSeatModel(edits?.seats) || text(edits?.profileOverride) || text(edits?.llmOverride)
  if (editsModel) {
    return { provider: '', model: editsModel, source: 'edits', explicit: false }
  }

  const installationModel = text(rungs.installationDefault)
  if (installationModel) {
    return { provider: '', model: installationModel, source: 'installation', explicit: false }
  }

  return { ...UNSET_AGENT_MODEL_DEFAULT }
}
