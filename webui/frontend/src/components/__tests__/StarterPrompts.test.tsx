import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { StarterPromptsEditor } from '../StarterPromptsEditor'
import {
  DEFAULT_API_STARTER_PROMPTS,
  applyStarterPromptToDraft,
  resolveEffectiveStarterPrompts,
} from '../../lib/starterPrompts'

describe('starterPrompts helpers', () => {
  it('returns the 3 defaults when unset, custom list when set, and stays empty when deliberately cleared', () => {
    expect(resolveEffectiveStarterPrompts([], false)).toEqual([...DEFAULT_API_STARTER_PROMPTS])
    expect(resolveEffectiveStarterPrompts(['One', 'Two'], true)).toEqual(['One', 'Two'])
    expect(resolveEffectiveStarterPrompts([], true)).toEqual([])
  })

  it('inserts into empty or whitespace draft and never replaces an existing unsent draft', () => {
    expect(applyStarterPromptToDraft('', 'Explain your purpose.')).toEqual({
      draft: 'Explain your purpose.',
      inserted: true,
    })
    expect(applyStarterPromptToDraft('   ', 'Explain your purpose.')).toEqual({
      draft: 'Explain your purpose.',
      inserted: true,
    })
    expect(applyStarterPromptToDraft('Unsent draft here', 'Explain your purpose.')).toEqual({
      draft: 'Unsent draft here',
      inserted: false,
    })
  })
})

describe('StarterPromptsEditor', () => {
  it('renders 3 defaults when unset and supports add, edit, reorder, remove, clear all, and reset', () => {
    const onSave = vi.fn()
    const onReset = vi.fn()

    const { rerender } = render(
      <StarterPromptsEditor
        prompts={[]}
        isSet={false}
        onSave={onSave}
        onResetDefaults={onReset}
      />,
    )

    expect(screen.getByTestId('starter-prompts-mode').textContent).toBe('Defaults')
    expect(screen.getAllByTestId('starter-prompt-row')).toHaveLength(3)

    // Add a 4th prompt
    fireEvent.change(screen.getByTestId('starter-prompt-add-input'), {
      target: { value: 'Summarize the latest log' },
    })
    fireEvent.click(screen.getByTestId('starter-prompt-add'))
    expect(onSave).toHaveBeenLastCalledWith([
      ...DEFAULT_API_STARTER_PROMPTS,
      'Summarize the latest log',
    ])

    // Reorder: move item 2 up
    fireEvent.click(screen.getAllByTestId('starter-prompt-up')[1])
    expect(onSave).toHaveBeenLastCalledWith([
      DEFAULT_API_STARTER_PROMPTS[1],
      DEFAULT_API_STARTER_PROMPTS[0],
      DEFAULT_API_STARTER_PROMPTS[2],
    ])

    // Edit item 1
    fireEvent.click(screen.getAllByTestId('starter-prompt-edit')[0])
    fireEvent.change(screen.getByTestId('starter-prompt-edit-input'), {
      target: { value: 'Edited starter' },
    })
    fireEvent.click(screen.getByTestId('starter-prompt-save-edit'))
    expect(onSave).toHaveBeenLastCalledWith([
      'Edited starter',
      DEFAULT_API_STARTER_PROMPTS[1],
      DEFAULT_API_STARTER_PROMPTS[2],
    ])

    // Remove item 2
    fireEvent.click(screen.getAllByTestId('starter-prompt-remove')[1])
    expect(onSave).toHaveBeenLastCalledWith([
      DEFAULT_API_STARTER_PROMPTS[0],
      DEFAULT_API_STARTER_PROMPTS[2],
    ])

    // Clear all explicitly saves []
    fireEvent.click(screen.getByTestId('starter-prompts-clear'))
    expect(onSave).toHaveBeenLastCalledWith([])

    // Deliberately empty custom list stays empty and never resets silently
    rerender(
      <StarterPromptsEditor
        prompts={[]}
        isSet={true}
        onSave={onSave}
        onResetDefaults={onReset}
      />,
    )
    expect(screen.getByTestId('starter-prompts-mode').textContent).toBe('Custom (empty)')
    expect(screen.queryAllByTestId('starter-prompt-row')).toHaveLength(0)
    expect(screen.getByTestId('starter-prompts-empty')).toBeTruthy()

    // Explicit reset button invokes onResetDefaults
    fireEvent.click(screen.getByTestId('starter-prompts-reset'))
    expect(onReset).toHaveBeenCalledTimes(1)
  })
})
