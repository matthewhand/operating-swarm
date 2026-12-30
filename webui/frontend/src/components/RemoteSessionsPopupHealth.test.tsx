import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteSessionsPopup from './RemoteSessionsPopup'
import type { RemoteConnection } from '../lib/api'
import {
  publishChatConnection,
  resetChatConnection,
} from '../lib/chatConnection'
import {
  __resetRemoteHealthForTests,
  stopRemoteHealthPolling,
  startRemoteHealthPolling,
  syncRemoteHealthConfigurations,
  remoteHealthObservation,
} from '../lib/remoteHealth'

/**
 * #1783: the popup's health dots come from the shared remote-health store, and
 * the store probes over ONE batched write. Before this the popup fired a
 * `POST /v1/remotes/<id>/health/` per browsable remote on every open, and again
 * on every `remotes` poll while it stayed open — the N-per-open half of the
 * traffic the issue is about. The last test in this file counts the actual
 * requests so that cannot come back quietly.
 */

/** A seat-batch reply that marks the named remote ids broken. */
function batchReply(down: string[]) {
  return async (input: RequestInfo, init?: RequestInit) => {
    const url = String(input)
    if (url === '/v1/seats/health') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        seats?: { kind: string; seat_id: string }[]
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'seat_health_batch',
          checked: (body.seats || []).length,
          broken: down.length,
          results: (body.seats || []).map((s) => ({
            seat_id: s.seat_id,
            kind: s.kind,
            state: down.includes(s.seat_id) ? 'broken' : 'ok',
            reason: '',
            latency_ms: 1,
            checked_at: Date.now()-5000,
            broken: down.includes(s.seat_id),
          })),
        }),
      } as Response
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ error: 'not found' }),
    } as Response
  }
}

describe('REQ-195: RemoteSessionsPopup health indicators', () => {
  beforeEach(() => {
    resetChatConnection()
    stopRemoteHealthPolling('rail-test')
    __resetRemoteHealthForTests()
  })

  afterEach(() => {
    stopRemoteHealthPolling('rail-test')
    __resetRemoteHealthForTests()
    resetChatConnection()
    vi.unstubAllGlobals()
  })

  const testRemotes: RemoteConnection[] = [
    {
      id: 'remote-1',
      title: 'Remote One',
      base_url: 'http://198.51.100.10:8000',
    },
    {
      id: 'remote-2',
      title: 'Remote Two',
      base_url: 'http://198.51.100.20:8000',
    },
  ]

  async function primeRailObservation(){
    syncRemoteHealthConfigurations(testRemotes)
    startRemoteHealthPolling(testRemotes.map(row=>row.id),'rail-test')
    await waitFor(()=>expect(remoteHealthObservation('remote-1',testRemotes[0]).checkedAt).not.toBeNull())
  }

  it('renders a server icon for each browsable remote', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: 'seat_health_batch', results: [], checked: 0, broken: 0 }),
    } as Response))

    render(
      <RemoteSessionsPopup
        isOpen={true}
        onClose={vi.fn()}
        remotes={testRemotes}
        onOpenSettingsRemotes={vi.fn()}
      />,
    )

    expect(screen.getByTestId('remote-server-icon-remote-1')).toBeInTheDocument()
    expect(screen.getByTestId('remote-server-icon-remote-2')).toBeInTheDocument()
  })

  it('displays red-dot overlay when remote health fails, and no red-dot when ok', async () => {
    vi.stubGlobal('fetch', vi.fn(batchReply(['remote-2'])))
    await primeRailObservation()

    render(
      <RemoteSessionsPopup
        isOpen={true}
        onClose={vi.fn()}
        remotes={testRemotes}
        onOpenSettingsRemotes={vi.fn()}
      />,
    )

    // remote-2 fails -> red dot shown
    await waitFor(() => {
      expect(screen.getByTestId('remote-health-dot-remote-2')).toBeInTheDocument()
    })

    // remote-1 succeeds -> no red dot
    expect(screen.queryByTestId('remote-health-dot-remote-1')).not.toBeInTheDocument()
  })

  it('NON-REGRESSION GUARD: a remote nothing was said about is not painted offline', async () => {
    // The batch answers `unknown` for remote-2 — no verdict, not a fault. The
    // dot must stay off rather than inventing an offline gateway.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo, init?: RequestInit) => {
        const stub = batchReply([])
        const res = await stub(input, init)
        const body = await res.json()
        body.results = body.results.map((r: { seat_id: string }) =>
          r.seat_id === 'remote-2' ? { ...r, state: 'unknown', broken: false } : r,
        )
        return { ...res, json: async () => body } as Response
      }),
    )
    await primeRailObservation()

    render(
      <RemoteSessionsPopup
        isOpen={true}
        onClose={vi.fn()}
        remotes={testRemotes}
        onOpenSettingsRemotes={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('remote-server-icon-remote-1')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('remote-health-dot-remote-2')).not.toBeInTheDocument()
  })

  it('does not start a probe on opening; uses the existing exact rail observation only',async()=>{
    const fetchMock=vi.fn(batchReply([]))
    vi.stubGlobal('fetch',fetchMock)
    const props={isOpen:true,onClose:vi.fn(),remotes:testRemotes,onOpenSettingsRemotes:vi.fn()}
    const view=render(<RemoteSessionsPopup {...props}/>)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getAllByText('Unknown').length).toBeGreaterThanOrEqual(2)
    await act(async()=>{await primeRailObservation()})
    await waitFor(()=>expect(screen.getAllByText('Last check passed')).toHaveLength(2))
    const before=fetchMock.mock.calls.length
    view.rerender(<RemoteSessionsPopup {...props} isOpen={false}/>)
    view.rerender(<RemoteSessionsPopup {...props}/>)
    expect(fetchMock.mock.calls.length).toBe(before)
    expect(fetchMock.mock.calls.filter(([url])=>String(url)==='/v1/seats/health')).toHaveLength(1)
    const changed=[{...testRemotes[0],base_url:'http://changed.example'},testRemotes[1]]
    act(()=>syncRemoteHealthConfigurations(changed))
    view.rerender(<RemoteSessionsPopup {...props} remotes={changed}/>)
    expect(screen.getAllByText('Unknown').length).toBeGreaterThanOrEqual(1)
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('paints red-dot on local indicator when WS is disconnected and clears on reconnect', async () => {
    vi.stubGlobal('fetch', vi.fn(batchReply([])))

    render(
      <RemoteSessionsPopup
        isOpen={true}
        onClose={vi.fn()}
        remotes={testRemotes}
        onOpenSettingsRemotes={vi.fn()}
      />,
    )

    // Initially connecting/open: no red dot on local
    expect(screen.queryByTestId('popup-local-health-dot')).not.toBeInTheDocument()

    // Disconnect WS
    act(() => {
      publishChatConnection('closed')
    })

    expect(screen.getByTestId('popup-local-health-dot')).toBeInTheDocument()

    // Reconnect WS
    act(() => {
      publishChatConnection('open')
    })

    expect(screen.queryByTestId('popup-local-health-dot')).not.toBeInTheDocument()
  })
})
