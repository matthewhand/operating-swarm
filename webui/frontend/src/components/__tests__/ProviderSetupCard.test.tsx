/**
 * #894 — in-chat interactive provider setup card.
 *
 * Contracts:
 * - The `swarm-provider-setup` fence is split out of the prose and renders
 *   the interactive card; malformed/foreign fences degrade to plain text.
 * - The card offers cloud + local presets, prefilled base URL /
 *   env-var hint, blank model until selected, and clears on preset switch.
 * - "Test connection" probes without persisting and surfaces ok/error.
 * - "Save & upgrade Admin bot" persists the profile and flips the card to
 *   its Answered state. A save that was not probed says so, and names the
 *   workspace default and the host environment variable. "Connected" is only
 *   for a probe that succeeded.
 *
 * #1827 — the preset pills are the backend catalogue
 * (`GET /v1/providers/catalog/`), so the card fetches it. The assertions below
 * are unchanged: they check the same pills, the same prefill and the same
 * switch behaviour, against the catalogue that now supplies them.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ProviderSetupCard from '../ProviderSetupCard'
import { parseProviderSetupFence, providerPresets } from '../../lib/providerSetupCard'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'
import { VendorCatalogProvider } from '../../lib/providerVendors'
import { ToastProvider } from '../DaisyUI'

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return {
    ...actual,
    testLlmProfile: vi.fn(async () => ({ ok: true, latency_ms: 142, error_class: null })),
    upsertLlmProfile: vi.fn(async () => ({ object: 'llm_profiles' as const, default: 'openai', profiles: [] })),
  }
})

/** A value the operator pasted. It must never leave the browser. */
const PASTED_KEY = 'sk-pasted-in-the-setup-card'

function stubCatalogFetch() {
  const mock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/v1/providers/catalog/')) {
      return { ok: true, status: 200, json: async () => VENDOR_CATALOG_FIXTURE } as Response
    }
    // fallback so unexpected fetches don't hang
    return { ok: true, status: 200, json: async () => ({}) } as Response
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

async function renderCard(spec = { type: 'provider_setup' as const, defaultProvider: 'openai' }) {
  stubCatalogFetch()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      {/* #1827 — the preset pills come from the catalogue, by context. */}
      <VendorCatalogProvider>
        <ToastProvider>
          <ProviderSetupCard spec={spec} />
        </ToastProvider>
      </VendorCatalogProvider>
    </QueryClientProvider>,
  )
  // The preset pills are the backend catalogue now (#1827), so wait for the
  // pills themselves rather than for the shell.
  await screen.findByRole('radio', { name: 'Ollama' })
  return view
}

afterEach(() => {
  vi.unstubAllGlobals()
})
describe('#894 — provider setup card parsing', () => {
  it('parses the fence into a card and strips it from the prose', () => {
    const text = 'Let’s wire you up.\n\n```swarm-provider-setup\n{"type": "provider_setup", "default_provider": "ollama"}\n```\n\nPick a provider below.'
    const { prose, card } = parseProviderSetupFence(text)
    expect(card).toEqual({ type: 'provider_setup', defaultProvider: 'ollama' })
    expect(prose).toContain('Let’s wire you up.')
    expect(prose).toContain('Pick a provider below.')
    expect(prose).not.toContain('swarm-provider-setup')
  })

  it('malformed or foreign fences degrade to plain text', () => {
    expect(parseProviderSetupFence('```swarm-provider-setup\n{not json}\n```').card).toBeNull()
    expect(
      parseProviderSetupFence('```swarm-provider-setup\n{"type": "other"}\n```').card,
    ).toBeNull()
    const untouched = parseProviderSetupFence('```swarm-provider-setup\n{"type": "other"}\n```')
    expect(untouched.prose).toContain('swarm-provider-setup')
  })

  it('ships cloud and local presets with env hints', () => {
    const presets = providerPresets(VENDOR_CATALOG_FIXTURE)
    const cloud = presets.filter((row) => row.group === 'cloud').map((row) => row.id)
    const local = presets.filter((row) => row.group === 'local').map((row) => row.id)
    expect(cloud).toContain('openai')
    expect(cloud).toContain('anthropic')
    expect(local).toContain('ollama')
    expect(local).toContain('lmstudio')
    const ollama = presets.find((row) => row.id === 'ollama')
    expect(ollama?.baseUrl).toContain('11434')
    expect(ollama?.needsKey).toBe(false)
    // The env hint is a NAME from the catalogue, never a value.
    expect(ollama?.apiKeyEnv).toBe('OLLAMA_API_KEY')
    expect(presets.every((row) => row.apiKeyEnv === row.apiKeyEnv.toUpperCase())).toBe(true)
  })
})

describe('#894 — provider setup card interaction', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders presets and prefilled fields; preset switch updates them', async () => {
    await renderCard()
    expect(screen.getByRole('radio', { name: 'OpenAI' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByLabelText(/API key \(from environment\)/i)).toBeInTheDocument()
    expect(screen.getByTestId('provider-setup-credential-hint')).toHaveTextContent(
      /Conventional name: OPENAI_API_KEY/,
    )

    fireEvent.click(screen.getByRole('radio', { name: 'Ollama' }))
    expect((screen.getByLabelText(/Base URL/i) as HTMLInputElement).value).toContain('11434')
    expect(screen.getByLabelText(/Default model/i)).toHaveValue('')
    expect(screen.getByTestId('provider-setup-save')).toBeDisabled()
    // #1828 a vendor that needs no credential says so, and offers no key fields.
    expect(screen.getByTestId('provider-setup-credential-empty')).toHaveTextContent(
      /No credential needed for Ollama/,
    )
    expect(screen.queryByTestId('provider-setup-paste-input')).toBeNull()
  })

  it('checks the vendor the fence requested when that vendor is in the catalogue', async () => {
    await renderCard({ type: 'provider_setup', defaultProvider: 'anthropic' })
    expect(screen.getByRole('radio', { name: 'Anthropic' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'OpenAI' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByTestId('provider-setup-credential-hint')).toHaveTextContent(
      /Conventional name: ANTHROPIC_API_KEY/,
    )
  })

  it('test connection probes without persisting and reports success', async () => {
    const { testLlmProfile } = await import('../../lib/api')
    await renderCard()
    fireEvent.click(screen.getByTestId('provider-setup-test'))
    await waitFor(() => {
      expect(screen.getByTestId('provider-setup-probe-ok')).toHaveTextContent(/Connected · 142ms/)
    })
    expect(testLlmProfile).toHaveBeenCalledTimes(1)
    expect(vi.mocked(await import('../../lib/api')).upsertLlmProfile).not.toHaveBeenCalled()
  })

  it('save persists the profile by credential reference, never by value', async () => {
    const { upsertLlmProfile } = await import('../../lib/api')
    await renderCard()
    // The pasted *value* goes in the paste box, which is never submitted. The
    // field that is submitted carries a reference.
    fireEvent.change(screen.getByTestId('provider-setup-paste-input'), {
      target: { value: PASTED_KEY },
    })
    fireEvent.change(screen.getByLabelText(/Default model/i), { target: { value: 'operator-selected-model' } })
    fireEvent.click(screen.getByTestId('provider-setup-save'))
    await waitFor(() => {
      expect(screen.getByTestId('provider-setup-configured')).toHaveTextContent(
        /Saved OpenAI · operator-selected-model as the workspace default/,
      )
      expect(screen.getByTestId('provider-setup-configured')).toHaveTextContent(/OPENAI_API_KEY/)
      expect(screen.getByTestId('provider-setup-configured')).toHaveTextContent(
        /did not probe the connection/,
      )
      expect(screen.getByTestId('provider-setup-configured')).not.toHaveTextContent(/Connected/)
    })
    expect(upsertLlmProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'openai',
        model: 'operator-selected-model',
        api_key_env: 'OPENAI_API_KEY',
        set_default: true,
      }),
    )
    // #1828 — the value is not in the payload *anywhere*, not merely absent from
    // a named key. Walk every argument of every call, because a new field that
    // happened to carry the secret would pass a single-key check.
    for (const call of vi.mocked(upsertLlmProfile).mock.calls) {
      expect(JSON.stringify(call)).not.toContain(PASTED_KEY)
    }
  })

  it('keeps Connected on the saved card only after a probe succeeded', async () => {
    await renderCard()
    fireEvent.change(screen.getByLabelText(/Default model/i), { target: { value: 'operator-selected-model' } })
    fireEvent.click(screen.getByTestId('provider-setup-test'))
    await waitFor(() => {
      expect(screen.getByTestId('provider-setup-probe-ok')).toHaveTextContent(/Connected · 142ms/)
    })
    fireEvent.click(screen.getByTestId('provider-setup-save'))
    await waitFor(() => {
      expect(screen.getByTestId('provider-setup-configured')).toHaveTextContent(
        /✓ Connected to OpenAI · operator-selected-model/,
      )
    })
    expect(screen.getByTestId('provider-setup-configured')).toHaveTextContent(/workspace default/)
    expect(screen.getByTestId('provider-setup-configured')).toHaveTextContent(/OPENAI_API_KEY/)
  })

  it('never offers a reveal for the credential reference, and never sends one', async () => {
    // The reference is a variable name. A reveal on it hides nothing, and
    // `api_key` is not even in the request type any more.
    await renderCard()
    expect(screen.queryByTestId('provider-setup-credential-reveal')).toBeNull()
    fireEvent.change(screen.getByLabelText(/Default model/i), { target: { value: 'operator-selected-model' } })
    fireEvent.click(screen.getByTestId('provider-setup-save'))
    await waitFor(() => {
      expect(screen.getByTestId('provider-setup-configured')).toBeInTheDocument()
    })
    // Once saved there is nothing to reveal and no input at all.
    expect(screen.queryByTestId('provider-setup-paste-input')).toBeNull()
    expect(screen.queryByTestId('provider-setup-paste-reveal')).toBeNull()
  })

  it('an empty credential field is omitted from the payload, not sent blank', async () => {
    // An empty submit must not clear a stored credential. On the wire that means
    // the key is *absent*: a server reading `""` as "clear" is the failure this
    // is half of (the other half lives in `merge_credential`).
    const { upsertLlmProfile } = await import('../../lib/api')
    await renderCard()
    fireEvent.change(screen.getByLabelText(/API key \(from environment\)/i), {
      target: { value: '' },
    })
    fireEvent.change(screen.getByLabelText(/Default model/i), { target: { value: 'operator-selected-model' } })
    fireEvent.click(screen.getByTestId('provider-setup-save'))
    await waitFor(() => {
      expect(screen.getByTestId('provider-setup-configured')).toBeInTheDocument()
    })
    const payload = vi.mocked(upsertLlmProfile).mock.calls[0]?.[0] as unknown as Record<string, unknown>
    expect('api_key_env' in payload).toBe(false)
    expect('api_key' in payload).toBe(false)
    // The Answered state replaces the whole form — no editable fields remain.
    expect(screen.queryByLabelText(/Base URL/i)).toBeNull()
    expect(screen.queryByTestId('provider-setup-save')).toBeNull()
  })

  it('a failed probe surfaces the error hint and save still works after retry', async () => {
    const api = await import('../../lib/api')
    vi.mocked(api.testLlmProfile).mockResolvedValueOnce({
      ok: false,
      latency_ms: 30,
      error_class: 'auth',
      hint: 'Key rejected by provider.',
    })
    await renderCard()
    fireEvent.click(screen.getByTestId('provider-setup-test'))
    await waitFor(() => {
      expect(screen.getByTestId('provider-setup-probe-error')).toHaveTextContent(/Key rejected/)
    })
    fireEvent.change(screen.getByLabelText(/Default model/i), { target: { value: 'operator-selected-model' } })
    fireEvent.click(screen.getByTestId('provider-setup-save'))
    await waitFor(() => {
      expect(screen.getByTestId('provider-setup-configured')).toBeInTheDocument()
    })
  })

  it('never invents a default model; lists live IDs without inference or auto-selecting', async () => {
    const api = await import('../../lib/api')
    vi.mocked(api.testLlmProfile).mockResolvedValueOnce({
      ok: true, latency_ms: 12, error_class: null, action: 'list_models',
      models: ['served-new-id', 'another-served-id'],
    })
    await renderCard()
    const model = screen.getByLabelText(/Default model/i)
    expect(model).toHaveValue('')
    expect(screen.getByTestId('provider-setup-save')).toBeDisabled()
    fireEvent.click(screen.getByTestId('provider-setup-list-models'))
    await waitFor(() => expect(screen.getByTestId('provider-setup-models-status')).toHaveTextContent('2 models'))
    expect(api.testLlmProfile).toHaveBeenCalledWith(expect.objectContaining({ action: 'list_models' }))
    expect(vi.mocked(api.testLlmProfile).mock.calls[0]?.[0]).not.toHaveProperty('model')
    expect(model).toHaveValue('')
    expect(document.querySelector('datalist option[value="served-new-id"]')).not.toBeNull()
    expect(screen.getByTestId('provider-setup-save')).toBeDisabled()
    fireEvent.change(model, { target: { value: 'private/custom-slug' } })
    fireEvent.click(screen.getByTestId('provider-setup-save'))
    await waitFor(() => expect(api.upsertLlmProfile).toHaveBeenCalledWith(expect.objectContaining({ model: 'private/custom-slug' })))
  })

  it.each(['vendor', 'endpoint', 'credential'] as const)('discards obsolete catalogue when %s changes mid-probe', async (change) => {
    const api = await import('../../lib/api')
    let deliver!: (result: Awaited<ReturnType<typeof api.testLlmProfile>>) => void
    vi.mocked(api.testLlmProfile).mockImplementationOnce(() => new Promise((resolve) => { deliver = resolve }))
    await renderCard()
    fireEvent.click(screen.getByTestId('provider-setup-list-models'))
    await waitFor(() => expect(api.testLlmProfile).toHaveBeenCalledTimes(1))
    if (change === 'vendor') fireEvent.click(screen.getByRole('radio', { name: 'Ollama' }))
    if (change === 'endpoint') fireEvent.change(screen.getByLabelText(/Base URL/i), { target: { value: 'https://new.example.invalid/v1' } })
    if (change === 'credential') fireEvent.change(screen.getByLabelText(/API key \(from environment\)/i), { target: { value: 'NEW_PROVIDER_API_KEY' } })
    deliver({ ok: true, latency_ms: 20, error_class: null, models: ['obsolete-id'] })
    await waitFor(() => expect(screen.getByTestId('provider-setup-list-models')).not.toBeDisabled())
    expect(document.querySelector('datalist option[value="obsolete-id"]')).toBeNull()
    expect(screen.getByLabelText(/Default model/i)).toHaveValue('')
    expect(screen.getByTestId('provider-setup-save')).toBeDisabled()
  })

  it('reports no offered models or a fetch failure without replacing custom input', async () => {
    const api = await import('../../lib/api')
    vi.mocked(api.testLlmProfile).mockResolvedValueOnce({ ok: true, latency_ms: 1, error_class: null, models: [] })
    vi.mocked(api.testLlmProfile).mockResolvedValueOnce({ ok: false, latency_ms: 1, error_class: 'auth', hint: 'Key rejected.' })
    await renderCard()
    fireEvent.change(screen.getByLabelText(/Default model/i), { target: { value: 'custom-id' } })
    fireEvent.click(screen.getByTestId('provider-setup-list-models'))
    await waitFor(() => expect(screen.getByTestId('provider-setup-models-status')).toHaveTextContent(/No models returned/))
    fireEvent.click(screen.getByTestId('provider-setup-list-models'))
    await waitFor(() => expect(screen.getByTestId('provider-setup-models-status')).toHaveTextContent(/Key rejected/))
    expect(screen.getByLabelText(/Default model/i)).toHaveValue('custom-id')
  })

})
