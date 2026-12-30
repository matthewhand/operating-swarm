/**
 * #2059 — the sandbox control for the edit-agent pane.
 *
 * Replaces a `<select>` of provider ids (`Follow global Settings` /
 * `none`), which could not answer the question the operator is actually asking —
 * *which of my configured sandboxes should this agent use?* — and whose
 * `'settings'` option was a signpost to nowhere.
 *
 * Why an in-flow popup and NOT a modal or a search palette
 * -------------------------------------------------------
 * The host is `AgentConfigSidepane`'s `Modal`, which is a native
 * `<dialog>.showModal()`. Everything outside a modal dialog is INERT, so a
 * chooser portalled to `document.body` — the pattern `ModelSearchPalette` uses
 * from the composer — renders, but is unfocusable and unclickable in a real
 * browser while sitting inside this sheet, and jsdom cannot see that at all.
 * Staying in the flow also means the popup needs no z-index, no stacking-context
 * argument and no clipping decision: those are the assertions `measure:ci` exists
 * for, and this surface is one jsdom cannot measure. So: no portal, no overlay.
 *
 * Why no search field
 * -------------------
 * The configured set is the provider list the server sends — a handful of
 * entries today, each already carrying the operator-facing name, the provider id
 * and a one-line description. A filter box over three rows is noise. The list
 * scrolls (`max-block-size`) so a longer set stays usable, and every entry is
 * always rendered, which is the property a filter would have hidden anyway.
 *
 * Why the query lives in the POPUP, not here
 * ------------------------------------------
 * The collapsed control answers two questions — what is this field, and what is
 * it set to — and neither needs the server. So the sandbox read is mounted with
 * the popup: a pane nobody opens never fetches the set, and a pane mounted
 * anywhere that has no `QueryClient` still renders a working control. What the
 * popup learns it reports back through `onResolved`, which is what lets the
 * collapsed hint name the provider being inherited once it has been seen.
 *
 * Focus, deliberately not delegated
 * --------------------------------
 * The repo's `OverlayFocusTrap` resolves focusability through `tabbable`, which
 * treats every node as hidden without a layout engine — its initial focus and its
 * wrap-around are unassertable in jsdom. So the popup owns focus outright: a
 * roving `tabIndex` over `[data-sandbox-focus]` nodes, `Tab` wrapped by hand at
 * the popup boundary, and focus handed back to the trigger on unmount. What that
 * buys is testable (`document.activeElement` after a `keyDown`); what it does NOT
 * buy is a claim about a real browser's tab cycle past this popup, which nothing
 * here asserts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { Check, ChevronDown, Loader2, Settings2, TriangleAlert } from 'lucide-react'
import { openSettingsSheet } from './settings/kernel'
import {
  probeLatency,
  probeSandboxProvider,
  providerLabel,
  useSandboxSettings,
  type SandboxProviderDescriptor,
  type SandboxSettings,
} from '../lib/sandboxSettings'

/**
 * The value token for "whatever Settings says". Deliberately not a provider id:
 * inheriting and picking the deployment's own default are different intents and
 * they persist differently (`{provider, _clear: true}` vs `{provider}`), so they
 * get different tokens and different words in the list.
 */
export const SANDBOX_INHERIT = 'inherit'

/** Marker attribute for the nodes inside the popup that own the tab cycle. */
const FOCUSABLE = '[data-sandbox-focus]'

const LABEL = 'Sandbox tools'
const GLOBAL_UNTOUCHED = 'The global provider stays untouched.'

export interface SandboxChooserProps {
  /** `SANDBOX_INHERIT`, or a provider id from the configured set. */
  value: string
  onSelect: (value: string) => void
}

export default function SandboxChooser({ value, onSelect }: SandboxChooserProps) {
  const [open, setOpen] = useState(false)
  // The last payload the popup saw. Held here only so the collapsed hint can
  // name the provider being inherited; `null` until the chooser has been opened
  // once, and the hint says something true without it.
  const [resolved, setResolved] = useState<SandboxSettings | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const providers = resolved?.providers ?? []
  const effectiveId = (resolved?.provider ?? '').trim()
  const effectiveLabel = effectiveId ? providerLabel(providers, effectiveId) : ''
  const inheriting = value === SANDBOX_INHERIT
  // Inheritance has a name of its own — it is not a provider, and looking one up
  // among the providers would print the token. A chosen provider is named from
  // the set; while the set is unknown the raw token stands in rather than
  // "Follow Settings", because the one thing this control must never do is answer
  // "Follow Settings" for a value that is not inheriting — that is the
  // inheritance/explicit collapse this control exists to prevent.
  const selectedName = inheriting ? 'Follow Settings' : providerLabel(providers, value) || value
  const hint = inheriting
    ? resolved?.unavailable_provider
      ? `${resolved.unavailable_provider.label} is unavailable. Inherited execution tools are disabled.`
      : effectiveLabel
      ? `Inherits ${effectiveLabel} from Settings.`
      : 'Inherits the global provider from Settings.'
    : resolved && !providers.some(p=>p.id===value)
      ? 'This agent’s configured provider is unavailable. Execution tools are disabled; choose a supported provider.'
      : `This agent only — overrides Settings${
        effectiveLabel ? ` (${effectiveLabel})` : ''
      }. ${GLOBAL_UNTOUCHED}`

  const onResolved = useCallback((payload: SandboxSettings) => setResolved(payload), [])

  return (
    <div role="group" aria-labelledby="sandbox-chooser-label" data-testid="sandbox-chooser">
      {/* A literal id, because one agent sidepane is modal and there is never a
          second instance to collide with it. */}
      <span id="sandbox-chooser-label" className="mb-1 block text-sm font-medium">
        {LABEL}
      </span>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`${LABEL}: ${selectedName}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? 'sandbox-chooser-list' : undefined}
        aria-describedby="sandbox-chooser-hint"
        className="btn btn-sm btn-block justify-between border-base-300 bg-base-100 text-left font-normal"
        data-testid="sandbox-opt-in"
        onClick={() => setOpen((prev) => !prev)}
      >
        {/* Wraps for the same reason the row's name does: the collapsed control
            is where the machine is named most often, and it is the narrowest box
            in the pane. daisyUI's `.btn` no longer sets `white-space: nowrap`,
            so this is the only thing that could single-line it — and nothing
            does. */}
        <span className="os-sandbox-chooser__name block break-words">
          {selectedName}
        </span>
        <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
      </button>
      <p id="sandbox-chooser-hint" className="mt-1 block text-[11px] text-base-content/50">
        {hint}
      </p>

      {open ? (
        <SandboxPopup
          value={value}
          onSelect={onSelect}
          onResolved={onResolved}
          returnFocusRef={triggerRef}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  )
}

type Availability =
  | { state: 'unchecked' }
  | { state: 'checking' }
  | { state: 'reachable'; detail: string; latencyMs: number | null }
  | { state: 'unreachable'; detail: string; classification?: string; operatorHint?: string }

interface ChooserRow {
  value: string
  name: string
  providerId: string
  description: string
  dangerous: boolean
  inherit: boolean
}

interface SandboxPopupProps {
  value: string
  onSelect: (value: string) => void
  onResolved: (payload: SandboxSettings) => void
  returnFocusRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
}

function SandboxPopup({
  value,
  onSelect,
  onResolved,
  returnFocusRef,
  onClose,
}: SandboxPopupProps) {
  const [availability, setAvailability] = useState<Record<string, Availability>>({})
  const [checking, setChecking] = useState(false)
  const settingsQuery = useSandboxSettings()

  const popupRef = useRef<HTMLDivElement | null>(null)

  const settings = settingsQuery.data
  const readOnly = settings?.read_only === true
  const providers: SandboxProviderDescriptor[] = settings?.providers ?? []
  const effectiveId = (settings?.provider ?? '').trim()
  const effectiveLabel = effectiveId ? providerLabel(providers, effectiveId) : ''

  // Report the payload up so the collapsed control can name what is being
  // inherited. Once seen it stays seen: the collapsed control must not forget an
  // answer the operator was already given.
  useEffect(() => {
    if (settings) onResolved(settings)
  }, [settings, onResolved])

  const rows = useMemo<ChooserRow[]>(() => {
    const inherit: ChooserRow = {
      value: SANDBOX_INHERIT,
      name: 'Follow Settings',
      providerId: '',
      description: settings?.unavailable_provider
        ? `${settings.unavailable_provider.label} is unavailable. Inherited execution tools are disabled.`
        : effectiveLabel
        ? `Inherits ${effectiveLabel} from Settings.`
        : 'Inherits the global provider.',
      dangerous: false,
      inherit: true,
    }
    return [
      inherit,
      ...providers.map((p) => ({
        value: p.id,
        // `label` is the server's operator-facing name for this sandbox, and the
        // provider id rides underneath it: "which of my two" is answered by the
        // pair, never by the id alone, which is what the `<select>` showed.
        name: p.label,
        providerId: p.id,
        description: p.description,
        dangerous: Boolean(p.dangerous),
        inherit: false,
      })),
    ]
  }, [providers, effectiveLabel, settings?.unavailable_provider])

  const selectedRowIndex = rows.findIndex((row) => row.value === value)
  // Roving tabindex always has a home: an unresolved value (the set has not
  // landed yet, or names a provider this deployment does not offer) falls back
  // to the first row rather than leaving every row out of the tab order.
  const selectedIndex = Math.max(0, selectedRowIndex)

  const focusables = useCallback((): HTMLElement[] => {
    const popup = popupRef.current
    if (!popup) return []
    return Array.from(popup.querySelectorAll<HTMLElement>(FOCUSABLE))
  }, [])

  const focusAt = useCallback(
    (index: number) => {
      const nodes = focusables()
      if (nodes.length === 0) return
      nodes[((index % nodes.length) + nodes.length) % nodes.length].focus()
    },
    [focusables],
  )

  const commit = useCallback(
    (next: string) => {
      if (readOnly) return
      onSelect(next)
      onClose()
    },
    [onClose, onSelect, readOnly],
  )

  // Open: focus the current choice — never blindly the first row, which would
  // read as "you are here" for a row this agent is not on. Close: hand focus
  // back to the trigger, so a keyboard user is not dropped at the top of the
  // sheet.
  //
  // No dependency array, on purpose. The popup's own content arrives
  // asynchronously (the sandbox set is a query), and an effect keyed on mount
  // alone would run against an empty list and never look again — which is how
  // focus silently ends up on `<body>` with the list open.
  const focusedForOpen = useRef(false)
  useEffect(() => {
    if (focusedForOpen.current) return
    const popup = popupRef.current
    if (!popup) return
    const options = Array.from(popup.querySelectorAll<HTMLElement>('[role="option"]'))
    const target = options[Math.min(selectedIndex, options.length - 1)]
    // While the set is still in flight there is nothing to focus that says
    // anything, and latching onto a footer button would leave focus there for
    // the rest of the opening. So wait for the list, and take the first ENABLED
    // control only if the list is never coming (an errored read).
    const fallback = settingsQuery.isPending
      ? undefined
      : focusables().find((node) => !(node instanceof HTMLButtonElement && node.disabled))
    const node = target ?? fallback
    if (!node) return
    focusedForOpen.current = true
    node.focus()
  })

  // Unmounting is "closed" by every route out of this popup — Escape, an outside
  // pointer, a selection — so the restore belongs here rather than in each one.
  useEffect(
    () => () => {
      returnFocusRef.current?.focus()
    },
    [returnFocusRef],
  )

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (popupRef.current?.contains(target) || returnFocusRef.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [onClose, returnFocusRef])

  /**
   * Availability is a PROBE, not a field on the payload: the settings GET
   * carries no live status, and inventing one here would be a lie. So every
   * entry starts `unchecked`, and asking runs the same endpoint the Settings
   * pane's "Test provider" button uses.
   *
   * Probing is never automatic: `POST /v1/settings/sandbox/test` executes a
   * command — host python for bare metal. An operator who
   * asks "is this up?" gets a real answer; a pane that opens itself does not run
   * anything on their machine.
   */
  const checkAvailability = useCallback(async () => {
    if (readOnly) return
    const targets = providers.map((p) => p.id)
    if (targets.length === 0) return
    setChecking(true)
    setAvailability({})
    for (const id of targets) {
      setAvailability((prev) => ({ ...prev, [id]: { state: 'checking' } }))
      try {
        const result = await probeSandboxProvider(id)
        setAvailability((prev) => ({
          ...prev,
          [id]: result.ok
            ? {
                state: 'reachable',
                detail: result.detail,
                latencyMs: probeLatency(result),
              }
            : {
                state: 'unreachable',
                detail: result.detail,
                classification: result.classification,
                operatorHint: result.operator_hint,
              },
        }))
      } catch (error) {
        setAvailability((prev) => ({
          ...prev,
          [id]: {
            state: 'unreachable',
            detail: error instanceof Error ? error.message : 'Probe failed.',
            classification: 'probe_failed',
          },
        }))
      }
    }
    setChecking(false)
  }, [providers, readOnly])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const nodes = focusables()
    if (nodes.length === 0) return
    const index = nodes.indexOf(document.activeElement as HTMLElement)
    const last = nodes.length - 1
    if (event.key === 'Escape') {
      // `preventDefault` is load-bearing: the host `<dialog>` closes on the UA's
      // default action for Escape, and a cancelled keydown suppresses that — so
      // Escape closes the chooser and leaves the agent pane standing.
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault()
      focusAt(index + 1)
      return
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault()
      focusAt(index - 1)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      focusAt(0)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      focusAt(last)
      return
    }
    if (event.key === 'Tab') {
      // Containment by hand: Tab cycles within the popup instead of walking out
      // into the rest of the sheet while the chooser is open.
      event.preventDefault()
      focusAt(event.shiftKey ? index - 1 : index + 1)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      if (event.target instanceof HTMLButtonElement) return
      event.preventDefault()
      const target = nodes[index]?.dataset?.sandboxValue
      if (target) commit(target)
    }
  }

  const statusLine = useCallback(
    (id: string): { text: string; unreachable: boolean } | null => {
      const state = availability[id]
      if (!state || state.state === 'unchecked') return null
      if (state.state === 'checking') return { text: 'Checking…', unreachable: false }
      if (state.state === 'reachable') {
        const ms = state.latencyMs != null ? ` (${Math.round(state.latencyMs)} ms)` : ''
        return { text: `Reachable${ms}`, unreachable: false }
      }
      const classification = state.classification ? ` [${state.classification}]` : ''
      return {
        text: `Unreachable — ${state.detail}${classification}`,
        unreachable: true,
      }
    },
    [availability],
  )

  const statusSummary = useMemo(() => {
    if (checking) return 'Checking sandbox availability…'
    const entries = Object.entries(availability)
    if (entries.length === 0) return ''
    const up = entries
      .filter(([, a]) => a.state === 'reachable')
      .map(([id]) => providerLabel(providers, id))
    const down = entries
      .filter(([, a]) => a.state === 'unreachable')
      .map(([id]) => providerLabel(providers, id))
    const parts: string[] = []
    if (up.length > 0) parts.push(`${up.join(', ')} reachable`)
    if (down.length > 0) parts.push(`${down.join(', ')} unreachable`)
    return parts.join(' · ')
  }, [availability, checking, providers])

  return (
    <div
      ref={popupRef}
      className="mt-2 rounded-box border border-base-300 bg-base-100 p-2"
      data-testid="sandbox-chooser-popup"
      onKeyDown={onKeyDown}
    >
      {settingsQuery.isPending ? (
        <p
          role="status"
          className="flex items-center gap-2 p-2 text-sm text-base-content/60"
          data-testid="sandbox-chooser-loading"
        >
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Loading configured sandboxes…
        </p>
      ) : null}

      {settingsQuery.isError ? (
        <div className="p-2 text-sm text-error" data-testid="sandbox-chooser-error">
          <p role="alert">
            {settingsQuery.error instanceof Error && settingsQuery.error.message
              ? settingsQuery.error.message
              : 'Could not load the configured sandboxes.'}
          </p>
          <button
            type="button"
            className="btn btn-ghost btn-xs mt-1"
            data-testid="sandbox-chooser-retry"
            onClick={() => void settingsQuery.refetch()}
          >
            Retry
          </button>
        </div>
      ) : null}

      {!settingsQuery.isPending && !settingsQuery.isError ? (
        <>
          {readOnly ? (
            <p className="p-2 text-xs">Shared login has read-only sandbox access.</p>
          ) : null}
          {providers.length === 0 ? (
            <p className="p-2 text-xs text-base-content/60" data-testid="sandbox-chooser-empty">
              No sandbox is configured yet, so this agent inherits nothing. Configure one in
              Settings.
            </p>
          ) : null}
          <div
            id="sandbox-chooser-list"
            role="listbox"
            aria-labelledby="sandbox-chooser-label"
            className="os-sandbox-chooser__list"
            data-testid="sandbox-chooser-list"
          >
            {rows.map((row, index) => {
              const selected = row.value === value
              const state = statusLine(row.value)
              const isDefault = !row.inherit && row.providerId === effectiveId
              return (
                <div
                  key={row.value}
                  role="option"
                  aria-disabled={readOnly || undefined}
                  aria-selected={selected}
                  aria-current={selected ? 'true' : undefined}
                  tabIndex={index === selectedIndex ? 0 : -1}
                  data-sandbox-focus=""
                  data-sandbox-value={row.value}
                  data-testid={`sandbox-option-${row.value}`}
                  className={[
                    'flex w-full items-start gap-2 rounded-lg p-2 text-left',
                    selected ? 'bg-primary/10 font-medium' : 'hover:bg-base-200',
                  ].join(' ')}
                  onClick={() => commit(row.value)}
                >
                  <span
                    className="mt-0.5 flex h-4 w-4 shrink-0 justify-center"
                    aria-hidden="true"
                  >
                    {selected ? <Check className="h-4 w-4" /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    {/* The name wraps and never truncates. At 1.5x text a
                        machine label is exactly the string that overflows a
                        narrow sheet, and an ellipsised name is a name the
                        operator cannot use to answer "which machine". */}
                    <span className="os-sandbox-chooser__name block break-words">
                      {row.name}
                    </span>
                    <span className="block text-xs text-base-content/70">
                      {row.description}
                    </span>
                    <span className="block text-xs text-base-content/50">
                      {row.inherit ? 'Inherits' : 'Provider'}:{' '}
                      <span className="font-mono">
                        {row.inherit ? effectiveId || 'none' : row.providerId}
                      </span>
                    </span>
                    {state ? (
                      <span
                        className={`block text-xs ${
                          state.unreachable ? 'text-error' : 'text-base-content/60'
                        }`}
                        data-testid={`sandbox-status-${row.value}`}
                      >
                        {state.unreachable ? (
                          <TriangleAlert
                            className="mr-1 inline h-3 w-3 align-text-bottom"
                            aria-hidden="true"
                          />
                        ) : null}
                        {state.text}
                      </span>
                    ) : null}
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    {selected ? (
                      <span
                        className="badge badge-primary badge-xs"
                        data-testid={`sandbox-in-effect-${row.value}`}
                      >
                        In effect
                      </span>
                    ) : null}
                    {isDefault ? (
                      <span className="badge badge-outline badge-xs">Settings default</span>
                    ) : null}
                    {row.dangerous ? (
                      <span className="badge badge-error badge-xs">dangerous</span>
                    ) : null}
                  </span>
                </div>
              )
            })}
          </div>
        </>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-base-300 pt-2">
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          data-sandbox-focus=""
          data-testid="sandbox-chooser-check"
          disabled={readOnly || checking || providers.length === 0}
          onClick={() => void checkAvailability()}
        >
          {checking ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : null}
          {checking ? 'Checking…' : 'Check availability'}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-xs text-primary"
          data-sandbox-focus=""
          data-testid="sandbox-chooser-settings"
          onClick={() => {
            onClose()
            openSettingsSheet({ section: 'sandboxes' })
          }}
        >
          <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
          Sandboxes in Settings
        </button>
        <span className="ml-auto text-[11px] text-base-content/50">
          ↑↓ move · ↵ select · Esc close
        </span>
      </div>
      <p
        role="status"
        className="px-2 pt-1 text-[11px] text-base-content/60"
        data-testid="sandbox-chooser-status"
      >
        {statusSummary}
      </p>
    </div>
  )
}