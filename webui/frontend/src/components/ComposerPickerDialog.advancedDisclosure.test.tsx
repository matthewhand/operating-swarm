/**
 * The composer picker opens on providers. The full-list disclosure was
 * removed (#2764): models appear only after a descend, and opening the
 * dialog does not read every provider's option list.
 *
 * Stage 2 lists concrete options under their own headings. There is no
 * "Use default" label and no breadcrumb back button. When the declared
 * default id is not one of the options, an accept row labeled with the
 * provider comes first. Escape backs out one stage, then closes.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import ComposerPickerDialog from './ComposerPickerDialog'
import type { ComposerProviderOption } from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'

const providers: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
  { id: 'cli:claude', label: 'claude', kind: 'cli', defaultOptionId: 'claude' },
  {
    id: 'remote:hermes',
    label: 'hermes',
    kind: 'remote',
    defaultOptionId: 'hermes',
  },
]

const options: Record<string, ModelSearchOption[]> = {
  api: [
    { id: 'orchestration', label: 'Orchestration' },
    { id: 'litellm/gpt-4o', label: 'GPT-4o' },
  ],
  'cli:claude': [
    { id: 'claude:main', label: 'claude main session', tag: 'session' },
    { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5', tag: 'model' },
  ],
  'remote:hermes': [
    { id: 'omb:planner', label: 'planner' },
    { id: 'omb:critic', label: 'critic' },
  ],
}

function renderDialog(overrides: Partial<Parameters<typeof ComposerPickerDialog>[0]> = {}) {
  const onPick = vi.fn()
  const onClose = vi.fn()
  const getProviderOptions =
    overrides.getProviderOptions ??
    ((p: ComposerProviderOption) => options[p.id] ?? [])
  const view = render(
    <ComposerPickerDialog
      open
      providers={providers}
      getProviderOptions={getProviderOptions}
      onPick={onPick}
      onClose={onClose}
      {...overrides}
    />,
  )
  return { onPick, onClose, view }
}

function type(query: string) {
  fireEvent.change(screen.getByTestId('composer-picker-input'), { target: { value: query } })
}

function rowIds(): string[] {
  return screen
    .getAllByTestId('composer-picker-row')
    .map((row) => row.getAttribute('data-row-id') ?? '')
}

describe('the opening stage is still the providers — no models-first default', () => {
  it('opens on provider rows, with no model painted', () => {
    renderDialog()
    expect(rowIds()).toEqual(['api', 'cli:claude', 'remote:hermes'])
    expect(screen.queryByText('GPT-4o')).toBeNull()
    expect(screen.queryByTestId('composer-picker-breadcrumb')).toBeNull()
  })

  it('the filter input is focused and labelled as the provider stage', async () => {
    renderDialog()
    const input = screen.getByTestId('composer-picker-input')
    expect(input).toHaveAttribute('aria-label', 'Filter providers')
    expect(input).toHaveAttribute('placeholder', 'Filter providers…')
    await waitFor(() => {
      expect(document.activeElement).toBe(input)
    })
  })
})

describe('opening does not walk every provider option list', () => {
  it('has no full-list disclosure and stays off', () => {
    renderDialog()
    expect(screen.queryByTestId('composer-picker-disclosure')).toBeNull()
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-full-list', 'off')
  })

  it('reads NO provider option list on open', () => {
    let reads = 0
    renderDialog({
      getProviderOptions: (p: ComposerProviderOption) => {
        reads += 1
        return options[p.id] ?? []
      },
    })
    expect(reads).toBe(0)
    expect(rowIds()).toEqual(['api', 'cli:claude', 'remote:hermes'])
  })
})

describe('a descended row applies the pick stage 2 would have applied', () => {
  it('picks the option against its own provider and closes', () => {
    const { onPick, onClose } = renderDialog()
    fireEvent.click(screen.getByText('Claude CLI'))
    fireEvent.click(screen.getByText('claude-sonnet-4-5'))
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cli:claude', kind: 'cli' }),
      expect.objectContaining({ id: 'claude-sonnet-4-5', tag: 'model' }),
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('the stage-2 filter narrows that provider\'s options', () => {
    renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    expect(screen.getByText('GPT-4o')).toBeInTheDocument()
    type('gpt-4')
    expect(screen.getByText('GPT-4o')).toBeInTheDocument()
    expect(screen.queryByText('Orchestration')).toBeNull()
  })
})

describe('stage 2 keyboard walk ignores headings and Escape backs out one stage', () => {
  it('ArrowDown clamps on the last option and never selects a heading', () => {
    renderDialog()
    fireEvent.click(screen.getByText('Claude CLI'))
    const input = screen.getByTestId('composer-picker-input')
    for (let i = 0; i < 8; i += 1) fireEvent.keyDown(input, { key: 'ArrowDown' })
    const selected = screen
      .getAllByTestId('composer-picker-row')
      .filter((row) => row.getAttribute('aria-selected') === 'true')
    expect(selected).toHaveLength(1)
    expect(selected[0].getAttribute('data-row-id')).toBe('claude-sonnet-4-5')
    for (const heading of screen.getAllByTestId('composer-picker-group')) {
      expect(heading).toHaveAttribute('role', 'presentation')
    }
  })

  it('Escape on stage 2 backs out to providers, and the next Escape closes', () => {
    const { onClose } = renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByTestId('composer-picker-breadcrumb')).toBeNull()
    expect(screen.getByText('API gateway')).toBeInTheDocument()
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('there is no breadcrumb back button; the breadcrumb only names the provider', () => {
    renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('API gateway')
    expect(screen.queryByTestId('composer-picker-breadcrumb-back')).toBeNull()
  })
})

describe('nested option lists are grouped so a resume is not read as a model', () => {
  it('splits a CLI\'s sessions from its models under their own headings', async () => {
    renderDialog()
    fireEvent.click(screen.getByText('Claude CLI'))
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker-breadcrumb')).toBeInTheDocument()
    })
    expect(screen.getAllByTestId('composer-picker-group').map((g) => g.textContent)).toEqual([
      'Sessions',
      'Models',
    ])
    const list = screen.getByTestId('composer-picker-list')
    const painted = Array.from(list.children).map((node) =>
      node.getAttribute('data-testid') === 'composer-picker-group'
        ? `#${node.getAttribute('data-group')}`
        : `:${node.querySelector('button')?.getAttribute('data-row-id')}`,
    )
    expect(painted).toEqual([
      ':cli:claude',
      '#Sessions',
      ':claude:main',
      '#Models',
      ':claude-sonnet-4-5',
    ])
  })

  it('names the API gateway\'s untagged rows Profiles, not Models', async () => {
    renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker-breadcrumb')).toBeInTheDocument()
    })
    expect(screen.getAllByTestId('composer-picker-group').map((g) => g.textContent)).toEqual([
      'Profiles',
    ])
  })

  it('does not call a remote\'s agents Profiles', async () => {
    renderDialog()
    fireEvent.click(screen.getByText('hermes'))
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('hermes')
    })
    expect(screen.getAllByTestId('composer-picker-group').map((g) => g.textContent)).toEqual([
      'Options',
    ])
  })

  it('an unlisted default is an accept row, and the first heading introduces the sessions', async () => {
    renderDialog()
    fireEvent.click(screen.getByText('Claude CLI'))
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker-breadcrumb')).toBeInTheDocument()
    })
    const list = screen.getByTestId('composer-picker-list')
    expect(screen.queryByText(/Use default/)).toBeNull()
    const accept = list.children[0].querySelector('button')
    expect(accept).toHaveAttribute('data-row-kind', 'default')
    expect(accept).toHaveAttribute('data-row-id', 'cli:claude')
    expect(screen.getAllByTestId('composer-picker-group')[0]).toHaveAttribute('data-group', 'Sessions')
    const rows = within(list).getAllByTestId('composer-picker-row')
    expect(rows[1]).toHaveAttribute('data-row-id', 'claude:main')
  })
})
