import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import FleetDashboardPage from '../FleetDashboardPage'
import * as api from '../../lib/api'
import * as remoteHealth from '../../lib/remoteHealth'
import { FLEET_HEALTH_FRESH_MS } from '../fleetModel'

function renderDashboard() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/fleet']}>
        <FleetDashboardPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('FleetDashboardPage', () => {
  beforeEach(() => {
    remoteHealth.__resetRemoteHealthForTests()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    remoteHealth.__setRemoteHealthProber(null)
    remoteHealth.__resetRemoteHealthForTests()
  })

  it('shows loading state then empty configured providers state', async () => {
    let resolveRemotes: (value: api.RemotesListResponse) => void = () => {}
    vi.spyOn(api, 'fetchLlmProfiles').mockResolvedValue({ profiles: [], disabled_profiles: [] } as unknown as api.LlmProfilesSettings)
    vi.spyOn(api, 'fetchCliAgents').mockResolvedValue({ clis: [], installed: [], configured: [] } as unknown as api.CliAgentsInfo)
    vi.spyOn(api, 'fetchRemotes').mockImplementation(
      () => new Promise<api.RemotesListResponse>((resolve) => { resolveRemotes = resolve }),
    )

    renderDashboard()
    expect(screen.getByText(/Loading configured providers/i)).toBeInTheDocument()

    await act(async () => {
      resolveRemotes({ object: 'list', data: [], configured: [] })
    })
    expect(await screen.findByRole('heading', { name: 'No configured providers' })).toBeInTheDocument()
  })

  it('shows partial catalog failures and never syncs empty remote configs when remotes fail', async () => {
    const syncSpy = vi.spyOn(remoteHealth, 'syncRemoteHealthConfigurations')
    vi.spyOn(api, 'fetchLlmProfiles').mockResolvedValue({
      profiles: [{ id: 'primary', name: 'Primary', connection_id: 'primary', namespace: 'api', source: 'config', enabled: true }],
      disabled_profiles: [],
    } as unknown as api.LlmProfilesSettings)
    vi.spyOn(api, 'fetchCliAgents').mockRejectedValue(new Error('cli error'))
    vi.spyOn(api, 'fetchRemotes').mockRejectedValue(new Error('remotes error'))

    renderDashboard()
    const status = await screen.findByText(/Could not load CLI runtimes, remote runtimes/i)
    expect(status).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login/?next=%2Ffleet')
    expect(screen.getByText('Primary')).toBeInTheDocument()
    expect(syncSpy).not.toHaveBeenCalled()
  })

  it('refreshes catalogs and remote health, ages remote observations on the 60s display clock, and cleans up on unmount', async () => {
    vi.useFakeTimers()
    const now = 1_800_000_000_000
    vi.setSystemTime(now)

    const prober = vi.fn().mockResolvedValue([
      {
        seat_id: 'sample-runtime',
        kind: 'remote',
        remote_kind: 'hermes',
        state: 'ok',
        reason: '',
        latency_ms: 5,
        checked_at: now,
        broken: false,
      },
    ])
    remoteHealth.__setRemoteHealthProber(prober)

    const llmSpy = vi.spyOn(api, 'fetchLlmProfiles').mockResolvedValue({ profiles: [], disabled_profiles: [] } as unknown as api.LlmProfilesSettings)
    const cliSpy = vi.spyOn(api, 'fetchCliAgents').mockResolvedValue({ clis: [], installed: [], configured: [] } as unknown as api.CliAgentsInfo)
    const remotesSpy = vi.spyOn(api, 'fetchRemotes').mockResolvedValue({
      object: 'list',
      data: [],
      configured: [
        {
          id: 'sample-runtime',
          title: 'Sample runtime',
          kind: 'hermes',
          configured: true,
          usable: true,
          base_url: 'https://sample.invalid',
          capabilities: { health: true, send: true, list: true },
        },
      ],
    })
    const stopSpy = vi.spyOn(remoteHealth, 'stopRemoteHealthPolling')
    const refreshSpy = vi.spyOn(remoteHealth, 'refreshRemoteHealth')

    const view = renderDashboard()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    const tile = screen.getByTestId('provider-tile')
    expect(tile).toHaveAttribute('data-provider-status', 'online')

    const refreshBtn = screen.getByRole('button', { name: /refresh/i })
    fireEvent.click(refreshBtn)
    expect(llmSpy).toHaveBeenCalledTimes(2)
    expect(cliSpy).toHaveBeenCalledTimes(2)
    expect(remotesSpy).toHaveBeenCalledTimes(2)
    expect(refreshSpy).toHaveBeenCalledWith(['sample-runtime'])

    // Advance past FLEET_HEALTH_FRESH_MS without updating the observation timestamp
    // (simulate transport error on subsequent poll so old verdict ages to Stale).
    prober.mockRejectedValue(new Error('offline poll'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FLEET_HEALTH_FRESH_MS + 60_000)
    })
    expect(screen.getByTestId('provider-tile')).toHaveAttribute('data-provider-status', 'stale')

    view.unmount()
    expect(stopSpy).toHaveBeenCalledWith('fleet-dashboard')
  })

  it('shows live Orca active, idle, and attention counts without an Open in chat link, and keeps incomplete counts Unknown', async () => {
    const now = Date.now()
    const prober = vi.fn().mockResolvedValue([
      {
        seat_id: 'orca',
        kind: 'remote',
        remote_kind: 'orca',
        state: 'ok',
        reason: '',
        latency_ms: 4,
        checked_at: now,
        broken: false,
        inventory: { total: 5, active: 2, idle: 1, attention: 1, complete: true, scope: 'local', reason: 'ok' },
      },
      {
        seat_id: 'orca-partial',
        kind: 'remote',
        remote_kind: 'orca',
        state: 'ok',
        reason: '',
        latency_ms: 4,
        checked_at: now,
        broken: false,
        inventory: { total: null, active: null, idle: null, attention: null, complete: false, scope: 'local', reason: 'scope_incomplete' },
      },
    ])
    remoteHealth.__setRemoteHealthProber(prober)
    vi.spyOn(api, 'fetchLlmProfiles').mockResolvedValue({ profiles: [], disabled_profiles: [] } as unknown as api.LlmProfilesSettings)
    vi.spyOn(api, 'fetchCliAgents').mockResolvedValue({ clis: [], installed: [], configured: [] } as unknown as api.CliAgentsInfo)
    vi.spyOn(api, 'fetchRemotes').mockResolvedValue({
      object: 'list',
      data: [],
      configured: [
        {
          id: 'orca',
          title: 'Local Orca',
          kind: 'orca',
          configured: true,
          usable: true,
          base_url: '',
          capabilities: { health: true, list: false, send: false, sessions: false, agents: false },
        },
        {
          id: 'orca-partial',
          title: 'Partial Orca',
          kind: 'orca',
          configured: true,
          usable: true,
          base_url: '',
          capabilities: { health: true, list: false, send: false, sessions: false, agents: false },
        },
      ],
    })

    renderDashboard()
    const fullTile = await screen.findByLabelText('Local Orca')
    await act(async () => {
      await Promise.resolve()
    })
    expect(fullTile).toHaveAttribute('data-provider-status', 'online')
    expect(fullTile.textContent).toContain('Total agents5')
    expect(fullTile.textContent).toContain('Active agents2')
    expect(fullTile.textContent).toContain('Idle agents1')
    expect(fullTile.textContent).toContain('Needs attention1')
    expect(fullTile.querySelector('a[aria-label*="in chat"]')).toBeNull()

    const partialTile = screen.getByLabelText('Partial Orca')
    expect(partialTile.textContent).toContain('Total agentsUnknown')
    expect(partialTile.textContent).toContain('Active agentsUnknown')
    expect(partialTile.textContent).toContain('Idle agentsUnknown')
    expect(partialTile.textContent).toContain('Incomplete (scope_incomplete)')
  })
  it('offers the read-only Herdr native terminal, not a generic chat or legacy pane roster',async()=>{
    vi.spyOn(api,'fetchLlmProfiles').mockResolvedValue({profiles:[],disabled_profiles:[]} as unknown as api.LlmProfilesSettings)
    vi.spyOn(api,'fetchCliAgents').mockResolvedValue({clis:[],installed:[],configured:[]} as unknown as api.CliAgentsInfo)
    vi.spyOn(api,'fetchRemotes').mockResolvedValue({object:'list',data:[],configured:[{id:'herdr',title:'Herdr',kind:'herdr',
      configured:true,usable:true,base_url:'',capabilities:{health:true,list:true,send:false,interrogate:false}}]})
    renderDashboard()
    expect(await screen.findByRole('link',{name:'Open Herdr terminal'})).toHaveAttribute('href','/chat?remote=herdr')
    expect(screen.queryByRole('button',{name:/Agents and sessions/})).toBeNull()
  })

})
