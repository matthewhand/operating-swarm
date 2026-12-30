/**
 * Universal routing picker (REQ-906) + combined composer trigger (REQ-907).
 *
 * Every seat kind opens the shared search palette — scoped by default with a
 * removable chip — and the composer shows ONE combined provider chip whose text
 * density follows the viewport tiers.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NavbarRoutingPicker } from './NavbarRoutingPicker'
import { OPEN_SETTINGS_EVENT } from './SettingsSheet'

const AGY_MODELS = [
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-medium',
  'claude-sonnet-4-6',
  'default',
]

function renderPicker(
  props: Partial<ComponentProps<typeof NavbarRoutingPicker>> = {},
) {
  const onChange = vi.fn()
  const onNavigateAgent = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <NavbarRoutingPicker
        seatKind="cli"
        agents={[
          { id: 'agy', label: 'agy', kind: 'cli' },
          { id: 'grok', label: 'grok', kind: 'cli' },
        ]}
        selectedAgent="agy"
        models={AGY_MODELS}
        selectedModel="gemini-3.8-flash-medium"
        preferredEffort="medium"
        allAgents={[
          { id: 'agy', label: 'agy', kind: 'cli' },
          { id: 'grok', label: 'grok', kind: 'cli' },
          { id: 'api_agent', label: 'API Agent', kind: 'api' },
          { id: 'omb', label: 'OpenMousBot', kind: 'remote' },
        ]}
        onNavigateAgent={onNavigateAgent}
        onChange={onChange}
        footerAction={{ id: '__manage_cli__', label: 'Manage CLI', onSelect: vi.fn() }}
        {...props}
      />
    </QueryClientProvider>,
  )
  return { onChange, onNavigateAgent, ...view }
}

function openPalette() {
  fireEvent.click(screen.getByTestId('routing-pill-agent'))
  return screen.getByTestId('os-model-search-palette')
}

describe('NavbarRoutingPicker (universal palette, #504 + #629)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('dir')
  })

  it('one pill; the closed chip is the provider glyph plus the bound model', () => {
    renderPicker()
    const pill = screen.getByTestId('routing-pill-agent')
    // The provider is the brand glyph and the bound model is the word beside
    // it. Printing "agy" as well repeated the brand the glyph already carries,
    // so the provider word is only painted when nothing is bound beside it.
    expect(pill).toHaveAttribute('data-chip-density', 'model')
    expect(pill).toHaveAttribute('data-chip-provider', 'hidden')
    expect(pill).toHaveAttribute('data-chip-secondary', 'model')
    expect(screen.getByTestId('routing-pill-provider').textContent).toBe('')
    expect(screen.getByTestId('routing-pill-secondary')).toHaveTextContent(
      'gemini-3.8-flash',
    )
    // The provider glyph is present on every tier, and the provider's NAME is on
    // the accessible name and the tooltip so it is never lost with its word.
    expect(screen.getByTestId('routing-pill-icon')).toBeInTheDocument()
    expect(pill.getAttribute('aria-label') ?? '').toContain('agy')
    expect(pill.getAttribute('title') ?? '').toContain('agy')
    // #743: the full inverted path stays on data-value (the tooltip now names
    // the readable face).
    expect(pill).toHaveAttribute('data-value', 'gemini-3.8-flash / agy / medium')
    // The retired per-dimension pills are gone.
    expect(screen.queryByTestId('routing-pill-model')).not.toBeInTheDocument()
    expect(screen.queryByTestId('routing-pill-effort')).not.toBeInTheDocument()
  })

  it('with nothing bound the chip is the icon plus the provider word', () => {
    renderPicker({ models: [], selectedModel: '', preferredEffort: undefined })
    const pill = screen.getByTestId('routing-pill-agent')
    expect(pill).toHaveAttribute('data-chip-density', 'label')
    expect(pill).not.toHaveAttribute('data-chip-secondary')
    expect(pill).toHaveTextContent('agy')
    expect(pill).not.toHaveTextContent('—')
  })

  it('#504: every kind opens the palette (CLI included), not a flyout', () => {
    renderPicker()
    openPalette()
    expect(screen.getByTestId('os-model-search-palette')).toBeInTheDocument()
    expect(screen.queryByTestId('routing-flyout')).not.toBeInTheDocument()
    expect(screen.queryByTestId('routing-menu-agent')).not.toBeInTheDocument()
  })

  it('#504: palette is scoped by default with a visible chip', () => {
    renderPicker()
    openPalette()
    // Agents group + the selection's model group, but not other kinds.
    expect(screen.getByTestId('os-model-row-agy')).toBeInTheDocument()
    expect(screen.getByTestId('os-model-row-grok')).toBeInTheDocument()
    expect(screen.getByTestId('os-model-row-gemini-3.8-flash-medium')).toBeInTheDocument()
    expect(screen.queryByTestId('os-model-row-api_agent')).not.toBeInTheDocument()
    expect(screen.queryByTestId('os-model-row-omb')).not.toBeInTheDocument()
  })

  it('#504: clearing the scope chip reveals all configured options', () => {
    renderPicker()
    openPalette()
    fireEvent.click(screen.getByTestId('os-palette-scope-clear'))
    expect(screen.getByTestId('os-model-row-api_agent')).toBeInTheDocument()
    expect(screen.getByTestId('os-model-row-omb')).toBeInTheDocument()
  })

  it('#504: picking a model emits a model change', () => {
    const { onChange } = renderPicker()
    openPalette()
    fireEvent.click(screen.getByTestId('os-model-row-claude-sonnet-4-6'))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        changed: 'model',
        agent: 'agy',
        modelBase: 'claude-sonnet-4-6',
      }),
    )
  })

  it('#504: picking an agent of the same kind rebinds the seat', () => {
    const { onChange, onNavigateAgent } = renderPicker()
    openPalette()
    fireEvent.click(screen.getByTestId('os-model-row-grok'))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ changed: 'agent', agent: 'grok' }),
    )
    expect(onNavigateAgent).not.toHaveBeenCalled()
  })

  it('#502: picking an out-of-scope kind navigates instead of rebinding', () => {
    const { onChange, onNavigateAgent } = renderPicker()
    openPalette()
    fireEvent.click(screen.getByTestId('os-palette-scope-clear'))
    fireEvent.click(screen.getByTestId('os-model-row-api_agent'))
    expect(onNavigateAgent).toHaveBeenCalledWith('api_agent', 'api')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('the manage footer action carries the kind-appropriate label', () => {
    const manage = vi.fn()
    renderPicker({
      footerAction: { id: '__manage_cli__', label: 'Manage CLI', onSelect: manage },
    })
    openPalette()
    const btn = screen.getByTestId('os-model-manage-api')
    expect(btn).toHaveTextContent('Manage CLI in Settings')
    fireEvent.click(btn)
    expect(manage).toHaveBeenCalledTimes(1)
  })

  it('surfaces the #494 warning with its Fix-in-Settings action', async () => {
    const listener = vi.fn()
    window.addEventListener(OPEN_SETTINGS_EVENT, listener)
    try {
      renderPicker({
        modelWarning: 'OpenMousBot list requires auth.',
        modelWarningAction: {
          kind: 'settings',
          section: 'remotes',
          remote: 'omb',
          field: 'api_key_env',
        },
      })
      openPalette()
      const warning = await screen.findByTestId('routing-model-warning')
      expect(warning).toHaveTextContent('OpenMousBot list requires auth.')
      fireEvent.click(screen.getByTestId('routing-model-warning-action'))
      await waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
      expect(listener.mock.calls[0][0].detail).toMatchObject({
        section: 'remotes',
        remoteId: 'omb',
      })
    } finally {
      window.removeEventListener(OPEN_SETTINGS_EVENT, listener)
    }
  })

  it('REQ-870: shows Loading while the CLI model probe is in flight, rows stay navigable', () => {
    renderPicker({ loading: true })
    openPalette()
    expect(screen.getByTestId('routing-model-loading')).toBeInTheDocument()
    // REQ-870 parity: the agent rows remain pickable while models probe.
    expect(screen.getByTestId('os-model-row-agy')).toBeInTheDocument()
  })
})

describe('#1231 — pill label truncation, no resize grip', () => {
  it('renders no resize grip (retired by #1231)', () => {
    renderPicker()
    expect(screen.queryByTestId('routing-pill-grip')).not.toBeInTheDocument()
    const pill = screen.getByTestId('routing-pill-agent')
    expect(pill.style.width).toBe('')
    expect(pill).not.toHaveAttribute('data-pill-resized')
  })

  it('keeps the full path on the tooltip and data-value while the label truncates', () => {
    renderPicker({
      selectedAgent: 'a-very-long-agent-name-exceeding-thirty-two-chars',
      selectedModel: 'a-very-long-model-name-also-exceeding-thirty-two',
    } as never)
    const pill = screen.getByTestId('routing-pill-agent')
    const painted = pill.querySelector('.os-routing-pill__secondary')
    // jsdom has no layout: assert the text content budget (32 chars incl. …) on
    // the segment that IS painted — the bound model.
    expect((painted?.textContent || '').length).toBeGreaterThan(0)
    expect((painted?.textContent || '').length).toBeLessThanOrEqual(32)
    expect((painted?.textContent || '').endsWith('…')).toBe(true)
    // Full unclipped path stays on tooltip + data-value.
    expect(pill.getAttribute('title')).toBeTruthy()
    expect(pill.getAttribute('data-value')).toBeTruthy()
  })

  it('grip removal does not change pill click behaviour', () => {
    renderPicker()
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    expect(screen.getByTestId('os-model-search-palette')).toBeInTheDocument()
  })
})

describe('#1812 — the effort dimension is not a composer surface any more', () => {
  // The composer control became provider-only, which left effort without a
  // composer surface. It still resolves, and a sibling variant picked anywhere
  // is an effort change — pin that here, on the surface that owns the change,
  // so the REQ-866 "same base, new effort" contract cannot silently regress.
  it('picking a sibling model variant emits an effort change, not a model change', () => {
    const { onChange } = renderPicker()
    openPalette()
    fireEvent.click(screen.getByTestId('os-model-row-gemini-3.8-flash-high'))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        changed: 'effort',
        agent: 'agy',
        modelBase: 'gemini-3.8-flash',
        effort: 'high',
      }),
    )
  })

  it('the effort a change emits is what the chip reports back', () => {
    // The owner re-feeds `preferredEffort`; the chip's secondary then reads the
    // resolved model base and the full path carries the effort.
    renderPicker({ preferredEffort: 'high' })
    expect(screen.getByTestId('routing-pill-agent')).toHaveAttribute(
      'data-value',
      'gemini-3.8-flash / agy / high',
    )
    expect(screen.getByTestId('routing-pill-secondary')).toHaveTextContent(
      'gemini-3.8-flash',
    )
  })

  it('the composer picker grows no effort, model or session row', () => {
    // Effort's home is agent config. Even on a seat whose models are all effort
    // variants, opening the composer control must offer providers and nothing
    // else — no effort row, no model row, no session row.
    renderPicker({
      twoStage: {
        providers: [
          { id: 'api:orchestration', label: 'API gateway', kind: 'api' },
          { id: 'cli:grok', label: 'grok', kind: 'cli' },
        ],
        getProviderOptions: (provider: { id: string }) =>
          provider.id === 'cli:grok'
            ? AGY_MODELS.map((id) => ({ id, label: id, description: 'Model', tag: 'model' as const }))
            : [
                { id: 'grok-4.6-high', label: 'grok-4.6-high', description: 'Model', tag: 'model' as const },
                { id: 'session-42', label: 'session-42', description: 'Session', tag: 'session' as const },
              ],
        providerOnly: true,
      },
    })
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    const dialog = screen.getByTestId('composer-picker')
    expect(dialog).toHaveAttribute('data-provider-only', 'true')
    for (const row of [
      'gemini-3.8-flash-high',
      'gemini-3.8-flash-medium',
      'grok-4.6-high',
      'session-42',
    ]) {
      expect(within(dialog).queryByText(row)).toBeNull()
    }
    expect(within(dialog).getByText('Grok CLI')).toBeInTheDocument()
    // And no effort pill appeared on the closed chip either.
    expect(screen.queryByTestId('routing-pill-effort')).toBeNull()
    expect(screen.queryByTestId('routing-pill-model')).toBeNull()
  })
})
