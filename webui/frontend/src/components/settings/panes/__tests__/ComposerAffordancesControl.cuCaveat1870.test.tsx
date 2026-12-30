/**
 * #1870 / ADR-019 — the composer must not *claim* that Ctrl+U works.
 *
 * These tests assert what the Settings copy says, which is the thing that can
 * honestly be asserted without a browser. They do NOT assert that Ctrl+U
 * functions, and they must not be extended to do so: jsdom has no accelerator
 * layer, so a green test here proves the handler calls `preventDefault()` and
 * nothing about whether a real browser honours it. A test that appeared to
 * answer that question would be worse than no test.
 *
 * The status of Ctrl+U is UNMEASURED. It is documented as view-source in Chrome
 * and Firefox — the same class as Ctrl+W, which is documented as undeliverable —
 * and no browser was attached to the session that reviewed it. So the honest
 * outcome is a caveat that says so, not a verdict.
 */

import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { EmacsBindingsControl } from '../ComposerAffordancesControl'

function copy(): string {
  render(<EmacsBindingsControl />)
  return screen.getByTestId('emacs-bindings-copy').textContent ?? ''
}

describe('Ctrl+U caveat is stated, not claimed (#1870)', () => {
  it('names Ctrl+U and says its status is unverified', () => {
    const text = copy()
    expect(text).toMatch(/Ctrl\+U/)
    // The word that matters: nobody is told it works.
    expect(text).toMatch(/not been able to verify|unverified|not verified/i)
  })

  it('does not assert that Ctrl+U works', () => {
    // A caveat that still reads as a recommendation is not a caveat. This is
    // the assertion that would fail if someone "tidied" the copy into a claim.
    const text = copy()
    expect(text).not.toMatch(/Ctrl\+U[^.]*works\b(?! in Chrome)/i)
  })

  it('names the reservation that makes it a real question', () => {
    const text = copy()
    expect(text).toMatch(/view-source/i)
  })

  it('offers a route that needs no accelerator', () => {
    const text = copy()
    expect(text).toMatch(/Home/)
    expect(text).toMatch(/Shift\+Home/)
    expect(text).toMatch(/Backspace/)
  })

  it('keeps the existing Ctrl+W and Ctrl+E caveats intact', () => {
    // Regression guard: the new paragraph must not displace the two that were
    // already honest about being unfixable.
    const text = copy()
    expect(text).toMatch(/Ctrl\+W/)
    expect(text).toMatch(/closes the\s+browser tab/i)
    expect(text).toMatch(/Alt\+W/)
    expect(text).toMatch(/Ctrl\+E/)
    expect(text).toMatch(/Firefox/)
  })

  it('exposes detailed keyboard guidance inside an expandable details block (#2307)', () => {
    render(<EmacsBindingsControl />)
    const summary = screen.getByText('Keyboard shortcuts and browser limitations')
    expect(summary).toBeInTheDocument()
    expect(summary.tagName.toLowerCase()).toBe('summary')
  })
})