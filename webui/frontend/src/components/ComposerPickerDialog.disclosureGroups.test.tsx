/**
 * A group heading must name only the provider the operator descended into.
 *
 * The stage-1 full-list disclosure was removed (#2764). Stage 2 renders one
 * provider, so a heading cannot straddle two remotes. These tests pin that
 * contract: there is no disclosure control, and descending into Hermes never
 * paints Herdr's rows under Hermes's heading.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import ComposerPickerDialog from './ComposerPickerDialog'
import type { ComposerProviderOption } from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'

const providers: ComposerProviderOption[] = [
  { id: 'remote:hermes', label: 'hermes', kind: 'remote', defaultOptionId: 'hermes' },
  { id: 'remote:herdr', label: 'Herdr', kind: 'remote', defaultOptionId: 'herdr' },
]

const options: Record<string, ModelSearchOption[]> = {
  'remote:hermes': [
    { id: 'omb:planner', label: 'planner' },
    { id: 'omb:critic', label: 'critic' },
  ],
  'remote:herdr': [
    { id: 'desk', label: 'desk' },
    { id: 'shell', label: 'shell' },
  ],
}

function renderDialog() {
  return render(
    <ComposerPickerDialog
      open
      providers={providers}
      getProviderOptions={(p: ComposerProviderOption) => options[p.id] ?? []}
      onPick={vi.fn()}
      onClose={() => {}}
    />,
  )
}

/** The painted list, read as `#heading` / `:row-id` in document order. */
function painted(): string[] {
  return Array.from(screen.getByTestId('composer-picker-list').children).map((node) =>
    node.getAttribute('data-testid') === 'composer-picker-group'
      ? `#${node.getAttribute('data-group')}`
      : `:${node.querySelector('button')?.getAttribute('data-row-id')}`,
  )
}

function headings(): string[] {
  return screen.getAllByTestId('composer-picker-group').map((g) => g.getAttribute('data-group') ?? '')
}

describe('stage 2 headings stay inside the provider that was opened', () => {
  it('does not offer the removed full-list disclosure', () => {
    renderDialog()
    expect(screen.queryByTestId('composer-picker-disclosure')).toBeNull()
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-full-list', 'off')
  })

  it('descending into Hermes paints only Hermes under one Options heading', () => {
    renderDialog()
    fireEvent.click(screen.getByText('hermes'))
    expect(headings()).toEqual(['Options'])
    // The accept row is the provider itself; the heading still names only Hermes.
    expect(painted()).toEqual([':remote:hermes', '#Options', ':omb:planner', ':omb:critic'])
    expect(screen.queryByText('desk')).toBeNull()
    expect(screen.queryByText('shell')).toBeNull()
  })

  it('leaving Hermes and opening Herdr does not keep Hermes rows under the new heading', () => {
    renderDialog()
    fireEvent.click(screen.getByText('hermes'))
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    fireEvent.click(screen.getByText('Herdr'))
    expect(headings()).toEqual(['Options'])
    expect(painted()).toEqual([':remote:herdr', '#Options', ':desk', ':shell'])
    expect(screen.queryByText('planner')).toBeNull()
  })

  it('a mixed catalogue still groups sessions and models under separate headings', () => {
    render(
      <ComposerPickerDialog
        open
        providers={[{ id: 'cli:claude', label: 'claude', kind: 'cli', defaultOptionId: 'claude' }]}
        getProviderOptions={() => [
          { id: 'claude:main', label: 'claude main session', tag: 'session' },
          { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5', tag: 'model' },
        ]}
        onPick={vi.fn()}
        onClose={() => {}}
      />,
    )
    fireEvent.click(screen.getByText('Claude CLI'))
    expect(headings()).toEqual(['Sessions', 'Models'])
  })

  it('a model provider and a remote keep their own headings when each is opened', () => {
    render(
      <ComposerPickerDialog
        open
        providers={[
          { id: 'cli:claude', label: 'claude', kind: 'cli', defaultOptionId: 'claude' },
          { id: 'remote:herdr', label: 'Herdr', kind: 'remote', defaultOptionId: 'herdr' },
        ]}
        getProviderOptions={(p: ComposerProviderOption) =>
          p.kind === 'cli'
            ? [
                { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5', tag: 'model' },
                { id: 'claude-opus', label: 'claude-opus', tag: 'model' },
              ]
            : [
                { id: 'desk', label: 'desk' },
                { id: 'shell', label: 'shell' },
              ]
        }
        onPick={vi.fn()}
        onClose={() => {}}
      />,
    )
    fireEvent.click(screen.getByText('Claude CLI'))
    expect(headings()).toEqual(['Models'])
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    fireEvent.click(screen.getByText('Herdr'))
    expect(headings()).toEqual(['Options'])
  })
})
