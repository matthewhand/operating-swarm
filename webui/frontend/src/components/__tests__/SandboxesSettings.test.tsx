import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'

const SETTINGS_PAYLOAD = {
  provider: 'none',
  enable_sandbox_tools: false,
  timeout_seconds: 30,
  work_dir: '/tmp',
  dangerous_confirmed: false,
  providers: [
    { id: 'none', label: 'None', description: 'No execution tools.' },
    {
      id: 'bare_metal',
      label: 'Bare metal host',
      description: 'Direct host execution.',
      dangerous: true,
      requires: ['confirm_dangerous'],
    },
  ],
}

function fetchRoute(url: string, init?: RequestInit): Response {
  const target = String(url)
  if (target.includes('/v1/settings/sandbox/test')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, provider: 'bare_metal', detail: 'ok: python 3.13.11' }),
    } as unknown as Response
  }
  if (init?.method === 'PUT') {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ...SETTINGS_PAYLOAD,
        provider: 'bare_metal',
        dangerous_confirmed: true,
      }),
    } as unknown as Response
  }
  return {
    ok: true,
    status: 200,
    json: async () => SETTINGS_PAYLOAD,
  } as unknown as Response
}

function renderPane() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsSheet isOpen={true} onClose={vi.fn()} initialSection="sandboxes" />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('Sandboxes settings pane', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders provider radios with the dangerous badge and default marker', async () => {
    vi.stubGlobal('fetch', vi.fn(fetchRoute))
    renderPane()

    const none = await screen.findByTestId('sandbox-provider-none')
    expect(none).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('sandbox-provider-bare_metal')).toBeInTheDocument()
    expect(screen.getByTestId('sandbox-dangerous-badge')).toHaveTextContent('dangerous')
    expect(screen.getByTestId('settings-sandboxes-pane')).toBeInTheDocument()
  })

  it('selects a provider, saves with dangerous confirmation, and shows probe result', async () => {
    const fetchMock = vi.fn(fetchRoute)
    vi.stubGlobal('fetch', fetchMock)
    renderPane()

    const bareMetal = await screen.findByTestId('sandbox-provider-bare_metal')
    fireEvent.click(bareMetal)

    const save = screen.getByTestId('sandbox-save')
    expect(save).toBeDisabled()
    fireEvent.click(screen.getByTestId('sandbox-confirm-dangerous'))
    await waitFor(() => expect(save).not.toBeDisabled())
    fireEvent.click(save)

    await waitFor(() =>
      expect(screen.getByTestId('sandbox-save-ok')).toBeInTheDocument(),
    )
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(putCall).toBeTruthy()
    const body = JSON.parse(String(putCall?.[1]?.body))
    expect(body.provider).toBe('bare_metal')
    expect(body.confirm_dangerous).toBe(true)
    expect(body.enable_sandbox_tools).toBe(true)
    expect(body.inherit_env).toBe(true)

    fireEvent.click(screen.getByTestId('sandbox-test'))
    const result = await screen.findByTestId('sandbox-probe-result')
    expect(result).toHaveTextContent('OK')
  })

  it('offers only None and Bare metal host, and renders no cloud-provider options', async () => {
    vi.stubGlobal('fetch', vi.fn(fetchRoute))
    renderPane()

    await screen.findByTestId('sandbox-provider-none')
    const radios = screen.getAllByRole('radio')
    expect(radios.map((r) => r.getAttribute('data-testid'))).toEqual([
      'sandbox-provider-none',
      'sandbox-provider-bare_metal',
    ])
    fireEvent.click(screen.getByTestId('sandbox-provider-bare_metal'))
    expect(screen.getByTestId('bare-metal-options')).toBeInTheDocument()
    expect(screen.getByTestId('sandbox-tools-on-note')).toBeInTheDocument()
  })

  it('never sends retired cloud-provider options in the save body', async () => {
    const fetchMock = vi.fn(fetchRoute)
    vi.stubGlobal('fetch', fetchMock)
    renderPane()

    fireEvent.click(await screen.findByTestId('sandbox-provider-bare_metal'))
    fireEvent.click(screen.getByTestId('sandbox-confirm-dangerous'))
    fireEvent.click(screen.getByTestId('sandbox-save'))
    await waitFor(() => expect(screen.getByTestId('sandbox-save-ok')).toBeInTheDocument())
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    const body = JSON.parse(String(putCall?.[1]?.body))
    expect(Object.keys(body).sort()).toEqual(
      ['confirm_dangerous', 'enable_sandbox_tools', 'inherit_env', 'provider', 'timeout_seconds'],
    )
  })

  it('treats a persisted retired provider reported as none as the default', async () => {
    // The server normalizes a persisted retired provider to none.
    vi.stubGlobal('fetch', vi.fn(fetchRoute))
    renderPane()
    const none = await screen.findByTestId('sandbox-provider-none')
    expect(none).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('sandbox-tools-off-note')).toHaveTextContent('Pick Bare metal host to equip')
  })

  // A failed probe shows the classified failure and the operator hint, not just "Failed".
  it('renders the classification and operator hint when a probe fails', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (String(url).includes('/v1/settings/sandbox/test')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: false,
            provider: 'bare_metal',
            detail: 'bare-metal execution failed',
            classification: 'unknown',
            operator_hint: 'Check that python is available on the server host.',
          }),
        } as unknown as Response
      }
      return fetchRoute(url, init)
    })
    vi.stubGlobal('fetch', fetchMock)
    renderPane()

    await screen.findByTestId('sandbox-provider-none')
    fireEvent.click(screen.getByTestId('sandbox-test'))

    const result = await screen.findByTestId('sandbox-probe-result')
    expect(result).toHaveTextContent('Failed')
    expect(screen.getByTestId('sandbox-probe-classification')).toHaveTextContent('unknown')
    const hint = screen.getByTestId('sandbox-probe-hint')
    expect(hint).toHaveTextContent('python is available')
  })
})

it('keeps shared login settings visible but read-only', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Response.json({ ...SETTINGS_PAYLOAD, read_only: true })))
  try {
    renderPane()
    expect(await screen.findByTestId('sandbox-provider-bare_metal')).toBeDisabled()
    expect(screen.getByTestId('sandbox-timeout-input')).toBeDisabled()
    expect(screen.getByTestId('sandbox-test')).toBeDisabled()
    expect(screen.getByTestId('sandbox-save')).toBeDisabled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('shows a configured Docker provider as unavailable without selectable fake sandbox or successful None probe',async()=>{
  const fetchMock=vi.fn((url: string, _init?: RequestInit)=>{
    if(String(url).includes('/v1/settings/sandbox/test'))return Response.json({provider:'docker',ok:false,classification:'sandbox_provider_unavailable',detail:'Docker sandbox not available',operator_hint:'Configure a verified isolated runtime.'})
    return Response.json({...SETTINGS_PAYLOAD,unavailable_provider:{id:'docker',label:'Docker',detail:'Docker sandbox not available',operator_hint:'Configure a verified isolated runtime.'}})
  })
  vi.stubGlobal('fetch',fetchMock)
  renderPane()
  expect(await screen.findByTestId('sandbox-unavailable-provider')).toHaveTextContent('Docker sandbox not available')
  expect(screen.getByTestId('sandbox-unavailable-provider')).toHaveTextContent('Configure a verified isolated runtime')
  expect(screen.queryByTestId('sandbox-provider-docker')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('sandbox-test'))
  expect(await screen.findByTestId('sandbox-probe-result')).toHaveTextContent('Failed')
  expect(JSON.parse(String(fetchMock.mock.calls.find(([url])=>String(url).includes('/test'))?.[1]?.body)).provider).toBe('docker')
  expect(screen.getByTestId('sandbox-save')).toBeDisabled()
  fireEvent.click(screen.getByTestId('sandbox-provider-none'))
  expect(screen.getByTestId('sandbox-save')).not.toBeDisabled()
})
