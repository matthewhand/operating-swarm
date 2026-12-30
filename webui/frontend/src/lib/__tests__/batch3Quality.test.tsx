import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryPickerDialog } from '../../components/MemoryPickerDialog'
import { fetchRemoteThreadSessions } from '../remoteSessions'
import { operateRemote } from '../api'
import { fetchConfiguredRemotes } from '../remotesCatalog'
import {
  resetSpaSocketForTests,
  subscribeSpa,
  spaStatus,
} from '../spaSocket'

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return {
    ...actual,
    fetchTrueForgeCatalog: vi.fn(),
    operateRemote: vi.fn(),
  }
})

describe('Batch 3 frontend quality regressions', () => {
  afterEach(() => {
    resetSpaSocketForTests()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('MemoryPickerDialog sets aria-modal and focuses itself on open', () => {
    render(
      <MemoryPickerDialog
        open
        projectKey="proj"
        seatId="chatbot"
        credential={undefined}
        onInsert={() => {}}
        onClose={() => {}}
      />,
    )
    const dialog = screen.getByTestId('memory-picker')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(dialog)
  })

  it('fetchRemoteThreadSessions throws on TrueForge catalog.ok === false instead of empty list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: false,
            detail: 'TrueForge auth required',
            sessions: [],
            agents: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )

    await expect(
      fetchRemoteThreadSessions({ id: 'trueforge', title: 'TrueForge', kind: 'trueforge' }),
    ).rejects.toThrow()
  })

  it('distinguishes an unsupported OpenMuse task list from an empty history', async () => {
    vi.mocked(operateRemote).mockResolvedValueOnce({
      remote: 'openmuse-test',
      op: 'list',
      ok: true,
      detail: '',
      data: { list_supported: false, sessions: [] },
    })
    await expect(
      fetchRemoteThreadSessions({ id: 'openmuse-test', title: 'OpenMuse', kind: 'openmuse' }),
    ).rejects.toThrow('This remote does not provide session history.')
  })

  it('spaSocket caps retries when WebSocket constructor throws repeatedly', () => {
    vi.useFakeTimers()
    const ctor = vi.fn(function () {
      throw new Error('blocked')
    })
    vi.stubGlobal('WebSocket', ctor)
    subscribeSpa('conv-throw', () => {})
    expect(spaStatus()).toBe('failed')
    const initialCalls = ctor.mock.calls.length
    expect(initialCalls).toBe(1)

    // Advance far past backoff ceiling; attempts must stop at MAX_AUTO_RECONNECT_ATTEMPTS.
    vi.advanceTimersByTime(10 * 60 * 1000)
    expect(ctor.mock.calls.length).toBeLessThan(20)
  })

  it('fetchConfiguredRemotes propagates auth/server errors instead of caching empty []', async () => {
    const origFetch = globalThis.fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/fixtures/')) {
          return new Response('', { status: 404 })
        }
        return new Response(JSON.stringify({ detail: 'Authentication required' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      }),
    )
    try {
      await expect(fetchConfiguredRemotes()).rejects.toThrow()
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
