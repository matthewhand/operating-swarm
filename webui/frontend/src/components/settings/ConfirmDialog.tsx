/**
 * #1830 — the shared confirm dialog for every destructive Settings action.
 *
 * Why a primitive and not five bespoke popups: the failure mode this closes is
 * a destructive control reached by a *different route* (a keyboard path, a
 * second button, a rail context menu) with no confirmation. One component means
 * one set of properties, and those properties are the ones worth arguing about:
 *
 * 1. **Nothing irreversible is claimed to be reversible.** The caller supplies
 *    the consequence; there is no generic "Are you sure?" fallback in this
 *    component, so a destructive action cannot ship without saying what it
 *    loses and what survives.
 * 2. **The destructive button is never the default.** Cancel takes focus on
 *    open, deterministically, in a layout effect — not by DOM order and not by
 *    an ``autofocus`` attribute. A dialog that opens with "Remove provider"
 *    focused is one stray Enter away from data loss.
 * 3. **No form, no Enter shortcut.** Confirm fires only from an explicit click
 *    or from activating the confirm button, which means moving focus there
 *    first. Escape, the backdrop, and Cancel all dismiss without mutating.
 * 4. **A refusal keeps the dialog open.** ``{ blocked }`` and ``{ error }``
 *    outcomes render in place and change nothing, so "it did not delete" never
 *    reads like "it deleted".
 *
 * Focus is handled here rather than by ``OverlayFocusTrap`` for two reasons.
 * The shared trap resolves focusability through ``tabbable``, which treats every
 * node as hidden without a layout engine, so its initial focus and its
 * wrap-around are unassertable in jsdom — and a consent gate whose focus
 * behaviour cannot be tested is one this file cannot claim to have. The two
 * actions and optional scrollable body provide an explicit focus order.
 * Tab on the last stop wraps to the first, and Shift+Tab reverses the wrap.
 *
 * The backdrop is a fixed, viewport-covering layer, so the scrollable container
 * behind it (the settings sheet, which scrolls inside itself) is already
 * covered; no body scroll lock is needed here.
 */
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** What the caller's mutation reports back. Anything but `void` keeps the
 * dialog open and renders in place. */
export interface ConfirmOutcome {
  /** One line per thing that still blocks the action. */
  blocked?: string[]
  /** A single failure line (a refused write, a network error). */
  error?: string
}

export interface ConfirmDialogProps {
  isOpen: boolean
  /** Names the specific record — never "this item". */
  title: string
  /** What is lost, stated as irreversible; what survives. Never a secret. */
  consequence: ReactNode
  /** The terminal action's own label, so the dialog says what it will do. */
  confirmLabel: string
  onConfirm: () => Promise<ConfirmOutcome | void> | ConfirmOutcome | void
  onCancel: () => void
  cancelLabel?: string
  /** Allows a long review to scroll independently of its actions. */
  scrollableBodyLabel?: string
  testId?: string
  /**
   * Where to portal to. Defaults to `document.body`, which is right for every
   * caller until now — and wrong the moment the caller is inside a native
   * `<dialog>` opened with `showModal()`.
   *
   * A modal dialog is promoted to the browser's **top layer**, which paints above
   * every ordinary stacking context regardless of `z-index`. A portal to
   * `document.body` is an ordinary box, so it lands *underneath* the modal: the
   * dialog is in the DOM, `getBoundingClientRect` gives it a real box, jsdom sees
   * nothing wrong, and in a real engine `elementFromPoint` returns the modal's own
   * pane and the buttons are simply unclickable. #2194 hit exactly that inside the
   * settings sheet. The caller passes the `<dialog>` element, and a child of the
   * top-layer element paints above that element's own content.
   */
  portalTarget?: HTMLElement | null
}

export function ConfirmDialog({
  isOpen,
  title,
  consequence,
  confirmLabel,
  onConfirm,
  onCancel,
  cancelLabel = 'Cancel',
  scrollableBodyLabel,
  testId = 'confirm-dialog',
  portalTarget = null,
}: ConfirmDialogProps) {
  const titleId = useId()
  const bodyId = useId()
  const scrollableBodyRef = useRef<HTMLDivElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const confirmRef = useRef<HTMLButtonElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<ConfirmOutcome | null>(null)

  useLayoutEffect(() => {
    if (!isOpen) return
    // Captured before focus moves, the same reason Modal captures its trigger
    // during render: by the time an effect runs, the node that opened this may
    // already have been blurred.
    const trigger =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setBusy(false)
    setOutcome(null)
    cancelRef.current?.focus()
    return () => {
      // Focus goes home on close and on unmount, so a dismissed dialog leaves
      // the operator where they were.
      if (trigger?.isConnected) trigger.focus()
    }
  }, [isOpen])

  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setOutcome(null)
    try {
      const result = await onConfirm()
      if (result && (result.blocked?.length || result.error)) {
        // Refused, not failed-and-closed: stay open so the operator can read
        // what still blocks it.
        setOutcome(result)
      }
    } catch (err) {
      setOutcome({ error: err instanceof Error ? err.message : 'The request failed.' })
    } finally {
      setBusy(false)
    }
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onCancel()
      return
    }
    if (event.key !== 'Tab') return
    const candidates = [
      scrollableBodyLabel ? scrollableBodyRef.current : null,
      cancelRef.current,
      confirmRef.current,
    ]
    const stops = candidates.filter(
      (node): node is HTMLDivElement | HTMLButtonElement =>
        node !== null && !(node instanceof HTMLButtonElement && node.disabled),
    )
    if (stops.length === 0) return
    const first = stops[0]
    const last = stops[stops.length - 1]
    const active = document.activeElement
    const inside = stops.some((node) => node === active)
    const leavingBackwards = event.shiftKey && active === first
    const leavingForwards = !event.shiftKey && active === last
    if (leavingBackwards || leavingForwards || !inside) {
      event.preventDefault()
      if (event.shiftKey) last.focus()
      else first.focus()
    }
  }

  if (!isOpen) return null

  return createPortal(
    <div
      className="os-search-overlay"
      data-testid={`${testId}-overlay`}
      onMouseDown={(event) => {
        // Backdrop dismissal is a *cancel*: it goes through the same handler as
        // Escape, so nothing can dismiss by accident and still delete.
        if (event.target === event.currentTarget) onCancel()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        aria-busy={busy || undefined}
        data-testid={testId}
        className={`w-full max-w-md rounded-box border border-base-300 bg-base-100 p-4 shadow-xl${scrollableBodyLabel ? ' flex max-h-full flex-col' : ''}`}
        onKeyDown={onKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h3 id={titleId} className="shrink-0 text-base font-semibold">
          {title}
        </h3>
        <div
          id={bodyId}
          ref={scrollableBodyRef}
          role={scrollableBodyLabel ? 'region' : undefined}
          aria-label={scrollableBodyLabel}
          tabIndex={scrollableBodyLabel ? 0 : undefined}
          className={`mt-2 space-y-2 text-sm text-base-content/80${scrollableBodyLabel ? ' max-h-64 min-h-0 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2' : ''}`}
        >
          {consequence}
        </div>

        {outcome?.blocked?.length ? (
          <div
            role="alert"
            data-testid={`${testId}-blocked`}
            className="mt-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm"
          >
            <p className="font-medium">Nothing was removed. Still in use by:</p>
            <ul className="mt-1 list-disc pl-5">
              {outcome.blocked.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {outcome?.error ? (
          <p role="alert" data-testid={`${testId}-error`} className="mt-3 text-sm text-error">
            {outcome.error}
          </p>
        ) : null}

        <div className="modal-action mt-4 flex shrink-0 flex-wrap justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            className="btn btn-outline btn-sm h-auto min-w-[44px] min-h-[44px] max-w-full whitespace-normal [overflow-wrap:anywhere]"
            data-testid={`${testId}-cancel`}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          {/* ``aria-disabled`` rather than ``disabled`` while the request is in
              flight: disabling the focused button blurs it to <body>, which
              loses the screen reader's place in the dialog, and the dialog is
              then nothing but a stray-Tab trap. The click guard in
              ``confirm()`` is what stops a second submission. */}
          <button
            ref={confirmRef}
            type="button"
            className="btn btn-error btn-sm min-w-[44px] min-h-[44px] max-w-full h-auto whitespace-normal [overflow-wrap:anywhere]"
            data-testid={`${testId}-confirm`}
            data-busy={busy ? 'true' : undefined}
            aria-disabled={busy || undefined}
            onClick={() => void confirm()}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    // `portalTarget` when the caller is inside a native modal dialog, else the
    // body. See the prop's docstring: a `document.body` portal is painted UNDER a
    // `showModal()` dialog, which is invisible to jsdom and unclickable in a real
    // engine. The render above is already gated on `isOpen`, so this only runs in a
    // DOM.
    portalTarget ?? document.body,
  )
}

export default ConfirmDialog