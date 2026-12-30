import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { Check, Search, Settings2, Star } from 'lucide-react'
import { openSettingsSheet } from './settings/kernel'
import {
  filterModelOptions,
  groupModelOptions,
  type ModelCapabilityFlags,
  type ModelSearchOption,
} from '../lib/modelSearch'
import {
  CAPABILITY_AXES,
  CAPABILITY_LABELS,
  type CapabilityAxis,
} from '../lib/modelCatalogue'
import { vendorIconKey } from '../lib/providerVendors'
import { providerIconComponentFor } from './icons/ProviderIcons'
import type { ProviderVendorCatalog } from '../lib/api/types'
// #1819 — the catalog chrome's own sheet. Imported here because this component
// is what renders it; an import left to a host would mean a host that forgets
// renders unstyled chrome that still passes every DOM assertion.
import './modelCatalogSurfaces.css'

export type { ModelSearchOption }

/** The three 0..1 axes the backend declares, in `inference_profile.TRAITS` order. */
const TRAIT_AXES = ['intelligence', 'speed', 'cost'] as const
type TraitAxis = (typeof TRAIT_AXES)[number]

/**
 * A declared 0..1 axis as words, or `null` when it was not declared.
 *
 * Words rather than a filled bar, because a bar is read as a measurement and
 * these are the server's own 0..1 vector — `resolve_traits` normalises and
 * *infers* one from the model name when nothing declared it. The label says the
 * axis and the value; it does not claim the model was benchmarked.
 */
function traitBadge(axis: TraitAxis, value: number | undefined, modelId: string): JSX.Element | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return (
    <span
      className="os-model-catalog__trait"
      data-testid={`os-model-trait-${axis}-${modelId}`}
      data-trait={axis}
      data-trait-value={value}
    >
      {axis} {Math.round(value * 100)}%
    </span>
  )
}

/** A declared context window in human units. Exact under 8k, then rounded. */
function formatTokenWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens < 1000) return `${Math.round(tokens)}`
  const thousands = tokens / 1000
  // One decimal only where it says something: 128k is a real window, 7.5k is not.
  return thousands >= 100 ? `${Math.round(thousands)}k` : `${Number(thousands.toFixed(1))}k`
}

/**
 * #1833 — the words the REQ asks for when nobody has said what a model can do.
 *
 * Rendered in place of the percentage badges, not in addition to them, and
 * carrying text rather than colour so it survives a badge that is styled as
 * nothing. A blank, or a muted dot, would read as "no capabilities", which is a
 * claim nobody made.
 */
export const CAPABILITIES_UNKNOWN_TEXT = 'Capabilities unknown'

/**
 * #1833 — one badge per **stated** axis, and nothing for an unstated one.
 *
 * `vision: false` says "No vision"; `vision: true` says "Vision"; an absent key
 * says nothing at all here, because the row-level "Capabilities unknown" badge
 * is already telling the operator this model is partly undescribed. Rendering
 * `No tools` for an axis nobody mentioned is the same optimistic lie as
 * `?? true`, wearing a `false`.
 */
function capabilityBadges(
  capabilities: ModelCapabilityFlags | undefined,
  modelId: string,
): JSX.Element[] {
  if (!capabilities) return []
  const out: JSX.Element[] = []
  for (const axis of CAPABILITY_AXES) {
    const value = capabilities[axis as CapabilityAxis]
    if (typeof value !== 'boolean') continue
    const labels = CAPABILITY_LABELS[axis]
    out.push(
      <span
        key={axis}
        className="os-model-catalog__trait os-model-catalog__capability"
        data-testid={`os-model-capability-${axis}-${modelId}`}
        data-capability={axis}
        data-capability-value={value ? 'yes' : 'no'}
      >
        {value ? labels.short : labels.off}
      </span>,
    )
  }
  return out
}

/**
 * #1833 — how many models a vendor needs before its group may be collapsed.
 *
 * The REQ says "more than ~10 models". A chevron beside a group of one is a
 * control that hides nothing and reads as a feature; below the threshold the
 * heading is drawn exactly as it was before this flag existed.
 */
export const COLLAPSIBLE_GROUP_MIN = 10

export interface ModelCatalogueChrome {
  /**
   * Paint the owning vendor's brand on each group heading.
   *
   * Agent config only, and it is a **different mark from the composer's
   * provider mark**: it carries `data-catalog-vendor-mark`, never
   * `data-provider-icon`. #1822 pins that a provider brand may not land on
   * anything in the composer that is not the provider, and #2082 proves the
   * point structurally — `getProviderIcon` takes a `modelId` only to ignore it,
   * so a brand can never be pattern-matched out of a model string. The failure
   * this separates from is the same conflation the other way: in a *catalog* a
   * heading names a vendor grouping rows that merely belong to it, and stamping
   * the provider's own marker on it would claim the heading IS a provider row.
   * Two attributes for two surfaces is what keeps "provider mark" and "vendor
   * mark" from merging into one concept later.
   */
  vendorMarks?: boolean
  /** Group headings become disclosure buttons that hide their own rows. */
  collapsible?: boolean
  /**
   * #1833 — the collapsed group names the operator last collapsed, and the one
   * control that changes them.
   *
   * Persisted by the host (it owns the preference), because a palette that
   * remembers in component state has forgotten by the next open: the agent-config
   * catalog unmounts on close, so `useState([])` reset on every close/reopen and
   * the REQ's "with the collapsed state persisted" was silently unmet. Absent
   * ⇒ the palette keeps its own transient state, which is what the composer has
   * always had and must keep.
   */
  collapsedIds?: readonly string[]
  onToggleCollapsed?: (groupName: string) => void
  /** Favourite ids, and the one control that changes them. Absent ⇒ no star. */
  favourites?: { ids: readonly string[]; onToggle: (modelId: string) => void }
  /**
   * Model ids in dispatch order, pinned above the groups as a chip strip.
   *
   * A strip rather than a second pinned group on purpose: a pinned group would
   * render the same row id twice, which is invalid in the document and makes
   * `aria-activedescendant` ambiguous about which copy the arrow keys mean. The
   * strip's buttons are outside the listbox, so they never join `activeIdx`.
   */
  recentIds?: readonly string[]
  /** Accessible name for the recent strip. */
  recentLabel?: string
}

export interface ModelSearchPaletteProps {
  open: boolean
  models: readonly ModelSearchOption[]
  selectedId?: string
  defaultId?: string
  multiSelect?: boolean
  selectedIds?: readonly string[]
  onToggleSelect?: (model: ModelSearchOption) => void
  /**
   * Team-member roster actions. Absent on every model catalog and on every
   * single-select picker, so those surfaces keep the markup they had.
   *
   * `selected`/`total` are the N/M the host already computed from the send
   * target. Select all and Solo are explicit actions; they are not list rows,
   * so arrow keys leave them and return to the filter.
   */
  memberRoster?: {
    selected: number
    total: number
    /** Already the whole-roster target, so Select all has nothing to do. */
    selectAllDisabled?: boolean
    /** No roster member exists to address alone. */
    soloDisabled?: boolean
    countLabel: string
    onSelectAll: () => void
    onSolo: (highlightedId: string | undefined) => void
  }
  onClose: () => void
  onSelect: (model: ModelSearchOption) => void
  onManageSettings?: () => void
  /** #504/#836: footer label for the manage deep-link. Defaults to the unified providers wording. */
  manageLabel?: string
  /** #504: visible scope chip (e.g. `CLI · qwen`). Absent → no chip row. */
  scopeLabel?: string
  /** #504: full option set revealed when the scope chip is cleared. */
  allModels?: readonly ModelSearchOption[]
  /** #504: clears the caller's persisted scope preference (best-effort). */
  onClearScope?: () => void
  /** REQ-870: lazy CLI model probe in flight — the list is momentarily empty. */
  loading?: boolean
  /** #494: backend-classified failure surfaced with its Fix-in-Settings action. */
  warning?: { text: string; actionLabel?: string; onAction?: () => void }
  /**
   * #1827 — the backend vendor catalogue. Group headings and the prefix fallback
   * come from it rather than from a local table, which is what makes a
   * vLLM-served `llama-…` group under its own vendor rather than under Ollama.
   * Passed in rather than fetched: the palette renders wherever its host already
   * has the catalogue, and a leaf that owns a fetch needs a client.
   */
  vendorCatalog?: ProviderVendorCatalog | null
  /**
   * #1819 — catalogue chrome: counts on headers, collapse, recency, favourites,
   * vendor marks and declared-trait badges.
   *
   * **Absent by default, and absent at every existing call site.** The composer
   * passes nothing, so its markup is byte-identical to before this ticket, which
   * is the only way to claim the composer was not touched while sharing one
   * component. Every field is individually opt-in for the same reason: a header
   * count or a star is right in a catalog an operator configures from and wrong
   * in a per-turn picker where the list is the answer.
   */
  catalogue?: ModelCatalogueChrome
  /**
   * `overlay` (default) portals the palette to `<body>` under a fixed backdrop —
   * the composer's arrangement, and the only one that works from a sticky dock.
   * `inline` renders in the flow, which is what a host inside a modal needs: a
   * portalled `z-index: 100` overlay would be painted *under* that host's own
   * `z-index: 999` stacking context and would be invisible while every assertion
   * about it still passed. `SandboxChooser` made the same call for the same
   * reason.
   */
  placement?: 'overlay' | 'inline'
  /** Host for `placement="inline"`: nothing renders at all when it is false. */
  inlineOpen?: boolean
  /**
   * #1819 — controlled query, for a host that has to know the query to say
   * anything about it.
   *
   * The palette needs it because the REQ asks for "no matches" to be
   * distinguishable from "no models configured", and those are answers about
   * *filtered* counts — which means the same `filterModelOptions` call the list
   * makes. A host that re-derived the count with a second matcher could disagree
   * with the rows on screen; passing the query in is what keeps one filter.
   *
   * Omit both props and the palette keeps its own state, exactly as before.
   */
  query?: string
  onQueryChange?: (next: string) => void
  /**
   * #1819 — the host's own copy for "this list is empty".
   *
   * Rendered instead of the built-in message, and only in the empty case. A
   * host that has four distinguishable reasons for an empty catalog cannot have
   * them decided here: this component knows a list is empty, and nothing about
   * why.
   */
  emptyState?: ReactNode
}


export default function ModelSearchPalette({
  open,
  models,
  selectedId,
  defaultId,
  multiSelect = false,
  selectedIds,
  onToggleSelect,
  memberRoster,
  onClose,
  onSelect,
  onManageSettings,
  manageLabel,
  scopeLabel,
  allModels,
  onClearScope,
  loading = false,
  warning,
  vendorCatalog = null,
  catalogue,
  placement = 'overlay',
  inlineOpen,
  query: queryProp,
  onQueryChange,
  emptyState,
}: ModelSearchPaletteProps) {
  // #1819 — controlled only when a host asks for it. `uncontrolledQuery` is
  // still the single source of truth for an uncontrolled palette, so omitting
  // both props reproduces the previous behaviour exactly.
  const [uncontrolledQuery, setUncontrolledQuery] = useState('')
  const query = queryProp ?? uncontrolledQuery
  const setQuery = useCallback(
    (next: string) => {
      if (onQueryChange) onQueryChange(next)
      else setUncontrolledQuery(next)
    },
    [onQueryChange],
  )
  // #504: the scope starts on every open and survives until the user removes
  // the chip — a fresh open re-tightens the list, matching "scoped by default".
  const [scopeCleared, setScopeCleared] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  // #1819: collapsed group names. Empty by default, and only ever written when
  // `catalogue.collapsible` is on, so the composer's palette has no code path
  // that can set it.
  const [collapsed, setCollapsed] = useState<readonly string[]>([])
  // #1833 — a host that persists the collapsed set owns it outright. Two states
  // would mean two answers to "is this group collapsed", so when the host speaks
  // this one is never written and the host's array is the single source of truth.
  const collapsedFromHost = catalogue?.collapsedIds
  // #634: keyboard focus lives either on the result rows or on the scope row
  // (chip / reveal control), so ← and ↑ from the top of the list can reach it.
  const [focusMode, setFocusMode] = useState<'rows' | 'scope'>('rows')
  const inputRef = useRef<HTMLInputElement | null>(null)
  const chipRef = useRef<HTMLSpanElement | null>(null)
  const scopeClearRef = useRef<HTMLButtonElement | null>(null)

  const scopeOn = Boolean(scopeLabel) && !scopeCleared
  // #504: the option set itself swaps — scoped list by default, the full
  // configured catalog when the chip is cleared. Scoped must be a subset of
  // all (caller contract), so the palette can branch on the arrays.
  const scopedList = models
  const allList = allModels && allModels.length >= models.length ? allModels : models
  const effectiveModels = scopeOn ? scopedList : allList

  const visible = useMemo(
    () => filterModelOptions(effectiveModels, query, vendorCatalog),
    [effectiveModels, query, vendorCatalog],
  )
  const groups = useMemo(
    () => groupModelOptions(visible, vendorCatalog),
    [visible, vendorCatalog],
  )
  /**
   * #1819 — the rows the arrow keys can actually land on.
   *
   * A collapsed group contributes its heading and no rows, so it must contribute
   * no entries here either: `activeIdx` is an index into this list, and
   * `aria-activedescendant` points at `os-model-row-<id>` from the same index. With
   * `catalogue.collapsible` off, `collapsed` is empty, `openGroups` is `groups`
   * and `navigable` is `visible` — the identical array the composer has always
   * navigated, so the composer's keyboard behaviour is unchanged by construction
   * rather than by a parallel code path.
   */
  /**
   * #1833 — the host's persisted set when it has one, this component's own
   * otherwise. Declared before `openGroups` because that is the first reader, and
   * a second name for "collapsed" would be exactly the drift this replaces.
   */
  const collapsedNames = collapsedFromHost ?? collapsed
  const openGroups = useMemo(
    () => (collapsedNames.length === 0 ? groups : groups.filter((group) => !collapsedNames.includes(group.name))),
    [groups, collapsedNames],
  )
  const navigable = useMemo(() => openGroups.flatMap((group) => group.models), [openGroups])
  const toggleGroup = useCallback(
    (name: string) => {
      if (catalogue?.onToggleCollapsed) {
        catalogue.onToggleCollapsed(name)
        return
      }
      setCollapsed((prev) => (prev.includes(name) ? prev.filter((row) => row !== name) : [...prev, name]))
    },
    [catalogue],
  )

  useEffect(() => {
    setActiveIdx(0)
    setFocusMode('rows')
    descendFromRef.current = null
  }, [query, effectiveModels, open])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setScopeCleared(false)
    setFocusMode('rows')
    descendFromRef.current = null
    // #1819: a re-open shows every group. Collapse is a reading position, not a
    // stored preference — the composer's palette keeps no such state at all, and
    // #1833 gave the *catalog* a host-persisted set instead of this reset, so an
    // agent-config operator's collapsed vendor is still collapsed next time.
    if (collapsedFromHost === undefined) setCollapsed([])
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [open])

  const choose = useCallback(
    (row: ModelSearchOption | undefined) => {
      if (!row) return
      if (multiSelect && onToggleSelect) {
        onToggleSelect(row)
        return
      }
      onSelect(row)
      onClose()
    },
    [multiSelect, onToggleSelect, onClose, onSelect],
  )

  const openManage = useCallback(() => {
    onClose()
    if (onManageSettings) {
      onManageSettings()
      return
    }
    openSettingsSheet({ section: 'llm-profiles' })
  }, [onClose, onManageSettings])

  const activeIdxRef = useRef(activeIdx)
  activeIdxRef.current = activeIdx
  // #1819: the arrow keys walk `navigable`, not `visible` — a collapsed group's
  // rows are on screen in neither, and `activeIdx` is an index into the same list
  // `aria-activedescendant` reads.
  const navigableRef = useRef(navigable)
  navigableRef.current = navigable
  // `groupStart` documents "first VISIBLE row index", so the ref holds the open
  // groups: counting a collapsed group's rows would hand the descent an index
  // that names a hidden row.
  const groupsRef = useRef(openGroups)
  groupsRef.current = openGroups
  const scopeOnRef = useRef(scopeOn)
  scopeOnRef.current = scopeOn
  const focusModeRef = useRef(focusMode)
  focusModeRef.current = focusMode
  // #634: agent row the user descended from (agent row → its model group).
  const descendFromRef = useRef<number | null>(null)

  /** First visible row index of the given group (groups are contiguous). */
  const groupStart = useCallback((groupIdx: number) => {
    let start = 0
    for (let i = 0; i < groupIdx && i < groupsRef.current.length; i += 1) {
      start += groupsRef.current[i].models.length
    }
    return start
  }, [])

  /**
   * #634: the model group an agent row descends into. Groups nest by the
   * `Parent · child` naming convention (the picker emits `CLI · agy models`),
   * so prefer the selection's own subgroup; with exactly two groups the other
   * one is unambiguous.
   */
  const descendTargetGroup = useCallback((provider: string, label: string) => {
    const groups = groupsRef.current
    const own = groups.findIndex((g) => g.name === provider)
    const ownName = own >= 0 ? groups[own].name : provider
    const byLabel = groups.findIndex(
      (g) => g.name === `${ownName} · ${label} models` || g.name.startsWith(`${ownName} · ${label}`),
    )
    if (byLabel >= 0) return byLabel
    const byPrefix = groups.findIndex((g) => g.name.startsWith(`${ownName} ·`))
    if (byPrefix >= 0) return byPrefix
    if (groups.length === 2 && own >= 0) return 1 - own
    return -1
  }, [])

  const focusScope = useCallback(() => {
    const el = scopeOnRef.current ? chipRef.current : scopeClearRef.current
    if (!el) return
    setFocusMode('scope')
    el.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      const items = navigableRef.current
      /**
       * #1819 — a PRINTABLE shortcut must not eat a keystroke aimed at the search
       * field, which lives inside this dialog and so reaches this window listener.
       * Every key above is non-printable and was always safe; `f` is the first one
       * that is not, so it is the first that needs the guard. Without it, typing
       * "fast" into the search box would pin a model on the `f`.
       */
      const typing =
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key.toLowerCase() === 'f' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (!catalogue?.favourites) return
        const row = items[activeIdxRef.current]
        if (!row) return
        event.preventDefault()
        catalogue.favourites.onToggle(row.id)
        return
      }
      const fromMemberBar =
        event.target instanceof HTMLElement &&
        Boolean(event.target.closest('[data-member-selection]'))
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        if (fromMemberBar) inputRef.current?.focus()
        setFocusMode('rows')
        setActiveIdx((i) => Math.min(i + 1, Math.max(0, items.length - 1)))
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        if (fromMemberBar) inputRef.current?.focus()
        // #634: from the very top, ↑ reaches the scope row (chip / reveal).
        if (
          !fromMemberBar &&
          activeIdxRef.current === 0 &&
          focusModeRef.current === 'rows' &&
          scopeLabel
        ) {
          focusScope()
          return
        }
        setFocusMode('rows')
        setActiveIdx((i) => Math.max(i - 1, 0))
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        setFocusMode('rows')
        setActiveIdx(0)
        return
      }
      if (event.key === 'End') {
        event.preventDefault()
        setFocusMode('rows')
        setActiveIdx(Math.max(0, items.length - 1))
        return
      }
      // #634: ←/→ mirror the reading direction. Inline-end descends from an
      // agent row into its model group (and exits the scope row); inline-start
      // returns from a descent, or reaches the scope row from the very top.
      const rtl = document.documentElement.getAttribute('dir') === 'rtl'
      const inlineEnd = rtl ? 'ArrowLeft' : 'ArrowRight'
      const inlineStart = rtl ? 'ArrowRight' : 'ArrowLeft'
      if (event.key === inlineEnd) {
        event.preventDefault()
        if (focusModeRef.current === 'scope') {
          setFocusMode('rows')
          setActiveIdx(0)
          return
        }
        const current = items[activeIdxRef.current]
        const provider = (current?.provider || '').trim()
        const isAgentRow = Boolean(current?.kind) && scopeOnRef.current && provider !== ''
        if (!isAgentRow) return
        const groupIdx = descendTargetGroup(provider, current?.label || '')
        if (groupIdx < 0) return
        descendFromRef.current = activeIdxRef.current
        setFocusMode('rows')
        setActiveIdx(groupStart(groupIdx))
        return
      }
      if (event.key === inlineStart) {
        event.preventDefault()
        if (activeIdxRef.current === 0 && descendFromRef.current === null) {
          focusScope()
          return
        }
        if (focusModeRef.current === 'rows') {
          const from = descendFromRef.current
          if (from !== null && items[from]) {
            descendFromRef.current = null
            setActiveIdx(from)
          }
        }
        return
      }
      if (event.key === 'Enter') {
        if (event.target instanceof HTMLButtonElement) return
        if (focusModeRef.current === 'scope') return // scope row handles its own activation
        event.preventDefault()
        choose(items[activeIdxRef.current])
        return
      }
      if ((event.ctrlKey || event.metaKey) && /^[1-9]$/.test(event.key)) {
        event.preventDefault()
        choose(items[Number(event.key) - 1])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [catalogue, choose, onClose, open, groupStart, descendTargetGroup, focusScope, scopeLabel])

  // #1819 — a collapse control is a real focusable button, so it handles its own
  // activation. Collapsing a heading is a reading act, not a change of model, so
  // the row selection stays where it is.
  const headingKey = (event: ReactKeyboardEvent, name: string) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    event.stopPropagation()
    toggleGroup(name)
  }
  const favouriteIds = catalogue?.favourites?.ids
  const favouriteSet = useMemo(() => new Set(favouriteIds ?? []), [favouriteIds])
  /** #1819 — the row the footer pin control acts on. */
  const favouriteActiveRow = navigable[activeIdx]
  const favouriteActive = Boolean(favouriteActiveRow && favouriteSet.has(favouriteActiveRow.id))
  const recentStrip = (catalogue?.recentIds ?? []).filter((id) =>
    effectiveModels.some((row) => row.id === id),
  )
  // #1819 — an inline catalog's host owns open/closed; a portalled one keeps the
  // prop it always had. `inlineOpen` defaults to true, so a host that renders the
  // palette only while it is open does not have to pass anything.
  const shown = placement === 'inline' ? inlineOpen !== false : open
  if (shown === false) return null
  const emptySearch = effectiveModels.length > 0 && visible.length === 0

  const dialog = (
    <div
      role="dialog"
      aria-modal={placement === 'inline' ? undefined : 'true'}
      aria-label="Models"
      data-testid="os-model-search-palette"
      data-placement={placement}
      className={[
        'os-search-palette',
        placement === 'inline' ? 'os-search-palette--inline' : 'os-search-palette--centered os-search-palette--workspace',
      ].join(' ')}
    >
        <div className="os-search-palette__field">
          <Search className="h-4 w-4 shrink-0 text-base-content/45" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
            aria-label="Filter models"
            aria-controls="os-model-results"
            aria-activedescendant={
              navigable[activeIdx] ? `os-model-row-${navigable[activeIdx].id}` : undefined
            }
            role="combobox"
            aria-expanded="true"
            autoComplete="off"
            className="os-search-palette__input"
          />
        </div>

        {scopeLabel ? (
          <div
            className={[
              'os-search-palette__scope',
              focusMode === 'scope' ? 'os-search-palette__scope--focus' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            data-testid="os-palette-scope-row"
          >
            <span
              ref={chipRef}
              tabIndex={scopeCleared ? -1 : 0}
              className="os-search-palette__scope-chip"
              data-testid="os-palette-scope"
              title="Showing options for the current context only"
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  event.stopPropagation()
                  setScopeCleared(true)
                  onClearScope?.()
                  setFocusMode('rows')
                }
              }}
            >
              {scopeLabel}
            </span>
            <button
              type="button"
              ref={scopeClearRef}
              className="os-search-palette__scope-clear"
              data-testid="os-palette-scope-clear"
              aria-label={
                scopeCleared ? 'Scope removed — showing all configured options' : 'Remove scope and show all configured options'
              }
              aria-pressed={scopeCleared}
              onClick={() => {
                // The label promises 'restore scope' — make the toggle real.
                if (!scopeCleared) onClearScope?.()
                setScopeCleared(!scopeCleared)
              }}
            >
              {scopeCleared ? 'Showing all — restore scope' : 'Show all configured options ✕'}
            </button>
          </div>
        ) : null}

        {memberRoster ? (
          <div
            className="os-member-selection"
            data-testid="member-selection-bar"
            data-member-selection="true"
            role="group"
            aria-label="Member selection"
          >
            <span
              className="os-member-selection__count"
              data-testid="member-selection-count"
              data-selected={String(memberRoster.selected)}
              data-total={String(memberRoster.total)}
              role="status"
              aria-live="polite"
            >
              {memberRoster.countLabel}
            </span>
            <div className="os-member-selection__actions">
              <button
                type="button"
                className="os-member-selection__btn"
                data-testid="member-select-all"
                disabled={memberRoster.selectAllDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => memberRoster.onSelectAll()}
              >
                Select all
              </button>
              <button
                type="button"
                className="os-member-selection__btn"
                data-testid="member-solo"
                disabled={memberRoster.soloDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => memberRoster.onSolo(navigable[activeIdx]?.id)}
              >
                Solo
              </button>
            </div>
          </div>
        ) : null}

        {loading ? (
          <div
            className="os-routing-menu__loading"
            data-testid="routing-model-loading"
            role="status"
            aria-live="polite"
            aria-label="Loading..."
          >
            <span className="loading loading-spinner loading-sm" aria-hidden="true" />
            <span>Loading...</span>
          </div>
        ) : null}
        {!loading && warning ? (
          <div className="os-routing-menu__warning" data-testid="routing-model-warning" role="status">
            {warning.text}
            {warning.onAction ? (
              <button
                type="button"
                className="btn btn-xs btn-primary mt-1"
                data-testid="routing-model-warning-action"
                onClick={() => {
                  onClose()
                  warning.onAction?.()
                }}
              >
                {warning.actionLabel || 'Fix in Settings'}
              </button>
            ) : null}
          </div>
        ) : null}
        {/* #1819 — recency, as a strip outside the listbox. Its buttons are not
            `role="option"`, so they never enter `activeIdx` and never render a
            second copy of a row id the listbox already owns. A recent id with no
            row in this scope is dropped rather than shown as a dead chip. */}
        {recentStrip.length > 0 ? (
          <div
            className="os-model-catalog__recent"
            data-testid="os-model-recent"
            role="group"
            aria-label={catalogue?.recentLabel || 'Recently dispatched models'}
          >
            <span className="os-model-catalog__recent-label" aria-hidden="true">
              Recent
            </span>
            {recentStrip.map((id) => {
              const recentRow = effectiveModels.find((candidate) => candidate.id === id)
              return (
                <button
                  key={`recent-${id}`}
                  type="button"
                  className="os-model-catalog__recent-chip"
                  data-testid={`os-model-recent-${id}`}
                  data-model-id={id}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(recentRow)}
                >
                  {recentRow?.label || id}
                </button>
              )
            })}
          </div>
        ) : null}
        <ul
          id="os-model-results"
          role="listbox"
          aria-label="Models"
          aria-multiselectable={memberRoster ? 'true' : undefined}
          className="os-search-palette__list"
        >
          {/* #1819 — the host's copy wins, and only in the empty case. It is
              tested first because "no models configured" and "no matches" are
              different problems, and the built-in message says neither. */}
          {emptyState !== undefined &&
          !loading &&
          !warning &&
          (effectiveModels.length === 0 || emptySearch) ? (
            <li className="os-model-catalog__state-host">{emptyState}</li>
          ) : effectiveModels.length === 0 && !loading && !warning ? (
            <li className="os-search-empty">No models.</li>
          ) : emptySearch && !loading && !warning ? (
            <li className="os-search-empty">
              {query.trim() ? `No matches for “${query.trim()}”.` : 'No models.'}
            </li>
          ) : (
            groups.flatMap((group) => {
              const isCollapsed = collapsedNames.includes(group.name)
              // #1819 — the count is of what is on screen for THIS heading after
              // the query, so a count can never overstate the offer the way a
              // total-from-the-server would while a filter narrows the list.
              const count = group.models.length
              const mark = catalogue?.vendorMarks ? vendorIconKey(vendorCatalog, group.name) : null
              const Mark = mark ? providerIconComponentFor(mark) : null
              const headingText = (
                <>
                  {Mark ? (
                    <Mark
                      className="os-model-catalog__vendor"
                      aria-hidden="true"
                      data-catalog-vendor-mark={mark}
                    />
                  ) : null}
                  <span className="os-model-catalog__group-name">{group.name}</span>
                  {catalogue ? (
                    <span
                      className="os-model-catalog__count"
                      data-testid={`os-model-group-count-${group.name}`}
                      aria-hidden="true"
                    >
                      {count}
                    </span>
                  ) : null}
                </>
              )
              // #1833 — the collapse affordance is for a vendor long enough to be
              // worth folding, not for every heading. Below the threshold the
              // heading keeps its mark, its name and its count; only the
              // disclosure button is withheld.
              const collapsible = Boolean(catalogue?.collapsible) && count > COLLAPSIBLE_GROUP_MIN
              const heading = collapsible ? (
                <li
                  key={`group-${group.name}`}
                  className="os-search-group os-model-catalog__group"
                  role="presentation"
                  data-testid={`os-model-group-${group.name}`}
                  data-collapsed={isCollapsed ? 'true' : 'false'}
                  data-model-count={count}
                >
                  <button
                    type="button"
                    className="os-model-catalog__group-toggle"
                    data-testid={`os-model-group-toggle-${group.name}`}
                    aria-expanded={isCollapsed ? 'false' : 'true'}
                    onKeyDown={(event) => headingKey(event, group.name)}
                    onClick={() => toggleGroup(group.name)}
                  >
                    {headingText}
                    <span className="os-model-catalog__chevron" aria-hidden="true">
                      {isCollapsed ? '▸' : '▾'}
                    </span>
                  </button>
                  <span className="os-model-catalog__sr">
                    {isCollapsed ? `Show ${count} models` : `Hide ${count} models`}
                  </span>
                </li>
              ) : (
                // #1833 — below the collapse threshold the heading keeps its mark,
                // its name and its count; only the *disclosure button* is withheld.
                // The REQ asks for a collapse affordance on long vendors, not for
                // short vendors to lose their brand mark or their row count.
                <li
                  key={`group-${group.name}`}
                  className={
                    catalogue
                      ? 'os-search-group os-model-catalog__group'
                      : 'os-search-group'
                  }
                  role="presentation"
                  data-testid={`os-model-group-${group.name}`}
                  // #1833 — the count/mark attributes are catalogue chrome. They
                  // are stamped only when `catalogue` is set, so the composer's
                  // palette (which passes no `catalogue`) keeps byte-identical
                  // markup — the #1812 line, and the only way to claim it.
                  {...(catalogue
                    ? { 'data-collapsible': collapsible ? 'true' : 'false', 'data-model-count': count }
                    : {})}
                >
                  {catalogue ? headingText : group.name}
                </li>
              )
              if (isCollapsed && collapsible) return [heading]
              const rows = group.models.map((row) => {
                // `navigable`, not `visible`: a collapsed group's rows are gone
                // from both, so the index the arrow keys carry and the index the
                // row is drawn at cannot drift apart.
                const idx = navigable.indexOf(row)
                const current = multiSelect && selectedIds
                  ? selectedIds.includes(row.id)
                  : row.id === selectedId
                const isDefault = Boolean(defaultId) && row.id === defaultId
                const starred = favouriteSet.has(row.id)
                // #1833 — computed once, then asked twice: which axes the operator
                // stated, and therefore whether the row needs the honest unknown.
                const caps = capabilityBadges(row.capabilities, row.id)
                return (
                  <li
                    key={row.id}
                    id={`os-model-row-${row.id}`}
                    role="option"
                    aria-selected={idx >= 0 && idx === activeIdx}
                    aria-current={current ? 'true' : undefined}
                    data-testid={`os-model-row-${row.id}`}
                    data-model-id={row.id}
                    data-current={current ? 'true' : 'false'}
                    data-default={isDefault ? 'true' : 'false'}
                    data-favourite={starred ? 'true' : 'false'}
                    className={[
                      'os-search-row',
                      idx === activeIdx ? 'os-search-row--active' : '',
                      current ? 'os-search-row--current' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onMouseMove={() => {
                      if (idx >= 0) setActiveIdx(idx)
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(row)}
                  >
                    <span className="os-search-row__icon" aria-hidden="true">
                      {current ? <Check className="h-4 w-4" /> : null}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="os-search-row__name">{row.label}</span>
                      <span className="os-search-row__desc">
                        {row.description || row.id}
                        {row.tag ? ` · ${row.tag}` : ''}
                      </span>
                      {/* #1833 — three states, kept apart.
                          `traits_declared: false` means the backend inferred those
                          0..1 numbers (from a substring of the id, or from its
                          neutral fallback), so no percentage may be drawn from
                          them; `capabilities` are the operator's per-axis
                          declarations, and a model with none says so in words
                          rather than reading as a row with nothing. */}
                      <span className="os-model-catalog__traits">
                        {row.traits?.contextLength ? (
                          <span
                            className="os-model-catalog__trait"
                            data-testid={`os-model-trait-context-${row.id}`}
                            data-trait="context"
                          >
                            {formatTokenWindow(row.traits.contextLength)} context
                          </span>
                        ) : null}
                        {caps}
                        {caps.length === 0 ? (
                          <span
                            className="os-model-catalog__trait os-model-catalog__trait--unknown"
                            data-testid={`os-model-capabilities-unknown-${row.id}`}
                            data-trait="capabilities-unknown"
                          >
                            {CAPABILITIES_UNKNOWN_TEXT}
                          </span>
                        ) : null}
                        {row.traitsDeclared === false ? null : (
                          <>
                            {traitBadge('intelligence', row.traits?.intelligence, row.id)}
                            {traitBadge('speed', row.traits?.speed, row.id)}
                            {traitBadge('cost', row.traits?.cost, row.id)}
                          </>
                        )}
                      </span>
                    </span>
                    {catalogue?.favourites && starred ? (
                      /* A pinned row says so with a GLYPH, and the glyph is not a
                         control. This used to be a `<button>` inside the
                         `role="option"`, which is invalid (an option may not
                         contain a focusable child) and — measured, not guessed —
                         folded the star's `aria-label` into the option's own
                         accessible name, so `getByRole('option', {name: 'gpt-4o'})`
                         no longer found the row it was looking for. The control
                         moved to the footer, where it acts on the highlighted row. */
                      <span
                        className="os-model-catalog__favourite-mark"
                        aria-hidden="true"
                        data-testid={`os-model-favourite-mark-${row.id}`}
                      >
                        <Star className="h-3.5 w-3.5" fill="currentColor" />
                      </span>
                    ) : null}
                    {isDefault ? (
                      <span className="os-search-row__badge">Default</span>
                    ) : null}
                    {/* #1218: the ⌃N slot chips are gone — slots broke on every
                        reorder; ↑↓/↵/Esc in the footer are the affordances. */}
                  </li>
                )
              })
              return [heading, ...rows]
            })
          )}
        </ul>

        <div className="os-search-palette__footer" aria-label="Model palette actions">
          <span className="os-search-tip">
            <kbd className="kbd kbd-xs">↑↓</kbd> Navigate
          </span>
          <span className="os-search-tip">
            <kbd className="kbd kbd-xs">↵</kbd> Select
          </span>
          <span className="os-search-tip">
            <kbd className="kbd kbd-xs">Esc</kbd> Close
          </span>
          {catalogue?.favourites ? (
            <button
              type="button"
              className="os-model-catalog__favourite-control"
              data-testid="os-model-favourite-toggle"
              // Names the highlighted row, because "favourite what?" is the
              // question a control outside the list raises.
              aria-pressed={favouriteActive}
              disabled={!favouriteActiveRow}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (favouriteActiveRow) catalogue.favourites?.onToggle(favouriteActiveRow.id)
              }}
            >
              <Star
                className="h-3.5 w-3.5"
                aria-hidden="true"
                fill={favouriteActive ? 'currentColor' : 'none'}
              />
              {favouriteActive
                ? `Unpin ${favouriteActiveRow?.label}`
                : favouriteActiveRow
                  ? `Pin ${favouriteActiveRow.label}`
                  : 'Pin'}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost btn-xs ml-auto text-primary"
            data-testid="os-model-manage-api"
            onClick={openManage}
          >
            <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
            {manageLabel || 'Manage providers in Settings'}
          </button>
        </div>
      </div>
  )

  // #1819 — `placement="inline"` stays in the flow, and this is the reason.
  //
  // #1697 portalled the palette to `<body>` because the composer's own host (the
  // sticky dock) opened a stacking context that trapped the fixed overlay's
  // `z-index: 100`. An agent-config host has the mirror-image problem: it is a
  // `z-index: 999` modal, so a portalled `z-index: 100` overlay is painted
  // *underneath* its host — invisible, unfocusable, and every assertion about it
  // still green. `SandboxChooser` reached the same conclusion for the same reason
  // and said so. Inline also means no backdrop and no focus trap to fight, which
  // is what the host's own dialog already provides.
  if (placement === 'inline') return dialog

  // #1697: portalled to <body>. The palette is mounted inside the composer
  // (`.os-routing-picker` → `.os-chat-bottom-dock sticky bottom-0 z-20`), and
  // a positioned element with a z-index opens a stacking context — so the
  // `position: fixed` overlay's own `z-index: 100` only ranked *inside* that
  // dock, and the left sidepane (`lg:z-30`) painted over the dialog's leading
  // edge. The DOM subtree carried the trap, not the geometry: the fixed box
  // already resolved against the viewport; only the paint order was wrong.
  // Portalling lifts the overlay to the body stacking context, above the rail;
  // `.os-search-overlay--workspace` then centres it in the workspace itself so
  // the popup lands beside the sidepane rather than on top of it.
  return createPortal(
    <div
      className="os-search-overlay os-search-overlay--centered os-search-overlay--workspace"
      data-testid="os-model-search-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      {dialog}
    </div>,
    document.body,
  )
}
