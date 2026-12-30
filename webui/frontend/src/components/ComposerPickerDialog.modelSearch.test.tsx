/**
 * Rendered proof that the composer picker is searchable by model name.
 *
 * The unit test proves the pure filter. This one proves the dialog actually
 * WIRES it, which is where the defect was felt: type `gpt-4` in stage 1 and
 * the list answered "No matches" while the API gateway behind it offered
 * `gpt-4o`.
 *
 * Also pins the two behaviours that make the cross-stage filter usable rather
 * than merely non-empty: the query is CARRIED across the descend (otherwise the
 * operator types `gpt-4`, clicks the gateway, and watches the list blow away
 * back to every model), and focus stays in the input (the dialog only focused
 * via `requestAnimationFrame` in the open effect, so a query-driven descend
 * would leave typing dead).
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import ComposerPickerDialog from './ComposerPickerDialog'
import type { ComposerProviderOption } from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'

const providers: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'litellm/gpt-4o' },
  { id: 'cli:codex', label: 'codex', kind: 'cli' },
]

const options: Record<string, ModelSearchOption[]> = {
  api: [
    { id: 'litellm/gpt-4o', label: 'GPT-4o' },
    { id: 'litellm/claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
  ],
  'cli:codex': [{ id: 'o3-mini', label: 'o3-mini', tag: 'model' }],
}

const getProviderOptions = (p: ComposerProviderOption) => options[p.id] ?? []

function renderDialog(onPick = vi.fn()) {
  return render(
    <ComposerPickerDialog
      open
      providers={providers}
      getProviderOptions={getProviderOptions}
      onPick={onPick}
      onClose={() => {}}
    />,
  )
}

function type(query: string) {
  fireEvent.change(screen.getByTestId('composer-picker-input'), { target: { value: query } })
}

function rowLabels(): string[] {
  return screen.getAllByTestId('composer-picker-row').map((row) => row.textContent ?? '')
}

describe('composer picker stage 1 is searchable by model name', () => {
  it('a model query leaves the owning provider on screen instead of "No matches"', () => {
    renderDialog()
    type('gpt-4')
    expect(screen.queryByText('No matches')).toBeNull()
    expect(rowLabels().join(' ')).toContain('API gateway')
    // The unrelated CLI is gone, so this is a real filter and not "keep all".
    expect(rowLabels().join(' ')).not.toContain('codex')
  })

  it('descending carries the query over, so the model stays highlighted', async () => {
    const onPick = vi.fn()
    renderDialog(onPick)
    type('gpt-4o')
    fireEvent.click(screen.getByText('API gateway').closest('button')!)
    // Descended: the breadcrumb and the stage-2 default row are both up.
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('API gateway')
    })
    expect(screen.getByTestId('composer-picker-input')).toHaveValue('gpt-4o')
    expect(rowLabels().join(' ')).toContain('GPT-4o')
    expect(rowLabels().join(' ')).not.toContain('Claude Sonnet 4.5')
  })

  it('focus stays in the filter input after a query-driven descend', async () => {
    renderDialog()
    type('gpt-4')
    fireEvent.click(screen.getByText('API gateway').closest('button')!)
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker-breadcrumb')).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('composer-picker-input'))
    })
  })

  it('the empty row names the query that found nothing', () => {
    renderDialog()
    type('zzz-not-a-thing')
    // "No matches" alone leaves the operator with no idea whether the filter
    // broke or the catalogue lacks what they typed.
    expect(screen.getByText(/zzz-not-a-thing/)).toBeInTheDocument()
  })
})
