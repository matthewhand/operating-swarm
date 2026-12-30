/**
 * #1761 — the *Add consumer* search picker for Edit Agent → Role & wiring.
 *
 * ## Why this is a separate component, and what it deliberately does NOT duplicate
 *
 * The wiring panel's problem was never "the picker is missing" — it was that
 * "who is wired" and "every seat that could be wired" were the SAME control
 * surface, so opening the editor on any workspace presented the whole catalog as
 * checkboxes. Splitting them means the "could be wired" half needs a *finder*
 * over an arbitrary id list, which is a smaller problem than the navbar's
 * seat-switcher and does not fit it.
 *
 * It is NOT a fork of `NavbarAgentPicker`. That one switches the ACTIVE seat:
 * it is provider-scoped, highlights the current seat, and renders a navbar
 * control with a capability shell. Reusing it here would have meant inheriting
 * seat-switching semantics into a role-wiring surface, or editing the navbar —
 * both explicitly out of scope.
 *
 * ## Why this is a native `<dialog>`, not a body-portalled fixed overlay
 *
 * The obvious reuse is `ModelSearchPalette`'s: `createPortal` to `document.body`
 * with `.os-search-overlay` (`position: fixed; inset: 0; z-index: 100`). That
 * works from the composer because the composer is not inside a modal dialog.
 * The agent editor IS: `AgentEditor` renders through `DaisyUI/Modal`, a native
 * `<dialog class="modal">` opened with `showModal()`, which puts it on the TOP
 * LAYER and makes every other node inert.
 *
 * So a body-portalled overlay inside the editor is unreachable — it renders, and
 * nothing can click or focus it. The repository already hit this: see
 * `SandboxChooser.tsx`, which stayed in flow precisely to avoid it, and warns
 * that "jsdom cannot see that at all" (so the whole vitest suite passes while
 * the control is dead in a real browser).
 *
 * `scripts/role-wiring-modal-probe.mjs` measures this in the installed Chromium.
 * What it found, and what the shape below is built around:
 *
 *   body portal inside the editor dialog  -> hit test lands on the DIALOG,
 *                                             focus never lands, real click
 *                                             never fires the handler  (INERT)
 *   a second `showModal()` dialog         -> focus lands, hit test and a real
 *                                             pointer click both reach it
 *                                             (INTERACTIVE)
 *
 * A second native dialog is therefore the fix, and it is the pattern this
 * codebase already uses for exactly this case: `DirectoryPickerModal.tsx` and
 * `AgentThemePreviewDialog.tsx` both portal a `Modal` to `document.body` from
 * inside the agent editor. Nothing new is invented here.
 *
 * ## Why it stays MOUNTED while closed
 *
 * `Modal` returns focus to the element that was focused when it opened, on its
 * `isOpen=false` path (`DaisyUI/Modal.tsx:60`). The other way to close — letting
 * React remove the dialog from the DOM — does **not**: the probe measured
 * `activeElement` landing on `<body>` after a removal, and on the trigger after a
 * `close()`. So the caller keeps this mounted and toggles `isOpen`; unmounting it
 * would silently drop a keyboard operator at the top of the document.
 *
 * ## Accessibility contract
 *
 * A combobox filter over a listbox, which is the pattern for "type to narrow a
 * set, then choose one":
 *  - `Modal` is a native `<dialog>.showModal()`, so the UA supplies the top
 *    layer, the modal focus scope, Escape (raised as `cancel`, which `Modal`
 *    turns into `onClose`) and the backdrop click. `OverlayFocusTrap` is
 *    deliberately NOT used: it races that UA trap (see `Modal.tsx:109`).
 *  - the input is the only tab stop and keeps DOM focus; the *active option* is
 *    published through `aria-activedescendant`, so the arrow keys do not move
 *    focus out of the text field the operator is typing into;
 *  - ArrowDown/ArrowUp/Home/End move the active option, Enter wires it;
 *  - picking an option closes and calls `onPick`, so the trigger is never left
 *    holding a query for a list the operator has already answered.
 *
 * The list is a `listbox`, not a `menu`: these rows are *chosen values*, not
 * commands, so each option carries its selection state as `aria-selected`.
 *
 * Presentation reuses the established search-palette classes from `index.css`
 * (`.os-search-palette__field`, `.os-search-palette__input`,
 * `.os-search-palette__list`, `.os-search-row`, `.os-search-row--active`,
 * `.os-search-empty`). **No new CSS is added**, and no role colour is used —
 * role colour belongs only on `.os-agent-role-badge`.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Search } from 'lucide-react'
import { Modal } from './DaisyUI'

export interface RoleWiringPickerOption {
  /** Stable seat id — the storage identity. Never derived from the label. */
  id: string
  /** Display name, from the editor's existing label formatter. */
  label: string
  /** Extra text the filter may match. It is not rendered as a second name. */
  keywords?: string
}

export interface RoleWiringSearchPickerProps {
  /** Candidate seats: already filtered by the caller's existing rules. */
  options: RoleWiringPickerOption[]
  filters?: ReactNode
  /** Wire the chosen seat. Called with the stable id. */
  onPick: (id: string) => void
  /** Close without wiring (Escape, backdrop). */
  onClose: () => void
  /** Whether the picker is showing. Toggled, not unmounted — see the header. */
  isOpen: boolean
  /** Accessible name for the dialog and the listbox. */
  label?: string
  /** Placeholder for the filter. The wiring picker keeps its own default. */
  placeholder?: string
  emptyCatalogText?: string
  emptyMatchText?: string
  /** Defaults keep the wiring picker. Another caller must not reuse them. */
  testId?: string
  searchTestId?: string
  emptyTestId?: string
  optionTestIdPrefix?: string
}

export const ROLE_WIRING_PICKER_TESTID = 'role-wiring-picker'
export const ROLE_WIRING_PICKER_SEARCH_TESTID = 'role-wiring-search'
/** Row id prefix is per-instance; this is only the operator-visible empty text. */
export const ROLE_WIRING_PICKER_EMPTY_TESTID = 'role-wiring-picker-empty'

export function RoleWiringSearchPicker({
  options,
  filters,
  onPick,
  onClose,
  isOpen,
  label = 'Wire an agent',
  placeholder = 'Search agents',
  emptyCatalogText = 'No other agents available.',
  emptyMatchText = 'No matching agents.',
  testId = ROLE_WIRING_PICKER_TESTID,
  searchTestId = ROLE_WIRING_PICKER_SEARCH_TESTID,
  emptyTestId = ROLE_WIRING_PICKER_EMPTY_TESTID,
  optionTestIdPrefix = 'role-wiring-option',
}: RoleWiringSearchPickerProps) {
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  // The listbox needs a real id for the input's `aria-controls` to point at.
  const listId = useId()

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    // Names first, but the id is searchable too: an operator wiring a seat they
    // know only by its stable recipe id should not have to know its display name.
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(q) ||
        option.id.toLowerCase().includes(q) ||
        (option.keywords || '').toLowerCase().includes(q),
    )
  }, [options, query])

  // Clamp rather than reset: a narrowing search must not throw the operator's
  // position back to the top of the list on every keystroke, and a shrinking
  // result set must never leave `aria-activedescendant` naming a row that is no
  // longer rendered.
  const activeVisibleIdx = Math.min(activeIdx, Math.max(0, visible.length - 1))
  const activeOption = visible[activeVisibleIdx]
  const activeId = activeOption?.id

  useEffect(() => {
    if (!isOpen || !activeId) return
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [isOpen, activeId])

  // The query belongs to one visit of the picker. Leaving it in place would let a
  // reopened picker show a filtered list the operator never re-typed, with the
  // active row pointing into it.
  useEffect(() => {
    if (!isOpen) {
      setQuery('')
      setActiveIdx(0)
    }
  }, [isOpen])

  // Only take focus once the dialog is actually open, and only while it is.
  // `Modal` shows the dialog in an effect, so the input does not exist yet on the
  // first open pass; focusing an unmounted ref is a no-op, hence the retry.
  useEffect(() => {
    if (!isOpen) return
    searchRef.current?.focus()
    const raf = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [isOpen])

  const move = (next: number) => {
    setActiveIdx(Math.min(Math.max(next, 0), Math.max(0, visible.length - 1)))
  }

  const pick = (id: string) => {
    // Defence in depth for the stale path: the candidate list is derived from
    // what was wired when the picker opened, and another writer (another editor,
    // the chat pills) can change the edge while it is open. Re-deriving here
    // means a stale row cannot double-wire.
    if (!visible.some((option) => option.id === id)) return
    onPick(id)
    onClose()
  }

  return (
    // Pin the height chain so only the candidate list scrolls. Otherwise
    // revealing its active row scrolls the whole modal and hides the filter.
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={label}
      size="xl"
      aria-label={label}
      className="flex h-[min(36rem,85dvh)] min-h-0 flex-col overflow-hidden"
    >
      <div
        className="flex h-full min-h-0 flex-col"
        data-testid={testId}
      >
        {filters ? <div className="shrink-0 pb-3">{filters}</div> : null}
        <div className="os-search-palette__field shrink-0">
          <Search className="h-4 w-4 shrink-0 text-base-content/45" aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeOption ? `${listId}-${activeOption.id}` : undefined}
            aria-label={`Search ${label}`}
            placeholder={placeholder}
            autoComplete="off"
            className="os-search-palette__input"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIdx(0)
            }}
            onKeyDown={(event) => {
              // Candidate-confirmation keys belong to the input method until
              // composition ends; they must not wire an agent or move the list.
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                move(activeVisibleIdx + 1)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                move(activeVisibleIdx - 1)
              } else if (event.key === 'Home') {
                event.preventDefault()
                move(0)
              } else if (event.key === 'End') {
                event.preventDefault()
                move(visible.length - 1)
              } else if (event.key === 'Enter') {
                if (!activeOption) return
                event.preventDefault()
                pick(activeOption.id)
              }
            }}
            data-testid={searchTestId}
          />
        </div>
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={label}
          className="os-search-palette__list"
        >
          {visible.length === 0 ? (
            /* "Nothing to add" and "nothing matched" are different problems:
               the first means every eligible seat is already wired, the second
               means the operator mistyped. */
            <li className="os-search-empty" data-testid={emptyTestId}>
              {options.length === 0 ? emptyCatalogText : emptyMatchText}
            </li>
          ) : (
            visible.map((option, idx) => (
              <li key={option.id}>
                <div
                  id={`${listId}-${option.id}`}
                  role="option"
                  aria-selected={idx === activeVisibleIdx}
                  data-testid={`${optionTestIdPrefix}-${option.id}`}
                  data-agent-id={option.id}
                  className={`os-search-row ${filters ? 'min-h-11' : ''} ${idx === activeVisibleIdx ? 'os-search-row--active' : ''}`}
                  onClick={() => pick(option.id)}
                  onMouseMove={() => {
                    if (idx !== activeVisibleIdx) setActiveIdx(idx)
                  }}
                >
                  <span className="os-search-row__name min-w-0 flex-1 truncate">
                    {option.label}
                  </span>
                </div>
              </li>
            ))
          )}
        </ul>
      </div>
    </Modal>
  )
}

export default RoleWiringSearchPicker
