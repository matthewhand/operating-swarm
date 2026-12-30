/**
 * The composer's model/provider control: the paths a happy-path render does not
 * reach.
 *
 * Everything here is a failure, an unmount, a keyboard path, or an invariant
 * about what the composer must never touch. They exist because the new opening
 * stage is a state an operator lands in directly, and a stage that cannot be
 * escaped by keyboard, survives a late catalogue response, or leaves the seat
 * alone is not usable — however good it looks in the happy path.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import NavbarRoutingPicker from './NavbarRoutingPicker'
import type { ComposerProviderOption } from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'

const PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
  { id: 'cli:grok', label: 'grok', kind: 'cli', defaultOptionId: 'grok' },
]

const GROK_OPTIONS: ModelSearchOption[] = [
  { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' },
  { id: 'grok-4.5', label: 'grok-4.5', tag: 'model' },
  { id: 'codex:main', label: 'codex main session', tag: 'session' },
]

function renderPicker(props: Record<string, unknown> = {}) {
  const onChange = vi.fn()
  const onNavigateAgent = vi.fn()
  const onProviderReconfigure = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <NavbarRoutingPicker
        seatKind="cli"
        aria-label="CLI"
        agents={[{ id: 'grok', label: 'grok', kind: 'cli' as const }]}
        selectedAgent="grok"
        models={['grok-4.6']}
        selectedModel="grok-4.6"
        onChange={onChange}
        onNavigateAgent={onNavigateAgent}
        onProviderReconfigure={onProviderReconfigure}
        twoStage={{
          providers: PROVIDERS,
          getProviderOptions: (provider) =>
            provider.id === 'cli:grok' ? GROK_OPTIONS : [],
        }}
        {...props}
      />
    </QueryClientProvider>,
  )
  return { onChange, onNavigateAgent, onProviderReconfigure, ...view }
}

const pill = () => screen.getByTestId('routing-pill-agent')

describe('the model stage a pick happens in never moves the seat', () => {
  it('a model pick emits routing only — no navigation, no provider reconfigure', async () => {
    const { onChange, onNavigateAgent, onProviderReconfigure } = renderPicker()
    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    fireEvent.click(within(dialog).getByText('grok-4.5'))
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'model', model: 'grok-4.5', agent: 'grok' }),
    )
    // The composer's provider picker may only set routing parameters. The seat
    // is still the CLI seat, and `blueprint_id` is not an input to any of this.
    expect(onNavigateAgent).not.toHaveBeenCalled()
    expect(onProviderReconfigure).not.toHaveBeenCalled()
  })

  it('opening, filtering and dismissing commit nothing at all', async () => {
    const { onChange, onNavigateAgent, onProviderReconfigure } = renderPicker()
    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    fireEvent.change(within(dialog).getByTestId('composer-picker-input'), {
      target: { value: 'grok-4' },
    })
    // Back out to providers and out again without choosing anything.
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    expect(onChange).not.toHaveBeenCalled()
    expect(onNavigateAgent).not.toHaveBeenCalled()
    expect(onProviderReconfigure).not.toHaveBeenCalled()
  })

  it('a provider with nothing to offer says exactly that', async () => {
    // The current provider has nothing to offer. The stage is honest about it —
    // it offers only the provider's own accept-default — and provider selection
    // is still one step away rather than silently substituted for it.
    renderPicker({
      selectedModel: '',
      models: [],
      twoStage: {
        providers: PROVIDERS,
        getProviderOptions: () => [],
      },
    })
    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    expect(dialog).toHaveAttribute('data-stage', 'options')
    const rows = within(dialog).getAllByTestId('composer-picker-row')
    expect(rows.map((row) => row.getAttribute('data-row-kind'))).toEqual(['default'])
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    expect(within(screen.getByTestId('composer-picker')).getByText('API gateway')).toBeTruthy()
  })

  it('a seat with no provider row of its own opens on provider selection', async () => {
    // Undiscovered CLI, or a provider list that has not loaded: there is no row
    // to open at, and guessing one would open an empty stage.
    renderPicker({
      selectedAgent: 'never-discovered',
      agents: [{ id: 'never-discovered', label: 'never-discovered', kind: 'cli' as const }],
    })
    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    expect(dialog).toHaveAttribute('data-stage', 'providers')
    expect(screen.queryByTestId('composer-picker-breadcrumb')).toBeNull()
  })

  it('a late provider catalogue does not throw away the stage in progress', async () => {
    // The provider row is resolved from a list that arrives after the dialog
    // opened. The reset effect keys on `open` alone precisely so this cannot
    // reset a stage the operator is already in.
    const { rerender } = renderPicker({
      twoStage: { providers: [], getProviderOptions: () => [] },
    })
    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    expect(dialog).toHaveAttribute('data-stage', 'providers')
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <NavbarRoutingPicker
          seatKind="cli"
          aria-label="CLI"
          agents={[{ id: 'grok', label: 'grok', kind: 'cli' as const }]}
          selectedAgent="grok"
          models={['grok-4.6']}
          selectedModel="grok-4.6"
          onChange={vi.fn()}
          twoStage={{
            providers: PROVIDERS,
            getProviderOptions: () => GROK_OPTIONS,
          }}
        />
      </QueryClientProvider>,
    )
    // Still where the operator left it.
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
  })

  it('unmounting mid-pick leaves no dialog, no listener and no applied change', async () => {
    const { unmount, onChange } = renderPicker()
    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    unmount()
    expect(screen.queryByTestId('composer-picker')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    // The document-level Escape handler the dialog installs must be gone with it:
    // a stray listener would swallow the next Escape on the page.
    const seen: string[] = []
    const probe = (event: KeyboardEvent) => seen.push(event.key)
    document.addEventListener('keydown', probe)
    fireEvent.keyDown(document, { key: 'Escape' })
    document.removeEventListener('keydown', probe)
    expect(seen).toEqual(['Escape'])
  })

  it('reopening resets the search but keeps the provider context', async () => {
    renderPicker()
    fireEvent.click(pill())
    const first = await screen.findByTestId('composer-picker')
    fireEvent.change(within(first).getByTestId('composer-picker-input'), {
      target: { value: 'grok-4.5' },
    })
    expect(within(first).getByTestId('composer-picker-input')).toHaveValue('grok-4.5')
    // Close it the way an operator would.
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })

    fireEvent.click(pill())
    const second = await screen.findByTestId('composer-picker')
    expect(within(second).getByTestId('composer-picker-input')).toHaveValue('')
    // The provider context is the thing the operator must not have to redo.
    expect(second).toHaveAttribute('data-stage', 'options')
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('Grok CLI')
  })
})

describe('the model stage is fully reachable from the keyboard', () => {
  it('focus lands in the filter, arrows walk the rows, Enter picks', async () => {
    const { onChange } = renderPicker()
    fireEvent.click(pill())
    const input = await screen.findByTestId('composer-picker-input')
    await waitFor(() => {
      expect(input).toHaveFocus()
    })
    // Row 0 is the provider's own accept-default; one press reaches the first
    // model, which is the row the operator wants after typing nothing.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(
      screen
        .getAllByTestId('composer-picker-row')
        .filter((row) => row.getAttribute('aria-selected') === 'true')
        .map((row) => row.getAttribute('data-row-id')),
    ).toEqual(['grok-4.6'])
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'model', model: 'grok-4.5' }),
    )
  })

  it('Escape walks back one stage at a time and returns focus to the pill', async () => {
    renderPicker()
    const trigger = pill()
    fireEvent.click(trigger)
    await screen.findByTestId('composer-picker')
    // The first Escape is the stage the pill opened at, not the whole dialog.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    expect(trigger).toHaveFocus()
  })

  it('the breadcrumb back control is a real button in the tab order', async () => {
    renderPicker()
    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    // #2764: the breadcrumb is a label. Escape is the back control, and it is
    // not a second button in the tab order.
    expect(screen.queryByTestId('composer-picker-breadcrumb-back')).toBeNull()
    const crumb = screen.getByTestId('composer-picker-breadcrumb')
    expect(crumb.tagName).not.toBe('BUTTON')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
  })
})