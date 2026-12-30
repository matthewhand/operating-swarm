/**
 * The two-stage composer picker's state machine.
 *
 * Stage 1 lists *providers* (API gateway, CLI, remote framework, team — the
 * cross-kind rows keep their declared kind). Picking one descends to stage 2,
 * which always offers "accept the provider's default" before any specific
 * option. Esc backs out exactly one stage; back from stage 1 means close.
 * Pure and testable — the dialog component only renders what this returns.
 */
import { humanizeAgentSlug } from './humanizeSlug'
import type { ModelSearchOption } from './modelSearch'
import type { RoutingSeatKind } from './routingPath'

export type ComposerProviderKind = 'api' | 'cli' | 'remote' | 'team' | 'blueprint' | 'webgpu'

/**
 * What the picker may say about a provider before the operator commits a route.
 *
 * Deliberately three states, not a health dashboard: an existing probe either
 * answered `ok` (ready), answered with a failure or an unavailable reason
 * (unavailable), or has not produced a verdict we can stand behind (unknown).
 * `unknown` is never painted as ready — "no evidence" and "passing" are the two
 * states operators most often conflate, and the whole point of showing this is
 * to stop that.
 */
export type ComposerProviderHealth = 'ready' | 'unavailable' | 'unknown'

/** The word painted beside a provider row's health mark. */
export function composerProviderHealthLabel(
  health: ComposerProviderHealth | undefined,
): string {
  if (health === 'ready') return 'Ready'
  if (health === 'unavailable') return 'Unavailable'
  return 'Unknown'
}

/** Stage-1 row: a provider, with the default option it would apply (if any). */
export interface ComposerProviderOption {
  id: string
  label: string
  kind: ComposerProviderKind
  /** Option applied by "Use default" — undefined when the provider has none. */
  defaultOptionId?: string
  /**
   * Existing health evidence about this provider, reduced for display.
   * Absent is treated as `unknown`, never as ready: an older caller that does
   * not carry the signal has said nothing, which is not a passing check.
   */
  health?: ComposerProviderHealth
  /** The health reason in the words it arrived in, for the row's title. */
  healthDetail?: string
  /** Optional one-line detail under the label. */
  description?: string
  /**
   * The provider's option list is still loading — auto-pick must not fire on
   * a partial list (a CLI whose sessions are mid-fetch would wrongly look like
   * a one-option provider).
   */
  optionsPending?: boolean
  /**
   * The provider's option list FAILED to load, in the transport's own words.
   * Distinct from "empty" and from "still loading": an empty catalogue is an
   * answer, this is the absence of one, and they have different remedies.
   * Set only once the request has settled — while it is in flight
   * `optionsPending` is the true state and this stays unset.
   */
  optionsError?: string
}

/**
 * The name a provider row is PAINTED with, which is not always its `label`.
 *
 * A host CLI is catalogued under its product brand — `claude`, `gemini`,
 * `grok`, `codex` — and those are also the API model families the same dialog
 * offers one row away. Painted bare, the row is indistinguishable from a model,
 * which is how a brand came to read as an API model. The kind tag beside it is
 * far too quiet to settle that (a 12px uppercase tint on the far edge), so the
 * row says what it is: "Claude CLI".
 *
 * Only the CLI kind is retagged. An API gateway, a remote framework and a rig
 * already read as what they are, and a custom blueprint reads as a blueprint.
 *
 * Display-only, deliberately. `provider.id` and `provider.defaultOptionId` are
 * the routing keys the pick resolves to and the persisted binding stores, so
 * neither is touched here — and this function is applied to paint only, never
 * on the way into a pick.
 */
export function composerProviderRowLabel(provider: ComposerProviderOption): string {
  if (provider.kind !== 'cli') return provider.label
  const name = humanizeAgentSlug(provider.label).trim() || provider.label.trim()
  // A CLI whose own name already carries the word ("gemini-cli") must not read
  // "Gemini Cli CLI".
  return /\bcli\b/i.test(name) ? name : `${name} CLI`
}

/**
 * One nested row matches a case-insensitive query on its label, id, or provider.
 *
 * Shared by the stage-1 cross-stage filter, the stage-2 row builder and the
 * full-list disclosure so that "what the filter matches" has exactly one
 * definition. Three copies of this predicate already disagreed once, which is
 * how a query stopped reaching the CLI models it was supposed to find.
 */
export function composerOptionMatchesQuery(
  option: ModelSearchOption,
  query: string,
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return (
    option.label.toLowerCase().includes(q) ||
    (option.id ?? '').toLowerCase().includes(q) ||
    (option.provider ?? '').toLowerCase().includes(q)
  )
}

/**
 * The heading a nested row belongs under.
 *
 * A provider's option list is not one kind of thing: a CLI seat offers
 * resumable conversations AND probed models, the API gateway offers named
 * profiles, a custom blueprint offers blueprints and rigs. Painted as one flat
 * run they all read as a single list of "models", so a resume row, a brand row
 * and a profile row are indistinguishable at the moment the operator is
 * choosing.
 *
 * The `tag` is the honest discriminator because it is already the axis the pick
 * routes on — a session is not a model however much its id looks like one. The
 * untagged bucket is named per provider kind so the heading tells the operator
 * what they are looking at: the gateway's named Profiles, a remote's agents or
 * a rig's members as the generic Options they are.
 */
export function composerOptionGroup(
  option: ModelSearchOption,
  kind: ComposerProviderKind,
): string {
  if (option.tag === 'session') return 'Sessions'
  if (option.tag === 'model') return 'Models'
  if (option.tag === 'blueprint') return 'Blueprints'
  if (option.tag === 'team') return 'Teams'
  return kind === 'api' ? 'Profiles' : 'Options'
}

export type ComposerPickerState = {
  stage: 'providers' | 'options'
  query: string
  provider: ComposerProviderOption | null
}

/**
 * API-profile ids and CLI model ids are different namespaces. A CLI
 * seat may only offer ids its own provider exposes; an API / LiteLLM profile
 * id (e.g. `litellm/orchestration`) is foreign and would just fail at
 * `<cli> --model`. `filterCliModels` drops those foreign ids, including a
 * stale saved model that leaked from a previous API seat.
 *
 * Mirrors the backend gate in `swarm.core.model_namespace`
 * (`model_valid_for_provider`) and `cli_fusion_support.model_allowed_for_cli`,
 * kept dependency-light for the composer surfaces.
 */
export function filterCliModels(
  models: readonly string[],
  foreignModelIds: ReadonlySet<string> | null | undefined,
): string[] {
  if (!foreignModelIds || foreignModelIds.size === 0) return [...models]
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of models) {
    const id = (raw ?? '').trim()
    if (!id || seen.has(id) || foreignModelIds.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * The state a dialog opens at.
 *
 * With a `provider`, it opens at THAT provider's option stage: the composer
 * chip already knows which provider its model belongs to, so asking the
 * operator to choose the provider a second time before they can change the
 * model is the redundant step this replaces. Only the query resets — the
 * provider context is the point, and reopening must not discard it.
 *
 * Without one it opens at the providers stage, which is every caller's honest
 * starting point when there is no current provider to preserve: an unconfigured
 * seat, a provider the catalogue has not listed yet, a provider list that failed
 * to load. Those states stay usable instead of opening on a stage that would
 * be empty.
 */
export function initialComposerPickerState(
  provider?: ComposerProviderOption | null,
): ComposerPickerState {
  if (!provider) return { stage: 'providers', query: '', provider: null }
  return { stage: 'options', query: '', provider }
}

/** Stage-1 filter: case-insensitive match on label or id. */
export function filterProviders(
  providers: readonly ComposerProviderOption[],
  query: string,
): ComposerProviderOption[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...providers]
  return providers.filter(
    (p) => p.label.toLowerCase().includes(q) || p.id.toLowerCase().includes(q),
  )
}

/**
 * Cross-stage stage-1 filter: keep a provider whose *own* row matches OR whose
 * stage-2 options match.
 *
 * Without this, the picker is not searchable by the thing operators actually
 * name. Stage 1 shows providers and stage 2 shows models, so typing `gpt-4`
 * matched nothing and the dialog answered "No matches" while the API gateway
 * directly above offered `gpt-4o`. Matching a model's id or label is the only
 * way a single filter box can span both stages.
 *
 * A sibling of `filterProviders`, not a replacement: the empty query — which is
 * the state the dialog opens in — must not walk every provider's option list,
 * so it short-circuits before `getOptions` is ever called. `filterProviders`'s
 * own signature is untouched because the dialog's non-model paths and its tests
 * depend on it.
 *
 * `getOptions` is the dialog's OWN accessor, so a provider that filters foreign
 * model ids out of its stage-2 (a CLI seat dropping API/LiteLLM ids) is
 * searched over exactly the rows it would show.
 *
 * The provider row is matched on its PAINTED label, so the filter and the row
 * agree on what the operator can type: a CLI painted "Claude CLI" is findable
 * by both halves of that, not by the bare brand alone.
 */
export function filterProvidersAcrossStages(
  providers: readonly ComposerProviderOption[],
  query: string,
  getOptions: (provider: ComposerProviderOption) => readonly ModelSearchOption[],
): ComposerProviderOption[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...providers]
  return providers.filter((p) => {
    const painted = composerProviderRowLabel(p).toLowerCase()
    if (painted.includes(q) || p.id.toLowerCase().includes(q)) return true
    return getOptions(p).some((o) => composerOptionMatchesQuery(o, query))
  })
}

/**
 * Is this row something the provider would accept as a MODEL?
 *
 * The composer's model stage answers one question — which model does this seat
 * run — so it must not offer a row that is a different kind of identity that
 * merely arrived in the same list:
 *
 *  - a **session** is a conversation on that provider's own CLI. Resuming one is
 *    a real operator action, but it is not a model and a session id is not
 *    something a provider accepts as a model argument.
 *  - a **blueprint** or **team** row is a seat, not a model. Those are the
 *    provider rows themselves; offering one as a model of a provider would name
 *    a seat as an inference model.
 *
 * An untagged row is one of two genuinely different things. On the API gateway
 * it is a named LLM profile — precisely what that seat runs. On a remote it is
 * that remote's nested agent or a configured pane: the remote's OWN dimension,
 * which the remote seat offers and routes on the model axis because a legacy
 * prop carries it there. It is not an inference model, and nothing here claims
 * it is — the row keeps its own label and group heading, so the operator is
 * told what it is.
 *
 * The check is on what a row IS, never on rewriting an id, so no namespace is
 * touched here. A CLI still cannot offer an API/LiteLLM profile id
 * (`filterCliModels` owns that) and no row crosses a provider.
 */
export function composerRowIsModel(
  option: ModelSearchOption,
  kind: ComposerProviderKind,
): boolean {
  if (option.tag === 'session') return false
  if (option.tag === 'blueprint' || option.tag === 'team') return false
  if (option.tag === 'model') return true
  return kind === 'api' || kind === 'remote' || kind === 'webgpu'
}

/** The provider's rows that are models — the composer's model-stage list. */
export function composerModelOptions(
  provider: ComposerProviderOption,
  options: readonly ModelSearchOption[],
): readonly ModelSearchOption[] {
  return options.filter((option) => composerRowIsModel(option, provider.kind))
}

/**
 * The provider row this seat is bound to, or `null` when the list has none.
 *
 * The composer needs the ROW, not only its label: opening the model stage means
 * descending into that exact row, and `providerRowLabelForSeat` (the chip's
 * paint-side accessor) resolves through this so there is one definition of
 * "which row is this seat's provider".
 *
 * It never invents a row. A bare binding id with no matching row — a CLI that
 * has not been discovered, a remote whose payload has not loaded — resolves to
 * `null`, which the caller answers by opening the providers stage rather than by
 * guessing a provider and opening an empty model list.
 */
export function providerRowForSeat(
  providers: readonly ComposerProviderOption[],
  seatKind: RoutingSeatKind,
  bindingId: string,
): ComposerProviderOption | null {
  const bare = (bindingId ?? '').replace(/^(cli|remote|team):/, '')
  if (seatKind === 'api') {
    return providers.find((p) => p.kind === 'api') ?? null
  }
  if (seatKind === 'cli') {
    // Never a *different* CLI's row: an undiscovered binding names nothing.
    return providers.find((p) => p.id === `cli:${bare}`) ?? null
  }
  if (seatKind === 'remote') {
    return providers.find((p) => p.id === `remote:${bare}`) ?? null
  }
  if (seatKind === 'team') {
    return providers.find((p) => p.kind === 'team') ?? null
  }
  return null
}

/** Descend: stage 2 for the chosen provider, query reset. */
export function pickProvider(
  _state: ComposerPickerState,
  provider: ComposerProviderOption,
): ComposerPickerState {
  return { stage: 'options', query: '', provider }
}

/**
 * Descend while KEEPING the query.
 *
 * A stage-1 filter that can see models is only usable if the descend inherits
 * it: the operator types `gpt-4`, clicks the API gateway, and must arrive at
 * stage 2 already showing `gpt-4o` — not the full catalogue again, which is
 * `pickProvider`'s reset. A mouse pick from a *name* search still wants the
 * reset, so both live side by side rather than one growing a flag.
 */
export function pickProviderKeepingQuery(
  state: ComposerPickerState,
  provider: ComposerProviderOption,
): ComposerPickerState {
  return { stage: 'options', query: state.query, provider }
}

/**
 * A provider with exactly one real (non-session) option skips stage 2.
 *
 * Forcing a modal stage whose only content is one lone model row is pure
 * friction. Returns the pick to apply when the dialog should resolve
 * immediately, or ``null`` when stage 2 is worth showing. Two hard limits:
 *
 * - **0 options descends.** The "Use default" row is an explicit decision the
 *   stage-1/stage-2 contracts rely on (gateway default accept, cross-kind
 *   route), not friction to be optimized away.
 * - **Session-tagged options never auto-pick.** Picking a session is an
 *   explicit resume that must route through ``onResumeSession``;
 *   synthesizing that pick would bypass the routing and contract.
 */
export function autoPickFor(
  provider: ComposerProviderOption,
  options: readonly ModelSearchOption[],
): { provider: ComposerProviderOption; option: ModelSearchOption | null } | null {
  // Options still loading (e.g. CLI sessions fetched when the picker opens):
  // the provider may really have 2+ options — never auto-resolve on a partial
  // list.
  if (provider.optionsPending) return null
  if (options.length !== 1) return null
  if (options[0].tag === 'session') return null
  return { provider, option: options[0] }
}

/**
 * What the stage has to say when it cannot show a list.
 *
 * The composer's chip opens on the CURRENT provider's option stage, so this is
 * the first thing an operator can see after a click — and for a `cli:`/`remote:`
 * provider that is routinely a request still in flight. Before this existed the
 * stage rendered its one always-on "Use default" row and looked exactly like a
 * provider that genuinely has one option: a pending probe, a failed probe and a
 * truly empty catalogue were the same three pixels of paint.
 *
 * The four states, because they are four situations and not two:
 *  - `pending` — a request is in flight. Rows that already arrived are still
 *    shown alongside it, so a partially-loaded catalogue is not hidden.
 *  - `error` — the request settled badly. The transport's own message is the
 *    label (same precedent as the remote roster's warning: a transport error is
 *    left exactly as the backend phrased it, because an error has no single
 *    remedy to offer).
 *  - `empty` — the request succeeded and the provider really has nothing.
 *  - `no-match` — the provider has options and the query excludes them all.
 */
export type ComposerStage2Status = 'pending' | 'error' | 'empty' | 'no-match'

export interface ComposerStage2StatusRow {
  row: 'status'
  status: ComposerStage2Status
  /** Stable id, so the status row has a key and a test hook of its own. */
  id: string
  label: string
}

export type ComposerStage2Row =
  | { row: 'default'; id: string; label: string }
  | ({ row: 'option'; isDefault?: boolean } & ModelSearchOption)
  // Named rather than inlined as an intersection: `& 'pending' | & 'error' | …`
  // distributes over the union and produces four row types, none of which
  // carries the `status`/`label` fields the dialog reads.
  | ComposerStage2StatusRow

/**
 * The status the stage is in, or `null` when it has options and owes the
 * operator nothing.
 *
 * `pending` deliberately outranks `error`: a probe that is still running has
 * not failed, and a provider can carry both flags briefly while a retry is
 * scheduled. Reporting the error then would tell the operator a request is
 * broken that is about to succeed.
 */
export function composerStage2Status(
  provider: ComposerProviderOption,
  /** Options left AFTER the query filter — an unfiltered count would hide `no-match`. */
  visibleOptions: number,
  query = '',
): ComposerStage2StatusRow | null {
  const name = composerProviderRowLabel(provider)
  if (provider.optionsPending) {
    return {
      row: 'status',
      status: 'pending',
      id: `${provider.id}:status:pending`,
      label: `Loading options for ${name}…`,
    }
  }
  const failure = (provider.optionsError ?? '').trim()
  if (failure) {
    return { row: 'status', status: 'error', id: `${provider.id}:status:error`, label: failure }
  }
  if (provider.optionsError !== undefined) {
    return {
      row: 'status',
      status: 'error',
      id: `${provider.id}:status:error`,
      label: `${name}'s options could not be loaded`,
    }
  }
  if (visibleOptions > 0) return null
  const q = query.trim()
  return q
    ? {
        row: 'status',
        status: 'no-match',
        id: `${provider.id}:status:no-match`,
        label: `No matches for “${q}”`,
      }
    : {
        row: 'status',
        status: 'empty',
        id: `${provider.id}:status:empty`,
        label: `No options for ${name}`,
      }
}

/**
 * Stage-2 rows: the provider's specific options filtered by the query.
 * There is no "Use default for …" label (#2764). When `defaultOptionId`
 * matches an option, that option is marked `isDefault` and stays in its
 * own group (Sessions vs Models), so a resume is not painted as a model.
 * When it matches nothing, one accept row labeled with the provider is
 * first, and choosing it applies the declared default (`option=null`).
 *
 * At most ONE status row, and only when there is something to report — so a
 * provider with options renders exactly the rows it always did and nothing
 * downstream of this function has to learn a new row type. When it is there it
 * is LAST: it is a statement about the list, not an item in it, and a
 * partially-arrived catalogue must still show the rows that made it.
 */
export function stage2Rows(
  provider: ComposerProviderOption,
  options: readonly ModelSearchOption[],
  query = '',
): ComposerStage2Row[] {
  const specific = options.filter((o) => composerOptionMatchesQuery(o, query))
  const rows: ComposerStage2Row[] = specific.map((o) => ({
    row: 'option' as const,
    ...o,
    ...(provider.defaultOptionId && o.id === provider.defaultOptionId
      ? { isDefault: true }
      : {}),
  }))
  const status = composerStage2Status(provider, specific.length, query)
  const defaultListed = Boolean(
    provider.defaultOptionId && specific.some((o) => o.id === provider.defaultOptionId),
  )
  // An empty catalogue (not a filter miss, not a probe still running) still
  // needs an explicit accept. That row passes option=null so the caller can
  // apply the provider's declared default. The status row stays too: "no
  // options" and "you may still accept this provider" are different facts.
  if (rows.length === 0 && status?.status === 'empty') {
    rows.push({
      row: 'default',
      id: provider.defaultOptionId ?? provider.id,
      label: composerProviderRowLabel(provider),
    })
    rows.push(status)
    return rows
  }
  // The declared default is not itself a listed option. One accept row,
  // labeled with the provider, applies it. A matching option is already
  // marked isDefault and must not be duplicated. Pending, failed and
  // filtered catalogues do not grow a pick on top of their status.
  if (
    !defaultListed &&
    provider.defaultOptionId &&
    rows.length > 0 &&
    !status &&
    !query.trim()
  ) {
    rows.unshift({
      row: 'default',
      id: provider.defaultOptionId,
      label: composerProviderRowLabel(provider),
    })
  }
  if (status) rows.push(status)
  return rows
}

/**
 * Esc backs out exactly one stage. From options → providers; from providers
 * → null, which the caller maps to closing the dialog.
 */
export function backOneStage(state: ComposerPickerState): ComposerPickerState | null {
  if (state.stage === 'options') {
    return { stage: 'providers', query: '', provider: null }
  }
  return null
}
