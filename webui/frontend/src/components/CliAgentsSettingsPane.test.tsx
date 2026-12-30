import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CliAgentsSettingsPane from './CliAgentsSettingsPane'
import { ToastProvider } from './DaisyUI'

const KNOWN = ['agy', 'claude', 'codex', 'gemini', 'grok', 'opencode', 'pi']

function renderPane(focusProviderId?: string | null, prefillCliName?: string | null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <CliAgentsSettingsPane
          focusProviderId={focusProviderId}
          prefillCliName={prefillCliName}
        />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function stubFetch(options: {
  config?: Record<string, { cmd?: string[]; acp_mode?: string }>
  catalog?: Record<string, unknown>
  patches?: unknown[]
}) {
  const patches = options.patches ?? []
  const config = options.config ?? {}
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      if (url.includes('/v1/config/sections/cli_agents') && method === 'PATCH') {
        patches.push(JSON.parse(String(init?.body || '{}')))
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'config_section', data: config }),
        } as Response
      }
      if (url.includes('/v1/config/sections/cli_agents')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'config_section', data: config }),
        } as Response
      }
      if (url.includes('/v1/cli-agents')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            clis: KNOWN,
            known: KNOWN,
            configured: Object.keys(config),
            discovered: [],
            installed: [],
            suggestions: {},
            native_consensus: {},
            catalog: {},
            ...(options.catalog || {}),
          }),
        } as Response
      }
      if (url.includes('/v1/rate-limits')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'provider_rate_limits', data: [] }),
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    }),
  )
  return patches
}

function rateLimitInputs() {
  return [
    screen.queryByLabelText(/requests per minute/i),
    screen.queryByLabelText(/tokens per minute/i),
    screen.queryByTestId('rate-limits-cli-grok'),
  ]
}

describe('CliAgentsSettingsPane (REQ-157 / #117)', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('starts empty and one-click adds a discovered suggestion', async () => {
    const patches: unknown[] = []
    stubFetch({
      patches,
      catalog: {
        configured: [],
        discovered: ['grok'],
        installed: ['grok'],
        suggestions: { grok: { cmd: ['grok', '-p', '{prompt}'] } },
      },
    })

    renderPane()
    expect(await screen.findByText(/No CLI agents configured yet/i)).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'CLI agents' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => {
      expect(patches).toEqual([{ upsert: { grok: { cmd: ['grok', '-p', '{prompt}'] } } }])
    })
  })

  it('removes a configured CLI without treating PATH discovery as configured', async () => {
    const patches: unknown[] = []
    stubFetch({
      patches,
      config: { grok: { cmd: ['grok', '-p', '{prompt}'] } },
      catalog: {
        configured: ['grok'],
        discovered: ['grok', 'claude'],
        suggestions: { claude: { cmd: ['claude'] } },
      },
    })

    renderPane()
    expect(await screen.findByRole('list', { name: 'CLI agents' })).toBeInTheDocument()
    // #1830 — the click now opens a consent dialog rather than writing, so the
    // second step is new. The assertion below is unchanged: what is being
    // guarded is that the delete names the *configured* entry and not the
    // PATH-discovered one.
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(
      await screen.findByTestId('cli-remove-confirm-confirm'),
    )
    await waitFor(() => {
      expect(patches).toEqual([{ delete: ['grok'] }])
    })
  })

  it('keeps rpm/tpm inputs out of the document until settings open', async () => {
    stubFetch({
      config: { grok: { cmd: ['grok', '-p', '{prompt}'] } },
      catalog: {
        configured: ['grok'],
        discovered: ['grok'],
      },
    })

    renderPane()
    expect(await screen.findByTestId('cli-row-grok')).toBeInTheDocument()
    expect(rateLimitInputs().every((node) => node == null)).toBe(true)

    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Settings for grok' }))
    expect(await screen.findByLabelText(/requests per minute/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/tokens per minute/i)).toBeInTheDocument()
    expect(screen.getByTestId('rate-limits-cli-grok')).toBeInTheDocument()
  })

  it('opens settings fields on keyboard focus of the icon', async () => {
    stubFetch({
      config: { grok: { cmd: ['grok'] } },
      catalog: { configured: ['grok'], discovered: ['grok'] },
    })

    renderPane()
    const settings = await screen.findByRole('button', { name: 'Settings for grok' })
    expect(rateLimitInputs().every((node) => node == null)).toBe(true)
    fireEvent.focus(settings)
    expect(await screen.findByLabelText(/requests per minute/i)).toBeInTheDocument()
  })

  it('hides the settings button on undetected rows', async () => {
    stubFetch({
      catalog: {
        configured: [],
        discovered: ['grok'],
        installed: ['grok'],
        suggestions: { grok: { cmd: ['grok'] } },
      },
    })

    renderPane()
    expect(await screen.findByTestId('cli-row-grok')).toBeInTheDocument()
    expect(screen.queryByTestId('cli-row-claude')).not.toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Show unavailable'))
    const claude = await screen.findByTestId('cli-row-claude')
    expect(claude).toHaveAttribute('data-status', 'not-detected')
    expect(within(claude).queryByRole('button', { name: /Settings/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Settings for grok' })).toBeInTheDocument()
  })

  it('auto-opens the focused CLI popup from the token meter', async () => {
    stubFetch({
      config: { grok: { cmd: ['grok', '-p', '{prompt}'] } },
      catalog: { configured: ['grok'], discovered: ['grok'] },
    })

    renderPane('cli:grok')
    expect(await screen.findByTestId('rate-limits-cli-grok')).toBeInTheDocument()
    expect(screen.getByLabelText(/requests per minute/i)).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'grok settings' })).toBeInTheDocument()
  })

  it('prefills the add form from the detected CLI handed by the #1703 tip', async () => {
    stubFetch({
      catalog: {
        configured: [],
        discovered: ['opencode'],
        installed: ['opencode'],
        suggestions: { opencode: { cmd: ['opencode', '-p', '{prompt}'] } },
      },
    })

    renderPane(null, 'opencode')
    const nameInput = (await screen.findByLabelText(/^Name/i)) as HTMLInputElement
    const cmdInput = screen.getByLabelText(/Command/i) as HTMLInputElement
    expect(nameInput.value).toBe('opencode')
    expect(cmdInput.value).toBe('opencode -p {prompt}')
    // The form is open, so the operator lands on Save rather than hunting for it.
    expect(screen.getByRole('button', { name: 'Save CLI agent' })).toBeInTheDocument()
  })

  it('falls back to the bare name when the catalog has no suggestion for the prefill', async () => {
    stubFetch({
      catalog: { configured: [], discovered: [], installed: [], suggestions: {} },
    })

    renderPane(null, 'opencode')
    const nameInput = (await screen.findByLabelText(/^Name/i)) as HTMLInputElement
    const cmdInput = screen.getByLabelText(/Command/i) as HTMLInputElement
    expect(nameInput.value).toBe('opencode')
    expect(cmdInput.value).toBe('opencode')
  })

  it('leaves the add form closed when no prefill is handed', async () => {
    stubFetch({
      catalog: { configured: [], discovered: ['grok'], installed: ['grok'], suggestions: { grok: { cmd: ['grok'] } } },
    })

    renderPane()
    expect(await screen.findByTestId('cli-row-grok')).toBeInTheDocument()
    expect(screen.queryByLabelText(/^Name/i)).not.toBeInTheDocument()
  })

  it('shows ACP / raw / adapter-missing probe badges and persists session mode', async () => {
    const patches: unknown[] = []
    stubFetch({
      patches,
      config: { grok: { cmd: ['grok', '-p', '{prompt}'], acp_mode: 'auto' }, pi: { cmd: ['pi', '-p'] } },
      catalog: {
        configured: ['grok', 'pi'],
        discovered: ['grok', 'pi'],
        acp: {
          grok: { status: 'acp', launch: ['grok', 'agent', 'stdio'] },
          pi: {
            status: 'adapter_missing',
            warning: 'pi needs pi-acp (the ACP adapter) installed on PATH.',
          },
          agy: { status: 'raw' },
        },
      },
    })

    renderPane()
    const grok = await screen.findByTestId('cli-row-grok')
    expect(within(grok).getByTestId('cli-acp-grok')).toHaveTextContent('ACP')
    const pi = screen.getByTestId('cli-row-pi')
    expect(within(pi).getByTestId('cli-acp-pi')).toHaveTextContent('adapter missing')

    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Settings for grok' }))
    const mode = await screen.findByLabelText('Session mode for grok')
    fireEvent.change(mode, { target: { value: 'raw' } })
    await waitFor(() => {
      expect(patches.length).toBeGreaterThan(0)
    })
    const body = patches[0] as { upsert?: { grok?: { acp_mode?: string; cmd?: string[] } } }
    expect(body.upsert?.grok?.acp_mode).toBe('raw')
    expect(body.upsert?.grok?.cmd).toEqual(['grok', '-p', '{prompt}'])
  })

  it('no longer hosts the hop prefs disclosure (A-132 moved it to RailPane)', async () => {
    stubFetch({
      catalog: { configured: [], discovered: [], suggestions: {} },
    })

    renderPane()
    expect(await screen.findByText(/No CLI agents configured yet/i)).toBeInTheDocument()
    // It rendered here until #1882/A-132: the hop reading preference is this person's
    // own, and a correct `every-user` row inside an `operator` section was offered by
    // no simple surface at all. The collapse default is asserted where the control now
    // renders, in `RailPane.controlAudience1882.test.tsx`; what this file owes is that
    // no copy is left behind here, where a person cannot reach it to correct it.
    const hop = document.querySelector('.os-cli-hop-prefs')
    expect(hop).toBeNull()
  })
})
