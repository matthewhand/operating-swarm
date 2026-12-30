import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'
import { VendorCatalogProvider } from '../../lib/providerVendors'

function catalogPayload(ids: string[]) {
  return {
    object: 'llm_profiles',
    profiles: ids.map((id) => ({
      id,
      object: 'llm_profile',
      source: 'config',
      owned_by: 'openai',
    })),
    default_llm_profile: ids[0] || '',
    default_is_auto: !ids[0],
    override_per_task: false,
    task_llm_profiles: {},
    auto_picks: ids[0] ? { default: ids[0] } : {},
    warnings: [],
    routes: {},
    task_classes: ['orchestration', 'auxiliary', 'delegation'],
  }
}

/**
 * #1827 — the add form reads its vendor axis from `GET /v1/providers/catalog/`,
 * so the fetch stub has to answer that URL with the vendor catalogue rather than
 * with the LLM-profiles payload. Everything else falls through to `answer`.
 */
function stubFetch(answer: () => unknown) {
  const mock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/v1/providers/catalog/')) {
      return { ok: true, status: 200, json: async () => VENDOR_CATALOG_FIXTURE } as Response
    }
    return { ok: true, status: 200, json: answer } as Response
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

function renderSheet() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      {/* #1827 — the add form's vendor axis comes from the catalogue, by context. */}
      <VendorCatalogProvider>
        <ToastProvider>
          <SettingsSheet
            isOpen={true}
            onClose={vi.fn()}
            initialSection="llm-profiles"
            initialSurface="operator"
          />
        </ToastProvider>
      </VendorCatalogProvider>
    </QueryClientProvider>,
  )
}

describe('LLM profiles add overlay', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses opaque overlay chrome and keeps advanced collapsed on add', async () => {
    stubFetch(async () => catalogPayload(['gpt-4o-mini']))
    renderSheet()
    expect(await screen.findByRole('heading', { name: 'Connections and model catalogues' })).toBeInTheDocument()

    const sheet = screen.getByRole('dialog', { hidden: true })
    const chrome = within(sheet).getByTestId('os-overlay-chrome')
    expect(chrome).toHaveClass('bg-base-100')
    expect(chrome).toHaveClass('border')
    expect(chrome).toHaveClass('shadow-xl')
    expect(chrome.className).toMatch(/overflow/)
    expect(chrome.className).toMatch(/max-h/)

    fireEvent.click(screen.getByRole('button', { name: 'Add LLM profile' }))
    const overlay = await screen.findByTestId('llm-profile-add-overlay')
    expect(overlay).toHaveClass('bg-base-100')
    expect(overlay).toHaveClass('border')
    expect(overlay).toHaveClass('shadow-xl')
    expect(overlay.className).toMatch(/overflow-y-auto/)
    expect(overlay.className).toMatch(/max-h/)

    expect(screen.getByLabelText('Name')).toBeInTheDocument()
    expect(screen.getByLabelText('Provider')).toBeInTheDocument()
    expect(screen.getByLabelText('Model')).toBeInTheDocument()
    // Under #1825, API key and Base URL are inside the Technical details disclosure
    expect(screen.queryByLabelText('API key (from environment)')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Temperature')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Max tokens')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Timeout (sec)')).not.toBeInTheDocument()
    expect(screen.queryByTestId('llm-profile-add-advanced')).not.toBeInTheDocument()
    // #1829 renamed this disclosure "Technical details": "Advanced" names nothing
    // about what is inside it, and the ticket's rule is one *labelled* disclosure
    // per group. This test's premise is unchanged and every assertion in it is
    // unchanged — collapsed on add, `aria-expanded="false"`, fields absent until
    // it is opened. Only the label moved, so the control is addressed by its
    // testid rather than by a label that is now different on purpose.
    const technical = screen.getByTestId('llm-profile-technical-details-toggle')
    expect(technical).toHaveTextContent('Technical details')
    expect(technical).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(technical)
    expect(screen.getByTestId('llm-profile-add-advanced')).toBeInTheDocument()
    expect(screen.getByLabelText('API key (from environment)')).toBeInTheDocument()
    expect(screen.getByLabelText('Base URL')).toBeInTheDocument()
    expect(screen.getByLabelText('Temperature')).toBeInTheDocument()
  })

  it('offers mistral in the provider dropdown and prefills shared defaults', async () => {
    stubFetch(async () => catalogPayload(['gpt-4o-mini']))
    renderSheet()
    fireEvent.click(await screen.findByRole('button', { name: 'Add LLM profile' }))
    const provider = screen.getByLabelText('Provider') as HTMLSelectElement
    // Wait for a vendor option, not for the label: the label exists with zero
    // options while the catalogue is still in flight.
    await waitFor(() => {
      expect(
        Array.from(provider.querySelectorAll('option')).map((row) => row.value),
      ).toContain('mistral')
    })
    const optionValues = Array.from(provider.querySelectorAll('option')).map((row) => row.value)
    expect(optionValues).toContain('mistral')

    fireEvent.change(provider, { target: { value: 'mistral' } })
    expect(provider.value).toBe('mistral')
    fireEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
    expect((screen.getByLabelText('API key (from environment)') as HTMLInputElement).value).toBe('MISTRAL_API_KEY')
    expect((screen.getByLabelText('Base URL') as HTMLInputElement).value).toBe(
      'https://api.mistral.ai/v1',
    )

    fireEvent.change(provider, { target: { value: 'azure' } })
    expect(provider.value).toBe('azure')
    // #1827: the hint is the *new* vendor's own env-var name, from the
    // catalogue. This used to assert `OPENAI_API_KEY` — a hardcoded fallback
    // that silently pointed an Azure profile at OpenAI's credential, which is
    // the divergence the single registry exists to remove.
    expect((screen.getByLabelText('API key (from environment)') as HTMLInputElement).value).toBe(
      VENDOR_CATALOG_FIXTURE.vendors.find((row) => row.key === 'azure')?.api_key_env_hint,
    )
    expect((screen.getByLabelText('API key (from environment)') as HTMLInputElement).value).not.toBe(
      'OPENAI_API_KEY',
    )
    expect((screen.getByLabelText('Base URL') as HTMLInputElement).value).toBe('')
  })

  it('persists a saved profile and round-trips it after remount', async () => {
    const stored = catalogPayload(['gpt-4o-mini'])
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/providers/catalog/')) {
        return { ok: true, status: 200, json: async () => VENDOR_CATALOG_FIXTURE } as Response
      }
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      // #1817 — this used to intercept `PATCH /v1/config/sections/llm/`. The
      // form now writes through `POST /v1/llm-profiles/`, the endpoint that owns
      // credentials and the connection fields. The property this test is about —
      // a saved profile comes back in the list after a remount — is unchanged.
      if (url.includes('/v1/llm-profiles/') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as {
          id?: string
          provider?: string
        }
        const name = String(body.id || '')
        if (name && !stored.profiles.some((row) => row.id === name)) {
          stored.profiles.push({
            id: name,
            object: 'llm_profile',
            source: 'config',
            owned_by: body.provider || 'openai',
            connection_id: name,
          } as (typeof stored.profiles)[number])
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ...stored, profiles: [...stored.profiles] }),
        } as Response
      }
      if (url.includes('/v1/llm-profiles')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ...stored, profiles: [...stored.profiles] }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [] }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const first = renderSheet()
    fireEvent.click(await screen.findByRole('button', { name: 'Add LLM profile' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'local-groq' } })
    // The vendor options come from the catalogue (#1827); a select with none of
    // them silently ignores the pick, so wait for the option to exist.
    await waitFor(() => {
      expect(
        Array.from(
          (screen.getByLabelText('Provider') as HTMLSelectElement).querySelectorAll('option'),
        ).map((row) => row.value),
      ).toContain('groq')
    })
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'groq' } })
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'llama-3.1-8b' } })
    fireEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
    fireEvent.change(screen.getByLabelText('API key (from environment)'), { target: { value: 'GROQ_API_KEY' } })
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.groq.com/openai/v1' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() => {
      expect(screen.getByText('LLM profile saved')).toBeInTheDocument()
    })
    expect(
      await screen.findByRole('list', { name: 'Provider connections and model catalogues' }),
    ).toHaveTextContent('local-groq')

    // #1817 — one write path. Asserted on the request the form actually makes:
    // the named endpoint, with the credential as a variable *name* and the
    // connection switch explicit. Previously this asserted the section PATCH's
    // `upsert.<name>` envelope, which described the transport and not the record.
    const upsertCall = fetchMock.mock.calls.find(
      (call) =>
        String(call[0]).includes('/v1/llm-profiles/') &&
        (call[1]?.method || 'GET').toUpperCase() === 'POST',
    )
    expect(upsertCall).toBeTruthy()
    expect(JSON.parse(String(upsertCall?.[1]?.body))).toEqual({
      id: 'local-groq',
      provider: 'groq',
      model: 'llama-3.1-8b',
      // #1745: the model type rides along, and a Groq chat profile is chat.
      model_type: 'chat',
      // #1828: the reference is a name. `${NAME}` is the server's storage
      // spelling and this client never hand-writes it.
      api_key_env: 'GROQ_API_KEY',
      base_url: 'https://api.groq.com/openai/v1',
      // #1817: an explicit switch, because a checkbox has no untouched state.
      // Under #1825, opening technical details touches connection fields.
      model_ids: [],
      prefix_id: '',
      enabled: true,
    })

    first.unmount()
    renderSheet()
    expect(
      await screen.findByRole('list', { name: 'Provider connections and model catalogues' }),
    ).toHaveTextContent('local-groq')
  })

  it('shows testing → ok with latency and hydrates the model combobox', async () => {
    let release: ((value: Response) => void) | undefined
    const pending = new Promise<Response>((resolve) => {
      release = resolve
    })
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/providers/catalog/')) {
        return { ok: true, status: 200, json: async () => VENDOR_CATALOG_FIXTURE } as Response
      }
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url.includes('/v1/llm-profiles/test') && method === 'POST') {
        return pending
      }
      return {
        ok: true,
        status: 200,
        json: async () => catalogPayload(['gpt-4o-mini']),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    renderSheet()
    fireEvent.click(await screen.findByRole('button', { name: 'Add LLM profile' }))
    const testBtn = screen.getByRole('button', { name: 'Test connection' })
    expect(testBtn).toBeDisabled()

    fireEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'http://198.51.100.30:4000/v1' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    const status = await screen.findByTestId('llm-profile-probe-status')
    expect(status).toHaveAttribute('data-state', 'testing')
    expect(status).toHaveTextContent('Testing')

    release?.({
      ok: true,
      status: 200,
      json: async () => ({
        object: 'llm_profile_probe',
        ok: true,
        latency_ms: 42,
        error_class: null,
        state: 'ok',
        models: ['orchestration', 'auxiliary'],
      }),
    } as Response)

    await waitFor(() => {
      expect(status).toHaveAttribute('data-state', 'ok')
    })
    expect(status).toHaveTextContent('42ms')
    expect(status).toHaveClass('text-success')

    const options = screen.getByTestId('llm-profile-model-options')
    expect(options.querySelector('option[value="orchestration"]')).not.toBeNull()
    expect(options.querySelector('option[value="auxiliary"]')).not.toBeNull()
    const modelInput = screen.getByLabelText('Model')
    expect(modelInput).toHaveAttribute('list', options.id)
  })

  it('shows classified error hints on auth / timeout failures', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/providers/catalog/')) {
        return { ok: true, status: 200, json: async () => VENDOR_CATALOG_FIXTURE } as Response
      }
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url.includes('/v1/llm-profiles/test') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as { model?: string }
        if (body.model === 'dead') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: false,
              latency_ms: 8,
              error_class: 'timeout',
              hint: 'is the host up?',
              state: 'error',
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: false,
            latency_ms: 5,
            error_class: 'auth',
            hint: 'check key',
            state: 'error',
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => catalogPayload(['gpt-4o-mini']),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    renderSheet()
    fireEvent.click(await screen.findByRole('button', { name: 'Add LLM profile' }))
    fireEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.openai.com/v1' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    const status = await screen.findByTestId('llm-profile-probe-status')
    await waitFor(() => {
      expect(status).toHaveAttribute('data-state', 'error')
    })
    expect(status).toHaveTextContent('check key')
    expect(status).toHaveClass('text-error')

    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'dead' } })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await waitFor(() => {
      expect(status).toHaveTextContent('is the host up?')
    })
  })

  it('warns when the provider is reachable but the model is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/v1/llm-profiles/test') && (init?.method || 'GET').toUpperCase() === 'POST') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              latency_ms: 11,
              error_class: 'model_missing',
              hint: 'reachable, but that model is not on the provider',
              state: 'warn',
              models: ['orchestration'],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => catalogPayload(['gpt-4o-mini']),
        } as Response
      }),
    )

    renderSheet()
    fireEvent.click(await screen.findByRole('button', { name: 'Add LLM profile' }))
    fireEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'http://198.51.100.30:4000/v1' },
    })
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'nope' } })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    const status = await screen.findByTestId('llm-profile-probe-status')
    await waitFor(() => {
      expect(status).toHaveAttribute('data-state', 'warn')
    })
    expect(status).toHaveTextContent(/not on the provider/)
    expect(status).toHaveClass('text-warning')
    expect(
      screen.getByTestId('llm-profile-model-options').querySelector('option[value="orchestration"]'),
    ).not.toBeNull()
  })
})
