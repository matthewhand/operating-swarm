import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SpeechPane from '../SpeechSettings'
import { ToastProvider } from '../DaisyUI'
import { EMPTY_SPEECH } from '../../lib/api'

function payload(status?: string) {
  return {
    ...EMPTY_SPEECH,
    ...(status ? { services: { realtime: {
      provider: 'pipecat', configured: status !== 'off', status,
      base_url: 'https://example.invalid/?private=synthetic',
      detail: 'private=synthetic', health_checked: false, session_supported: false,
    } } } : {}),
  }
}
function response(data: unknown) {
  return { ok: true, status: 200, json: async () => data } as Response
}
function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return render(<QueryClientProvider client={client}><ToastProvider><SpeechPane /></ToastProvider></QueryClientProvider>)
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('independent speech settings workflows', () => {
  it.each([
    ['off', 'Not configured'],
    ['unknown', 'Configured, not checked'],
    ['invalid', 'Invalid configuration'],
    [undefined, 'Service inventory unavailable'],
    ['healthy', 'Service inventory unavailable'],
  ])('displays %s honestly without disabling either speech workflow', async (status, label) => {
    const fetch = vi.fn().mockResolvedValue(response(payload(status)))
    vi.stubGlobal('fetch', fetch)
    renderPane()
    expect(await screen.findByTestId('speech-realtime-status')).toHaveTextContent(label)
    expect(screen.getByRole('region', { name: 'Speech-to-text' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Read-aloud' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Realtime conversation (Pipecat)' })).toBeInTheDocument()
    expect(screen.getByText(/Neither requires Pipecat/)).toBeInTheDocument()
    expect(screen.getByText(/does not enable realtime sessions/)).toBeInTheDocument()
    expect(screen.getByLabelText('STT source')).toBeEnabled()
    expect(screen.getByLabelText('TTS source')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Save speech' })).toBeEnabled()
    expect(screen.queryByText(/private=synthetic/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /start|connect|discover|check/i })).not.toBeInTheDocument()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0][0])).toBe('/v1/speech/')
  })

  it('saves only STT and TTS, preserves independent source controls and refreshes returned inventory', async () => {
    let saved: Record<string, unknown> | undefined
    const fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        saved = JSON.parse(String(init.body))
        return response({ ...payload('invalid'), ...saved })
      }
      return response(payload('unknown'))
    })
    vi.stubGlobal('fetch', fetch)
    renderPane()
    expect(await screen.findByTestId('speech-realtime-status')).toHaveTextContent('Configured, not checked')
    fireEvent.change(screen.getByLabelText('STT source'), { target: { value: 'custom' } })
    fireEvent.change(screen.getByLabelText('STT base URL'), { target: { value: 'https://example.invalid' } })
    expect(screen.getByLabelText('TTS source')).toHaveValue('system')
    fireEvent.change(screen.getByLabelText('STT source'), { target: { value: 'system' } })
    fireEvent.change(screen.getByLabelText('STT source'), { target: { value: 'custom' } })
    expect(screen.getByLabelText('STT base URL')).toHaveValue('https://example.invalid')
    fireEvent.click(screen.getByRole('button', { name: 'Save speech' }))
    await waitFor(() => expect(screen.getByTestId('speech-realtime-status')).toHaveTextContent('Invalid configuration'))
    expect(Object.keys(saved ?? {}).sort()).toEqual(['stt', 'tts'])
    expect(saved?.stt).toMatchObject({ source: 'custom', base_url: 'https://example.invalid' })
    expect(saved?.tts).toMatchObject({ source: 'system', base_url: '' })
    expect(fetch.mock.calls.every(([url]) => url === '/v1/speech/')).toBe(true)
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1)
  })

  it('preserves the speech draft and inventory when Save fails', async () => {
    const fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') throw new Error('save unavailable')
      return response(payload('invalid'))
    })
    vi.stubGlobal('fetch', fetch)
    renderPane()
    expect(await screen.findByTestId('speech-realtime-status')).toHaveTextContent('Invalid configuration')
    fireEvent.change(screen.getByLabelText('TTS source'), { target: { value: 'custom' } })
    fireEvent.change(screen.getByLabelText('TTS base URL'), { target: { value: 'https://example.invalid' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save speech' }))
    expect(await screen.findByText('Could not save speech')).toBeInTheDocument()
    expect(screen.getByLabelText('TTS base URL')).toHaveValue('https://example.invalid')
    expect(screen.getByLabelText('STT source')).toHaveValue('system')
    expect(screen.getByTestId('speech-realtime-status')).toHaveTextContent('Invalid configuration')
    expect(screen.getByRole('button', { name: 'Save speech' })).toBeEnabled()
  })

  it('does not claim a Pipecat state while loading or after a failed request', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('offline'))
    vi.stubGlobal('fetch', fetch)
    renderPane()
    expect(screen.getByText('Loading speech…')).toBeInTheDocument()
    expect(screen.queryByTestId('speech-realtime-status')).not.toBeInTheDocument()
    expect(await screen.findByText(/Could not load speech settings/, {}, { timeout: 3000 })).toBeInTheDocument()
    expect(screen.queryByTestId('speech-realtime-status')).not.toBeInTheDocument()
    expect(screen.queryByText(/^Not configured/)).not.toBeInTheDocument()
  })

  it('does not start a service or save when an in-flight pane is dismissed and reopened', async () => {
    let resolve!: (value: Response) => void
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done }))
      .mockResolvedValue(response(payload('off')))
    vi.stubGlobal('fetch', fetch)
    const { unmount: dismissFirst } = renderPane()
    dismissFirst()
    const { unmount: dismissSecond } = renderPane()
    // The shared API owner deliberately coalesces the still-pending GET.
    resolve(response(payload('unknown')))
    expect(await screen.findByTestId('speech-realtime-status')).toHaveTextContent('Configured, not checked')
    expect(fetch).toHaveBeenCalledTimes(1)
    dismissSecond()
    renderPane()
    expect(await screen.findByTestId('speech-realtime-status')).toHaveTextContent('Not configured')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls.every(([url, init]) => url === '/v1/speech/' && init?.method !== 'PATCH')).toBe(true)
  })
})
