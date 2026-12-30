/**
 * #1819 — the model catalog on **agent config**, and the only place in the tree
 * that offers one.
 *
 * Why this is a field over a palette, not a second palette
 * -------------------------------------------------------
 * `ModelSearchPalette` already is the searchable catalog: `filterModelOptions`
 * for the query, `groupModelOptions` for the vendor groups, ↑↓/↵/Esc/Home/End for
 * the keyboard, focus-on-open, and the empty/loading/warning rows. This component
 * owns none of that. It owns three things the REQ asks for and the palette has no
 * opinion about:
 *
 *   1. **Four distinguishable empties.** "The provider is unavailable", "no
 *      models configured", "the load failed" and "nothing matched the query" are
 *      four different problems with four different remedies, and a native
 *      `<select>` collapses all four into a blank box.
 *   2. **Where a pick goes.** `onChoose` is one callback. The editor wires it to
 *      the server-backed default-model write (`useAgentModelDefault`), and this
 *      component has no opinion about the write path at all.
 *   3. **Placement.** `placement="inline"` — see the note at the bottom of
 *      `ModelSearchPalette` for why a portalled overlay would be invisible inside
 *      the settings modal that hosts this field.
 *
 * Search is not grouping
 * ---------------------
 * The query finds a model by name; the group answers which vendor owns it. They
 * come from two different functions in `modelSearch.ts` and are composed here, not
 * fused: a search for `anthropic` returns rows and does not move a row into a
 * group, and a group never narrows the query. `matchCount` below is computed with
 * the *same* `filterModelOptions` the list uses, so the "no matches" copy cannot
 * disagree with the rows on screen.
 *
 * Cancellation
 * ------------
 * Opening the field and walking away is the common case, and the async work it
 * starts for model selection is the parent's. So: a `mounted` ref gates every `setState` after an
 * await, and closing does not cancel anything the parent owns — it only stops
 * this component from writing. Unmounting mid-pick leaves the parent's
 * `useAgentModelDefault` ticket to retire, which is that hook's job, not this
 * one's.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import ModelSearchPalette, {
  CAPABILITIES_UNKNOWN_TEXT,
} from './ModelSearchPalette'
import {
  CAPABILITY_LABELS,
  catalogueStatus,
  type CapabilityAxis,
  type CatalogueState,
} from '../lib/modelCatalogue'
import { filterModelOptions, type ModelSearchOption } from '../lib/modelSearch'
import type { ProviderVendorCatalog } from '../lib/api/types'
import { fetchBackendAudit, recentReportedModels, type BackendAuditRow } from '../lib/backendAudit'

export interface AgentModelCatalogProps {
  /** The field's name in the editor. Also the panel's accessible name. */
  label: string
  /** Rows on offer, already scoped to this seat's provider. */
  rows: readonly ModelSearchOption[]
  /** The routing id the server holds, or `''` for "inherits the default". */
  selectedId: string
  /** Write path. One callback: the component never persists anything itself. */
  onChoose: (modelId: string) => void
  /** The catalogue request is in flight. */
  loading?: boolean
  /** The catalogue request did not answer. */
  failed?: boolean
  /**
   * The chosen provider/profile resolves to nothing usable — a dangling id, or a
   * profile with no endpoint. Distinct from "resolved, but publishes no models".
   */
  unavailable?: boolean
  onRetry?: () => void
  /** Deep-link to Settings → LLM profiles, for the "add a model" remedy. */
  onManageProviders?: () => void
  /**
   * A backend-classified partial result — the CLI probe that answered with a
   * caveat rather than a clean list. It is not `failed`: something *did* come
   * back, so claiming the load failed would be as wrong as claiming it was fine.
   */
  warning?: string
  vendorCatalog?: ProviderVendorCatalog | null
  favourites?: { ids: readonly string[]; onToggle: (modelId: string) => void }
  /** Show verified recent API models for the signed-in account. */
  showReportedRecents?: boolean
  /**
   * #1833 — vendor groups the operator has folded, and the one control that
   * changes them. Passed in rather than kept here because this panel unmounts the
   * palette on close: a `useState` in the palette would have forgotten by the next
   * open, which is exactly what "the collapsed state persisted" forbids.
   */
  collapsedIds?: readonly string[]
  onToggleCollapsed?: (groupName: string) => void
  /**
   * #1833 — the capability axes this seat demonstrably needs, so the pick can warn
   * **before** it is written instead of after a failed send.
   *
   * Only ever axes the product knows this seat needs. There is deliberately no
   * vendor-derived default: a seat that grants MCP tools needs `tools`, and
   * nothing in the tree has ever recorded that a seat needs to *see* an image, so
   * `vision` is never required on the strength of a model name.
   */
  requiredCapabilities?: readonly CapabilityAxis[]
}

/** The four states, as copy an operator can act on. Never a blank box. */
const STATE_COPY: Record<CatalogueState, { title: string; body: string }> = {
  ready: { title: '', body: '' },
  unavailable: {
    title: 'This provider is not available',
    body: 'The profile this seat routes through is not configured, so it has no models to choose from. Fix it in Settings, then come back.',
  },
  'no-models': {
    title: 'No models configured for this provider',
    body: 'The provider answered, and it publishes no models. Add one in Settings, or pick another provider for this agent.',
  },
  failed: {
    title: 'Could not load the model list',
    body: 'The request did not come back, so this is not an answer about your configuration. Try again.',
  },
  'no-match': {
    title: 'No model matches that search',
    body: 'Clear the search to see everything this provider publishes.',
  },
}

export default function AgentModelCatalog({
  label,
  rows,
  selectedId,
  onChoose,
  loading = false,
  failed = false,
  unavailable = false,
  onRetry,
  onManageProviders,
  warning,
  vendorCatalog = null,
  favourites,
  showReportedRecents = false,
  collapsedIds,
  onToggleCollapsed,
  requiredCapabilities = [],
}: AgentModelCatalogProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [auditRows, setAuditRows] = useState<BackendAuditRow[]>([])
  const panelId = useId()
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!open || !showReportedRecents) return
    let request: AbortController | undefined
    const refresh = () => {
      request?.abort()
      setAuditRows([])
      if (document.hidden) return
      const controller = new AbortController()
      request = controller
      void fetchBackendAudit(controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) setAuditRows(result)
        })
        .catch(() => {
          // The catalogue and favourites remain available without recent evidence.
        })
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      request?.abort()
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [open, showReportedRecents])

  const recentIds = useMemo(
    () => showReportedRecents ? recentReportedModels(auditRows, rows) : [],
    [showReportedRecents, auditRows, rows],
  )

  // The query resets on close rather than on open, so a re-open never shows the
  // previous search's empty state over a full list.
  const close = useCallback(() => {
    if (!mountedRef.current) return
    setOpen(false)
    setQuery('')
    setAuditRows([])
  }, [])

  const choose = useCallback(
    (row: ModelSearchOption) => {
      // Guarded: the parent's `onChoose` may unmount this field (a save that
      // closes the editor is the ordinary case), and closing after that would be
      // a state write into a component that no longer exists.
      if (!mountedRef.current) return
      onChoose(row.id)
      close()
    },
    [close, onChoose],
  )

  const toggleFavourite = useCallback(
    (modelId: string) => {
      if (!favourites) return
      favourites.onToggle(modelId)
    },
    [favourites],
  )

  /**
   * One filter, two consumers. The palette filters again to draw; this filters to
   * count. Same function, same arguments — which is the property that keeps the
   * "no matches" copy from ever claiming an empty result over a full list.
   */
  const matchCount = useMemo(
    () => filterModelOptions(rows, query, vendorCatalog).length,
    [rows, query, vendorCatalog],
  )
  /**
   * `loading` is a fifth, transient member rather than one of the four empties:
   * while the request is in flight the row count is not yet an answer, and
   * reporting "no models configured" from an empty array mid-fetch is exactly the
   * confident wrong answer the REQ is about. It resolves into one of the four, or
   * into `ready`, and never persists.
   */
  const status: CatalogueState | 'loading' = loading
    ? 'loading'
    : catalogueStatus({
        failed,
        unavailable,
        rowCount: rows.length,
        matchCount,
      })

  const current = rows.find((row) => row.id === selectedId)
  const currentLabel = current?.label || selectedId

  /**
   * #1833 — the assignment-time capability notice.
   *
   * Two halves, and the difference between them is the whole point:
   *
   * - **`unmet`** — this seat needs an axis and the selected model **declares it
   *   false**. Named, specific, and shown before the pick, not as a toast after a
   *   failed send.
   * - **`unknown`** — the model declares nothing about the axis at all. This is
   *   *not* an unmet requirement: nobody has said the model cannot, and nobody has
   *   said it can. It is stated so an operator knows the field is unannotated —
   *   and it is never phrased as a pass or a fail, because there is nothing to
   *   report.
   *
   * A model that is missing from `rows` entirely (a dangling id, or "inherits the
   * default") says nothing: this panel describes models it can see, and inventing
   * a claim about an invisible one is the exact failure the REQ is about.
   */
  const capabilityNotice = useMemo(() => {
    if (requiredCapabilities.length === 0 || !current?.capabilities) return null
    const unmet = requiredCapabilities.filter((axis) => current.capabilities?.[axis] === false)
    const unknown = requiredCapabilities.filter(
      (axis) => typeof current.capabilities?.[axis] !== 'boolean',
    )
    if (unmet.length === 0 && unknown.length === 0) return null
    const parts: string[] = []
    if (unmet.length > 0) {
      parts.push(
        `This seat needs ${unmet.map((axis) => CAPABILITY_LABELS[axis].long).join(' and ')}, and ${current.label} declares none.`,
      )
    }
    if (unknown.length > 0) {
      parts.push(
        `${unknown.map((axis) => CAPABILITY_LABELS[axis].long).join(' and ')} not declared for ${current.label} — ${CAPABILITIES_UNKNOWN_TEXT.toLowerCase()}.`,
      )
    }
    return parts.join(' ')
  }, [requiredCapabilities, current])

  const renderState = (state: CatalogueState) => {
    const copy = STATE_COPY[state]
    return (
      <div className="os-model-catalog__state" data-testid={`model-catalog-state-${state}`} data-state={state} role="status">
        <span className="os-model-catalog__state-title">{copy.title}</span>
        <span className="os-model-catalog__state-body">{copy.body}</span>
        {state === 'no-match' ? null : (
          <span className="os-model-catalog__actions">
            {state === 'failed' && onRetry ? (
              <button type="button" className="btn btn-xs" data-testid="model-catalog-retry" onClick={onRetry}>
                Try again
              </button>
            ) : null}
            {state !== 'failed' && onManageProviders ? (
              <button
                type="button"
                className="btn btn-xs"
                data-testid="model-catalog-manage"
                onClick={onManageProviders}
              >
                Open provider settings
              </button>
            ) : null}
          </span>
        )}
      </div>
    )
  }

  return (
    <div className="os-model-catalog" data-testid="agent-model-catalog">
      <button
        type="button"
        className="os-model-catalog__trigger"
        data-testid="agent-model-catalog-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          if (!mountedRef.current) return
          // Closing goes through `close`, not `setOpen(false)`, so the query is
          // cleared on the trigger exactly as it is on Escape and on a pick. A
          // re-open that inherited the last search would open straight onto the
          // "nothing matched" state over a full list.
          if (open) close()
          else setOpen(true)
        }}
      >
        <span className="os-model-catalog__current" data-testid="agent-model-catalog-current" data-inherited={current ? 'false' : 'true'}>
          {currentLabel || 'Inherits the default'}
        </span>
        <span className="os-model-catalog__hint" aria-hidden="true">
          {open ? 'Close' : 'Change'}
        </span>
        <span className="os-model-catalog__sr">{label}</span>
      </button>
      {/* #1833 — the warning sits *outside* the trigger so it is visible whether or
          not the panel is open, and `role="status"` so it is announced rather than
          being a colour change nobody hears. */}
      {capabilityNotice ? (
        <p
          className="os-model-catalog__capability-notice"
          data-testid="agent-model-catalog-capability-notice"
          role="status"
        >
          {capabilityNotice}
        </p>
      ) : null}
      {open ? (
        <div className="os-model-catalog__panel" id={panelId} data-testid="agent-model-catalog-panel">
          {status === 'ready' || status === 'loading' ? (
            <>
              {/* #1819 — asking to inherit, as one action. The old `<select>` had
                  `<option value="">Default model</option>` for this; a searchable
                  catalog has no room for a fake row in the middle of real models,
                  and `validate_agent_default` refuses a provider with no model, so
                  clearing has to be reachable or a seat's own default is stuck
                  forever. Empty string means "inherit" — the same signal the
                  cleared dropdown sent, and `pairForChoice` turns it into the
                  cleared pair. */}
              {selectedId ? (
                <button
                  type="button"
                  className="os-model-catalog__inherit"
                  data-testid="agent-model-catalog-inherit"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (!mountedRef.current) return
                    onChoose('')
                    close()
                  }}
                >
                  Clear — inherit the default
                </button>
              ) : null}
              <ModelSearchPalette
                open
                loading={status === 'loading'}
                placement="inline"
                models={rows}
                selectedId={selectedId}
                vendorCatalog={vendorCatalog}
                query={query}
                onQueryChange={setQuery}
                onClose={close}
                onSelect={choose}
                onManageSettings={onManageProviders}
                manageLabel="Manage providers in Settings"
                warning={warning ? { text: warning, onAction: onManageProviders } : undefined}
                catalogue={{
                  vendorMarks: true,
                  collapsible: true,
                  ...(favourites ? { favourites: { ids: favourites.ids, onToggle: toggleFavourite } } : {}),
                  recentIds,
                  recentLabel: 'Recently used models',
                  // #1833 — passed through only when the host speaks, so a host
                  // that does not keeps the palette's own transient behaviour
                  // rather than silently adopting a persisted empty set.
                  ...(collapsedIds ? { collapsedIds } : {}),
                  ...(onToggleCollapsed ? { onToggleCollapsed } : {}),
                }}
                emptyState={renderState('no-match')}
              />
            </>
          ) : (
            renderState(status)
          )}
        </div>
      ) : null}
    </div>
  )
}
