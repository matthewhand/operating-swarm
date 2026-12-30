import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const api = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPatch: vi.fn(),
  apiPost: vi.fn(),
}))
vi.mock('../../../../lib/api', () => api)

// Imported after the mock so the pane picks up the mocked API client.
// eslint-disable-next-line import/first
import DesktopPoolSettingsPane from '../DesktopPoolSettingsPane'


const base = {
  hub_url: 'http://127.0.0.1:8865/mcp',
  saved_hub_url: null,
  default_hub_url: 'http://127.0.0.1:8865/mcp',
  url_source: 'none',
  has_token: false,
  token_preview: '',
  token_source: 'none',
  saved_token: false,
}

function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <DesktopPoolSettingsPane />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  api.apiGet.mockReset()
  api.apiPatch.mockReset()
  api.apiPost.mockReset()
})

describe('DesktopPoolSettingsPane', () => {
  it('invalidates a probe after editing and requires a save before testing a clear', async () => {
    api.apiGet.mockResolvedValue({ ...base, saved_token: true })
    api.apiPost.mockResolvedValue({ ok: true, authenticated: true, desktops: [], hub_url: base.hub_url })
    renderPane()
    const test = await screen.findByTestId('desktop-pool-test')
    fireEvent.click(test)
    expect(await screen.findByTestId('desktop-pool-test-result')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('desktop-pool-hub-url-input'), { target: { value: '' } })
    expect(screen.queryByTestId('desktop-pool-test-result')).toBeNull()
    expect(test).toBeDisabled()
    fireEvent.change(screen.getByTestId('desktop-pool-hub-url-input'), { target: { value: base.hub_url } })
    fireEvent.click(screen.getByTestId('desktop-pool-clear-token'))
    expect(test).toBeDisabled()
  })

  it('identifies an operator denial', async () => {
    api.apiGet.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    renderPane()
    expect(await screen.findByText(/require operator access/i)).toBeInTheDocument()
    expect(api.apiGet).toHaveBeenCalledTimes(1)
  })

  it('shows the hub URL and source badges', async () => {
    api.apiGet.mockResolvedValue({ ...base, has_token: true, token_preview: '••••••••9876', token_source: 'env' })
    renderPane()
    const url = (await screen.findByTestId('desktop-pool-hub-url-input')) as HTMLInputElement
    expect(url.value).toBe('http://127.0.0.1:8865/mcp')
    expect(screen.getByTestId('desktop-pool-url-source')).toHaveTextContent('Not configured')
    expect(screen.getByTestId('desktop-pool-token-source')).toHaveTextContent('From environment')
    expect(screen.getByTestId('desktop-pool-token-preview')).toHaveTextContent('9876')
    expect(api.apiGet).toHaveBeenCalledWith('/v1/settings/desktop-pool/')
  })

  it('saves a new hub URL and write-only token, then shows the saved source', async () => {
    api.apiGet.mockResolvedValue(base)
    api.apiPatch.mockResolvedValue({
      ...base,
      hub_url: 'http://hub.example.test:8865/mcp',
      saved_hub_url: 'http://hub.example.test:8865/mcp',
      url_source: 'settings',
      has_token: true,
      token_preview: '••••••••1234',
      token_source: 'settings',
      saved_token: true,
    })
    renderPane()
    const url = await screen.findByTestId('desktop-pool-hub-url-input')
    expect(screen.getByTestId('desktop-pool-save')).toBeDisabled()
    fireEvent.change(url, { target: { value: 'http://hub.example.test:8865/mcp' } })
    const token = screen.getByTestId('desktop-pool-token-input') as HTMLInputElement
    expect(token.type).toBe('password')
    fireEvent.change(token, { target: { value: 'saved-token-abcdef1234' } })
    fireEvent.click(screen.getByTestId('desktop-pool-save'))
    await waitFor(() =>
      expect(api.apiPatch).toHaveBeenCalledWith('/v1/settings/desktop-pool/', {
        hub_url: 'http://hub.example.test:8865/mcp',
        token: 'saved-token-abcdef1234',
      }),
    )
    expect(await screen.findByTestId('desktop-pool-saved')).toBeInTheDocument()
    expect(screen.getByTestId('desktop-pool-token-source')).toHaveTextContent('Saved in settings')
    expect(screen.getByTestId('desktop-pool-url-source')).toHaveTextContent('Saved in settings')
    expect((screen.getByTestId('desktop-pool-token-input') as HTMLInputElement).value).toBe('')
    expect(screen.queryByDisplayValue('saved-token-abcdef1234')).toBeNull()
  })

  it('clears the saved token so the environment applies again', async () => {
    api.apiGet.mockResolvedValue({ ...base, has_token: true, token_source: 'settings', saved_token: true, token_preview: '••••••••1234' })
    api.apiPatch.mockResolvedValue({ ...base, has_token: true, token_source: 'env', token_preview: '••••••••9876' })
    renderPane()
    fireEvent.click(await screen.findByTestId('desktop-pool-clear-token'))
    fireEvent.click(screen.getByTestId('desktop-pool-save'))
    await waitFor(() =>
      expect(api.apiPatch).toHaveBeenCalledWith('/v1/settings/desktop-pool/', { clear_token: true }),
    )
    await waitFor(() => expect(screen.getByTestId('desktop-pool-token-source')).toHaveTextContent('From environment'))
  })

  it('tests the connection with in-flight values and reports desktop count', async () => {
    api.apiGet.mockResolvedValue(base)
    api.apiPost.mockResolvedValue({
      ok: true,
      reachable: true,
      authenticated: true,
      error_code: null,
      error: null,
      desktop_count: 2,
      desktops: [
        { id: 'desk-a', kind: 'vnc', status: '' },
        { id: 'desk-b', kind: 'rdp', status: '' },
      ],
      hub_url: 'http://draft.example.test/mcp',
      latency_ms: 12,
    })
    renderPane()
    fireEvent.change(await screen.findByTestId('desktop-pool-hub-url-input'), {
      target: { value: 'http://draft.example.test/mcp' },
    })
    fireEvent.change(screen.getByTestId('desktop-pool-token-input'), { target: { value: 'draft-token' } })
    fireEvent.click(screen.getByTestId('desktop-pool-test'))
    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith('/v1/settings/desktop-pool/test/', {
        hub_url: 'http://draft.example.test/mcp',
        token: 'draft-token',
      }),
    )
    const result = await screen.findByTestId('desktop-pool-test-result')
    expect(result).toHaveAttribute('data-ok', 'true')
    expect(result).toHaveTextContent('2 desktops: desk-a, desk-b')
  })

  it('reports an authentication failure from the test', async () => {
    api.apiGet.mockResolvedValue(base)
    api.apiPost.mockResolvedValue({
      ok: false,
      reachable: true,
      authenticated: false,
      error_code: 'desktop_pool_unauthorized',
      error: 'The hub is reachable but rejected the bearer token.',
      desktop_count: null,
      desktops: [],
      hub_url: 'http://127.0.0.1:8865/mcp',
      latency_ms: 5,
    })
    renderPane()
    fireEvent.click(await screen.findByTestId('desktop-pool-test'))
    const result = await screen.findByTestId('desktop-pool-test-result')
    expect(result).toHaveAttribute('data-ok', 'false')
    expect(result).toHaveTextContent('Authentication failed')
    expect(result).toHaveTextContent('rejected the bearer token')
  })

  it('shows a load error', async () => {
    api.apiGet.mockRejectedValue(new Error('Forbidden'))
    renderPane()
    expect(await screen.findByText('Forbidden')).toBeInTheDocument()
  })
})
