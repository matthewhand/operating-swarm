import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import { RemoteOperatePane } from '../RemotesSettings'

function renderSheet() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsSheet isOpen={true} onClose={vi.fn()} initialSurface="operator" />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('REQ-100 Herdr remotes are SSH-shaped', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows SSH-shaped copy and posts host/user without a private key', async () => {
    let postPayload: Record<string, unknown> | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        // Only the create call is the subject here. #453 added a target list on
        // pane mount, which POSTs to /v1/remotes/<id>/operate/ right after a
        // save selects the new remote — capturing that would clobber the payload.
        if (url.includes('/v1/remotes/') && !url.includes('/operate/') && init?.method === 'POST') {
          postPayload = JSON.parse(String(init.body))
          return {
            ok: true,
            status: 201,
            json: async () => ({
              id: 'herdr',
              kind: 'herdr',
              herdr_mode: 'ssh',
              ssh_host: 'herdr.example.test',
              ssh_user: 'herdr',
              transport: 'ssh',
              title: 'Herdr',
            }),
          }
        }
        if (url.includes('/v1/remotes/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              kinds: [
                { id: 'omb', label: 'OpenMousBot' },
                { id: 'herdr', label: 'Herdr' },
              ],
              configured: [],
              data: [],
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: [] }),
        }
      }),
    )

    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Remote agents' }))

    await waitFor(() => {
      expect(screen.getByText(/SSH-shaped/i)).toBeInTheDocument()
      expect(screen.getByText('No remotes configured yet.')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Add remote/i }))

    // #573: kind is picked in the popup now
    fireEvent.click(screen.getByTestId('remote-kind-herdr'))

    expect(screen.getByText(/not HTTP/i)).toBeInTheDocument()
    expect(screen.queryByLabelText(/^URL$/i)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/^API key$/i)).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText(/Herdr location/i), { target: { value: 'ssh' } })
    // #849 close-out: one flexible target input — host, user@host:port, or
    // ssh:// URI all land split on the server. Advanced fields are collapsed.
    fireEvent.change(screen.getByLabelText(/Remote target/i), {
      target: { value: 'herdr@herdr.example.test' },
    })
    fireEvent.click(screen.getByText(/Advanced SSH options/i))
    fireEvent.change(screen.getByLabelText(/SSH identity env/i), {
      target: { value: 'HERDR_SSH_IDENTITY' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save remote' }))

    await waitFor(() => {
      expect(postPayload).not.toBeNull()
    })
    const payload = postPayload as unknown as Record<string, unknown>
    expect(payload.kind).toBe('herdr')
    expect(payload.herdr_mode).toBe('ssh')
    expect(payload.ssh_target).toBe('herdr@herdr.example.test')
    expect(payload.ssh_identity_env).toBe('HERDR_SSH_IDENTITY')
    expect(postPayload).not.toHaveProperty('api_key')
    expect(JSON.stringify(postPayload)).not.toMatch(/BEGIN .*PRIVATE KEY/)
  })

  it('operate pane exposes native machine discovery, not unsupported prompt controls', async () => {
    const calls=vi.fn().mockImplementation(async (_url:RequestInfo,init?:RequestInit)=>({ok:true,status:200,json:async()=>({remote:'herdr',op:'herdr-native-catalog',ok:true,data:{machine_id:'local',machines:[{id:'local',label:'Local Herdr'},{id:'native-machine',label:'Ubuntu GTX'}],workspaces:[]}}),body:init?.body}))
    vi.stubGlobal('fetch',calls)
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <RemoteOperatePane
            remote={
              {
                id: 'herdr',
                title: 'Herdr',
                herdr_mode: 'local',
                transport: 'local',
                base_url: '',
              } as any
            }
          />
        </ToastProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByText(/Local Herdr \(no SSH\)/i)).toBeInTheDocument()
    expect(screen.getByText(/SSH-shaped/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /List machines/i })).toBeInTheDocument()
    expect(await screen.findByText('Ubuntu GTX')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Interrogate CLI/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Send test message/i })).toBeNull()
    expect(screen.queryByLabelText(/CLI \/ pane/i)).toBeNull()
    expect(calls.mock.calls.some(c=>String(c[1]?.body).includes('herdr-native-catalog'))).toBe(true)
  })
})
