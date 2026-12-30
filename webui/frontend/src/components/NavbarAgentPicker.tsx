/**
 * #1202 — the navbar `[ 🤖 Agent ]` control.
 *
 * Two responsibilities, deliberately separated (#1202 follow-up):
 *
 *  - **Capability shell.** When the active seat advertises `agents` it renders
 *    the real control (or a provided child); when it does not, the control
 *    stays **mounted but greyed** (`opacity: .4`, `cursor: not-allowed`) with
 *    an inert click and a capability-aware tooltip. Unmounting is the caller's
 *    decision (the `hideUnsupportedAgentPicker` power-user toggle).
 *
 *  - **Picker semantics.** The enabled control opens a menu of the *available
 *    agents* to switch to. It never opens the current agent's configuration —
 *    that is the avatar + identity label + edit combo's job.
 *
 * It never switches the active seat itself: the caller owns `onSelect`, which
 * receives the chosen agent id and its declared kind.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MutableRefObject, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Bot, Check, TriangleAlert } from 'lucide-react'
import { agentsForProviderScope } from '../lib/seatRouting'
import { OverlayFocusTrap } from './OverlayFocusTrap'

export interface NavbarAgentOption {
  id: string
  label: string
  /** Declared seat kind of the option — cross-kind picks navigate (#502). */
  kind?: string
  /**
   * #1352 — the provider scope this agent belongs to (`api`, `cli:opencode`,
   * `remote:hermes`, `team:<id>`). The picker lists only agents from the
   * selected agent's provider; the default inference profile never sets it.
   */
  provider?: string
  /**
   * This row cannot be chosen right now, and says why in `disabledReason`.
   *
   * Opt-in and inert by default: with no row setting it, every row stays
   * choosable and the arrow keys walk the whole list exactly as before. The
   * flag exists because a row that cannot be picked and a row that can are
   * otherwise indistinguishable to a keyboard: `ArrowDown` walked a list in
   * which some entries silently refused Enter, and the operator had to guess
   * which. A disabled row is announced with `aria-disabled`, skipped by the
   * arrow walk, ignored by Enter, and inert to a click.
   */
  disabled?: boolean
  /** The plain-language reason, shown on hover and as the row's tooltip. */
  disabledReason?: string
}

export interface NavbarAgentPickerProps {
  /** True when the seat cannot support agent selection. */
  disabled?: boolean
  /** Capability-aware tooltip shown when disabled. */
  reason?: string
  label?: string
  /** The provider's selectable agents — what the picker lists. */
  agents?: NavbarAgentOption[]
  /** Highlight the currently active agent row. */
  selectedId?: string
  /**
   * #1352 — the ACTIVE SEAT's provider scope key (`api`, `cli:opencode`,
   * `remote:hermes`, `team:<id>`). The caller knows the seat and should pass
   * it: the list is the *available* seats, so deriving the scope from the
   * selected option asks the highlight to already be a member of the list it
   * is meant to constrain, and for a seat the URL names without `?blueprint=`
   * it is not.
   *
   * When omitted, the scope falls back to the selected agent's own row; when
   * neither is known the picker lists every agent (never the default inference
   * profile) and says so in the pane.
   */
  provider?: string
  /** Switch to the chosen agent (id + declared kind). */
  onSelect?: (id: string, kind?: string) => void
  /**
   * The remedy for a DISABLED picker, when there is one thing the operator
   * could do about it.
   *
   * Rendered as a real button BESIDE the greyed control, never inside it: a
   * `disabled` button cannot receive a click, so a remedy nested in the
   * disabled branch would render and then do nothing. Ignored when the picker
   * is enabled — a remedy on a working control is noise.
   *
   * `label` is an ACTION ("Add agents in Hermes"), never the seat's own name
   * restated: the identity pill already names the seat a few pixels away, and a
   * second copy of those words in the navbar reads as a heading the chrome does
   * not have. `reason` is the full explanation, which lives on the tooltip so
   * the misconfiguration is still discoverable without painting a title beside
   * the pill.
   */
  disabledAction?: { label: string; reason?: string; onSelect: () => void }
  children?: ReactNode
}

export const NAVBAR_AGENT_PICKER_TESTID = 'os-navbar-agent-picker'
export const NAVBAR_AGENT_PICKER_MENU_TESTID = 'os-navbar-agent-picker-menu'
export const NAVBAR_AGENT_PICKER_SEARCH_TESTID = 'os-navbar-agent-picker-search'
/** The remedy button that sits beside a disabled picker, never inside it. */
export const NAVBAR_AGENT_PICKER_REMEDY_TESTID = 'os-navbar-agent-picker-remedy'
/** The footer's admission that the list is NOT provider-scoped. */
export const NAVBAR_AGENT_PICKER_UNSCOPED_TESTID = 'os-navbar-agent-picker-unscoped'

/**
 * The DOM id of one row, which is what the search field's
 * `aria-activedescendant` names.
 *
 * A separate prefix from the row's `data-testid` on purpose: the test id is a
 * test hook and its shape is free to change, while this one is an IDREF a
 * screen reader resolves. Exported so a test asserts the same string the
 * component writes rather than re-deriving it and agreeing with itself.
 */
export function navbarAgentRowId(agentId: string): string {
  return `os-navbar-agent-row-${agentId}`
}

/**
 * Is an IME composition in flight as far as THIS keydown is concerned?
 *
 * Two signals, because neither alone is sufficient — the same pair, and the
 * same reasoning, as `useComposerControls`'s guard:
 *  - the user agent's own answer for this keydown: `nativeEvent.isComposing`, or
 *    the `keyCode: 229` Chrome/Firefox report on Windows/Linux IMEs instead;
 *  - the composition flag the input's own `compositionstart`/`compositionend`
 *    pair maintains, which is true from the FIRST keystroke of the composition
 *    until the last.
 *
 * The gap that makes both necessary: the keystroke that COMMITS a composition
 * is delivered while the composition is still open. Older Safari reports it
 * with `isComposing === false`, so the flag alone says "not composing" at the
 * one moment it matters most. Enter here would switch the seat out from under
 * an operator mid-word, and Escape would throw away the query the composition
 * was for.
 */
function imeComposing(
  event: KeyboardEvent<HTMLInputElement>,
  compositionRef: MutableRefObject<boolean>,
): boolean {
  return (
    (event.nativeEvent as globalThis.KeyboardEvent).isComposing ||
    event.keyCode === 229 ||
    compositionRef.current
  )
}

export function NavbarAgentPicker({
  disabled = false,
  reason = '',
  label = 'Select agent',
  agents = [],
  selectedId = '',
  provider = '',
  onSelect,
  disabledAction,
  children,
}: NavbarAgentPickerProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  // The arrow-key highlight, as a stable agent id — see the reconciliation note
  // on `navigable`. `null` means "no row is active", which is the honest state
  // for an empty or entirely-disabled list.
  const [activeId, setActiveId] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  // #1352: the picker is scoped to the ACTIVE SEAT's provider. An explicit
  // `provider` prop wins, and the caller (which knows the seat) is expected to
  // pass it — see the note on the prop. The selected-row fallback is the
  // back-compat path for callers that do not: reading the scope off the
  // selected OPTION meant the list depended on the highlight being a member of
  // the very list being filtered, which it is not for a seat the URL names with
  // no `?blueprint=` (a CLI seat resolves `selectedId` to ''), so the scope
  // silently vanished and every seat of every kind was listed. No scope (or no
  // row declaring one) still keeps every agent — never the default inference
  // profile — but `scopeFilter.scoped` is what lets the pane admit that.
  const providerScope = useMemo(() => {
    const explicit = provider.trim()
    if (explicit) return explicit
    return (agents.find((agent) => agent.id === selectedId)?.provider ?? '').trim()
  }, [provider, agents, selectedId])
  const scopeFilter = useMemo(
    () => agentsForProviderScope(agents, providerScope || null),
    [agents, providerScope],
  )
  const visibleAgents = scopeFilter.rows
  // An unscoped list that still shows every seat is the failure this surface
  // used to hide: rows that CARRY a provider stamp, listed with no scope in
  // force. Fail-open stays — an empty picker is worse — but the operator is
  // told, because a full list that looks scoped is the bug, not the fix.
  const unscopedNotice = !scopeFilter.scoped && scopeFilter.rowsDeclareProvider
  // #1358: the picker is a search popup — the text filter runs on the
  // provider-scoped rows, so a search can never reveal a foreign provider.
  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return visibleAgents
    return visibleAgents.filter(
      (agent) =>
        agent.label.toLowerCase().includes(q) || agent.id.toLowerCase().includes(q),
    )
  }, [visibleAgents, query])

  useEffect(() => {
    if (!open) {
      setQuery('')
      setActiveId(null)
      return
    }
    requestAnimationFrame(() => searchRef.current?.focus())
  }, [open])

  /**
   * The rows the arrow keys can land on: the filtered list minus the rows that
   * refuse to be chosen.
   *
   * A disabled row stays VISIBLE — it is a seat the operator may want, and
   * hiding it would make the list lie about what exists — but it is not
   * navigable, so one `ArrowDown` moves the highlight past it instead of onto
   * something that will ignore Enter.
   */
  const navigable = useMemo(
    () => filteredAgents.filter((agent) => !agent.disabled),
    [filteredAgents],
  )

  // A new query is a new question, so the highlight restarts at its first
  // answer — including when the operator clears the box.
  useEffect(() => {
    setActiveId(null)
  }, [query])

  /**
   * The highlight, held as the agent's STABLE id rather than as an index.
   *
   * The rows arrive asynchronously — a remote roster, a CLI discovery list — and
   * the operator's filter narrows them further. An index is a position in
   * whatever list existed when it was computed, so any update silently re-points
   * it at a different agent: ArrowDown after a roster load lands on the wrong
   * row and Enter switches the wrong seat. Reconciling on the id means an active
   * row that is still there STAYS active, and only a row that has actually
   * gone (filtered out, or removed from the roster) hands the highlight back.
   *
   * Declared AFTER the query reset below on purpose. Both run in the same commit
   * when the query changes, and the order decides the outcome: the reset hands
   * the highlight over, then this one hands it the new first answer. The other
   * order leaves the highlight on `null` — no active row at all — for every
   * keystroke.
   */
  useEffect(() => {
    setActiveId((prev) => {
      if (prev && navigable.some((agent) => agent.id === prev)) return prev
      return navigable[0]?.id ?? null
    })
  }, [navigable])

  const activeRef = useRef(activeId)
  activeRef.current = activeId
  const navigableRef = useRef(navigable)
  navigableRef.current = navigable
  const composingRef = useRef(false)

  const choose = useCallback(
    (agent: NavbarAgentOption | undefined) => {
      if (!agent || agent.disabled) return
      setOpen(false)
      onSelect?.(agent.id, agent.kind)
    },
    [onSelect],
  )

  /**
   * The palette's own keyboard contract, on the search field.
   *
   * Focus stays in the field and the highlight is published through
   * `aria-activedescendant` — the combobox pattern `CliSessionPicker` and
   * `ModelSearchPalette` already use here, chosen over a roving tabindex because
   * the field is also the filter: moving DOM focus into the list would take the
   * caret out of the box the operator is typing into.
   */
  const onSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.defaultPrevented) return
      // The IME owns its own keystrokes — see `imeComposing`. Escape is the
      // one that needs the extra step: it is the trap's to close on, and
      // `focus-trap` 8.2.1 registers `doc.addEventListener('keydown', …)` in
      // the BUBBLE phase precisely so an inner handler can cancel first. This
      // handler runs at the React root, above `document`, so stopping the
      // propagation here is what keeps a candidate-window cancel from also
      // throwing away the query. Measured against that build, not assumed.
      if (imeComposing(event, composingRef)) {
        if (event.key === 'Escape') event.stopPropagation()
        return
      }
      const items = navigableRef.current
      const current = items.findIndex((agent) => agent.id === activeRef.current)
      const step = (delta: number) => {
        if (items.length === 0) return
        // Clamped, never wrapped: a wrap makes the last press land somewhere
        // the operator did not aim at, and this list is short enough that the
        // ends are a real place to be.
        const from = current >= 0 ? current : delta > 0 ? -1 : items.length
        setActiveId(items[Math.min(items.length - 1, Math.max(0, from + delta))].id)
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        step(1)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        step(-1)
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        setActiveId(items[0]?.id ?? null)
        return
      }
      if (event.key === 'End') {
        event.preventDefault()
        setActiveId(items[items.length - 1]?.id ?? null)
        return
      }
      if (event.key === 'Enter') {
        // Enter must not also submit anything behind the overlay, and must not
        // pick a row the filter has already excluded.
        event.preventDefault()
        choose(items[current])
      }
    },
    [choose],
  )

  // The document-level outside-pointerdown and Escape listeners this picker used to
  // own are gone, and deliberately: the panel is portalled to <body>, so a
  // `rootRef.contains` test would always be false for every click inside it, and
  // Escape plus focus return are `OverlayFocusTrap`'s job now. Backdrop dismissal
  // is the overlay's own onMouseDown, which tests `event.target === currentTarget`
  // so a click inside the frame cannot close it.

  if (disabled) {
    const tip = reason || label
    // The remedy is a SIBLING of the greyed control, not a child. A `disabled`
    // button cannot receive a click, so nesting the remedy would render it and
    // then silently swallow every activation. It is also a full `btn btn-sm`
    // (32px) rather than a link, so it is a hit target in its own right and
    // over the WCAG 2.5.8 24x24 floor.
    return (
      <>
        <span
          className="tooltip tooltip-bottom os-navbar-picker os-navbar-picker--disabled"
          data-tip={tip}
          data-disabled="true"
          title={tip}
        >
          <button
            type="button"
            role="combobox"
            className="btn btn-ghost btn-sm btn-square opacity-40 cursor-not-allowed"
            disabled
            aria-disabled="true"
            aria-label={tip}
            title={tip}
            data-tip={tip}
            data-testid={NAVBAR_AGENT_PICKER_TESTID}
            data-disabled="true"
          >
            <Bot className="h-4 w-4" aria-hidden="true" />
          </button>
        </span>
        {disabledAction ? (
          /* Icon-only, and deliberately so. The remedy used to paint its label
             as button text, which put the seat's own name back into the navbar
             next to the identity pill that already shows it — a duplicate
             headline that also implied a configure page existed. A 32px square
             is still a hit target (over the WCAG 2.5.8 24x24 floor), the
             accessible name carries the action, and the provider-naming
             explanation is one hover away on the wrapper's tooltip. */
          <span
            className="tooltip tooltip-bottom shrink-0 os-navbar-picker-remedy-tip"
            data-tip={disabledAction.reason || disabledAction.label}
          >
            <button
              type="button"
              className="btn btn-ghost btn-sm btn-square shrink-0 text-warning os-navbar-picker-remedy"
              aria-label={disabledAction.label}
              aria-disabled="false"
              title={disabledAction.label}
              data-testid={NAVBAR_AGENT_PICKER_REMEDY_TESTID}
              onClick={() => {
                setOpen(false)
                disabledAction.onSelect()
              }}
            >
              <TriangleAlert className="h-4 w-4" aria-hidden="true" />
            </button>
          </span>
        ) : null}
      </>
    )
  }

  if (children) return <>{children}</>

  return (
    <>
      <button
        type="button"
        role="combobox"
        className="btn btn-ghost btn-sm btn-square os-navbar-picker"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
        data-testid={NAVBAR_AGENT_PICKER_TESTID}
        data-disabled="false"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Bot className="h-4 w-4" aria-hidden="true" />
      </button>
      {/* The picker is a CENTRED overlay, portalled to <body>, not a 240px
          dropdown anchored under the navbar button.

          Two reasons, and the first one is a defect rather than taste. The navbar
          band is `z-index: 30` over a `backdrop-filter`, which makes it BOTH a
          stacking context and a containing block for `position: fixed`
          descendants. So the old `dropdown-content` at `z-[70]` could never paint
          above anything outside the navbar, and an in-place `position: fixed`
          overlay would have been measured against the band instead of the
          viewport. `createPortal` to `document.body` — the treatment
          `ModelSearchPalette` already uses — is what actually escapes both.

          The second is that this is a seat picker, not a menu: at `w-60` a dozen
          seats became a scrolling column in the corner of the screen, and the
          provider-scoped list it filters (#1352) could not be read at a glance.

          Presentation is the established search-palette one, so this surface looks
          like the session picker and the composer palette rather than inventing a
          third: `.os-search-overlay` for the centred backdrop, `.os-search-palette`
          for the frame, `.os-search-palette__field` for the filter row, and the
          shared `OverlayFocusTrap` for the tab cycle and focus return. */}
      {open
        ? createPortal(
            <OverlayFocusTrap onClose={() => setOpen(false)} initialFocus={() => searchRef.current}>
              <div
                className="os-search-overlay"
                data-testid="os-navbar-agent-picker-overlay"
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget) setOpen(false)
                }}
              >
                <div role="dialog" aria-modal="true" aria-label={label} className="os-search-palette">
                  <div className="os-search-palette__field">
                    <input
                      ref={searchRef}
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      onKeyDown={onSearchKeyDown}
                      /* compositionstart/end maintain the flag `imeComposing`
                         reads, because the keydown that COMMITS a composition
                         still reports `isComposing === false` in older Safari. */
                      onCompositionStart={() => {
                        composingRef.current = true
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false
                      }}
                      placeholder="Search agents"
                      aria-label={`Search ${label}`}
                      /* A combobox over the listbox below. It owns the focus and
                         publishes the highlight through `aria-activedescendant`,
                         which is what lets the arrow keys work while the caret
                         stays in the filter. */
                      role="combobox"
                      aria-expanded="true"
                      aria-autocomplete="list"
                      aria-controls={NAVBAR_AGENT_PICKER_MENU_TESTID}
                      aria-activedescendant={activeId ? navbarAgentRowId(activeId) : undefined}
                      data-testid={NAVBAR_AGENT_PICKER_SEARCH_TESTID}
                      autoComplete="off"
                      className="input input-sm input-bordered w-full"
                    />
                  </div>
                  {/* A LISTBOX, not a menu. It said `role="menu"` while handling
                      no menu keyboard at all: arrows were announced as menu
                      navigation and did nothing, and there was no active row to
                      announce. The rows are `role="option"` to match. Renaming
                      the roles alone would have changed the announcement and
                      nothing else — the handler below is the actual fix, and
                      `NavbarAgentPicker.keyboardNav.test.tsx` asserts the
                      behaviour rather than the spelling.
                      `id` is what the field's `aria-controls` names; it used to
                      point at nothing. */}
                  <ul
                    id={NAVBAR_AGENT_PICKER_MENU_TESTID}
                    role="listbox"
                    aria-label={label}
                    data-testid={NAVBAR_AGENT_PICKER_MENU_TESTID}
                    /* The attribute advertises the scope the pane is FILTERED BY, which is
                       not always the scope it was handed. A caller may pass a key
                       for rows that carry no stamp at all (a remote seat's own
                       roster); the list then stays whole, and printing the key
                       there would be the original sin in miniature — a full,
                       unfiltered list labelled as scoped. `scopeFilter` is the
                       only thing that knows which happened. */
                    data-provider={scopeFilter.scoped ? scopeFilter.scopeKey : undefined}
                    /* `flex-nowrap` and not `flex-col`, because daisyUI's
                       `.menu` is `flex-flow: column wrap` — a COLUMN that WRAPS
                       into more columns when its content exceeds its height. That
                       is a Start-menu layout, and here it silently destroyed the
                       list: measured in Chromium against the built stylesheet
                       (`scripts/measure-picker-geometry-2092.mjs`), a 60-seat
                       provider wrapped into columns whose later rows landed at
                       x=830..1124 in a 356px list, clipped away by the frame's own
                       `overflow: hidden` — present in the DOM, invisible, and
                       unreachable, with the list reporting `scrollHeight ===
                       clientHeight` so nothing anywhere said the rows were lost.

                       `max-h-[60vh]` plus `overflow-y-auto` is what was already
                       asked for and is what a search list needs; the wrap was
                       preventing it. `flex-nowrap` is the one declaration that
                       restores it, and it leaves the column direction alone. */
                    className="menu menu-sm max-h-[60vh] w-full overflow-y-auto p-0 flex-nowrap"
                  >
                    {filteredAgents.length === 0 ? (
                      <li role="none">
                        <span className="opacity-60">
                          {/* A scope in force with nothing behind it names the
                              provider, so "this provider has no seats" is not
                              read as "this workspace has no agents" — the two
                              have different remedies. */}
                          {visibleAgents.length === 0
                            ? scopeFilter.scoped
                              ? `No agents for ${scopeFilter.scopeKey}`
                              : 'No agents available'
                            : 'No matching agents'}
                        </span>
                      </li>
                    ) : (
                      <>
                        {filteredAgents.map((agent) => {
                          // Two different highlights, deliberately not conflated:
                          // `selected` is which agent the seat is ON, `active`
                          // is where the arrow keys are. They coincide often and
                          // must not be the same fact.
                          const selected = agent.id === selectedId
                          const activeRow = agent.id === activeId
                          const rowClass = [
                            selected ? 'active' : '',
                            // The palette's own active-row treatment, so the
                            // keyboard highlight is painted like every other
                            // search palette's rather than only announced.
                            activeRow ? 'os-search-row--active' : '',
                            agent.disabled ? 'cursor-not-allowed opacity-50' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')
                          return (
                            <li key={agent.id} role="none">
                              <button
                                type="button"
                                role="option"
                                id={navbarAgentRowId(agent.id)}
                                data-testid={`os-navbar-agent-option-${agent.id}`}
                                data-kind={agent.kind}
                                data-provider={agent.provider}
                                data-agent-id={agent.id}
                                data-active={activeRow ? 'true' : undefined}
                                aria-selected={activeRow}
                                aria-disabled={agent.disabled ? 'true' : undefined}
                                aria-current={selected ? 'true' : undefined}
                                title={agent.disabled ? agent.disabledReason || agent.label : undefined}
                                className={rowClass}
                                onMouseMove={() => {
                                  if (!agent.disabled) setActiveId(agent.id)
                                }}
                                onClick={() => choose(agent)}
                              >
                                <span className="min-w-0 flex-1 truncate">{agent.label}</span>
                                {selected ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : null}
                              </button>
                            </li>
                          )
                        })}
                        {unscopedNotice ? (
                          <li role="none">
                            <span
                              className="opacity-60"
                              data-testid={NAVBAR_AGENT_PICKER_UNSCOPED_TESTID}
                            >
                              Not scoped to a provider — showing every agent
                            </span>
                          </li>
                        ) : null}
                      </>
                    )}
                  </ul>
                </div>
              </div>
            </OverlayFocusTrap>,
            document.body,
          )
        : null}
    </>
  )
}

export default NavbarAgentPicker
