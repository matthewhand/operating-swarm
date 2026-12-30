/**
 * #681 — the composer picker dialog renders the state machine.
 *
 * Opening lands on the provider stage. Stage 2 lists concrete options and
 * marks the declared default with isDefault; there is no "Use default" row
 * and no breadcrumb back button. Enter accepts the highlighted option.
 * Esc backs out exactly one stage (second Esc closes).
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import ComposerPickerDialog from './ComposerPickerDialog'
import type { ComposerProviderOption } from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'

const providers: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'prof-default' },
  { id: 'cli:codex', label: 'codex', kind: 'cli' },
]

const apiOptions: ModelSearchOption[] = [
  { id: 'prof-default', label: 'Default profile' },
  { id: 'prof-a', label: 'Profile A' },
]

function renderDialog(overrides: Partial<Parameters<typeof ComposerPickerDialog>[0]> = {}) {
  const onPick = vi.fn()
  const onClose = vi.fn()
  const view = render(
    <ComposerPickerDialog
      open
      providers={providers}
      getProviderOptions={() => apiOptions}
      onPick={onPick}
      onClose={onClose}
      {...overrides}
    />,
  )
  return { onPick, onClose, view }
}

describe('#681 ComposerPickerDialog', () => {
  it('opens on the provider stage and filters by query', () => {
    renderDialog()
    expect(screen.getByText('API gateway')).toBeTruthy()
    fireEvent.change(screen.getByTestId('composer-picker-input'), {
      target: { value: 'codex' },
    })
    expect(screen.queryByText('API gateway')).toBeNull()
    expect(screen.getByText('Codex CLI')).toBeTruthy()
  })

  it('stage 2 shows the breadcrumb and the concrete options, with no Use-default row', () => {
    renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('API gateway')
    expect(screen.queryByTestId('composer-picker-breadcrumb-back')).toBeNull()
    const rows = screen
      .getAllByTestId('composer-picker-row')
      .map((el) => el.textContent ?? '')
    expect(rows.some((text) => text.includes('Use default'))).toBe(false)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('Default profile')
  })

  it('Enter on the highlighted first option picks that option', () => {
    const { onPick } = renderDialog()
    fireEvent.click(screen.getByText('Codex CLI'))
    fireEvent.keyDown(screen.getByTestId('composer-picker-input'), { key: 'Enter' })
    expect(onPick).toHaveBeenCalledWith(providers[1], apiOptions[0])
  })

  it('clicking a specific option picks it', () => {
    const { onPick } = renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    fireEvent.click(screen.getByText('Profile A'))
    expect(onPick).toHaveBeenCalledWith(providers[0], apiOptions[1])
  })

  it('Esc backs out one stage; Esc again closes', () => {
    const { onClose } = renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    fireEvent.keyDown(screen.getByTestId('composer-picker-input'), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('API gateway')).toBeTruthy() // back on stage 1
    fireEvent.keyDown(screen.getByTestId('composer-picker-input'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Esc works after a mouse pick moved focus off the input (live #681 finding)', () => {
    const { onClose } = renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    // The click focused the row button; Escape must still reach the dialog.
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    // #837: stage 1 has no breadcrumb header — the filter input leads.
    expect(screen.queryByTestId('composer-picker-breadcrumb')).toBeNull()
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('the breadcrumb names the provider and Escape returns without closing', () => {
    const { onClose } = renderDialog()
    fireEvent.click(screen.getByText('API gateway'))
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('API gateway')
    expect(screen.queryByTestId('composer-picker-breadcrumb-back')).toBeNull()
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('Codex CLI')).toBeTruthy()
  })

  it('renders nothing when closed', () => {
    renderDialog({ open: false })
    expect(screen.queryByTestId('composer-picker')).toBeNull()
  })
})

describe('#718 — picker popup stays inside the viewport', () => {
  it('right-anchors the dialog to its trigger instead of left-anchoring it off the right edge', () => {
    renderDialog()
    const dialog = screen.getByTestId('composer-picker')
    // The composer pill sits at the row's right end; anchoring the popup's
    // left edge there spilled it past 1280px (measured right edge 1346). The
    // important variants beat the index.css pin on inset-inline-start.
    expect(dialog.className).toContain('right-0')
    expect(dialog.className).toContain('left-auto')
    expect(dialog.className).not.toContain('left-0')
  })
})

describe('#803 — auto-pick on exactly-one non-session option', () => {
  const single: ComposerProviderOption[] = [
    { id: 'cli:grok', label: 'grok', kind: 'cli' },
    { id: 'cli:codex', label: 'codex', kind: 'cli' },
  ]

  function renderAuto(overrides: Partial<Parameters<typeof ComposerPickerDialog>[0]> = {}) {
    const onPick = vi.fn()
    const onClose = vi.fn()
    render(
      <ComposerPickerDialog
        open
        providers={single}
        getProviderOptions={() => []}
        onPick={onPick}
        onClose={onClose}
        {...overrides}
      />,
    )
    return { onPick, onClose }
  }

  it('a provider with 0 options descends to one accept row and does not invent a Use default label', () => {
    const { onPick, onClose } = renderAuto()
    fireEvent.click(screen.getByText('Grok CLI'))
    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByText(/Use default/)).toBeNull()
    const row = screen.getByTestId('composer-picker-row')
    expect(row).toHaveAttribute('data-row-kind', 'default')
    expect(row).toHaveTextContent('Grok CLI')
    fireEvent.click(row)
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cli:grok', kind: 'cli' }),
      null,
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('a lone session-tagged option still descends and surfaces via onPick — the caller routes the resume (#711)', () => {
    const { onPick } = renderAuto({
      getProviderOptions: (p) =>
        p.id === 'cli:codex' ? [{ id: 'codex:main', label: 'codex main session', tag: 'session' }] : [],
    })
    fireEvent.click(screen.getByText('Codex CLI'))
    fireEvent.click(screen.getByText('codex main session'))
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cli:codex' }),
      expect.objectContaining({ id: 'codex:main', tag: 'session' }),
    )
  })

  it('a provider with exactly 1 option auto-picks that option', () => {
    const { onPick, onClose } = renderAuto({
      getProviderOptions: (p) =>
        p.id === 'cli:codex' ? [{ id: 'grok-4', label: 'grok-4', tag: 'model' }] : [],
    })
    fireEvent.click(screen.getByText('Codex CLI'))
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cli:codex' }),
      expect.objectContaining({ id: 'grok-4' }),
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('a provider with >= 2 options still opens stage 2', () => {
    const { onPick, onClose } = renderAuto({
      getProviderOptions: (p) =>
        p.id === 'cli:codex'
          ? [
              { id: 'a', label: 'Model A', tag: 'model' },
              { id: 'b', label: 'Model B', tag: 'model' },
            ]
          : [],
    })
    fireEvent.click(screen.getByText('Codex CLI'))
    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('composer-picker-breadcrumb').textContent).toContain('Codex CLI')
  })
})
