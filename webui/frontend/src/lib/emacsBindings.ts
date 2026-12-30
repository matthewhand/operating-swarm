/**
 * Emacs line motions for the composer, behind an opt-in preference.
 *
 * Why a pref and not just a binding: in a `<textarea>` the browser maps
 * `Ctrl+A` to *select all*, and `preventDefault()` on `keydown` DOES suppress
 * it. So enabling these knowingly overrides select-all. That is fine for
 * somebody who asked for it and a regression for everybody else, which is why
 * this is off by default — the operator opts in, and `Ctrl+A` becomes
 * beginning-of-line while they have.
 *
 * `Ctrl+W` (kill previous word) is NOT here, and cannot be. This is a plain
 * web app with no Electron shell, so the browser owns the accelerator:
 * `Ctrl+W` closes the tab in Chrome and Firefox on Windows and Linux, and no
 * page can prevent that. It is called out in the settings copy rather than
 * shipped as a binding that silently does not work.
 *
 * The action it stands for still ships, on `Alt+W`, which is unclaimed on
 * Windows, Linux and macOS (`Cmd+W` remains the native close-tab there).
 * `Ctrl+Backspace` is native delete-previous-word in every browser textarea
 * and needs no pref at all, so a kill-previous-word is always reachable even
 * with this switched off. `Alt+W` is claimed ONLY while the pref is on and ONLY
 * for the `w` key: `Alt+Left` / `Alt+Right` is word navigation on Linux and is
 * the reason the alt key is not opened up wholesale.
 *
 * `Ctrl+E` works where the browser does not reserve it: preventable in Chrome,
 * and in Firefox it is the reserved "focus search bar" accelerator, which a
 * page cannot intercept. The settings copy says so.
 *
 * `Ctrl+U` (kill to start of line) is here too, and its status is **unmeasured**.
 * `Ctrl+U` is documented as view-source in Chrome and in Firefox, on Windows and
 * on Linux — the same class of accelerator as `Ctrl+W`, and the argument that
 * makes `Ctrl+W` undeliverable would reach it. That is an inference from
 * documented bindings, not an observation: no browser was attached to the
 * session that reviewed it, so it is recorded as an open question rather than
 * as a defect. If the browser does reserve it, `preventDefault()` on `keydown`
 * is ignored and this binding is a key that silently does nothing, exactly the
 * failure `Ctrl+W` is documented to avoid. jsdom cannot settle it — there is no
 * accelerator layer there — so the copy in Settings states the uncertainty and
 * names a route that needs no accelerator at all. See ADR-019.
 *
 * `emacsActionFor` never inspects `shiftKey`, so a chord carrying the upper-case
 * key reaches the same case (`Ctrl+Shift+U`, `Alt+Shift+W`). That is left alone
 * on the same grounds: whether the browser claims `Ctrl+Shift+U` is unmeasured,
 * and narrowing the gate on a guess would silently drop a working binding.
 *
 * The transform is pure and lives here rather than inline in the hook, so the
 * keymap is testable without a DOM and so the two concerns — *which* key means
 * *what*, and *how* to move a caret in a textarea — cannot drift.
 */

import { useCallback, useEffect, useState } from 'react'

export const EMACS_BINDINGS_KEY = 'os.emacsBindings'
export const EMACS_BINDINGS_EVENT = 'os:emacs-bindings-changed'

export function loadEmacsBindings(): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    return localStorage.getItem(EMACS_BINDINGS_KEY) === 'true'
  } catch {
    // Private-mode / blocked storage is a reason to be off, not a crash.
    return false
  }
}

export function saveEmacsBindings(value: boolean): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(EMACS_BINDINGS_KEY, value ? 'true' : 'false')
  } catch {
    /* ignore — the pref simply does not persist */
  }
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(EMACS_BINDINGS_EVENT, { detail: { value } }))
}

export type EmacsAction = 'line-start' | 'line-end' | 'kill-to-start' | 'kill-prev-word'

/** The subset of a key event this module reads. */
export interface EmacsKeyLike {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
}

/**
 * Which Emacs action a keypress means, or `null` for "not ours".
 *
 * Two gates, and the alt one is deliberately narrow:
 *
 *  - `Ctrl` chords, which is most of the keymap. `metaKey` is excluded so a
 *    macOS `Cmd+A` select-all is not turned into beginning-of-line, and `altKey`
 *    is excluded so `Ctrl+Alt+…` chords keep whatever they already meant.
 *  - `Alt+W` alone, as the substitute for the `Ctrl+W` this module cannot
 *    deliver. `Alt` is not opened up generally: `Alt+Left` / `Alt+Right` is word
 *    navigation in Chrome and Firefox on Linux, and stealing it would trade one
 *    undeliverable key for two working ones nobody asked to lose. Every other
 *    alt chord — including `Alt+E` and `Alt+U`, which look like the line
 *    motions — stays native, so that word navigation and the OS's own alt menus
 *    keep working.
 *
 * Returns `null` for anything else, including every unmodified key, so the
 * caller's own handling is untouched.
 */
export function emacsActionFor(event: EmacsKeyLike): EmacsAction | null {
  // `Cmd` chords are never ours, whatever else is held down.
  if (event.metaKey) return null
  // `Alt` is claimed for one chord only, and only bare: `Ctrl+Alt+W` is a
  // different chord and stays whatever it was. Reached only while the pref is
  // on: this is a pure keymap and the caller owns the gate, so with the pref
  // off nothing here is consulted and `Alt+W` keeps typing.
  if (event.altKey) {
    if (event.ctrlKey) return null
    return event.key === 'w' || event.key === 'W' ? 'kill-prev-word' : null
  }
  if (!event.ctrlKey) return null
  switch (event.key) {
    case 'a':
    case 'A':
      return 'line-start'
    case 'e':
    case 'E':
      return 'line-end'
    case 'u':
    case 'U':
      return 'kill-to-start'
    default:
      return null
  }
}

/**
 * Where `kill-prev-word` should cut to.
 *
 * Readline's `unix-word-rubout` (what `C-w` is bound to), not
 * `backward-kill-word`: whitespace is a word boundary, so if there is any
 * whitespace immediately behind the caret, THAT is the whole kill. `hello   `
 * with the caret at the end loses only the trailing spaces and leaves `hello`;
 * it does not keep going and eat the word as well. Reaching back over a word
 * only happens when the caret is already touching one — `hello world` at 11
 * cuts to 6.
 *
 * Distinguishing the two is the entire behaviour. A version that skipped the
 * whitespace and then always ate a word would delete one word too many on
 * every trailing-space kill, which is the common case when composing.
 */
export function killPrevWordBoundary(value: string, caret: number): number {
  let index = Math.max(0, Math.min(caret, value.length))
  const start = index
  while (index > 0 && /\s/.test(value[index - 1] ?? '')) index -= 1
  // Moved over whitespace: that was the kill, and it is done.
  if (index < start) return index
  while (index > 0 && !/\s/.test(value[index - 1] ?? '')) index -= 1
  return index
}

/**
 * Apply an action to a textarea, and report the new selection.
 *
 * The caller owns the React state and the change event; this only mutates the
 * element and tells the caller what the value and caret should be, so the
 * controlled input and the DOM cannot disagree.
 *
 * Never calls `.focus()`: the keydown that got here already had focus, and a
 * programmatic focus would fight a screen reader's virtual cursor.
 */
export function applyEmacsAction(
  element: HTMLTextAreaElement,
  action: EmacsAction,
): { value: string; selectionStart: number; selectionEnd: number } {
  const value = element.value
  const start = element.selectionStart ?? 0
  const end = element.selectionEnd ?? start

  if (action === 'line-start') {
    element.setSelectionRange(0, 0)
    return { value, selectionStart: 0, selectionEnd: 0 }
  }
  if (action === 'line-end') {
    // `value.length`, not a rendered-line end: the composer is a single-line
    // mental model even when it wraps, and Home/End in a textarea agree.
    element.setSelectionRange(value.length, value.length)
    return { value, selectionStart: value.length, selectionEnd: value.length }
  }
  if (action === 'kill-to-start') {
    // A selection means "kill what is selected", not "kill to the line start".
    if (start !== end) {
      const next = value.slice(0, start) + value.slice(end)
      element.value = next
      element.setSelectionRange(start, start)
      return { value: next, selectionStart: start, selectionEnd: start }
    }
    if (start === 0) return { value, selectionStart: 0, selectionEnd: 0 }
    const next = value.slice(start)
    element.value = next
    element.setSelectionRange(0, 0)
    return { value: next, selectionStart: 0, selectionEnd: 0 }
  }
  // kill-prev-word
  if (start !== end) {
    const next = value.slice(0, start) + value.slice(end)
    element.value = next
    element.setSelectionRange(start, start)
    return { value: next, selectionStart: start, selectionEnd: start }
  }
  const boundary = killPrevWordBoundary(value, start)
  if (boundary === start) return { value, selectionStart: start, selectionEnd: start }
  const next = value.slice(0, boundary) + value.slice(start)
  element.value = next
  element.setSelectionRange(boundary, boundary)
  return { value: next, selectionStart: boundary, selectionEnd: boundary }
}

/**
 * The preference, live.
 *
 * Subscribes to both the in-tab `CustomEvent` and the cross-tab `storage`
 * event, and removes both on unmount, so a Settings change reaches a mounted
 * composer without a reload and a second tab's change does too.
 */
export function useEmacsBindings(): boolean {
  const [enabled, setEnabled] = useState<boolean>(() => loadEmacsBindings())

  const sync = useCallback(() => setEnabled(loadEmacsBindings()), [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === EMACS_BINDINGS_KEY) sync()
    }
    window.addEventListener(EMACS_BINDINGS_EVENT, sync)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(EMACS_BINDINGS_EVENT, sync)
      window.removeEventListener('storage', onStorage)
    }
  }, [sync])

  return enabled
}
