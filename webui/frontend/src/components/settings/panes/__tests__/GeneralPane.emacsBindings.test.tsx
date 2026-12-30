/**
 * The Emacs-bindings toggle exists, is off by default, and says why.
 *
 * The body copy is part of the contract, not decoration. Three of the four
 * requested bindings do not survive contact with a real browser, and the only
 * honest way to ship the two that do is to state plainly what changes and what
 * cannot be delivered:
 *
 *  - `Ctrl+A` becomes beginning-of-line, and the browser's select-all stops
 *    applying while this is on. That is the cost, and it is why this defaults
 *    to off.
 *  - `Ctrl+E` cannot be intercepted in Firefox, where it is the reserved
 *    "focus search bar" accelerator. It works in Chrome.
 *  - `Ctrl+W` is not bound at all. This is a plain web app with no Electron
 *    shell, so the browser owns that accelerator: it closes the tab in Chrome
 *    and Firefox on Windows and Linux, and `preventDefault()` cannot stop it.
 *    The action it stands for is bound on `Alt+W` while this pref is on, and
 *    `Ctrl+Backspace` (native) already kills the previous word with no pref at
 *    all.
 *
 * A toggle that shipped without this copy would be a setting that silently does
 * less than it says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../../../DaisyUI'
import { GeneralPane } from '../GeneralPane'
import { EMACS_BINDINGS_KEY, loadEmacsBindings } from '../../../../lib/emacsBindings'
import { __resetUserPrefsCacheForTests } from '../../../../lib/userPrefs'

const TOGGLE_TESTID = 'emacs-bindings-toggle'
const COPY_TESTID = 'emacs-bindings-copy'

function renderPane() {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <GeneralPane
          autoCompressPct={80}
          onAutoCompressPct={() => {}}
          contextStrategy="compress"
          onContextStrategy={() => {}}
          cullTriggerPct={90}
          onCullTriggerPct={() => {}}
          cullFractionPct={50}
          onCullFractionPct={() => {}}
        />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function copy(): string {
  return screen.getByTestId(COPY_TESTID).textContent ?? ''
}

describe('General → Composer → Emacs keybindings', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetUserPrefsCacheForTests()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ about_me: '' }) }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
    __resetUserPrefsCacheForTests()
  })

  it('is off by default', () => {
    renderPane()
    expect(screen.getByTestId(TOGGLE_TESTID)).not.toBeChecked()
    expect(loadEmacsBindings()).toBe(false)
  })

  it('persists when switched on, and the pref reads back', () => {
    renderPane()
    fireEvent.click(screen.getByTestId(TOGGLE_TESTID))
    expect(localStorage.getItem(EMACS_BINDINGS_KEY)).toBe('true')
    expect(loadEmacsBindings()).toBe(true)
  })

  it('persists when switched back off', () => {
    renderPane()
    const toggle = screen.getByTestId(TOGGLE_TESTID)
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    expect(localStorage.getItem(EMACS_BINDINGS_KEY)).toBe('false')
  })

  it('re-renders from the pref when another tab changes it', () => {
    // The mounted toggle reads through the same hook the composer does, so a
    // `storage` event flips it without a reload.
    renderPane()
    localStorage.setItem(EMACS_BINDINGS_KEY, 'true')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: EMACS_BINDINGS_KEY }))
    })
    expect(screen.getByTestId(TOGGLE_TESTID)).toBeChecked()
  })

  it('has an accessible name that says what it is', () => {
    renderPane()
    expect(screen.getByRole('checkbox', { name: /emacs keybindings/i })).toBeInTheDocument()
  })

  it('states that Ctrl+A overrides the browser select-all', () => {
    renderPane()
    // The cost of turning it on, in the operator's own terms. Without this the
    // toggle silently removes select-all.
    expect(copy()).toMatch(/select-all|select all/i)
    expect(copy()).toMatch(/Ctrl\+A/)
  })

  it('states that Ctrl+E cannot be intercepted in Firefox', () => {
    renderPane()
    expect(copy()).toMatch(/Firefox/)
    expect(copy()).toMatch(/Ctrl\+E/)
  })

  it('states that Ctrl+W closes the browser tab and offers the substitutes', () => {
    // The criterion that CANNOT be delivered. Saying so is the difference
    // between a documented limitation and a key that silently does nothing.
    renderPane()
    expect(copy()).toMatch(/Ctrl\+W/)
    expect(copy()).toMatch(/closes the (browser )?tab/i)
    expect(copy()).toMatch(/Alt\+W/)
  })

  it('says Alt+W is bound, so the copy matches what the pref actually claims', () => {
    // The copy is a claim about the keymap, and the keymap is code. If Alt+W
    // ever stops being claimed, this is the assertion that catches the drift —
    // an operator following the copy would otherwise press a key that types.
    renderPane()
    expect(copy()).toMatch(/Alt\+W[^.]*delet/i)
  })

  it('offers a native route to every action it takes over', () => {
    // Accessibility: the pref must not be the only way to reach
    // beginning/end-of-line.
    renderPane()
    expect(copy()).toMatch(/Home/)
    expect(copy()).toMatch(/End/)
  })

  it('sits in the Composer section, beside the prompt-rewrite opt-in', () => {
    renderPane()
    const section = screen.getByRole('region', { name: 'Composer' })
    expect(section.contains(screen.getByTestId(TOGGLE_TESTID))).toBe(true)
    expect(section.contains(screen.getByTestId('rewrite-enabled-toggle'))).toBe(true)
  })
})
