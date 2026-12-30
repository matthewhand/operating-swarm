/**
 * The opening stage while its catalogue is still arriving.
 *
 * The chip opens on the CURRENT provider's option stage, so for a `cli:` or
 * `remote:` seat that stage is routinely painted before the probe has answered.
 * Two things then have to hold, and neither is about how many rows are on
 * screen:
 *
 *  1. the stage SAYS which of pending / error / empty / no-match it is in,
 *     instead of showing its one always-on "Use default" row and looking like a
 *     provider that genuinely has one option; and
 *  2. when the catalogue lands, the stage UPDATES — by stable provider id, so
 *     the pending flag cannot freeze at whatever the row said when the click
 *     happened, and so a stage the operator is already navigating is not thrown
 *     away on the way.
 *
 * The updates here are driven by a real timer inside a mounted component, not
 * by a hand-written rerender, so each assertion is about a transition the
 * component performed.
 */
import { describe, expect, it, vi } from 'vitest'
import { useEffect, useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import NavbarRoutingPicker, { type NavbarRoutingPickerProps } from './NavbarRoutingPicker'
import type { ComposerProviderOption } from '../lib/composerPicker'
import type { ModelSearchOption } from '../lib/modelSearch'

const MODELS: ModelSearchOption[] = [
  { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' },
  { id: 'grok-4.5', label: 'grok-4.5', tag: 'model' },
  { id: 'codex:main', label: 'codex main session', tag: 'session' },
]

interface Phase {
  pending?: boolean
  error?: string
  options: readonly ModelSearchOption[]
}

const cliRow = (phase: Phase): ComposerProviderOption => ({
  id: 'cli:grok',
  label: 'grok',
  kind: 'cli',
  defaultOptionId: 'grok',
  ...(phase.pending ? { optionsPending: true } : {}),
  ...(phase.error !== undefined ? { optionsError: phase.error } : {}),
})

/**
 * A picker whose provider list advances through `phases` on a timer, exactly as
 * a probe settling would move `composerProviders`. Rendering the chip and the
 * dialog through the real `NavbarRoutingPicker` means the row that carries
 * `optionsPending` is the one the dialog resolves by id.
 */
function DelayedCatalog({
  phases,
  onChange,
}: {
  phases: readonly Phase[]
  onChange: NavbarRoutingPickerProps['onChange']
}) {
  const [step, setStep] = useState(0)
  useEffect(() => {
    if (step >= phases.length - 1) return
    const timer = setTimeout(() => setStep(step + 1), 5)
    return () => clearTimeout(timer)
  }, [phases.length, step])
  const phase = phases[step]
  return (
    <NavbarRoutingPicker
      seatKind="cli"
      aria-label="CLI"
      agents={[{ id: 'grok', label: 'grok', kind: 'cli' as const }]}
      selectedAgent="grok"
      models={[]}
      selectedModel=""
      onChange={onChange}
      twoStage={{
        providers: [cliRow(phase)],
        getProviderOptions: (provider) => (provider.id === 'cli:grok' ? phase.options : []),
      }}
    />
  )
}

function renderDelayed(phases: readonly Phase[]) {
  const emitted = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <DelayedCatalog phases={phases} onChange={emitted} />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByTestId('routing-pill-agent'))
  return { emitted }
}

const status = () => screen.queryByTestId('composer-picker-status')
const stage = () => screen.getByTestId('composer-picker')
const modelsListed = () =>
  within(stage())
    .queryAllByTestId('composer-picker-row')
    .filter((row) => row.getAttribute('data-row-kind') === 'option')
    .map((row) => row.getAttribute('data-row-id'))

describe('a catalogue that has not answered yet is visible as such', () => {
  it('a pending provider says it is loading rather than showing one bare row', () => {
    renderDelayed([{ pending: true, options: [] }])
    expect(stage()).toHaveAttribute('data-stage', 'options')
    expect(status()).toHaveAttribute('data-status', 'pending')
    expect(status()).toHaveTextContent('Loading options for Grok CLI')
    // The stage is still at the provider the chip named, and nothing was picked.
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('Grok CLI')
  })

  it('a probe that FAILED says so in the transport own words, not "no options"', () => {
    renderDelayed([{ error: 'grok list: exit 1', options: [] }])
    expect(status()).toHaveAttribute('data-status', 'error')
    expect(status()).toHaveTextContent('grok list: exit 1')
  })

  it('a provider that really has no models says that, and provider choice stays reachable', () => {
    renderDelayed([{ options: [] }])
    expect(status()).toHaveAttribute('data-status', 'empty')
    expect(status()).toHaveTextContent('No options for Grok CLI')
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(stage()).toHaveAttribute('data-stage', 'providers')
  })

  it('a query that matches nothing is not reported as an empty catalogue', () => {
    renderDelayed([{ options: MODELS }])
    expect(status()).toBeNull()
    fireEvent.change(within(stage()).getByTestId('composer-picker-input'), {
      target: { value: 'zzz' },
    })
    expect(status()).toHaveAttribute('data-status', 'no-match')
  })
})

describe('the stage follows the catalogue when it lands', () => {
  it('a pending provider stops being pending and becomes choosable', async () => {
    const { emitted } = renderDelayed([
      { pending: true, options: [] },
      { options: MODELS },
    ])
    expect(status()).toHaveAttribute('data-status', 'pending')
    expect(modelsListed()).toEqual([])

    await waitFor(() => {
      expect(status()).toBeNull()
    })
    expect(modelsListed()).toEqual(['grok-4.6', 'grok-4.5'])

    // And the now-visible row actually works: the whole point of the stage.
    fireEvent.click(within(stage()).getByText('grok-4.5'))
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    expect(emitted).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'model', model: 'grok-4.5' }),
    )
  })

  it('a late catalogue does not discard the stage or the query the operator typed', async () => {
    renderDelayed([
      { pending: true, options: [] },
      { options: MODELS },
    ])
    fireEvent.change(within(stage()).getByTestId('composer-picker-input'), {
      target: { value: 'grok-4.6' },
    })
    expect(within(stage()).getByTestId('composer-picker-input')).toHaveValue('grok-4.6')
    await waitFor(() => {
      expect(status()).toBeNull()
    })
    // Same stage, same provider, same text — only the list caught up.
    expect(stage()).toHaveAttribute('data-stage', 'options')
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('Grok CLI')
    expect(within(stage()).getByTestId('composer-picker-input')).toHaveValue('grok-4.6')
    expect(modelsListed()).toEqual(['grok-4.6'])
  })

  it('a pending provider that turns out to have nothing says so, and only then', async () => {
    renderDelayed([
      { pending: true, options: [] },
      { options: [] },
    ])
    expect(status()).toHaveAttribute('data-status', 'pending')
    await waitFor(() => {
      expect(status()).toHaveAttribute('data-status', 'empty')
    })
  })

  it('a probe that fails after it started says the failure, not the wait', async () => {
    renderDelayed([
      { pending: true, options: [] },
      { error: 'grok list: timed out', options: [] },
    ])
    expect(status()).toHaveAttribute('data-status', 'pending')
    await waitFor(() => {
      expect(status()).toHaveAttribute('data-status', 'error')
    })
    expect(status()).toHaveTextContent('grok list: timed out')
  })

  it('rows that arrived before the probe settled are still offered', async () => {
    // A partially-loaded catalogue must not be hidden behind the wait message:
    // the operator can already act on what is there.
    renderDelayed([
      { pending: true, options: [{ id: 'grok-4.6', label: 'grok-4.6', tag: 'model' }] },
      { options: MODELS },
    ])
    expect(status()).toHaveAttribute('data-status', 'pending')
    expect(modelsListed()).toEqual(['grok-4.6'])
    await waitFor(() => {
      expect(status()).toBeNull()
    })
    expect(modelsListed()).toEqual(['grok-4.6', 'grok-4.5'])
  })
})

describe('the stage is still only routing', () => {
  it('a pending stage acts only on the seat it is already on', async () => {
    const { emitted } = renderDelayed([
      { pending: true, options: [] },
      { options: MODELS },
    ])
    const input = within(stage()).getByTestId('composer-picker-input')
    // A probe still running is not a pick. Enter must not accept a default
    // and must not close the stage.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('composer-picker')).toBeInTheDocument()
    expect(emitted).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(status()).toBeNull()
    })
    fireEvent.click(within(stage()).getByText('grok-4.5'))
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    // The model that lands is a routing change on this seat, not a jump.
    expect(emitted).toHaveBeenCalledTimes(1)
    expect(emitted).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'model', model: 'grok-4.5' }),
    )
  })

  it('a failed stage is equally inert: it offers no pick at all', () => {
    const { emitted } = renderDelayed([{ error: 'grok list: exit 1', options: [] }])
    // The status row is never selectable, and a failed probe grows no accept row.
    expect(within(stage()).queryAllByTestId('composer-picker-row')).toEqual([])
    expect(status()).toHaveAttribute('data-status', 'error')
    fireEvent.click(status()!)
    expect(emitted).not.toHaveBeenCalled()
    expect(screen.getByTestId('composer-picker')).toBeInTheDocument()
  })
})