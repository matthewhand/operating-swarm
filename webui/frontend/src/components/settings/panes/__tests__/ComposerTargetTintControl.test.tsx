import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ComposerTargetTintControl } from '../ComposerTargetTintControl'
import {
  loadComposerTargetTint,
  saveComposerTargetTint,
} from '../../../../lib/composerTargetTintPrefs'

describe('ComposerTargetTintControl', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('renders default-on checkbox toggle in Settings Aesthetics pane', () => {
    render(<ComposerTargetTintControl />)
    const toggle = screen.getByTestId('composer-target-tint-toggle') as HTMLInputElement
    expect(toggle).toBeInTheDocument()
    expect(toggle.checked).toBe(true)
    expect(loadComposerTargetTint()).toBe(true)
    expect(toggle).toHaveAttribute(
      'aria-label',
      'Tint composer and user bubbles to addressed agent',
    )
    expect(screen.getByText(/in-progress draft/i)).toBeInTheDocument()
    expect(screen.getByText(/sent user bubbles/i)).toBeInTheDocument()
  })

  it('toggles preference to off when unchecked and on when checked', () => {
    render(<ComposerTargetTintControl />)
    const toggle = screen.getByTestId('composer-target-tint-toggle') as HTMLInputElement

    fireEvent.click(toggle)
    expect(toggle.checked).toBe(false)
    expect(loadComposerTargetTint()).toBe(false)

    fireEvent.click(toggle)
    expect(toggle.checked).toBe(true)
    expect(loadComposerTargetTint()).toBe(true)
  })

  it('reflects initial off state when stored in preferences', () => {
    saveComposerTargetTint(false)
    render(<ComposerTargetTintControl />)
    const toggle = screen.getByTestId('composer-target-tint-toggle') as HTMLInputElement
    expect(toggle.checked).toBe(false)
  })
})
