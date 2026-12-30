/**
 * The composer picker dialog.
 *
 * A two-stage workflow: stage 1 is the *provider* (API gateway, CLI, remote
 * framework, team); stage 2 lists that provider's concrete options. There is
 * no separate "Use default" row (#2764). A declared defaultOptionId is marked
 * isDefault on the matching option.
 * the provider's specific options. Keyboard-first: type-to-filter in both
 * stages, Enter accepts the highlighted row, Esc backs out exactly one stage
 * (from stage 1 it closes). The breadcrumb shows `Providers › <provider>`.
 *
 * Stage 1 also carries an OPT-IN "Show full list" disclosure that reveals each
 * provider's options inline, so the models are browsable without descending.
 * It is off by default: the cross-stage filter already reaches every model, so
 * a disclosure that started expanded would be a second way to read the same
 * list — and it would cost an option-list read per provider on every open,
 * which is the one thing the empty-query short-circuit exists to avoid.
 *
 * Nested lists are grouped, so a resume row, a brand row and a profile row are
 * told apart at the moment the operator chooses. Provider rows are painted with
 * `composerProviderRowLabel`, so a host CLI reads as a CLI and never as a model
 * brand.
 *
 * Option sets arrive through `getProviderOptions(provider)` so each kind can
 * supply its own stage-2 data (API/CLI models, remote/team agents) without
 * this component knowing about them.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CornerDownLeft, Settings2 } from 'lucide-react'
import {
  autoPickFor,
  backOneStage,
  composerOptionGroup,
  composerProviderHealthLabel,
  composerProviderRowLabel,
  filterProvidersAcrossStages,
  initialComposerPickerState,
  pickProvider,
  pickProviderKeepingQuery,
  stage2Rows,
  type ComposerPickerState,
  type ComposerProviderOption,
  type ComposerStage2Row,
} from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'
import { providerIconComponentFor } from './icons/ProviderIcons'
import {
  EMPTY_VENDOR_CATALOG,
  vendorIconKey,
  type ProviderVendorCatalog,
} from '../lib/providerVendors'

export interface ComposerPickerDialogProps {
  open: boolean
  providers: readonly ComposerProviderOption[]
  /** Stage-2 options for the chosen provider (models, CLI agents, remote bots…). */
  getProviderOptions: (provider: ComposerProviderOption) => readonly ModelSearchOption[]
  /**
   * Stage 1 only: picking a provider resolves the provider itself
   * (`onPick(provider, null)`) instead of descending into its models / nested
   * agents / sessions.
   */
  providerOnly?: boolean
  /**
   * Open at THIS provider's option stage instead of the providers stage.
   *
   * The composer chip knows the provider its current model belongs to, so
   * clicking the model must not ask the operator to choose the provider again
   * before they can change the model. Reopening keeps the provider context and
   * resets only the query.
   *
   * Provider selection stays reachable and deliberate: the stage-2 breadcrumb
   * ("Providers") is the way back, and picking a different provider there
   * changes it. Absent (or `null`) — an unconfigured seat, a provider the
   * catalogue has not listed — the dialog opens on the providers stage, which
   * is usable; an empty option stage would not be.
   */
  initialProvider?: ComposerProviderOption | null
  /**
   * Option rows for the MODEL stage — the stage `initialProvider` opens at, and
   * only that stage. Defaults to `getProviderOptions`, so a caller with no
   * model/provider distinction to make is unaffected.
   *
   * The split is the point. The composer's opening stage is model selection, so
   * a conversation, blueprint or team row must not appear in it; provider
   * selection is a different question and keeps the provider's own full option
   * list, including a CLI's resumable conversations.
   */
  getModelOptions?: (provider: ComposerProviderOption) => readonly ModelSearchOption[]
  onPick: (provider: ComposerProviderOption, option: ModelSearchOption | null) => void
  onClose: (reason?: 'escape') => void
  /** Highlighted option id in stage 2 when it matches the current selection. */
  currentOptionId?: string
  /** Settings escape hatch (Manage API / Manage CLI / Manage Remote). */
  manageLabel?: string
  onManage?: () => void
  /** Backend warnings (CLI not installed, probe failed…) rendered as a banner
   * above the rows — the two-stage dialog replaced the flat palette that
   * carried these, so it must carry them too. */
  warning?: { text: string; onAction?: () => void } | null
  /**
   * #1827 the backend vendor catalogue. Required for a provider *mark*; when
   * absent the rows render the neutral gateway glyph rather than a brand guessed
   * from a model string, which #1813 forbids.
   */
  vendorCatalog?: ProviderVendorCatalog | null
  onRetryProviderHealth?: (provider: ComposerProviderOption) => Promise<void> | void
  canRetryProviderHealth?: (provider: ComposerProviderOption) => boolean
}

/** One navigable row. Group headings are render-only and never enter this. */
type PickerRow =
  | { type: 'provider'; key: string; provider: ComposerProviderOption }
  | { type: 'default'; key: string; label: string; provider: ComposerProviderOption }
  | { type: 'option'; key: string; provider: ComposerProviderOption; option: ModelSearchOption; isDefault?: boolean }
  /** A stage-2 option revealed inline under its provider by the disclosure. */
  | { type: 'revealed'; key: string; provider: ComposerProviderOption; option: ModelSearchOption }

const EMPTY_ROWS: readonly ComposerStage2Row[] = []

function isBlockedUnavailableProvider(
  provider: ComposerProviderOption,
  currentProviderId?: string | null,
): boolean {
  return provider.health === 'unavailable' && (!currentProviderId || provider.id !== currentProviderId)
}

export default function ComposerPickerDialog({
  open,
  providers,
  getProviderOptions,
  getModelOptions,
  initialProvider = null,
  providerOnly = false,
  onPick,
  onClose,
  currentOptionId,
  manageLabel,
  onManage,
  warning,
  vendorCatalog,
  onRetryProviderHealth,
  canRetryProviderHealth,
}: ComposerPickerDialogProps) {
  const catalog = vendorCatalog ?? EMPTY_VENDOR_CATALOG
  const [state, setState] = useState<ComposerPickerState>(() =>
    initialComposerPickerState(initialProvider),
  )
  const [activeIdx, setActiveIdx] = useState(0)
  // Opt-in, and reset on every open so the dialog never reopens into a state
  // the operator did not ask for.
  const [showFullList, setShowFullList] = useState(false)
  // The chip opens on the model stage. Backing out to providers ends that:
  // descending again is provider selection and keeps sessions and panes.
  const [leftModelStage, setLeftModelStage] = useState(false)
  const [retryingProviderId, setRetryingProviderId] = useState<string | null>(null)
  const [retryError, setRetryError] = useState<{ providerId: string; message: string } | null>(null)
  const retryingRef = useRef(false)
  const mountedRef = useRef(true)
  const retryGenRef = useRef(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Reopening resets the search and keeps the provider context. `initialProvider`
  // is deliberately NOT a dependency: it is resolved from the live provider
  // list, so a catalogue response landing while the dialog is open would re-run
  // this effect and throw away a stage the operator is already in. A late
  // catalogue leaves the current stage alone.
  useEffect(() => {
    retryGenRef.current += 1
    retryingRef.current = false
    setRetryingProviderId(null)
    setRetryError(null)
    if (open) {
      setState(initialComposerPickerState(initialProvider))
      setActiveIdx(0)
      setShowFullList(false)
      setLeftModelStage(false)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const providerRows = useMemo(
    // Cross-stage, so a model name typed here keeps the provider that offers
    // it. `getProviderOptions` short-circuits on the empty query, which is the
    // state the dialog opens in, so opening the picker reads no option lists.
    () => filterProvidersAcrossStages(providers, state.query, getProviderOptions),
    // getProviderOptions is expected to be stable enough per render; reading it
    // fresh keeps the list live without it owning dialog state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [providers, state.query, getProviderOptions],
  )

  // Cross-provider rows removed from composer model picker (#2764).
  const revealedRows: PickerRow[] = []

  // True while the visible stage is the MODEL stage: the one `initialProvider`
  // opened at. Derived, never stored, so it cannot drift from what is painted.
  // Backing out to the providers stage and descending again ends it, which is
  // what keeps provider selection a deliberate second step.
  const modelStage = Boolean(
    !leftModelStage &&
      initialProvider &&
      state.stage === 'options' &&
      state.provider?.id === initialProvider.id,
  )
  const optionSource = modelStage && getModelOptions ? getModelOptions : getProviderOptions

  const optionRows: readonly ComposerStage2Row[] = useMemo(() => {
    if (state.stage !== 'options' || !state.provider) return EMPTY_ROWS
    return stage2Rows(state.provider, optionSource(state.provider), state.query)
    // The accessor is expected to be stable enough per render; reading it
    // fresh keeps the list live without it owning dialog state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, optionSource])

  /**
   * Reconcile the stage's provider against the LIVE provider row, by stable id.
   *
   * `state.provider` is a snapshot taken when the stage opened, and the option
   * list it points at is filled in asynchronously — a CLI's sessions, a remote's
   * roster. Without this the snapshot's `optionsPending` is frozen at whatever
   * the row said when the click landed, so a probe that was in flight at that
   * instant left the opening stage reading "Loading options for…" for the rest
   * of the operator's visit, however long the catalogue actually took. That is
   * worse than the original defect: it looks like a working wait state and
   * never resolves.
   *
   * Matching on `id` — the stable routing key — rather than object identity is
   * what makes this safe to run on every render: `providers` is rebuilt on each
   * catalogue update, so an identity comparison would either loop or fire on
   * data that did not change. Only the provider OBJECT is swapped. The stage,
   * the query and the provider id are all left exactly as the operator left
   * them, because this is a refresh of the row the stage is about, not a reset.
   */
  const liveProvider = useMemo(
    () => providers.find((p) => p.id === state.provider?.id) ?? null,
    [providers, state.provider?.id],
  )
  useEffect(() => {
    if (state.stage !== 'options' || !state.provider || !liveProvider) return
    if (liveProvider === state.provider) return
    setState((prev) =>
      prev.provider && prev.provider.id === liveProvider.id ? { ...prev, provider: liveProvider } : prev,
    )
  }, [liveProvider, state.provider, state.stage])

  useEffect(() => {
    if (state.stage === 'providers') setLeftModelStage(true)
  }, [state.stage])

  const rows: readonly PickerRow[] = useMemo(() => {
    if (state.stage === 'providers') {
      return [
        ...providerRows.map(
          (p): PickerRow => ({ type: 'provider', key: `provider:${p.id}`, provider: p }),
        ),
        ...revealedRows,
      ]
    }
    const provider = liveProvider ?? state.provider
    if (!provider) return []
    const out: PickerRow[] = []
    for (const r of optionRows) {
      if (r.row === 'default') {
        out.push({
          type: 'default',
          key: `default:${provider.id}`,
          label: r.label,
          provider,
        })
        continue
      }
      // A status row is a statement ABOUT the list, not an item in it. Keeping
      // it out of `rows` is what stops the arrow walk from highlighting "No
      // options for Grok CLI" as though Enter would choose it.
      if (r.row === 'status') continue
      // Forward the full option (tag/provider included) — the picker routes on
      // the tag: model rows hit the model dimension, others the agent.
      const { row: _row, isDefault, ...option } = r
      out.push({ type: 'option', key: `option:${provider.id}:${option.id}`, provider, option, isDefault })
    }
    return out
  }, [state.stage, state.provider, liveProvider, providerRows, revealedRows, optionRows])

  // What the stage has to say instead of a list, if anything. Read off the SAME
  // reconciled row and the same filter `stage2Rows` used, so the sentence and the
  // rows cannot disagree about which state the provider is in.
  const status = useMemo(
    () => optionRows.find((r) => r.row === 'status'),
    [optionRows],
  )

  /**
   * Render order: the navigable rows with a heading wherever the bucket
   * changes. Headings are inserted into the LIST only, never into `rows`, so
   * `activeIdx` indexes the same array ArrowDown walks and a heading can never
   * be the highlighted row.
   *
   * The bucket is tracked per provider, not for the whole list. Stage 1's
   * disclosure runs EVERY provider's options through this one list, and two
   * providers routinely land in the same bucket — every remote is untagged, so
   * two configured remotes (Hermes and Herdr on a real host) are both `Options`.
   * A single running value emitted one heading above the first provider's rows
   * and filed the second provider's under it, so the heading asserted a
   * membership it did not have. Resetting on a provider change keeps every
   * heading scoped to the rows it actually introduces.
   *
   * The heading key carries the provider too, so two consecutive headings of
   * the same name over different providers stay distinct React keys.
   */
  const renderList = useMemo(() => {
    const items: Array<
      { type: 'heading'; key: string; name: string } | { type: 'row'; key: string; idx: number }
    > = []
    let group: string | null = null
    let owner = ''
    rows.forEach((row, idx) => {
      if (row.type === 'option' || row.type === 'revealed') {
        const name = composerOptionGroup(row.option, row.provider.kind)
        if (name !== group || row.provider.id !== owner) {
          group = name
          owner = row.provider.id
          items.push({ type: 'heading', key: `heading:${owner}:${name}:${idx}`, name })
        }
      }
      items.push({ type: 'row', key: row.key, idx })
    })
    return items
  }, [rows])

  useEffect(() => setActiveIdx(0), [state.stage, state.query, state.provider?.id, showFullList])
  useEffect(() => {
    setActiveIdx((i) => (rows.length === 0 ? 0 : Math.min(i, rows.length - 1)))
  }, [rows.length])
  // Focus stays on the filter input across stage transitions, disclosure
  // collapse, and Back clicks so keyboard walking never drops to <body> or
  // escapes the still-open popup.
  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
  }, [open, state.stage, state.provider?.id, showFullList])
  // Typing expresses intent to pick a specific option: after a query change
  // the highlight moves to the first *matching option*, past the always-on
  // default row (which stays reachable with ArrowUp, and at index 0).
  useEffect(() => {
    if (state.stage !== 'options' || !state.query.trim()) return
    const firstOption = optionRows.findIndex((r) => r.row === 'option')
    if (firstOption >= 0) setActiveIdx(firstOption)
  }, [state.stage, state.query, state.provider?.id, optionRows])

  const handleRetryProviderHealth = useCallback(
    (provider: ComposerProviderOption) => {
      if (!onRetryProviderHealth || retryingRef.current) return
      const gen = retryGenRef.current
      retryingRef.current = true
      setRetryingProviderId(provider.id)
      setRetryError(null)
      let pending: Promise<void> | void
      try {
        pending = onRetryProviderHealth(provider)
      } catch (err) {
        pending = Promise.reject(err)
      }
      Promise.resolve(pending)
        .catch((err: unknown) => {
          if (!mountedRef.current || retryGenRef.current !== gen) return
          const msg = err instanceof Error && err.message ? err.message : "Health check failed"
          setRetryError({ providerId: provider.id, message: msg })
        })
        .finally(() => {
          if (!mountedRef.current || retryGenRef.current !== gen) return
          retryingRef.current = false
          setRetryingProviderId(null)
        })
    },
    [onRetryProviderHealth],
  )

  const chooseRow = useCallback(
    (idx: number) => {
      const row = rows[idx]
      if (!row) return
      const live = providers.find((p) => p.id === row.provider.id) ?? row.provider
      if (isBlockedUnavailableProvider(live, initialProvider?.id)) return
      if (row.type === 'provider') {
        const p = live
        // Provider-only mode resolves the provider itself in one click — no
        // descend, so no session/agent/model list ever appears in the composer,
        // and the "one real option" auto-pick below never reaches here.
        if (providerOnly) {
          onPick(p, null)
          onClose()
          return
        }
        // A provider with 0 or 1 real option resolves immediately instead of
        // forcing a stage whose only content is "Use default for <provider>"
        // (or one lone row). >= 2 options still descend into stage 2.
        const auto = autoPickFor(p, getProviderOptions(p))
        if (auto) {
          onPick(auto.provider, auto.option)
          onClose()
          return
        }
        // Keep the query across the descend when it is what got us here. A
        // click on an unfiltered row (empty query) is identical either way;
        // clearing a filter the operator just typed is not helpful.
        setState(
          state.query.trim() ? pickProviderKeepingQuery(state, p) : pickProvider(state, p),
        )
        return
      }
      if (row.type === 'default') {
        onPick(live, null)
        onClose()
        return
      }
      // An inline option from the stage-1 disclosure applies exactly the pick
      // stage 2 would have made — same (provider, option) pair, so the routing
      // and the contract the caller relies on are identical either way.
      onPick(live, row.option)
      onClose()
    },
    [providerOnly, providers, rows, state, onPick, onClose, getProviderOptions, initialProvider?.id],
  )

  const onInputKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        if (rows.length === 0) return
        setActiveIdx((i) => Math.max(0, Math.min(rows.length - 1, i + 1)))
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        if (rows.length === 0) return
        setActiveIdx((i) => Math.max(0, Math.min(rows.length - 1, i - 1)))
      } else if (event.key === 'Enter') {
        event.preventDefault()
        chooseRow(activeIdx)
      }
    },
    [rows.length, activeIdx, chooseRow],
  )

  // Esc backs out exactly one stage regardless of where focus sits: after a
  // mouse pick the focused row unmounts and focus falls to <body>, so the
  // input-level handler alone is not enough (live finding during the original
  // two-stage verification). Document-level while open; one step per press.
  // An open full-list disclosure is that one step before the stage changes:
  // collapsing is the reversal of the last thing the operator did, and Esc
  // still closes on the next press, so it is never swallowed.
  const stateRef = useRef(state)
  stateRef.current = state
  const fullListRef = useRef(showFullList)
  fullListRef.current = showFullList
  useEffect(() => {
    if (!open) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (fullListRef.current && stateRef.current.stage === 'providers') {
        setShowFullList(false)
        return
      }
      const next = backOneStage(stateRef.current)
      if (next === null) onClose('escape')
      else setState(next)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const retryOwner = retryError && state.stage === 'providers'
    ? providerRows.find((provider) =>
      provider.id === retryError.providerId
      && (canRetryProviderHealth?.(provider) ?? provider.health === 'unknown'),
    )
    : undefined

  // The picker's trigger sits at the composer's right end, so anchoring the
  // popup's LEFT edge there pushed it past the viewport (measured: right 1346 >
  // 1280 at 1280px). Right-anchor it to the trigger instead — `!` beats the
  // `.os-composer .os-composer-picker` rule in index.css, which pins
  // inset-inline-start (owned by another agent).
  return (
    <div
      role="dialog"
      aria-label={
        state.stage === 'providers'
          ? 'Provider picker'
          : state.provider
            ? `${composerProviderRowLabel(state.provider)} options`
            : 'Provider picker'
      }
      className="os-composer-picker absolute bottom-full !left-auto !right-0 z-50 mb-2 min-w-72 max-w-[min(24rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-base-300 bg-base-100 shadow-xl"
      data-testid="composer-picker"
      data-full-list={showFullList ? 'on' : 'off'}
      data-stage={state.stage}
      data-provider-only={providerOnly ? 'true' : 'false'}
    >
      {/* Stage 1 has no header — "Providers" is redundant with the filter
          placeholder, the rows, and the footer link. Stage 2 keeps a single
          breadcrumb row: back to providers › <provider name>, stated once. */}
      {state.stage === 'options' && state.provider && (
        <div className="flex items-center justify-between gap-2 border-b border-base-300 px-3 py-2">
          <span data-testid="composer-picker-breadcrumb" className="text-xs font-medium text-base-content/70">
            Model · {composerProviderRowLabel(state.provider)}
          </span>
        </div>
      )}
      <div className="px-3 py-2">
        <input
          ref={inputRef}
          data-testid="composer-picker-input"
          className="input input-sm w-full bg-base-200"
          placeholder={state.stage === 'providers' ? 'Filter providers…' : 'Filter options…'}
          value={state.query}
          onChange={(e) => setState({ ...state, query: e.target.value })}
          onKeyDown={onInputKeyDown}
          aria-label={state.stage === 'providers' ? 'Filter providers' : 'Filter options'}
        />
      </div>
      {/* Cross-provider full list disclosure removed (#2764). */}
      <ul
        id="composer-picker-list"
        data-testid="composer-picker-list"
        className="max-h-72 overflow-y-auto py-1"
        role="listbox"
      >
        {renderList.map((item) =>
          item.type === 'heading' ? (
            // Presentation only: a listbox owns options, so the heading carries
            // no role and is not reachable by the arrow walk.
            <li
              key={item.key}
              role="presentation"
              data-testid="composer-picker-group"
              data-group={item.name}
              className="px-3 pb-1 pt-2 text-xs font-medium uppercase tracking-wide opacity-60"
            >
              {item.name}
            </li>
          ) : (
            <PickerRowLi
              key={item.key}
              row={rows[item.idx]}
              active={item.idx === activeIdx}
              currentOptionId={currentOptionId}
              currentProviderId={initialProvider?.id}
              vendorCatalog={catalog}
              onMouseEnter={() => setActiveIdx(item.idx)}
              onChoose={() => chooseRow(item.idx)}
              retryingProviderId={retryingProviderId}
              canRetryHealth={canRetryProviderHealth}
              onRetryHealth={onRetryProviderHealth ? handleRetryProviderHealth : undefined}
            />
          ),
        )}
        {status ? (
          /* The stage's own account of itself. `role="status"` so it is ANNOUNCED
             when a catalogue lands while the stage is open — the whole point is
             that the operator is told the wait ended — and `role="presentation"`
             on the row so the listbox still owns only options and the arrow walk
             can never highlight it. `data-status` is the property under test:
             pending vs error vs empty vs no-match are four different bugs. */
          <li
            role="status"
            aria-live="polite"
            data-testid="composer-picker-status"
            data-status={status.status}
            className={`px-3 py-4 text-center text-sm ${
              status.status === 'error' ? 'text-error' : 'opacity-60'
            }`}
          >
            {status.label}
          </li>
        ) : null}
        {rows.length === 0 && !status ? (
          // Name the query. A bare "No matches" cannot be told apart from a
          // filter that broke, and leaves the operator with no idea whether the
          // catalogue lacks what they typed or they typed it wrong.
          // A status row already says why the list is empty (pending, error,
          // empty catalogue, no match), so this fallback must not paint a
          // second sentence beside it.
          <li className="px-3 py-4 text-center text-sm opacity-60">
            {state.query.trim() ? `No matches for “${state.query.trim()}”` : 'No matches'}
          </li>
        ) : null}
      </ul>
      {retryOwner && retryError ? (
        <div role="alert" data-testid="composer-picker-retry-error" className="border-t border-base-300 px-3 py-2 text-xs text-error">
          {composerProviderRowLabel(retryOwner)} — {retryError.message}
        </div>
      ) : null}
      {warning?.text ? (
        <div
          role="alert"
          data-testid="routing-model-warning"
          className="border-t border-base-300 px-3 py-2 text-xs text-error"
        >
          {warning.text}
          {warning.onAction ? (
            <button
              type="button"
              className="btn btn-ghost btn-xs ml-2 text-error"
              data-testid="routing-model-warning-action"
              onClick={() => {
                onClose()
                warning.onAction?.()
              }}
            >
              Fix in Settings
            </button>
          ) : null}
        </div>
      ) : null}
      {manageLabel ? (
        <div className="border-t border-base-300 px-3 py-2">
          <button
            type="button"
            data-testid="composer-picker-manage"
            className="btn btn-ghost btn-xs w-full justify-start"
            onClick={() => {
              onClose()
              onManage?.()
            }}
          >
            <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
            {manageLabel}
          </button>
        </div>
      ) : null}
    </div>
  )
}

/** One listbox row. Split out so the render list can interleave headings. */
function PickerRowLi({
  row,
  active,
  currentOptionId,
  currentProviderId,
  vendorCatalog,
  onMouseEnter,
  onChoose,
  retryingProviderId,
  canRetryHealth,
  onRetryHealth,
}: {
  row: PickerRow
  active: boolean
  currentOptionId?: string
  currentProviderId?: string
  vendorCatalog: ProviderVendorCatalog
  onMouseEnter: () => void
  onChoose: () => void
  retryingProviderId?: string | null
  canRetryHealth?: (provider: ComposerProviderOption) => boolean
  onRetryHealth?: (provider: ComposerProviderOption) => void
}) {
  let content: React.ReactNode
  if (row.type === 'provider') {
    // #1827 the brand comes from the catalogue. #1812 owns the *placement* —
    // this row is where the pill's icon belongs — and this change touches only
    // the lookup.
    const brand = vendorIconKey(vendorCatalog, row.provider.id)
    const Icon = providerIconComponentFor(brand)
    content = (
      <>
        <Icon
          className="h-4 w-4 shrink-0 text-base-content/70"
          data-provider-icon={brand}
        />
        <span className="font-medium">{composerProviderRowLabel(row.provider)}</span>
        {currentProviderId && row.provider.id === currentProviderId ? (
          <span
            data-testid="composer-picker-active-provider"
            className="badge badge-xs badge-primary ml-1"
          >
            active
          </span>
        ) : null}
        {/*
          Existing health evidence, painted in words as well as colour. A row
          with no verdict says `Unknown` rather than borrowing the green of a
          passing check — the operator is choosing a route, and "not checked"
          is a different fact from "works".
        */}
        <span
          data-testid="composer-picker-provider-health"
          data-health={row.provider.health ?? 'unknown'}
          title={row.provider.healthDetail || undefined}
          className={`badge badge-xs ml-1 ${
            row.provider.health === 'ready'
              ? 'badge-success'
              : row.provider.health === 'unavailable'
                ? 'badge-error'
                : 'badge-ghost'
          }`}
        >
          {composerProviderHealthLabel(row.provider.health)}
        </span>
        <span className="ml-auto text-xs uppercase tracking-wide opacity-60">
          {row.provider.kind}
        </span>
      </>
    )
  } else if (row.type === 'default') {
    content = <span className="font-medium">{row.label}</span>
  } else {
    content = (
      <>
        <span className="font-medium">{row.option.label}</span>
        {row.type === 'option' && row.isDefault ? (
          <span data-testid="composer-picker-default-badge" className="badge badge-xs badge-ghost ml-1">Default</span>
        ) : null}
        {row.option.id === currentOptionId ? (
          <span className="ml-auto text-xs opacity-60">current</span>
        ) : null}
      </>
    )
  }
  const isUnavailableBlocked = isBlockedUnavailableProvider(row.provider, currentProviderId)
  const showRetry = row.type === "provider" && Boolean(onRetryHealth) && (canRetryHealth ? canRetryHealth(row.provider) : row.provider.health === "unknown")
  const isRetrying = row.type === "provider" && retryingProviderId === row.provider.id
  return (
    <li className={showRetry ? "flex items-center gap-1" : undefined}>
      <button
        type="button"
        data-testid="composer-picker-row"
        data-row-kind={row.type}
        data-row-id={row.type === 'option' || row.type === 'revealed' ? row.option.id : row.provider.id}
        aria-current={
          row.type === 'provider' && currentProviderId && row.provider.id === currentProviderId
            ? 'true'
            : undefined
        }
        // The current selection, as a property of the row rather than only as
        // the word "current" painted at its edge — so a stage that opened on this
        // provider can be asserted to have highlighted the right row.
        data-current={
          (row.type === 'option' || row.type === 'revealed') && row.option.id === currentOptionId
            ? 'true'
            : undefined
        }
        role="option"
        aria-selected={active}
        aria-disabled={isUnavailableBlocked ? 'true' : undefined}
        className={`flex ${showRetry ? 'min-w-0 flex-1' : 'w-full'} items-center gap-2 px-3 py-2 text-left text-sm ${
          isUnavailableBlocked ? 'cursor-not-allowed opacity-60' : 'hover:bg-base-200'
        } ${active ? 'bg-base-200' : ''} ${row.type === 'revealed' ? 'pl-7 text-base-content/90' : ''}`}
        onMouseEnter={onMouseEnter}
        onClick={onChoose}
      >
        {content}
        {active && !isUnavailableBlocked ? (
          <CornerDownLeft className="h-3 w-3 shrink-0 opacity-50" aria-hidden="true" />
        ) : null}
      </button>
      {showRetry && row.type === "provider" && onRetryHealth ? (
        <button type="button" data-testid="composer-picker-provider-retry" data-provider-id={row.provider.id} data-retry-state={isRetrying ? "pending" : "idle"} aria-label={`Retry health check for ${composerProviderRowLabel(row.provider)}`} aria-busy={isRetrying ? "true" : undefined} disabled={Boolean(retryingProviderId)} className="btn btn-ghost btn-xs mr-2 shrink-0" onClick={() => onRetryHealth(row.provider)}>
          {isRetrying ? "Checking\u2026" : "Retry"}
        </button>
      ) : null}
    </li>
  )
}