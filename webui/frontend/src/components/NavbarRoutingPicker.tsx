/**
 * Universal routing picker (REQ-906 / #504, supersedes the REQ-200 flyouts).
 *
 * One surface for every seat kind: the routing pills open the shared search
 * palette — scoped by default to the seat kind and current selection (visible
 * chip), with the scope removable to reveal all configured options. CLI models
 * and remote nested agents render as a second palette group instead of a
 * nested flyout; the desktop flyout/sheet menus are retired.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { truncatePillLabel } from '../lib/routingPillLabel'
import { providerChipFace } from '../lib/providerChipFace'
import { useViewportTier } from '../lib/responsivePrefs'
import ModelSearchPalette, { type ModelSearchOption } from './ModelSearchPalette'
import { openSettingsSheet } from './settings/kernel'
import { retryRemoteHealth } from "../lib/remoteHealth"
import ComposerPickerDialog from './ComposerPickerDialog'
import type { ComposerProviderOption } from '../lib/composerPicker'
import { composerModelOptions, filterCliModels, providerRowForSeat } from '../lib/composerPicker'
import { canonicalSeatTargetId, seatPickKindForTarget } from '../lib/seatRouting'
import { getProviderIcon } from '../lib/providerIcons'
import { useVendorCatalog } from '../lib/providerVendors'
import { isOpaqueRemoteAgentId } from '../lib/remoteAgentLabels'
import { emptyArray } from '../lib/stableEmpty'
import {
  capabilityDelta,
  capabilitySideFromDirectory,
  type SeatCapabilityDirectory,
} from '../lib/seatRouting'
import {
  displayableModels,
  familyHasEffort,
  groupModelsByFamily,
  isHiddenRoutingLabel,
  joinRoutingPath,
  resolveComposedModel,
  routingFaceParts,
  routingPathFromSelection,
  type EffortToken,
  type RoutingDimension,
  type RoutingPath,
  type RoutingSeatKind,
} from '../lib/routingPath'

export interface RoutingAgentOption {
  id: string
  label: string
  /** #504: declared seat kind of the option — cross-kind picks navigate. */
  kind?: RoutingSeatKind | 'team'
}

/**
 * The closed pill's accessible name, which must CONTAIN the text it paints.
 *
 * The pill is model-first (see `leafLabel`): the pixels read the most specific
 * bound entity. The name used to be the bare group name — the seat kind — so a
 * screen reader announced "API, button, collapsed" while the visible label
 * said `claude-sonnet-4-5`. That is a WCAG 2.5.3 (Label in Name) failure and a
 * 4.1.2 (Name, Role, Value) one: the two names disagree outright.
 *
 * Putting the leaf first and the group name second satisfies 2.5.3 and keeps
 * the group name, which the button's own `aria-label` used to be the only
 * carrier of. The group name also stays verbatim on the wrapping
 * `os-routing-face` `role="group"`, so the seat kind is announced twice at
 * most and never zero times.
 *
 * The truncation runs on the visible string, not the raw one: the painted
 * label is what the operator reads, so that is what the name must carry.
 */
export function routingPillAccessibleName(visibleLabel: string, groupLabel: string): string {
  const visible = truncatePillLabel(visibleLabel)
  if (!groupLabel) return visible
  if (!visible || visible === groupLabel) return groupLabel
  return `${visible} - ${groupLabel}`
}

/**
 * #1812 — the chip paints TWO segments (the provider label, plus the bound
 * agent/model), so its accessible name has to contain BOTH or WCAG 2.5.3 breaks
 * on whichever one it omits. No truncation here: unlike the painted label this
 * is never rendered, and cutting it would drop the segment a screen reader
 * needs. Falls back to the group name when nothing is bound.
 */
/**
 * The chip's accessible name, which must CONTAIN every piece of text it paints
 * (WCAG 2.5.3 Label in Name) and must also name the provider, whose word is
 * carried by an icon rather than painted beside the model.
 *
 * The provider segment is passed whether or not it is painted, because a brand
 * icon is not a name: without it the control announces only the model and the
 * seat's provider becomes unnameable to a screen reader on exactly the face
 * where it stopped being spelled out. When the provider word IS painted the two
 * agree and nothing is duplicated; when it is not, the name gains the segment
 * the pixels left out.
 *
 * No truncation here, unlike the painted label: this is never rendered, and
 * cutting it would drop a segment a screen reader needs.
 */
export function routingChipAccessibleName(
  providerName: string,
  secondaryText: string,
  groupLabel: string,
): string {
  const visible = [providerName, secondaryText].filter(Boolean).join(' · ')
  if (!visible || visible === groupLabel) return groupLabel
  return groupLabel ? `${visible} - ${groupLabel}` : visible
}

export interface RoutingFooterAction {
  id: string
  label: string
  onSelect: () => void
}

export interface RoutingPathChange {
  changed: RoutingDimension
  agent: string
  model: string
  modelBase: string
  effort: EffortToken | null
  previous: RoutingPath
  /** #1324 — set when the operator acknowledged a capability-loss warning. */
  capabilityWarning?: string
}

export interface NavbarRoutingPickerProps {
  seatKind: RoutingSeatKind
  agents: RoutingAgentOption[]
  selectedAgent: string
  models: string[]
  selectedModel: string
  /**
   * #1317: ``company`` or ``fallback`` when the pill is showing the
   * auto-applied Company route. Empty when the operator picked a model.
   * Never used to switch the seat.
   */
  companyRouteSource?: string
  /** Nested options with labels (OpenMousBot bots, etc.). Ids feed `models`. */
  modelOptions?: RoutingAgentOption[]
  modelWarning?: string | null
  /**
   * #1356 — API/LiteLLM profile ids, which belong to a different namespace
   * than CLI model ids. A CLI seat never offers them (they would fail at
   * `<cli> --model`); they are filtered out of the model list.
   */
  foreignModelIds?: readonly string[]
  /** #494: machine-readable remedy stamped by the backend (REQ-890 taxonomy).
   * When present, the warning renders with a "Fix in Settings" link. */
  modelWarningAction?: {
    kind: 'settings'
    section: 'remotes'
    remote?: string
    field?: string
  } | null
  preferredEffort?: string
  onChange: (next: RoutingPathChange) => void
  footerAction?: RoutingFooterAction
  placeholder?: string
  /** Highlight this id as the default profile in the API model palette (#281). */
  defaultAgent?: string
  /** #504: every configured option across kinds — what "show all" reveals. */
  allAgents?: RoutingAgentOption[]
  /**
   * The full provider label the closed chip names when nothing is bound beside
   * it. Defaults to the matching row of the composer provider list, so the
   * chip always names the row its own picker would select.
   */
  providerLabel?: string
  /** #504: cross-kind navigation (agent ≠ navigation doctrine, #502). */
  /** #804: `detail.apiModel` carries a gateway-profile pick so the api_agent
   * landing can apply it as the profile (model dimension). */
  onNavigateAgent?: (
    agentId: string,
    kind?: RoutingSeatKind | 'team',
    detail?: { apiModel?: string },
  ) => void
  /** REQ-870: the CLI model probe is in flight (palette Loading state). */
  loading?: boolean
  /**
   * #681: opt-in two-stage workflow — the pill opens the ComposerPickerDialog
   * (stage 1 providers, stage 2 accept-default/choose) instead of the flat
   * palette. Picks resolve through the same pickAgent/pickModel semantics.
   */
  twoStage?: {
    providers: readonly ComposerProviderOption[]
    getProviderOptions: (
      provider: ComposerProviderOption,
    ) => readonly ModelSearchOption[]
    /**
     * Stage 1 only: a provider row resolves the provider itself
     * (`onPick(provider, null)`) in one click, and the "Show full list"
     * disclosure goes with it. The composer does NOT opt in — it opens on the
     * current provider's models instead — so this is for a caller whose control
     * genuinely is a provider select.
     */
    providerOnly?: boolean
    /** Apply a model of another CLI together with its engine on the same seat. */
    switchCliWithModel?: boolean
    /**
     * #711: resuming a CLI conversation is a third dimension — neither an
     * agent pick nor a model pick. Session-tagged rows route here.
     */
    onResumeSession?: (sessionId: string) => void
    /**
     * #1288: the client-side WebGPU provider is not a server seat. A pick
     * activates the tab-local seat via this callback (model id), and every
     * normal routing pick clears it (`null`) — the active agent seat and
     * `blueprint_id` are never touched.
     */
    onSelectClientProvider?: (modelId: string | null) => void
  }
  /**
   * #711: fired once when the two-stage dialog opens (not on descend), so
   * callers can defer-fetch the payloads stage 2 needs (cli-sessions).
   */
  onTwoStageOpen?: () => void
  /**
   * #899: a cross-kind API-profile pick is a PROVIDER reconfiguration for the
   * current seat, not a seat jump. When provided, the pick routes here (the
   * seat keeps its identity); the legacy seat-jump fallback only fires when
   * this callback is absent.
   */
  onProviderReconfigure?: (profile: string, detail?: { capabilityWarning?: string }) => void
  /**
   * #1324 — declared seat directory (`GET /v1/capabilities/seats/`). When a
   * pick drops capabilities, the picker names the loss and waits for
   * acknowledgment before `onChange` / navigate / reconfigure.
   */
  capabilityCatalog?: SeatCapabilityDirectory | null
  /** Fired on acknowledgment, immediately before the switch is applied. */
  onEngineSwitchWarning?: (warning: string) => void
  'aria-label'?: string
  multiSelect?: boolean
  selectedIds?: readonly string[]
  onToggleSelect?: (model: ModelSearchOption) => void
  /**
   * Team roster count and Select all / Solo. Only the team seat sets this.
   * Model and provider pickers leave it unset.
   */
  memberRoster?: {
    selected: number
    total: number
    selectAllDisabled?: boolean
    soloDisabled?: boolean
    countLabel: string
    onSelectAll: () => void
    onSolo: (highlightedId: string | undefined) => void
  }
}

export function NavbarRoutingPicker({
  seatKind,
  agents,
  selectedAgent,
  models,
  selectedModel,
  companyRouteSource,
  modelOptions,
  modelWarning,
  modelWarningAction,
  foreignModelIds,
  preferredEffort,
  onChange,
  footerAction,
  placeholder,
  defaultAgent,
  allAgents,
  providerLabel: providerLabelProp,
  twoStage,
  onTwoStageOpen,
  onNavigateAgent,
  onProviderReconfigure,
  capabilityCatalog,
  onEngineSwitchWarning,
  loading = false,
  'aria-label': ariaLabel,
  multiSelect = false,
  selectedIds,
  onToggleSelect,
  memberRoster,
}: NavbarRoutingPickerProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  // #1827 the vendor marks on this pill and in the dialog come from the
  // backend catalogue. No list here, and none guessed from a model string.
  const vendorCatalog = useVendorCatalog()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const pendingSwitchRef = useRef<{ warning: string; commit: () => void } | null>(null)
  const [pendingWarning, setPendingWarning] = useState<string | null>(null)
  // #1231: the #770 drag-resize grip is retired — the pill caps its label at
  // 32 chars with ellipsis and the full path lives on the tooltip.

  const resolvedModels = useMemo(() => {
    // #1356: a CLI seat only offers ids its own provider exposes — API /
    // LiteLLM profile ids are filtered out (different namespace). API seats
    // keep sourcing from the API profile list unchanged.
    const allowed =
      seatKind === 'cli'
        ? filterCliModels(models, new Set(foreignModelIds ?? []))
        : models
    if (allowed.length > 0) return allowed
    const fallback = (modelOptions ?? []).map((row) => row.id)
    return seatKind === 'cli' ? filterCliModels(fallback, new Set(foreignModelIds ?? [])) : fallback
  }, [models, modelOptions, seatKind, foreignModelIds])
  const modelLabelById = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of modelOptions ?? []) {
      if (row.id) map.set(row.id, row.label || row.id)
    }
    return map
  }, [modelOptions])

  const path = useMemo(() => {
    const raw = routingPathFromSelection({
      agent: selectedAgent,
      model: selectedModel,
      effort: preferredEffort,
    })
    // Remote nested agents (OMB bots) must not default to the first listed
    // specialist — empty selection stays empty (#102).
    if (seatKind === 'remote' || (modelOptions && modelOptions.length > 0)) {
      return raw
    }
    if (
      !raw.model ||
      isHiddenRoutingLabel(raw.model) ||
      isHiddenRoutingLabel(raw.modelBase)
    ) {
      const resolved = resolveComposedModel(resolvedModels, '', preferredEffort)
      if (!resolved) return { ...raw, model: '', modelBase: '', effort: null }
      return {
        ...raw,
        model: resolved.model,
        modelBase: resolved.modelBase,
        effort: resolved.effort,
      }
    }
    return raw
  }, [selectedAgent, selectedModel, preferredEffort, resolvedModels, seatKind, modelOptions])

  const selectedModels = useMemo(() => displayableModels(resolvedModels), [resolvedModels])
  const selectedFamilies = useMemo(
    () => groupModelsByFamily(selectedModels),
    [selectedModels],
  )
  const faceParts = useMemo(
    () => routingFaceParts(path, selectedModels),
    [path, selectedModels],
  )
  const joined = useMemo(() => {
    // #743: specific-first — the pill truncates on the right, so the exact
    // model/agent must lead and the generic provider clips, never vice versa.
    // routingFaceParts returns [agent, model?, effort?]; display it inverted.
    if (faceParts.length >= 2) {
      return joinRoutingPath([faceParts[1], faceParts[0], ...faceParts.slice(2)])
    }
    return joinRoutingPath(faceParts)
  }, [faceParts])
  // CLI seats always expose the model pill so its label can show the probed
  // model even before anything is chosen (REQ-870).
  const showModel =
    seatKind === 'cli' ||
    seatKind === 'remote' ||
    selectedFamilies.length > 0
  const selectedFamily = selectedFamilies.find((row) => row.base === path.modelBase)
  const showEffort = Boolean(selectedFamily && familyHasEffort(selectedFamily))
  const agentLabel =
    (multiSelect && selectedAgent && selectedAgent.includes(',')
      ? selectedAgent
          .split(',')
          .map((id) => agents.find((r) => r.id === id.trim())?.label || id.trim())
          .join(', ')
      : agents.find((row) => row.id === selectedAgent)?.label) ||
    selectedAgent ||
    placeholder ||
    (seatKind === 'remote' ? 'Remote' : seatKind === 'team' ? 'Team' : 'Agent')
  // Backstop: a machine handle is never painted, whatever a caller hands us.
  // The mapper already spells an id-only remote row out (`run_4711` →
  // `Agent 4711`), so this is the second line — it exists so a payload shape
  // that bypasses the mapper cannot put `run_4711` on the composer's most-read
  // surface.
  //
  // Applied to the RESOLVED label, not to one lookup: `modelLabel` has four
  // fallbacks and an id-only `modelOptions` entry reaches the first while
  // `path.modelBase` and `selectedModel` reach the last two. Blanking only the
  // map lookup would let the same id straight back in through the next link.
  // A blanked model label makes `modelLeaf` empty, so `leafLabel` falls
  // through to the agent label, and to the seat placeholder when the agent has
  // no human name either.
  //
  // Paint-only on purpose. `joined` (title / data-value) still carries the raw
  // id, because the resume href and the persisted agent/remote binding key on
  // it. This is not a rewrite of the routing path.
  const rawModelLabel = showModel
    ? modelLabelById.get(selectedModel) ||
      modelLabelById.get(path.model) ||
      path.modelBase ||
      selectedModel ||
      (seatKind === 'remote' && !modelWarning ? 'Agents' : '—')
    : ''
  const modelLabel = rawModelLabel
  const effortLabel = showEffort ? path.effort || '' : ''
  const groupLabel =
    ariaLabel ||
    (seatKind === 'cli'
      ? 'CLI'
      : seatKind === 'remote'
        ? 'Remote'
        : seatKind === 'team'
          ? 'Team members'
          : 'Routing')

  // The closed chip's text density follows the viewport tier — the provider's
  // brand icon on every tier, plus the bound agent/model — through one source
  // of truth (`lib/providerChipFace`), stamped on the pill as `data-chip-density`
  // so CSS styles the face rather than guessing at a second one with its own
  // media queries. `title` / `data-value` keep the full routing path verbatim
  // (the hermesChip contract): only the PAINTED text is tiered and humanized.
  const tier = useViewportTier()
  // The provider row this seat is bound to. The same row both names the chip and
  // opens the composer's model stage, so the name on screen and the list that
  // opens can never disagree about who the provider is. `null` when the provider
  // list has no row for this binding — the dialog then opens on provider
  // selection rather than guessing.
  const composerProviderRow = useMemo(
    () =>
      providerRowForSeat(
        twoStage?.providers ?? emptyArray<ComposerProviderOption>(),
        seatKind,
        selectedAgent,
      ),
    [seatKind, selectedAgent, twoStage],
  )
  const providerLabel = useMemo(() => {
    if (providerLabelProp) return providerLabelProp
    return composerProviderRow?.label || agentLabel
  }, [agentLabel, composerProviderRow, providerLabelProp])
  // #1812: on an API seat the binding IS the LLM profile, which the doctrine
  // calls that seat's model — it rides the chip as the secondary segment. Both
  // candidates go through the same opaque-id backstop `leafLabel` uses, so a raw
  // `run_*` cannot reach the chip from any link in the chain.
  const paintable = useCallback(
    (raw: string) => (isOpaqueRemoteAgentId(raw.trim()) ? '' : raw),
    [],
  )
  // The provider label goes through the same backstop: a seat whose own id IS
  // the transport id (`run_4711`, with no provider row to name it) must fall
  // back through the humanised agent label to the seat placeholder rather than
  // paint the id.
  const chipProviderLabel =
    paintable(providerLabel) || paintable(agentLabel) || paintable(placeholder || '')
  const chipModelLabel = paintable(modelLabel) || (seatKind === 'api' ? paintable(agentLabel) : '')
  const chipAgentLabel = paintable(agentLabel)
  const remoteAgentCount = modelOptions?.length ?? 0
  const chip = useMemo(
    () =>
      providerChipFace({
        tier,
        seatKind,
        providerLabel: chipProviderLabel,
        agentLabel: chipAgentLabel,
        modelLabel: chipModelLabel,
        remoteAgentCount,
      }),
    [
      chipAgentLabel,
      chipModelLabel,
      chipProviderLabel,
      remoteAgentCount,
      seatKind,
      tier,
    ],
  )

  useEffect(() => {
    if (!paletteOpen || twoStage) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        const pill = rootRef.current?.querySelector<HTMLButtonElement>('[data-routing-pill]')
        pill?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [paletteOpen, twoStage])

  const optionLabel = useCallback(
    (id: string, fallbackKind: string) => {
      const row = agents.find((item) => item.id === id) || allAgents?.find((item) => item.id === id)
      return row?.label || id || fallbackKind
    },
    [agents, allAgents],
  )

  const lossWarning = useCallback(
    (dest: { kind: string; id: string; label: string }) => {
      if (!capabilityCatalog) return null
      if (dest.kind === seatKind && dest.id === selectedAgent) return null
      const warning = capabilityDelta(
        capabilitySideFromDirectory(capabilityCatalog, {
          kind: seatKind,
          id: selectedAgent,
          label: agentLabel,
        }),
        capabilitySideFromDirectory(capabilityCatalog, dest),
      ).warning
      return warning
    },
    [agentLabel, capabilityCatalog, seatKind, selectedAgent],
  )

  const considerSwitch = useCallback((warning: string | null, commit: () => void) => {
    if (!warning) {
      commit()
      return
    }
    pendingSwitchRef.current = { warning, commit }
    setPendingWarning(warning)
    setPaletteOpen(false)
  }, [])

  const acknowledgePending = useCallback(() => {
    const pending = pendingSwitchRef.current
    if (!pending) return
    pendingSwitchRef.current = null
    setPendingWarning(null)
    onEngineSwitchWarning?.(pending.warning)
    pending.commit()
  }, [onEngineSwitchWarning])

  const stayOnEngine = useCallback(() => {
    pendingSwitchRef.current = null
    setPendingWarning(null)
  }, [])
  const stayButtonRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!pendingWarning) return
    stayButtonRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      stayOnEngine()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [pendingWarning, stayOnEngine])

  const emit = useCallback(
    (changed: RoutingDimension, next: Partial<RoutingPath> & { agent: string }, capabilityWarning?: string | null) => {
      // #1288: any server-side routing pick ends the tab-local WebGPU seat.
      twoStage?.onSelectClientProvider?.(null)
      const resolved: RoutingPath = {
        agent: next.agent,
        model: next.model ?? '',
        modelBase: next.modelBase ?? '',
        effort: next.effort ?? null,
      }
      onChange({
        changed,
        ...resolved,
        previous: path,
        ...(capabilityWarning ? { capabilityWarning } : {}),
      })
    },
    [onChange, path, twoStage],
  )

  const pickAgent = useCallback(
    (agentId: string, kind?: RoutingSeatKind | 'team') => {
      if (footerAction && agentId === footerAction.id) {
        footerAction.onSelect()
        return
      }
      // #504 + #502: picking an option from another kind navigates to that
      // agent — it never rewrites the current seat's binding. #804: the
      // destination kind rides along so ChatPage can set the seat param that
      // kind actually reads (?cli= for cli, ?blueprint= for api, …) instead
      // of writing a dead ?agent=.
      const destKind = kind || seatKind
      const warning = lossWarning({
        kind: destKind,
        id: agentId,
        label: optionLabel(agentId, destKind),
      })
      if (kind && kind !== seatKind && onNavigateAgent) {
        considerSwitch(warning, () => onNavigateAgent(agentId, kind))
        return
      }
      considerSwitch(warning, () =>
        emit('agent', { agent: agentId, model: '', modelBase: '', effort: null }, warning),
      )
    },
    [considerSwitch, emit, footerAction, lossWarning, onNavigateAgent, optionLabel, seatKind],
  )

  const pickModel = useCallback(
    (modelId: string) => {
      const parsed = routingPathFromSelection({
        agent: selectedAgent,
        model: modelId,
      })
      // Picking a variant of the current base (…-medium → …-high) is an effort
      // change — keep the consolidated REQ-866 status semantics intact.
      if (parsed.modelBase && parsed.modelBase === path.modelBase && parsed.effort !== path.effort) {
        emit('effort', {
          agent: selectedAgent,
          model: parsed.model,
          modelBase: parsed.modelBase,
          effort: parsed.effort,
        })
        return
      }
      emit('model', {
        agent: selectedAgent,
        model: parsed.model,
        modelBase: parsed.modelBase,
        effort: parsed.effort,
      })
    },
    [emit, path.effort, path.modelBase, selectedAgent],
  )

  // #504: palette rows. Group 1 = the seat's own catalog (kind-scoped scope),
  // group 2 = models / nested agents for the current selection, group 3 = the
  // cross-kind union (only visible once the scope chip is cleared).
  const kindGroup = groupLabel
  const modelsGroup = resolvedModels.length > 0 ? `${kindGroup} · ${agentLabel} models` : ''
  const ownRows: ModelSearchOption[] = useMemo(
    () =>
      agents.map((row) => ({
        id: row.id,
        label: row.label,
        description: 'Agent',
        provider: kindGroup,
        kind: row.kind ?? seatKind,
      })) as ModelSearchOption[],
    [agents, kindGroup, seatKind],
  )
  const modelRows: ModelSearchOption[] = useMemo(
    () =>
      resolvedModels.map((id) => ({
        id,
        label: modelLabelById.get(id) || id,
        description: seatKind === 'remote' ? 'Remote agent' : 'Model',
        provider: modelsGroup,
        tag: 'model',
      })),
    [resolvedModels, modelLabelById, modelsGroup, seatKind],
  )
  const scopedRows = useMemo(
    () => (modelsGroup ? [...ownRows, ...modelRows] : ownRows),
    [ownRows, modelRows, modelsGroup],
  )
  const allRows: ModelSearchOption[] = useMemo(() => {
    const union = [...scopedRows]
    for (const row of allAgents ?? []) {
      if (union.some((u) => u.id === row.id)) continue
      union.push({
        id: row.id,
        label: row.label,
        description: 'Agent',
        provider: 'All agents',
        kind: row.kind,
      } as ModelSearchOption)
    }
    return union
  }, [scopedRows, allAgents])

  const scopeLabel = modelsGroup
    ? modelsGroup
    : seatKind === 'api'
      ? 'API profiles'
      : kindGroup

  const onSelectRow = useCallback(
    (row: ModelSearchOption) => {
      if (row.tag === 'model') {
        pickModel(row.id)
        return
      }
      const kind = row.kind
      pickAgent(row.id, kind)
    },
    [pickAgent, pickModel],
  )

  // #681: two-stage pick resolution. The dialog hands back (provider, option);
  // both map onto the flat palette's existing semantics. Same kind: api and
  // cli options are agent-dimension picks (profile / configured CLI agent),
  // remote options are model-dimension picks (nested bot) — exactly the rows
  // the flat palette offers today. Cross kind (#502/#504): navigate to that
  // seat; "use default" (option = null) applies the provider's declared
  // default, falling back to the provider itself.
  const onTwoStagePick = useCallback(
    (provider: ComposerProviderOption, option: ModelSearchOption | null) => {
      const bare = provider.id.replace(/^(cli|remote|team):/, '')
      // #711: a session resume is seat-orthogonal — it changes the conversation
      // on the session's own CLI, not the current seat's agent/model — so it
      // routes before the cross-kind guard can swallow it as inert.
      if (option?.tag === 'session') {
        twoStage?.onResumeSession?.(option.id)
        return
      }
      if (provider.kind === 'blueprint' || option?.tag === 'blueprint' || option?.tag === 'team') {
        if (!onNavigateAgent) return
        const rawId = option?.id ?? provider.defaultOptionId ?? ''
        const hinted =
          option?.tag === 'team' || rawId.startsWith('team:')
            ? 'team'
            : option?.kind === 'remote' || provider.kind === 'remote'
              ? 'remote'
              : 'api'
        // #1436: remote ids stored in the blueprint bucket stay remote seats.
        const pickKind = seatPickKindForTarget(hinted, rawId)
        const targetId = canonicalSeatTargetId(pickKind, rawId)
        const warning = lossWarning({
          kind: pickKind,
          id: targetId,
          label: option?.label || targetId || pickKind,
        })
        considerSwitch(warning, () => onNavigateAgent(targetId, pickKind))
        return
      }
      // #1288: the client-side WebGPU provider is not a seat kind and has no
      // server route — picking it activates the tab-local seat and must never
      // repoint or reconfigure a server-side seat (no emit/navigate).
      if (provider.kind === 'webgpu') {
        const modelId = option?.id ?? provider.defaultOptionId ?? ''
        const warning = lossWarning({
          kind: 'webgpu',
          id: modelId,
          label: option?.label || 'WebGPU',
        })
        considerSwitch(warning, () => twoStage?.onSelectClientProvider?.(modelId))
        return
      }
      if (provider.kind !== seatKind) {
        // #804: cross-kind picks are never inert. The destination kind rides
        // in the callback so ChatPage can land the pick on the seat param
        // that kind actually reads — an API pick (previously dropped here)
        // resolves to ?blueprint= (the api_agent gateway for a default pick,
        // or a named api blueprint); a CLI pick resolves to ?cli=.
        if (!onNavigateAgent && !onProviderReconfigure) return
        const dest = option?.id ?? provider.defaultOptionId ?? bare
        const destKind = provider.kind === 'team' ? 'team' : provider.kind
        // #804: stage-2 options under API are LLM PROFILES, not blueprint ids
        // — land on the api_agent gateway (empty id) with the profile applied
        // as its model (?model= is what the gateway's routing consumes).
        if (provider.kind === 'api' && option) {
          // #899: reconfigure the CURRENT seat's provider backend — switching
          // the user to api_agent here dropped their CLI/remote context.
          const warning = lossWarning({
            kind: 'api',
            id: option.id,
            label: option.label || option.id,
          })
          if (onProviderReconfigure) {
            considerSwitch(warning, () => {
              if (warning) onProviderReconfigure(option.id, { capabilityWarning: warning })
              else onProviderReconfigure(option.id)
            })
            return
          }
          if (!onNavigateAgent) return
          considerSwitch(warning, () => onNavigateAgent('', 'api', { apiModel: option.id }))
        } else {
          if (!onNavigateAgent) return
          const warning = lossWarning({
            kind: destKind,
            id: dest,
            label: option?.label || optionLabel(dest, destKind),
          })
          considerSwitch(warning, () => onNavigateAgent(dest, destKind))
        }
        return
      }
      if (option) {
        // Stage-2 option rows: model-tagged rows (CLI probed models) and
        // remote bots are model-dimension; api profiles are agent-dimension.
        if (
          twoStage?.switchCliWithModel &&
          provider.kind === 'cli' &&
          option.tag === 'model' &&
          bare !== selectedAgent
        ) {
          const warning = lossWarning({ kind: 'cli', id: bare, label: provider.label })
          considerSwitch(warning, () =>
            emit('agent', routingPathFromSelection({ agent: bare, model: option.id }), warning),
          )
          return
        }
        if (option.tag === 'model' || provider.kind === 'remote') {
          pickModel(option.id)
          return
        }
        pickAgent(option.id, seatKind)
        return
      }
      // Use default (stage-2 accept): the PROVIDER dimension applies — e.g. a
      // herdr seat accepting TrueForge's default switches to that remote
      // (binding/navigation per #502), it never picks a bot id as a model.
      const chosen = provider.kind === 'remote' ? bare : (provider.defaultOptionId ?? bare)
      if (provider.kind === 'api' && !provider.defaultOptionId) return
      pickAgent(chosen || selectedAgent, seatKind)
    },
    [considerSwitch, emit, lossWarning, onNavigateAgent, onProviderReconfigure, optionLabel, pickAgent, pickModel, seatKind, selectedAgent, twoStage],
  )

  // #711: both open affordances (pill, face) funnel through one opener so the
  // deferred-fetch hook fires exactly once per open, never on stage descent.
  const openTwoStage = useCallback(() => {
    setPaletteOpen((open) => {
      if (!open) onTwoStageOpen?.()
      return true
    })
  }, [onTwoStageOpen])

  // #1356: the two-stage dialog's CLI stage-2 model rows come from the same
  // probed source; drop foreign API/LiteLLM profile ids there too (the model
  // dimension only — session rows are a different axis).
  // `?? []` allocated a fresh array every render while the list was empty, so
  // this memo missed every render and built a fresh Set each time — and the
  // `useCallback` below depends on it. See `lib/stableEmpty`.
  const foreignModelSet = useMemo(
    () => new Set(foreignModelIds ?? emptyArray<string>()),
    [foreignModelIds],
  )
  const getProviderOptionsFiltered = useCallback(
    (provider: ComposerProviderOption): readonly ModelSearchOption[] => {
      const options = twoStage?.getProviderOptions(provider) ?? []
      if (!foreignModelSet.size || provider.kind !== 'cli') return options
      return options.filter((opt) => opt.tag !== 'model' || !foreignModelSet.has(opt.id))
    },
    [twoStage, foreignModelSet],
  )
  // The MODEL stage — the one the pill opens at — offers only what this provider
  // would accept as a model. A CLI's resumable conversations, a blueprint and a
  // team row are real operator actions that live elsewhere (the navbar session
  // switcher, and provider selection below), and none of them is a model; the
  // namespace guard above still applies on top of this.
  const getModelOptionsFiltered = useCallback(
    (provider: ComposerProviderOption): readonly ModelSearchOption[] =>
      composerModelOptions(provider, getProviderOptionsFiltered(provider)),
    [getProviderOptionsFiltered],
  )
  // The id the chip treats as the bound model, which is the row the model stage
  // highlights. On an API seat the binding IS the LLM profile, so that is the
  // id; everywhere else it is the selected model.
  const currentModelId = seatKind === 'api' ? selectedAgent : selectedModel

  const twoStageDialog = twoStage ? (
    <ComposerPickerDialog
      open={paletteOpen}
      providers={twoStage.providers}
      vendorCatalog={vendorCatalog}
      // Open on the current provider's models: the chip already says which
      // provider the model belongs to, so making the operator choose it again
      // before changing the model was the redundant step this removes. Absent a
      // row for this binding, the dialog opens on provider selection instead.
      initialProvider={composerProviderRow}
      getProviderOptions={getProviderOptionsFiltered}
      getModelOptions={getModelOptionsFiltered}
      providerOnly={twoStage.providerOnly}
      canRetryProviderHealth={(provider) => provider.health === "unknown" && provider.kind === "remote"}
      onRetryProviderHealth={async (provider) => {
        if (provider.kind !== "remote") return
        await retryRemoteHealth(provider.id.slice("remote:".length))
      }}
      onPick={(provider, option) => {
        onTwoStagePick(provider, option)
        setPaletteOpen(false)
      }}
      onClose={(reason) => {
        setPaletteOpen(false)
        if (reason === 'escape') {
          rootRef.current?.querySelector<HTMLButtonElement>('[data-routing-pill]')?.focus()
        }
      }}
      currentOptionId={currentModelId || selectedAgent}
      manageLabel={footerAction ? `${footerAction.label} in Settings` : undefined}
      onManage={footerAction?.onSelect}
      warning={
        modelWarning
          ? {
              text: modelWarning,
              onAction: modelWarningAction
                ? () =>
                    openSettingsSheet({
                      section: modelWarningAction.section,
                      remoteId: modelWarningAction.remote,
                    })
                : undefined,
            }
          : null
      }
    />
  ) : null

  // #629: one combined trigger. #757: the closed pill displays ONLY the
  // most specific entity — the model for direct providers, the sub-agent
  // for multi-agent remotes, the remote name for single-agent remotes.
  // The full inverted path (#743) stays on title/data-value and inside the
  // two-stage dialog. "—" never appears on the closed pill: the label falls
  // back through model → agent → placeholder.
  const modelPart = showModel ? modelLabel : ''
  // '—' and 'Agents' are group placeholders, not a bound entity — the closed
  // pill must show the most specific BOUND thing (model → agent → placeholder).
  const modelLeaf =
    modelPart && modelPart !== '—' && modelPart !== 'Agents' ? modelPart : ''
  // Backstop: a machine handle is never painted, whatever a caller hands us.
  // The mapper already spells an id-only remote row out (`run_4711` →
  // `Agent 4711`), so this is the second line — a payload shape that bypasses
  // the mapper cannot put `run_4711` on the composer's most-read surface.
  //
  // It filters the whole CANDIDATE CHAIN rather than blanking one link,
  // because the opaque id can arrive down three of them: a `modelOptions`
  // entry, `selectedModel` / `path.modelBase` (raw routing state), and
  // `selectedAgent` (an agent row whose label is blank). Blanking one leaves
  // the others open, and the first one in the chain wins the pill outright.
  //
  // Filtering rather than replacing matters: with a model id that is opaque
  // and an agent label of `Agent 4711`, the agent label is real information
  // and must win over the bare seat placeholder.
  //
  // Paint-only on purpose. `joined` (title / data-value) still carries the raw
  // id, because the resume href and the persisted agent/remote binding key on
  // it. This is not a rewrite of the routing path.
  const leafCandidates = [modelLeaf, agentLabel, placeholder, '—']
  const leafLabel =
    leafCandidates.find(
      (candidate) => Boolean(candidate) && !isOpaqueRemoteAgentId((candidate ?? '').trim()),
    ) || '—'
  // The tiered face in `lib/providerChipFace` owns the painted text, and
  // `leafLabel` survives as the accessible-name fallback for a seat the chip
  // cannot name. `title` / `data-value` keep the full inverted path verbatim.
  void leafLabel
  void showEffort
  void effortLabel
  // The tooltip has to name the provider, not only the routing path. The path's
  // own names often carry the brand (`grok-4.6 / grok`), and then it already
  // does; where they do not, a brand icon with a tooltip that never says which
  // brand it is is a control nobody can name. The path stays verbatim and first
  // — the resume href and the persisted binding key on it — and the provider is
  // appended, so nothing the tooltip used to say is lost.
  const chipTitle =
    chip.providerName && !joined.toLowerCase().includes(chip.providerName.toLowerCase())
      ? `${joined} · ${chip.providerName}`
      : joined
  const pill = (
    <button
      type="button"
      className={`os-routing-pill join-item ${paletteOpen ? 'os-routing-pill--hot' : ''}`}
      data-routing-pill="agent"
      data-testid="routing-pill-agent"
      data-company-route={companyRouteSource || undefined}
      data-value={joined}
      aria-label={
        chip.providerName || chip.secondaryText
          ? routingChipAccessibleName(chip.providerName, chip.secondaryText, groupLabel)
          : routingPillAccessibleName(leafLabel, groupLabel)
      }
      aria-haspopup="dialog"
      aria-expanded={paletteOpen}
      // The full routing path, verbatim: the resume href and the persisted
      // binding key on it. Only the PAINTED text below is tiered and humanized.
      title={chipTitle}
      data-chip-density={chip.density}
      data-chip-provider={chip.providerText ? 'shown' : 'hidden'}
      data-chip-secondary={chip.secondaryKind ?? undefined}
      data-active-provider={chip.providerName || groupLabel}
      onClick={(event) => {
        event.stopPropagation()
        openTwoStage()
      }}
    >
      {/* The provider glyph leads the chip on every tier. It is the whole face
          when nothing is bound, and the provider's brand beside the model when
          something is; either way the word it stands for is on the accessible
          name and the tooltip below. */}
      <span className="os-routing-pill__icon" data-testid="routing-pill-icon" aria-hidden="true">
        {getProviderIcon({
          seatKind,
          providerId: selectedAgent,
          modelId: selectedModel,
          catalog: vendorCatalog,
        })}
      </span>
      {/* The provider word, painted only when nothing is bound to collide with
          it. Kept as `__label` so the #1231 truncation budget and the icon-only
          face still own one node. */}
      <span className="os-routing-pill__label" data-testid="routing-pill-provider">
        {chip.providerText ? truncatePillLabel(chip.providerText) : ''}
      </span>
      {/* #1812: the bound agent (the two multi-agent seats) else the bound
          model. Opaque `run_*` never reaches here — the chip is fed guarded
          candidates, so the row mapper's `Agent 4f2a9c` spelling is what paints. */}
      {chip.secondaryText ? (
        <span
          className="os-routing-pill__secondary"
          data-testid="routing-pill-secondary"
          data-secondary-kind={chip.secondaryKind ?? undefined}
        >
          {truncatePillLabel(chip.secondaryText)}
        </span>
      ) : null}
      <ChevronDown className="os-routing-pill__chevron" aria-hidden="true" />
    </button>
  )

  if (agents.length === 0 && !placeholder && (twoStage?.providers?.length ?? 0) === 0) return null


  return (
    <div
      ref={rootRef}
      className="os-routing-picker"
      data-testid="navbar-routing-picker"
      data-seat-kind={seatKind}
      data-open={paletteOpen ? 'palette' : ''}
    >
      <div
        className={`join os-routing-face ${paletteOpen ? 'os-routing-face--hot' : ''}`}
        role="group"
        aria-label={groupLabel}
        title={joined}
        data-testid="routing-face"
        onClick={(event) => {
          if (paletteOpen) return
          const target = event.target as HTMLElement | null
          if (target?.closest('[data-routing-pill]')) return
          openTwoStage()
        }}
      >
        {pill}
      </div>
      {pendingWarning ? (
        <div
          className="os-engine-switch-warning"
          role="status"
          data-testid="engine-switch-warning"
        >
          <p className="os-engine-switch-warning__text">{pendingWarning}</p>
          <div className="os-engine-switch-warning__actions">
            <button
              type="button"
              className="os-engine-switch-warning__ack"
              data-testid="engine-switch-acknowledge"
              onClick={acknowledgePending}
            >
              Switch anyway
            </button>
            <button
              type="button"
              ref={stayButtonRef}
              className="os-engine-switch-warning__stay"
              data-testid="engine-switch-stay"
              onClick={stayOnEngine}
            >
              Stay
            </button>
          </div>
        </div>
      ) : null}
      {twoStage ? (
        twoStageDialog
      ) : (
        <ModelSearchPalette
          open={paletteOpen}
        models={scopedRows}
        allModels={allRows}
        scopeLabel={scopeLabel}
        manageLabel={footerAction ? `${footerAction.label} in Settings` : undefined}
        onManageSettings={footerAction?.onSelect}
        loading={loading}
        warning={
          modelWarning
            ? {
                text: modelWarning,
                onAction: modelWarningAction
                  ? () =>
                      openSettingsSheet({
                        section: modelWarningAction.section,
                        remoteId: modelWarningAction.remote,
                      })
                  : undefined,
              }
            : undefined
        }
        selectedId={selectedAgent}
        defaultId={defaultAgent}
        multiSelect={multiSelect}
        selectedIds={selectedIds}
        onToggleSelect={onToggleSelect}
        memberRoster={memberRoster}
        onClose={() => setPaletteOpen(false)}
        onSelect={onSelectRow}
        />
      )}
    </div>
  )
}

export default NavbarRoutingPicker
