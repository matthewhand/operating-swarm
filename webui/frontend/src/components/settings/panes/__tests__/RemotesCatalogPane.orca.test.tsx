import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RemotesCatalogPane } from '../RemotesCatalogPane'
import { ToastProvider } from '../../../DaisyUI'
import * as api from '../../../../lib/api'

describe('RemotesCatalogPane Orca read-only configuration', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('adds Orca without URL or API key inputs and displays host_label instead of localhost', async () => {
    let configured: api.RemoteConnection[] = []
    vi.spyOn(api, 'fetchRemotes').mockImplementation(async () => ({
      object: 'list',
      kinds: [{ id: 'orca', label: 'Orca' }],
      configured,
      data: configured,
    }))
    const createSpy = vi.spyOn(api, 'createRemote').mockImplementation(async (payload) => {
      const created: api.RemoteConnection = {
        id: payload.id || 'orca',
        kind: 'orca',
        title: 'Orca',
        host_label: 'local Orca',
        base_url: '',
        configured: true,
        usable: true,
        capabilities: { health: true, list: false, send: false, sessions: false, agents: false },
      }
      configured = [created]
      return created
    })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <RemotesCatalogPane />
        </ToastProvider>
      </QueryClientProvider>,
    )

    fireEvent.click(await screen.findByTestId('remotes-add-button'))
    fireEvent.click(await screen.findByRole('button', { name: 'Orca' }))

    expect(screen.getByTestId('remotes-add-kind')).toHaveTextContent('Orca')
    expect(screen.queryByLabelText(/^URL$/i)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/API key env/i)).not.toBeInTheDocument()
    expect(screen.getByText(/host-resolved/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /save remote/i }))
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith({ kind: 'orca' })
    })
    expect((await screen.findAllByText('local Orca')).length).toBeGreaterThanOrEqual(1)
  })
})
