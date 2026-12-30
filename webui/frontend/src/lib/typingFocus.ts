/**
 * Typing on unowned page content focuses the composer.
 *
 * Editable fields, native controls, ARIA widgets and dialog content own their
 * keystrokes. In particular, a button's Space activation happens after keydown;
 * moving focus or preventing that event would cancel the control's activation.
 * Modifier shortcuts, named keys and IME composition also stay with their owner.
 */

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'

const KEYBOARD_OWNER_SELECTOR = [
  'button', 'a[href]', 'area[href]', 'summary', 'audio[controls]', 'video[controls]',
  ...[
    'button', 'link', 'switch', 'checkbox', 'radio', 'radiogroup', 'combobox',
    'listbox', 'option', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'tab', 'tablist', 'slider', 'spinbutton', 'textbox',
    'searchbox', 'tree', 'treeitem', 'treegrid', 'grid', 'gridcell',
    'dialog', 'alertdialog', 'separator',
  ].map((role) => `[role~="${role}"]`),
  'dialog[open]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

/** Printable prose keys: length-1 character keys (letters, digits, punctuation, space). */
export function isPrintableProseKey(event: globalThis.KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false
  if (event.isComposing) return false
  return event.key.length === 1
}

export function targetIsEditable(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(EDITABLE_SELECTOR))
}

function targetOwnsKeyboard(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(KEYBOARD_OWNER_SELECTOR))
}

/**
 * Page-level modals. A `role="dialog"` menu that is not marked modal must
 * not count: typing and Escape still belong to the page.
 */
export const PAGE_MODAL_SELECTOR =
  'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]'

export function pageModalIsOpen(): boolean {
  if (typeof document === 'undefined') return false
  return Array.from(document.querySelectorAll(PAGE_MODAL_SELECTOR)).some((modal) => {
    if (modal.closest('dialog:not([open]), [hidden], [aria-hidden="true"], [inert]')) return false
    for (let node: Element | null = modal; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    }
    return true
  })
}

/** An overlay must get Escape before either the composer or page-level tips. */
export function overlayOwnsEscape(): boolean {
  return pageModalIsOpen() ||
    (typeof document !== 'undefined' && document.querySelector('.modal-open, [data-testid="search-palette"]') != null)
}

/** Leave the caret after whatever the field currently holds. */
export function placeComposerCaretAtEnd(el: HTMLTextAreaElement): void {
  const len = el.value.length
  el.focus()
  try {
    el.setSelectionRange(len, len)
  } catch {
    /* A detached field or an older engine may omit the range. */
  }
}

/**
 * Append one captured character and leave the caret after it.
 *
 * A controlled textarea resets the caret when its value commits, so the
 * placement runs again on the next frame.
 */
export function commitCapturedChar(
  el: HTMLTextAreaElement,
  ch: string,
  setValue: (update: (prev: string) => string) => void,
): void {
  setValue((prev) => prev + ch)
  placeComposerCaretAtEnd(el)
  requestAnimationFrame(() => placeComposerCaretAtEnd(el))
}

/**
 * Build the window-level keydown handler. Moving focus does not retarget the
 * event already in flight, so the caller inserts the captured character once.
 */
export function makeTypingFocusHandler(
  focusComposer: () => HTMLTextAreaElement | null,
  typeChar: (el: HTMLTextAreaElement, ch: string) => void,
): (event: globalThis.KeyboardEvent) => void {
  return (event) => {
    if (event.defaultPrevented || !isPrintableProseKey(event)) return
    if (pageModalIsOpen()) return
    if (targetIsEditable(event.target) || targetOwnsKeyboard(event.target)) return
    const el = focusComposer()
    if (!el) return
    typeChar(el, event.key)
    event.preventDefault()
  }
}
