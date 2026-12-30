/**
 * The composer picker's provider list and per-provider option sets, built from
 * the same data the seat controls already use.
 *
 * Pure: ChatPage feeds in the query payloads (LLM profiles, discovered CLIs,
 * configured remotes, team rosters) and this module shapes the two-stage
 * workflow's inputs. No hardcoded stubs — an empty payload yields no rows.
 */
import type { ComposerProviderHealth, ComposerProviderOption } from './composerPicker'
import { isApiNamespaceProfile } from './cliAgentContext'
import { isCategorizerProfile, type LlmModelType } from './llmProfiles'
import { humanizeAgentSlug } from './humanizeSlug'
import type { ModelSearchOption } from './modelSearch'
import type { LlmProfileHealth } from './api/types'

export interface ComposerApiSource {
  /** LLM profiles as the API seat already lists them. */
  profiles?: ReadonlyArray<{
    id: string
    label: string
    /** `chat` / `categorizer`; absent ⇒ chat. */
    modelType?: LlmModelType | string
    ownedBy?: string
    /**
     * Model namespace of the profile row (`api` / `cli` / `remote`), and the
     * older `source` marker (`config` vs `cli` / `remote` / `list_models`).
     *
     * `/v1/llm-profiles/` returns connected CLIs and their live model lists
     * ALONGSIDE the API profiles, so a gateway built from the unfiltered
     * payload lists a CLI's models as though the API gateway served them —
     * the "CLI/remotes mashed in with the API models" defect. Without this
     * field there is nothing left downstream to tell the two apart, which is
     * why the filter below is not optional bookkeeping.
     */
    namespace?: string
    source?: string
    /**
     * #1831 existing connection health. Present on the stored record row and
     * absent on the extra per-model catalog rows, exactly as the API sends it.
     * The picker reads it as evidence for `ready` / `unavailable` / `unknown`
     * and never re-probes.
     */
    health?: LlmProfileHealth
    /** #1817 `false` means deliberately switched off, not merely unprobed. */
    enabled?: boolean
    /** #1817 the operator-facing "why is this not offered" sentence. */
    unavailableReason?: string
  }>
  defaultProfileId?: string
}

export interface ComposerCliSource {
  /** A CLI discovered on the host (discoveredClis / cli-agents payload). */
  name: string
  /**
   * Resumable sessions for that CLI (sessions + recents, deduped, newest
   * first). Offered as `session`-tagged stage-2 rows; picking one resumes that
   * conversation. Optional — a CLI without the payload offers no session rows
   * (honest, no stubs).
   */
  sessions?: ReadonlyArray<{ id: string; label: string }>
  /** Probed models for the CLI — offered as model-dimension rows. */
  models?: readonly string[]
  /**
   * The sessions/models payload is still loading: auto-pick must not resolve
   * on a partial option list.
   */
  optionsPending?: boolean
  /**
   * The sessions/models probe settled badly, in the transport's own words.
   * Distinct from "still loading" and from "this CLI really has no models":
   * all three reached the picker as the same empty list.
   */
  optionsError?: string
}

export interface ComposerRemoteSource {
  id: string
  label: string
  /** The remote's agent bots. */
  agents?: ReadonlyArray<{ id: string; label: string }>
  defaultAgentId?: string
  /** Agent list still loading — suppresses auto-pick. */
  optionsPending?: boolean
  /**
   * The remote's roster request settled badly, in the transport's own words.
   * Same distinction as a CLI's: in flight, failed and genuinely empty are
   * three different answers and the stage has to be able to say which.
   */
  optionsError?: string
  /**
   * The existing remote-health verdict (`lib/remoteHealth`), carried in rather
   * than read here so this module stays pure and a poll can drive the row's
   * paint. `pending` is genuinely unknown — it is not evidence of health.
   */
  health?: 'pending' | 'ok' | 'failed' | 'unconfigured'
  /**
   * The remote's configured Herdr panes (GET /v1/herdr-agents/), offered as
   * stage-2 rows after any explicit agents. Picking one lands in
   * `?session=<name>`.
   */
  herdrAgents?: ReadonlyArray<{ id: number | string; name: string }>
}

export interface ComposerTeamSource {
  id: string
  label: string
  /** Team roster members. */
  members?: ReadonlyArray<{ id: string; label: string }>
  defaultMemberId?: string
}

export interface ComposerBlueprintSource {
  id: string
  label: string
  description?: string
}

/**
 * Opt-in client-side WebGPU provider. Never populated unless the `webgpu`
 * experiment is enabled, and never server-routed. Omit it entirely to
 * guarantee the row is absent (the default for every existing caller).
 */
export interface ComposerWebGpuSource {
  models?: ReadonlyArray<{ id: string; label: string }>
  defaultModelId?: string
}

export interface ComposerSources {
  api?: ComposerApiSource
  clis?: readonly ComposerCliSource[]
  remotes?: readonly ComposerRemoteSource[]
  teams?: readonly ComposerTeamSource[]
  blueprints?: readonly ComposerBlueprintSource[]
  webgpu?: ComposerWebGpuSource
}

/**
 * The API provider's stage-2 rows. A System1 categorizer answers a gate, not
 * chat tokens, so it is dropped here: the composer picker is a chat surface and
 * must never offer a gate as a model. The same filter guards the "Use default"
 * row, which must not silently resolve to a gate either.
 *
 * A row in ANOTHER namespace is dropped for the same reason and a stronger
 * one. `/v1/llm-profiles/` returns the connected CLIs and remotes alongside the
 * API profiles, so an unfiltered gateway offers `codex`'s probed models and
 * `hermes`' agents as API rows — rows that would be sent to the API gateway,
 * which does not serve them. `isApiNamespaceProfile` is the existing namespace
 * predicate (the API seat's own profile list already gates on it), reused
 * rather than re-derived so the composer picker and the flat API control agree
 * on what an API profile is.
 *
 * A row that declares no namespace at all is kept: that is an older server
 * that never shipped the marker, and dropping its profiles would empty the
 * gateway outright.
 */
function chatApiProfiles(source: ComposerApiSource | undefined) {
  const rows = source?.profiles ?? []
  return rows.filter(
    (row) =>
      !isCategorizerProfile({ model_type: row.modelType, owned_by: row.ownedBy }) &&
      isApiNamespaceProfile({ namespace: row.namespace, source: row.source }),
  )
}

function chatDefaultProfileId(source: ComposerApiSource | undefined): string | undefined {
  const rows = chatApiProfiles(source)
  const declared = source?.defaultProfileId
  if (declared && rows.some((row) => row.id === declared)) return declared
  return rows[0]?.id
}

/**
 * The gateway's health, from the profile rows the composer already receives.
 *
 * A gateway is one provider in front of many connections, so its verdict is the
 * aggregate an operator would make: it is ready when a chat connection's last
 * check actually succeeded, unavailable when no chat connection can take work
 * (none connected, all switched off, or the last check failed), and unknown
 * when there is a connection but no verdict yet — `not_checked`, `stale`, or a
 * server old enough to omit health entirely. Unknown is not painted ready.
 */
function apiProviderHealth(source: ComposerApiSource | undefined): {
  health: ComposerProviderHealth
  healthDetail?: string
} {
  const rows = chatApiProfiles(source)
  if (rows.length === 0) {
    return { health: 'unavailable', healthDetail: 'No chat models connected' }
  }
  const usable = rows.filter(
    (row) => row.enabled !== false && !(row.unavailableReason ?? '').trim(),
  )
  if (usable.length === 0) {
    return { health: 'unavailable', healthDetail: 'Every chat connection is unavailable' }
  }
  if (usable.some((row) => row.health?.state === 'ok')) return { health: 'ready' }
  if (usable.every((row) => row.health?.state === 'error')) {
    return { health: 'unavailable', healthDetail: 'The last connection check failed' }
  }
  // `warn` is a partial answer — not a failure that withdraws the connection,
  // and not a passing check. It reads unknown until something says otherwise.
  return { health: 'unknown' }
}

/**
 * A remote's health from the existing verdict, never from its roster query.
 *
 * A roster request that settled badly does make the remote unusable for a pick,
 * so it is unavailable; a roster that is merely in flight says nothing either
 * way and leaves the health verdict to the probe. `unconfigured` is unavailable
 * rather than unknown because there is no instance behind the row to reach.
 */
function remoteProviderHealth(remote: ComposerRemoteSource): {
  health: ComposerProviderHealth
  healthDetail?: string
} {
  if (remote.optionsError !== undefined) {
    return { health: 'unavailable', healthDetail: remote.optionsError }
  }
  if (remote.health === 'ok') return { health: 'ready' }
  if (remote.health === 'failed') {
    return { health: 'unavailable', healthDetail: 'Last health check failed' }
  }
  if (remote.health === 'unconfigured') {
    return { health: 'unavailable', healthDetail: 'No instance is configured' }
  }
  return { health: 'unknown' }
}

/** Stage-1 rows, in a stable kind order: api, cli, remote, blueprint. */
export function buildComposerProviders(sources: ComposerSources): ComposerProviderOption[] {
  const rows: ComposerProviderOption[] = []
  if (sources.api) {
    const chatProfiles = chatApiProfiles(sources.api)
    rows.push({
      id: 'api',
      label: 'API gateway',
      kind: 'api',
      defaultOptionId: chatDefaultProfileId(sources.api),
      description: chatProfiles.length ? 'LLM profiles' : 'No chat models connected',
      ...apiProviderHealth(sources.api),
    })
  }
  for (const cli of sources.clis ?? []) {
    rows.push({
      id: `cli:${cli.name}`,
      label: cli.name,
      kind: 'cli',
      // "Use default" always selects the CLI itself — never a session
      // id (sessions are an explicit stage-2 pick).
      defaultOptionId: cli.name,
      description: cli.sessions?.length
        ? `${cli.sessions.length} session(s)`
        : cli.models?.length
          ? `${cli.models.length} model(s)`
          : undefined,
      // A CLI has no health probe of its own here. A settled options failure is
      // evidence it cannot serve this pick; anything else is unknown, not ready.
      ...(cli.optionsError !== undefined
        ? { health: 'unavailable' as const, healthDetail: cli.optionsError }
        : { health: 'unknown' as const }),
      ...(cli.optionsPending ? { optionsPending: true } : {}),
      // The settled-failure flag, carried through beside the pending one. A
      // provider that answered badly must stay distinguishable from one that
      // answered "nothing", all the way into the stage that shows it.
      ...(cli.optionsError !== undefined ? { optionsError: cli.optionsError } : {}),
    })
  }
  for (const remote of sources.remotes ?? []) {
    rows.push({
      id: `remote:${remote.id}`,
      // #1752: the operator's name for the instance, including their `(dev)` suffix.
      // The fallback is the same last resort the api branch above uses
      // (`composerSources.labelFallback.test.ts`): a whitespace-only label is truthy,
      // survives the `||`, and paints a provider row with an id and no visible name.
      // The remote id is the routing key, so it is the right thing to print when the
      // name says nothing — and it keeps two instances of one kind distinguishable.
      label: remote.label?.trim() || remote.id,
      kind: 'remote',
      defaultOptionId: remote.defaultAgentId,
      description: remote.agents?.length ? `${remote.agents.length} agent(s)` : undefined,
      ...remoteProviderHealth(remote),
      ...(remote.optionsPending ? { optionsPending: true } : {}),
      ...(remote.optionsError !== undefined ? { optionsError: remote.optionsError } : {}),
    })
  }
  // Group custom blueprints and teams under a single 'Custom Blueprint' provider
  const customBlueprints = sources.blueprints ?? []
  const customTeams = sources.teams ?? []
  const blueprintCount = customBlueprints.length
  const teamCount = customTeams.length
  if (blueprintCount > 0 || teamCount > 0) {
    const descParts: string[] = []
    if (blueprintCount > 0) {
      descParts.push(`${blueprintCount} blueprint${blueprintCount === 1 ? '' : 's'}`)
    }
    if (teamCount > 0) {
      descParts.push(`${teamCount} rig${teamCount === 1 ? '' : 's'}`)
    }
    rows.push({
      id: 'custom_blueprint',
      label: 'Custom Blueprint',
      kind: 'blueprint',
      defaultOptionId: customBlueprints[0]?.id ?? customTeams[0]?.id,
      description: descParts.join(', '),
      // Blueprints and teams carry no probe, so there is no verdict to paint.
      health: 'unknown',
    })
  }
  // Client-side WebGPU provider — only present when the caller passes
  // a source (which it must gate behind the experimental flag). It stays last
  // so it never reorders the server-side providers.
  if (sources.webgpu) {
    rows.push({
      id: 'webgpu',
      label: 'WebGPU (in-browser)',
      kind: 'webgpu',
      defaultOptionId: sources.webgpu.defaultModelId,
      description: 'Runs in this browser tab',
      // Local to this tab and never probed; claiming ready would be invented.
      health: 'unknown',
    })
  }
  return rows
}

/** Stage-2 options for one provider, drawn from the same live payload. */
export function composerOptionsForProvider(
  sources: ComposerSources,
  provider: ComposerProviderOption,
): ModelSearchOption[] {
  if (provider.kind === 'api') {
    // The `label` is what the operator reads, and the catalog's label field is
    // the slug more often than not, so it goes through `humanizeAgentSlug`.
    // That is deliberately conservative — lowercase slug-shaped input only — so
    // `CoS`, `Hermes` and anything spaced or mixed-case passes through. The
    // `id` is the routing key the pick resolves to and is never touched.
    //
    // A label that humanises to NOTHING falls back to the id rather than
    // painting a blank row. The stage-2 row has no other label to reach for, so
    // an empty one is a gap in the list and an option with no accessible name —
    // strictly worse than the slug it replaced. The whitespace-only case is the
    // realistic route: the catalog maps `p.name || p.id`, and `"   "` is truthy
    // enough to survive that `||` and then humanise away.
    return chatApiProfiles(sources.api).map((p) => ({
      id: p.id,
      label: humanizeAgentSlug(p.label) || p.id,
    }))
  }
  if (provider.kind === 'cli') {
    const name = provider.id.slice('cli:'.length)
    const cli = (sources.clis ?? []).find((c) => c.name === name)
    return [
      // Resumable sessions first, then probed models — each tagged so
      // the pick resolves on the right dimension.
      ...(cli?.sessions ?? []).map((s) => ({ id: s.id, label: s.label, tag: 'session' as const })),
      ...(cli?.models ?? []).map((m) => ({ id: m, label: m, tag: 'model' as const })),
    ]
  }
  if (provider.kind === 'remote') {
    const id = provider.id.slice('remote:'.length)
    const remote = (sources.remotes ?? []).find((r) => r.id === id)
    return [
      // The remote's nested agents are its OWN dimension, not inference models,
      // and they stay untagged so they are neither claimed as models nor
      // filed under another bucket — `remoteOptionLabel` already paints them
      // as agents.
      ...(remote?.agents ?? []).map((a) => ({ id: a.id, label: a.label })),
      // Configured herdr panes trail explicit agent bots. They are tagged
      // `session` because that is what they are: a pane pick lands in
      // `?session=<name>`, so the model stage must not offer one as a model,
      // while provider selection still lists it where it is resumable.
      ...(remote?.herdrAgents ?? []).map((h) => ({
        id: h.name,
        label: h.name,
        tag: 'session' as const,
      })),
    ]
  }
  if (provider.kind === 'webgpu') {
    // Stage-2 rows are the browser-runnable models. An empty catalogue
    // yields no rows (honest — no invented models).
    return (sources.webgpu?.models ?? []).map((m) => ({
      id: m.id,
      label: m.label,
      tag: 'model' as const,
    }))
  }
  if (provider.kind === 'blueprint' || provider.id === 'custom_blueprint') {
    const options: ModelSearchOption[] = []
    for (const b of sources.blueprints ?? []) {
      options.push({
        id: b.id,
        label: b.label,
        description: b.description,
        tag: 'blueprint',
        kind: 'blueprint',
      })
    }
    for (const t of sources.teams ?? []) {
      options.push({
        id: t.id,
        label: t.label,
        tag: 'team',
        kind: 'team',
      })
    }
    return options
  }
  if (provider.kind === 'team') {
    const id = provider.id.replace(/^team:/, '')
    const team = (sources.teams ?? []).find((t) => t.id === id)
    return (team?.members ?? []).map((m) => ({ id: m.id, label: m.label }))
  }
  return []
}
