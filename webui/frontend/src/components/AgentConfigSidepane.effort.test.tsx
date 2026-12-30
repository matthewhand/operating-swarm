/**
 * Effort's UI home is agent config (REQ-866).
 *
 * The composer control is provider-only, so an operator who wants a different
 * effort opens agent config. The control is offered only where effort is real —
 * a seat whose discovered models carry no effort suffix must not show a dead
 * picker — and it writes through the routing binding path, so there is one
 * answer to "which effort is bound", not two.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import AgentConfigSidepane from './AgentConfigSidepane'

const CLI_SEAT = { agentId: 'grok', agentName: 'grok', agentKind: 'cli' }

function stubCatalogFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ profiles: [], data: [] }),
    }),
  )
}

function renderPane(props: Record<string, unknown> = {}) {
  return render(
    <AgentConfigSidepane {...CLI_SEAT} onClose={() => {}} {...props} />,
  )
}

describe('agent config effort control (REQ-866)', () => {
  beforeEach(() => {
    localStorage.clear()
    stubCatalogFetch()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('offers a labelled Effort control when the seat has effort variants', () => {
    const onEffortChange = vi.fn()
    renderPane({
      effort: 'medium',
      effortOptions: ['low', 'medium', 'high'],
      onEffortChange,
    })
    const control = screen.getByLabelText('Effort') as HTMLSelectElement
    expect(control.tagName).toBe('SELECT')
    expect(control).toHaveAttribute('data-testid', 'agent-identity-effort')
    expect(control).toHaveValue('medium')
    // Only the discovered efforts are offered — never an invented one.
    const offered = within(control)
      .getAllByRole('option')
      .map((option) => (option as HTMLOptionElement).value)
    expect(offered).toEqual(['low', 'medium', 'high'])
  })

  it('is absent when the seat exposes no effort variants', () => {
    renderPane({ effort: null, effortOptions: [], onEffortChange: vi.fn() })
    expect(screen.queryByTestId('agent-identity-effort')).toBeNull()
    expect(screen.queryByLabelText('Effort')).toBeNull()
  })

  it('is absent when the seat was never told what it can bind', () => {
    renderPane()
    expect(screen.queryByTestId('agent-identity-effort')).toBeNull()
  })

  it('is disabled, with its label intact, when nothing can apply the pick', () => {
    // A seat that discovered variants but has no binding path yet must say so
    // with the native disabled state rather than swallow the change.
    renderPane({ effort: 'high', effortOptions: ['low', 'high'] })
    const control = screen.getByLabelText('Effort') as HTMLSelectElement
    expect(control).toBeDisabled()
    expect(control).toHaveValue('high')
  })

  it('emits the effort the operator chose, not a model id', () => {
    const onEffortChange = vi.fn()
    renderPane({
      effort: 'medium',
      effortOptions: ['low', 'medium', 'high'],
      onEffortChange,
    })
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } })
    expect(onEffortChange).toHaveBeenCalledTimes(1)
    expect(onEffortChange).toHaveBeenCalledWith('high')
  })

  it('never writes the routing binding itself (the pane has no second source of truth)', () => {
    const onEffortChange = vi.fn()
    renderPane({
      effort: 'medium',
      effortOptions: ['low', 'medium', 'high'],
      onEffortChange,
    })
    fireEvent.click(screen.getByTestId('agent-config-save'))
    // Save stages identity config; effort is a live routing binding, applied by
    // the routing path the callback feeds, so it must not ride along here.
    expect(onEffortChange).not.toHaveBeenCalled()
  })

  it('is reachable by keyboard and named by text, not by colour', () => {
    renderPane({
      effort: 'medium',
      effortOptions: ['low', 'medium', 'high'],
      onEffortChange: vi.fn(),
    })
    const control = screen.getByLabelText('Effort') as HTMLSelectElement
    control.focus()
    expect(control).toHaveFocus()
    // The label is visible text in the pane, so the control is never identified
    // by a colour, an icon or a placeholder alone.
    expect(screen.getByText('Effort')).toBeInTheDocument()
    expect(control.getAttribute('aria-label')).toBe('Effort')
  })

  it('adds no motion and no colour of its own, so reduced motion is inherited', () => {
    renderPane({
      effort: 'medium',
      effortOptions: ['low', 'medium', 'high'],
      onEffortChange: vi.fn(),
    })
    const control = screen.getByTestId('agent-identity-effort')
    // A native select paints from the seat's own theme tokens and animates
    // nothing, so `prefers-reduced-motion` is inherited rather than overridden,
    // and light/dark both follow the active theme.
    expect(control.getAttribute('style')).toBeNull()
    expect(control).toHaveClass('select', 'select-sm', 'select-bordered')
  })
})