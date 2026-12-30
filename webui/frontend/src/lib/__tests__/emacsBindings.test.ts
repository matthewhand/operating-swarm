/**
 * The Emacs keymap, as a pure transform.
 *
 * The DOM half (`applyEmacsAction`, the boundary arithmetic) needs a textarea
 * and is covered by the rendered suite; what is pinned here is the part that
 * can be decided without one — WHICH key means WHAT, and which keys are
 * deliberately left to the browser.
 *
 * The property that matters most is the negative space. This module is a
 * preference, and a preference that swallows keys it was not asked for is worse
 * than no preference at all, so every key that must stay native has a case —
 * including the alt chords that `Alt+W` deliberately left alone.
 */
import { describe, expect, it } from 'vitest'
import {
  EMACS_BINDINGS_EVENT,
  EMACS_BINDINGS_KEY,
  applyEmacsAction,
  emacsActionFor,
  killPrevWordBoundary,
  loadEmacsBindings,
  saveEmacsBindings,
} from '../emacsBindings'

/** A stand-in with the three members `applyEmacsAction` touches. */
function fakeTextarea(value: string, start: number, end = start) {
  let v = value
  let s = start
  let e = end
  return {
    get value() {
      return v
    },
    set value(next: string) {
      v = next
    },
    get selectionStart() {
      return s
    },
    get selectionEnd() {
      return e
    },
    setSelectionRange(a: number, b: number) {
      s = a
      e = b
    },
  } as unknown as HTMLTextAreaElement
}

describe('which keys the pref claims', () => {
  it('claims C-a, C-e and C-u', () => {
    expect(emacsActionFor({ key: 'a', ctrlKey: true })).toBe('line-start')
    expect(emacsActionFor({ key: 'e', ctrlKey: true })).toBe('line-end')
    expect(emacsActionFor({ key: 'u', ctrlKey: true })).toBe('kill-to-start')
  })

  it('claims them uppercase too, because a shifted chord reports the upper key', () => {
    expect(emacsActionFor({ key: 'A', ctrlKey: true })).toBe('line-start')
    expect(emacsActionFor({ key: 'U', ctrlKey: true })).toBe('kill-to-start')
  })

  it('leaves every unmodified key alone', () => {
    for (const key of ['a', 'e', 'u', 'Enter', 'Escape', 'Backspace', 'ArrowLeft']) {
      expect(emacsActionFor({ key })).toBeNull()
      expect(emacsActionFor({ key, ctrlKey: false })).toBeNull()
    }
  })

  it('leaves Alt+Left / Alt+Right to the browser word-navigation accelerator', () => {
    // Linux Chrome and Firefox bind these. The alt gate is `Alt+W` and NOT
    // "alt", which is the only reason they survive the pref being on.
    expect(emacsActionFor({ key: 'ArrowLeft', ctrlKey: false, altKey: true })).toBeNull()
    expect(emacsActionFor({ key: 'ArrowRight', altKey: true })).toBeNull()
  })

  it('claims Alt+W as the kill-previous-word the browser will not give us', () => {
    // `Ctrl+W` closes the tab and cannot be intercepted, so the action moved to
    // the one chord nobody claims. Uppercase too, because Alt+Shift+W reports it.
    expect(emacsActionFor({ key: 'w', altKey: true })).toBe('kill-prev-word')
    expect(emacsActionFor({ key: 'W', altKey: true })).toBe('kill-prev-word')
  })

  it('claims no OTHER alt chord, so the word navigation is not paid for it', () => {
    // The failure mode being guarded against: opening the alt key up wholesale
    // would buy kill-previous-word with Alt+Left / Alt+Right, which work today.
    // `Alt+E` and `Alt+U` look like the line motions and must stay native.
    for (const key of ['e', 'E', 'u', 'U', 'a', 'A', 'ArrowUp', 'ArrowDown', 'Enter']) {
      expect(emacsActionFor({ key, altKey: true })).toBeNull()
    }
  })

  it('does not claim Alt+W when it is chorded with another modifier', () => {
    // Ctrl+Alt+W and Alt+Cmd+W are different chords with their own meanings;
    // on macOS Cmd+W is native close-tab and must stay that.
    expect(emacsActionFor({ key: 'w', ctrlKey: true, altKey: true })).toBeNull()
    expect(emacsActionFor({ key: 'w', altKey: true, metaKey: true })).toBeNull()
    expect(emacsActionFor({ key: 'w', metaKey: true })).toBeNull()
  })

  it('leaves Cmd chords native — a macOS select-all must stay select-all', () => {
    expect(emacsActionFor({ key: 'a', ctrlKey: true, metaKey: true })).toBeNull()
    expect(emacsActionFor({ key: 'u', metaKey: true })).toBeNull()
  })

  it('never claims C-w, which the browser owns', () => {
    // There is no Electron shell, so `Ctrl+W` closes the tab in Chrome and
    // Firefox on Windows and Linux and preventDefault cannot stop it. Shipping
    // a binding here would be a key that silently does nothing.
    expect(emacsActionFor({ key: 'w', ctrlKey: true })).toBeNull()
  })

  it('never claims Enter, shift-Enter, or any other chord', () => {
    // `useComposerControls` sends on `Enter && !shiftKey`. A modifier branch
    // that swallowed Enter would break Enter-to-send and shift-Enter-for-
    // newline, so `Ctrl+Enter` and `Shift+Enter` are not ours either.
    expect(emacsActionFor({ key: 'Enter', ctrlKey: true })).toBeNull()
    expect(emacsActionFor({ key: 'Enter' })).toBeNull()
    expect(emacsActionFor({ key: 'c', ctrlKey: true })).toBeNull()
    expect(emacsActionFor({ key: 'v', ctrlKey: true })).toBeNull()
    expect(emacsActionFor({ key: 'z', ctrlKey: true })).toBeNull()
  })
})

describe('kill-prev-word boundary (readline unix-word-rubout order)', () => {
  it('cuts back over the previous word when the caret touches one', () => {
    expect(killPrevWordBoundary('hello world', 11)).toBe(6)
    expect(killPrevWordBoundary('hello   world', 14)).toBe(8)
  })

  it('kills ONLY the whitespace when there is whitespace behind the caret', () => {
    // `unix-word-rubout`, not `backward-kill-word`: whitespace is a word
    // boundary, so a trailing-space kill stops there and leaves `hello` alone.
    // A version that ate a word as well would delete one word too many on
    // every trailing-space kill, which is the common case while composing.
    expect(killPrevWordBoundary('hello   ', 8)).toBe(5)
    expect(killPrevWordBoundary('hello world ', 12)).toBe(11)
  })

  it('is a no-op on an empty or all-whitespace value', () => {
    expect(killPrevWordBoundary('', 0)).toBe(0)
    expect(killPrevWordBoundary('   ', 3)).toBe(0)
  })

  it('clamps a caret outside the value instead of throwing', () => {
    expect(killPrevWordBoundary('abc', 99)).toBe(0)
    expect(killPrevWordBoundary('abc', -5)).toBe(0)
  })
})

describe('applying an action', () => {
  it('C-a collapses the caret to 0 without changing the value', () => {
    const el = fakeTextarea('hello world', 5)
    const out = applyEmacsAction(el, 'line-start')
    expect(out).toEqual({ value: 'hello world', selectionStart: 0, selectionEnd: 0 })
  })

  it('C-e moves the caret to the end without changing the value', () => {
    const el = fakeTextarea('hello world', 0)
    const out = applyEmacsAction(el, 'line-end')
    expect(out).toEqual({ value: 'hello world', selectionStart: 11, selectionEnd: 11 })
  })

  it('C-u kills to the start of the line', () => {
    const el = fakeTextarea('hello world', 5)
    const out = applyEmacsAction(el, 'kill-to-start')
    expect(out.value).toBe(' world')
    expect(out.selectionStart).toBe(0)
  })

  it('C-u on a selection kills the selection, not the line', () => {
    const el = fakeTextarea('hello world', 0, 5)
    const out = applyEmacsAction(el, 'kill-to-start')
    expect(out.value).toBe(' world')
    expect(out.selectionStart).toBe(0)
  })

  it('C-u at 0 changes nothing', () => {
    const el = fakeTextarea('hello', 0)
    expect(applyEmacsAction(el, 'kill-to-start').value).toBe('hello')
  })

  it('Alt+W cuts back over the previous word and leaves the caret at the cut', () => {
    // The DOM half of the action `Ctrl+W` cannot deliver. `hello world` at 11
    // loses `world` only.
    const el = fakeTextarea('hello world', 11)
    const out = applyEmacsAction(el, 'kill-prev-word')
    expect(out.value).toBe('hello ')
    expect(out.selectionStart).toBe(6)
  })

  it('Alt+W kills only the trailing whitespace when the caret is on it', () => {
    // readline's `unix-word-rubout` order: whitespace is a word boundary, so a
    // trailing-space kill stops there instead of eating the word as well.
    const el = fakeTextarea('hello   ', 8)
    const out = applyEmacsAction(el, 'kill-prev-word')
    expect(out.value).toBe('hello')
    expect(out.selectionStart).toBe(5)
  })

  it('Alt+W on a selection kills the selection, not the word behind it', () => {
    const el = fakeTextarea('hello world', 6, 11)
    const out = applyEmacsAction(el, 'kill-prev-word')
    expect(out.value).toBe('hello ')
    expect(out.selectionStart).toBe(6)
  })

  it('Alt+W at the start of the value changes nothing', () => {
    const el = fakeTextarea('hello', 0)
    expect(applyEmacsAction(el, 'kill-prev-word').value).toBe('hello')
  })
})

describe('the preference itself', () => {
  it('is OFF by default — losing select-all must be opt-in', () => {
    localStorage.clear()
    expect(loadEmacsBindings()).toBe(false)
  })

  it('round-trips through localStorage', () => {
    saveEmacsBindings(true)
    expect(localStorage.getItem(EMACS_BINDINGS_KEY)).toBe('true')
    expect(loadEmacsBindings()).toBe(true)
    saveEmacsBindings(false)
    expect(loadEmacsBindings()).toBe(false)
  })

  it('treats an unparseable value as off rather than throwing', () => {
    localStorage.setItem(EMACS_BINDINGS_KEY, 'yes-please')
    expect(loadEmacsBindings()).toBe(false)
  })

  it('dispatches the change event so a mounted composer updates live', () => {
    const seen: boolean[] = []
    const onChange = (e: Event) => seen.push((e as CustomEvent<{ value: boolean }>).detail.value)
    window.addEventListener(EMACS_BINDINGS_EVENT, onChange)
    try {
      saveEmacsBindings(true)
      saveEmacsBindings(false)
    } finally {
      window.removeEventListener(EMACS_BINDINGS_EVENT, onChange)
    }
    expect(seen).toEqual([true, false])
  })

  it('uses the os.* key namespace the other composer prefs use', () => {
    expect(EMACS_BINDINGS_KEY.startsWith('os.')).toBe(true)
  })
})
