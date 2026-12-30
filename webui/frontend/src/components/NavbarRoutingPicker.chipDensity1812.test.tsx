/**
 * The composer's closed chip face, and what opening it shows.
 *
 * Two premises in this file were superseded and are rewritten here rather than
 * relaxed:
 *
 *  - The closed chip is a **brand icon plus the bound entity**, not a
 *    provider-first row. Printing the provider's full name beside a model very
 *    often repeated the model name verbatim (`grok` / `grok-4.6`); the icon
 *    already carries the brand, and the name survives on the accessible name
 *    and the tooltip. Mobile keeps the readable model instead of collapsing to
 *    a bare circle, because the model is what the chip opens.
 *  - Opening the chip shows the **current provider's models directly**, not the
 *    provider list. Choosing the provider again before changing the model was
 *    the step this removes. Provider selection is still reachable and
 *    deliberate, through the dialog's breadcrumb.
 *
 * The tier is driven through the real `useViewportTier` resize subscription so
 * these tests pin the rendered DOM at each breakpoint rather than a
 * re-implementation of the tier math (`lib/providerChipFace` owns that, and
 * `providerChipFace1812.test.ts` pins it directly).
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps } from 'react'
import NavbarRoutingPicker from './NavbarRoutingPicker'
import ComposerPickerDialog from './ComposerPickerDialog'
import type { ComposerProviderOption } from '../lib/composerPicker'
import { MOBILE_MAX_PX, TABLET_MAX_PX } from '../lib/responsivePrefs'

const originalWidth = window.innerWidth

/** Resize the jsdom window and let `useViewportTier` re-evaluate. */
function setViewportWidth(width: number) {
  act(() => {
    Object.defineProperty(window, 'innerWidth', {
      value: width,
      configurable: true,
      writable: true,
    })
    window.dispatchEvent(new Event('resize'))
  })
}

afterEach(() => {
  setViewportWidth(originalWidth)
})

const PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
  { id: 'cli:grok', label: 'grok', kind: 'cli', defaultOptionId: 'grok' },
]

function renderPicker(
  props: Partial<ComponentProps<typeof NavbarRoutingPicker>> = {},
  onChange = vi.fn(),
) {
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
        twoStage={{
          providers: PROVIDERS,
          getProviderOptions: () => [
            { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' as const },
            { id: 'run_4f2a9c', label: 'run_4f2a9c', tag: 'session' as const },
          ],
        }}
        {...props}
      />
    </QueryClientProvider>,
  )
  return { onChange, ...view }
}

function pill() {
  return screen.getByTestId('routing-pill-agent')
}

describe('closed chip face by breakpoint', () => {
  it('mobile (<640px): the provider icon and the readable model', () => {
    // Mobile keeps the readable model rather than collapsing to a bare circle:
    // the model is the word that says what this control opens, and it is the
    // only word a 390px row can still afford once the brand icon has taken the
    // provider. The provider's NAME is not painted here — beside a model that
    // already contains the brand it reads as two chips — but it is not lost
    // either: it rides on the accessible name, the title and `data-value`.
    // What keeps the label inside the viewport is the pill's own flex budget
    // (`min-width: 0`, `max-width`, and the secondary's ellipsis), measured by
    // `scripts/measure-composer-dead-zone-1946.mjs` at 320px with 150% text.
    renderPicker()
    setViewportWidth(390)
    expect(pill()).toHaveAttribute('data-chip-density', 'model')
    expect(screen.getByTestId('routing-pill-icon')).toBeInTheDocument()
    expect(screen.getByTestId('routing-pill-provider').textContent).toBe('')
    // The model is painted, and it is the bound model rather than the seat.
    expect(screen.getByTestId('routing-pill-secondary')).toHaveTextContent('grok-4.6')
    // The full routing path stays on title / data-value verbatim, so the face is
    // still nameable (the hermesChip contract).
    expect(pill()).toHaveAttribute('title', 'grok-4.6 / grok')
    expect(pill()).toHaveAttribute('data-value', 'grok-4.6 / grok')
    // The provider's NAME is not lost with its word: it is on the accessible
    // name, so a screen reader still hears which provider this is, and the
    // model is named there too because it is painted here.
    expect(pill().getAttribute('aria-label')).toContain('grok')
  })

  it('laptop/tablet (640–1023px): the same face — icon plus the bound model', () => {
    renderPicker()
    setViewportWidth(820)
    expect(pill()).toHaveAttribute('data-chip-density', 'model')
    expect(pill()).toHaveAttribute('data-chip-secondary', 'model')
    expect(screen.getByTestId('routing-pill-provider').textContent).toBe('')
    expect(screen.getByTestId('routing-pill-secondary')).toHaveTextContent('grok-4.6')
    expect(screen.getByTestId('routing-pill-icon')).toBeInTheDocument()
  })

  it('desktop (≥1024px): the brand icon and the model — not the provider word twice', () => {
    renderPicker()
    setViewportWidth(1440)
    expect(pill()).toHaveAttribute('data-chip-density', 'model')
    expect(pill()).toHaveAttribute('data-chip-provider', 'hidden')
    expect(screen.getByTestId('routing-pill-provider').textContent).toBe('')
    expect(screen.getByTestId('routing-pill-secondary')).toHaveTextContent('grok-4.6')
    // The provider is the icon, and the icon resolves from the seat's provider.
    expect(screen.getByTestId('routing-pill-icon').querySelector('[data-provider-icon]')).toBeTruthy()
  })

  it('the face tracks the tier live on resize, in both directions', () => {
    // Unbound at mobile and tablet (the icon circle), the icon + provider word
    // on an unbound desktop, and the model face once anything is bound — at every
    // tier, because the narrow row's budget is the pill's own, not a second
    // breakpoint in the policy.
    renderPicker({ models: [], selectedModel: '' })
    setViewportWidth(1440)
    expect(pill().getAttribute('data-chip-density')).toBe('label')
    setViewportWidth(820)
    expect(pill().getAttribute('data-chip-density')).toBe('icon')
    setViewportWidth(390)
    expect(pill().getAttribute('data-chip-density')).toBe('icon')
    setViewportWidth(1440)
    expect(pill().getAttribute('data-chip-density')).toBe('label')
    // …and with a model bound the face is the model at every tier, mobile
    // included, so the resize has to move it in both directions.
    const bound = renderPicker()
    setViewportWidth(390)
    expect(within(bound.container).getByTestId('routing-pill-agent').getAttribute('data-chip-density')).toBe('model')
    setViewportWidth(820)
    expect(within(bound.container).getByTestId('routing-pill-agent').getAttribute('data-chip-density')).toBe('model')
    setViewportWidth(1440)
    expect(within(bound.container).getByTestId('routing-pill-agent').getAttribute('data-chip-density')).toBe('model')
  })

  it('the breakpoints are the #833 ones the shell already stamps', () => {
    renderPicker({ models: [], selectedModel: '' })
    setViewportWidth(MOBILE_MAX_PX)
    expect(pill().getAttribute('data-chip-density')).toBe('icon')
    setViewportWidth(MOBILE_MAX_PX + 1)
    expect(pill().getAttribute('data-chip-density')).toBe('icon')
    setViewportWidth(TABLET_MAX_PX)
    expect(pill().getAttribute('data-chip-density')).toBe('icon')
    setViewportWidth(TABLET_MAX_PX + 1)
    expect(pill().getAttribute('data-chip-density')).toBe('label')
  })

  it('a multi-agent team shows its member as the agent, not the model', () => {
    renderPicker({
      seatKind: 'team',
      'aria-label': 'Team members',
      agents: [{ id: 'codey', label: 'Codey', kind: 'team' as const }],
      selectedAgent: 'codey',
      models: [],
      selectedModel: '',
      providerLabel: 'Demo Team',
      twoStage: undefined,
    })
    setViewportWidth(1440)
    expect(pill()).toHaveAttribute('data-chip-density', 'agent')
    expect(pill()).toHaveAttribute('data-chip-secondary', 'agent')
    // The roster's name is the icon's job; the member is the readable word.
    expect(screen.getByTestId('routing-pill-provider').textContent).toBe('')
    expect(screen.getByTestId('routing-pill-secondary')).toHaveTextContent('Codey')
    expect(pill().getAttribute('aria-label')).toContain('Demo Team')
  })

  it('an opaque run_* id is never painted — the chip falls back to the provider', () => {
    // `remoteAgentLabels` owns the opaque-id notion and spells an id-only row
    // out; the pill additionally blanks a raw one so it cannot reach the chip.
    renderPicker({ selectedModel: 'run_4f2a9c' })
    setViewportWidth(1440)
    expect(pill()).toHaveAttribute('data-chip-density', 'label')
    expect(screen.queryByTestId('routing-pill-secondary')).toBeNull()
    expect(screen.getByTestId('routing-pill-provider')).toHaveTextContent('grok')
    expect(pill()).not.toHaveTextContent('run_')
    // The verbatim id is still available for machines on data-value / title.
    expect(pill()).toHaveAttribute('data-value', 'run_4f2a9c / grok')
    expect(pill()).toHaveAttribute('title', 'run_4f2a9c / grok')
  })

  it('the provider name is the row the composer picker would select', () => {
    renderPicker({
      seatKind: 'api',
      agents: [{ id: 'orchestration', label: 'Orchestration', kind: 'api' as const }],
      selectedAgent: 'orchestration',
    })
    setViewportWidth(1440)
    // Bound (the API binding IS the profile), so the word is not painted — but
    // it names the control, and it names the row the dialog opens on.
    expect(screen.getByTestId('routing-pill-provider').textContent).toBe('')
    expect(pill().getAttribute('aria-label')).toContain('API gateway')
  })
})

describe('opening the composer control shows the current provider’s models', () => {
  it('opens on this seat’s provider with its models, and never on a provider list', async () => {
    const { onChange } = renderPicker()
    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    expect(dialog).toHaveAttribute('data-stage', 'options')
    expect(dialog).toHaveAttribute('data-provider-only', 'false')
    // The provider is named in the breadcrumb: the operator's context is kept,
    // it is just not asked for again.
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('Grok CLI')
    // The model is offered directly, with the current selection marked.
    expect(within(dialog).getByText('grok-4.6')).toBeInTheDocument()
    const current = within(dialog)
      .getAllByTestId('composer-picker-row')
      .filter((row) => row.getAttribute('data-current') === 'true')
    expect(current.map((row) => row.getAttribute('data-row-id'))).toEqual(['grok-4.6'])
    // A conversation is not a model, so the stage the chip opens on never offers
    // one — resuming stays in the navbar session switcher.
    expect(within(dialog).queryByText('run_4f2a9c')).toBeNull()
    // Opening changed nothing.
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a model row in the stage it opened at is a model-dimension routing change', async () => {
    const { onChange } = renderPicker()
    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    fireEvent.click(within(dialog).getByText('grok-4.6'))
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    // Same seat, same provider; only the model dimension moved. Nothing
    // navigated and nothing reconfigured, which is what keeps the composer's
    // pick a routing change rather than a seat change.
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'model', model: 'grok-4.6', agent: 'grok' }),
    )
  })

  it('provider selection is a deliberate second step, through the breadcrumb', async () => {
    const { onChange } = renderPicker()
    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    const dialog = screen.getByTestId('composer-picker')
    expect(dialog).toHaveAttribute('data-stage', 'providers')
    expect(within(dialog).getByText('API gateway')).toBeInTheDocument()
    // Descending into another provider is the deliberate provider change, and it
    // reaches that provider's own rows — not the model stage the chip opened at.
    fireEvent.click(within(dialog).getByText('API gateway'))
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'options')
    })
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('API gateway')
    // Still a browsing step: nothing was applied by descending.
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a provider stage reached deliberately keeps that provider’s own option rows', async () => {
    // The split between the model stage and provider selection: the stage the
    // chip opens at is models only, and a provider the operator deliberately
    // chose offers everything it has — including a resumable conversation.
    renderPicker({
      twoStage: {
        providers: [...PROVIDERS, { id: 'cli:pi', label: 'pi', kind: 'cli', defaultOptionId: 'pi' }],
        getProviderOptions: (provider) =>
          provider.id === 'cli:pi'
            ? [
                { id: 'pi-1.2', label: 'pi-1.2', tag: 'model' as const },
                { id: 'pi:main', label: 'pi main session', tag: 'session' as const },
              ]
            : [
                { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' as const },
                { id: 'run_4f2a9c', label: 'run_4f2a9c', tag: 'session' as const },
              ],
      },
    })
    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    // The opening stage: models only.
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'options')
    expect(within(screen.getByTestId('composer-picker')).queryByText('run_4f2a9c')).toBeNull()
    // Back out, then descend into a different provider deliberately.
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    fireEvent.click(within(screen.getByTestId('composer-picker')).getByText('Pi CLI'))
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'options')
    })
    // Both of that provider's rows are reachable now, session included.
    expect(within(screen.getByTestId('composer-picker')).getByText('pi-1.2')).toBeInTheDocument()
    expect(within(screen.getByTestId('composer-picker')).getByText('pi main session')).toBeInTheDocument()
  })

  it('a deliberate same-kind provider change rebinds the seat through its default', async () => {
    const { onChange } = renderPicker({
      agents: [
        { id: 'grok', label: 'grok', kind: 'cli' as const },
        { id: 'pi', label: 'pi', kind: 'cli' as const },
      ],
      twoStage: {
        providers: [...PROVIDERS, { id: 'cli:pi', label: 'pi', kind: 'cli', defaultOptionId: 'pi' }],
        getProviderOptions: (provider) =>
          provider.id === 'cli:pi'
            ? [
                { id: 'pi-1.2', label: 'pi-1.2', tag: 'model' as const },
                { id: 'pi-1.3', label: 'pi-1.3', tag: 'model' as const },
              ]
            : [{ id: 'grok-4.6', label: 'grok-4.6', tag: 'model' as const }],
      },
    })
    fireEvent.click(pill())
    await screen.findByTestId('composer-picker')
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    fireEvent.click(within(screen.getByTestId('composer-picker')).getByText('Pi CLI'))
    await waitFor(() => {
      expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'options')
    })
    // The declared default is not one of the model ids, so the accept row is
    // the provider itself. Clicking it rebinds the seat; it is not a model pick.
    const accept = within(screen.getByTestId('composer-picker'))
      .getAllByTestId('composer-picker-row')
      .find((row) => row.getAttribute('data-row-kind') === 'default')
    expect(accept).toBeTruthy()
    fireEvent.click(accept!)
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'agent', agent: 'pi' }),
    )
  })

  it('Esc from the model stage backs out to providers, and a second Esc closes', async () => {
    renderPicker()
    fireEvent.click(pill())
    const dialog = await screen.findByTestId('composer-picker')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => {
      expect(dialog).toHaveAttribute('data-stage', 'providers')
    })
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
  })
})

describe('the two-stage dialog is still available to its other callers', () => {
  it('without an initial provider the dialog opens on providers and descends', () => {
    const onPick = vi.fn()
    render(
      <ComposerPickerDialog
        open
        providers={PROVIDERS}
        getProviderOptions={() => [
          { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' },
          { id: 'grok-4.5', label: 'grok-4.5', tag: 'model' },
        ]}
        onPick={onPick}
        onClose={() => {}}
      />,
    )
    const dialog = screen.getByTestId('composer-picker')
    expect(dialog).toHaveAttribute('data-provider-only', 'false')
    expect(dialog).toHaveAttribute('data-stage', 'providers')
    fireEvent.click(within(dialog).getByText('Grok CLI'))
    expect(screen.getByTestId('composer-picker-breadcrumb')).toHaveTextContent('Grok CLI')
    fireEvent.click(screen.getByText('grok-4.5'))
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cli:grok' }),
      expect.objectContaining({ id: 'grok-4.5' }),
    )
  })

  it('providerOnly forces a provider pick even for a one-option provider', () => {
    const onPick = vi.fn()
    render(
      <ComposerPickerDialog
        open
        providerOnly
        providers={PROVIDERS}
        getProviderOptions={() => [{ id: 'grok-4.6', label: 'grok-4.6', tag: 'model' }]}
        onPick={onPick}
        onClose={() => {}}
      />,
    )
    const dialog = screen.getByTestId('composer-picker')
    fireEvent.click(within(dialog).getByText('Grok CLI'))
    // #803 would auto-pick the lone model row; provider-only resolves the
    // PROVIDER instead (option = null) so no model is chosen in one click.
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'cli:grok' }), null)
  })
})

describe('the chip styles its own computed face, not a media-query guess', () => {
  it('index.css keys the icon circle and the muted secondary off data-chip-density', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const css = readFileSync(join(__dirname, '..', 'index.css'), 'utf8')
    expect(css).toMatch(
      /\.os-routing-pill\[data-chip-density='icon'\] \{[^}]*border-radius: 9999px[^}]*\}/,
    )
    expect(css).toMatch(
      /\.os-routing-pill\[data-chip-density='icon'\] \.os-routing-pill__secondary,/,
    )
    expect(css).toMatch(/\.os-routing-pill__secondary \{[^}]*--color-base-content[^}]*\}/)
    // The provider word is only in flow where it is actually painted.
    expect(css).toMatch(/\.os-routing-pill\[data-chip-provider='hidden'\] \.os-routing-pill__label/)
  })

  it('no width query re-derives the chip face beside the computed density', async () => {
    // The regression this guards is a second, width-based opinion. Assert the
    // absence of any query that touches the pill or its faces, rather than any
    // particular value, so a future width rule fails here.
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const css = readFileSync(join(__dirname, '..', 'index.css'), 'utf8')
    for (const query of css.match(/@media \([^)]*\)\s*\{[\s\S]*?\n\}\n/g) ?? []) {
      expect(query).not.toMatch(/\.os-routing-pill/)
      expect(query).not.toMatch(/data-chip-density/)
      expect(query).not.toMatch(/data-chip-provider/)
    }
  })
})