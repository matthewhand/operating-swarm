/**
 * A pane that unmounts cancels the thread writes it fired and forgot.
 *
 * `useChatRouting.recordDropdownChange` and `useChatTurnOps.clearCliSessionHistory`
 * both persist a status/clear through `/chat/thread/` with `void … .catch(…)`:
 * the pane updates itself locally and never waits. Before this, the write had no
 * signal at all, so leaving the conversation mid-flight left a request nobody
 * would read still running, and its late thread document landing on state the
 * next conversation owns.
 *
 * These assertions are the user-visible claim, so they are made at the hook and
 * not only at the transport: `client.ts` already forwarded a write signal to
 * `fetch`, and a transport-only test stayed green through the whole defect.
 * `lib/api/__tests__/clientOwnerCredential.test.ts` proves the operations
 * forward; this file proves the panes actually hand them a live signal and abort
 * it on unmount.
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useChatRouting } from '../useChatRouting'
import { useChatTurnOps, type UseChatTurnOpsOptions } from '../useChatTurnOps'
import { hopCliSession } from '../../../lib/cliSessionHop'
import type { RoutingPathChange } from '../../../components/NavbarRoutingPicker'

vi.mock('../../../lib/cliSessionHop', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/cliSessionHop')>(
    '../../../lib/cliSessionHop',
  )
  return {
    ...actual,
    hopCliSession: vi.fn().mockResolvedValue({ status: 'switched to codex' }),
  }
})

interface Seen {
  url: string
  init: RequestInit
}

function stubFetch(): Seen[] {
  const seen: Seen[] = []
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
    seen.push({ url: String(url), init })
    const signal = init.signal ?? undefined
    // Resolve like `fetch` does when nothing aborts the request.
    if (signal?.aborted) return Promise.reject(abortLike())
    return new Promise((resolve, reject) => {
      const settle = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(threadDocument())
      }
      const onAbort = () => {
        signal?.removeEventListener('abort', onAbort)
        reject(abortLike())
      }
      if (!signal) return settle()
      signal.addEventListener('abort', onAbort, { once: true })
    })
  })
  return seen
}

function abortLike(): Error {
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

function threadDocument(): Response {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ agent_id: 'cli_agent', conversation_id: 'c1', messages: [] }),
  } as Response
}

function engineSwitch(): RoutingPathChange {
  return {
    changed: 'agent',
    agent: 'codex',
    model: '',
    modelBase: '',
    effort: null,
    previous: { agent: 'grok', model: 'grok-4', modelBase: 'grok-4', effort: null },
  }
}

function turnOpsOptions(): UseChatTurnOpsOptions {
  return {
    selectedBlueprint: 'codey',
    setSearchParams: vi.fn(),
    messages: [],
    submitUserText: vi.fn(),
    conversationId: 'c1',
    threadKey: 'codey',
    threads: { codey: [] },
    setThreads: vi.fn(),
    wsRef: { current: { readyState: 1, send: vi.fn() } as unknown as WebSocket },
    lastUserTextRef: { current: '' },
    conversationIdRef: { current: 'c1' },
    messagesEditable: false,
    setAwaitingAssistant: vi.fn(),
    setEditingKey: vi.fn(),
    addToast: vi.fn(),
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('a status append the pane fired is cancelled when the pane unmounts', () => {
  it('aborts the write on unmount, and not before', async () => {
    vi.mocked(hopCliSession).mockClear()
    const seen = stubFetch()
    document.cookie = 'csrftoken=fixture-csrf; path=/'

    const { result, unmount } = renderHook(() =>
      useChatRouting({
        threadKey: 'cli_agent',
        setThreads: vi.fn(),
        teamFromUrl: '',
        remoteFromUrl: '',
        selectedBlueprint: 'cli_agent',
        conversationIdRef: { current: 'c1' },
        isRemoteAgent: false,
        isRemoteBackedTeam: false,
        isCliAgent: true,
        activeChatAgentId: 'cli_agent',
        currentCli: 'grok',
        activeRemoteId: '',
        dropdownAgentId: 'cli_agent',
        setSearchParams: vi.fn(),
        addToast: vi.fn(),
      }),
    )

    act(() => {
      result.current.applyCliRoutingChange(engineSwitch())
    })
    await flush()

    const append = seen.filter((row) => row.url.includes('/chat/thread/'))
    expect(append).toHaveLength(1)
    // The pane is still on screen: the write carries a live signal, not an
    // aborted one and not none at all.
    expect(append[0].init.signal).toBeDefined()
    expect((append[0].init.signal as AbortSignal).aborted).toBe(false)

    unmount()
    await flush()

    expect((append[0].init.signal as AbortSignal).aborted).toBe(true)
  })

  it('does not put an abort in the console as a persistence failure', async () => {
    vi.mocked(hopCliSession).mockClear()
    stubFetch()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const { result, unmount } = renderHook(() =>
      useChatRouting({
        threadKey: 'cli_agent',
        setThreads: vi.fn(),
        teamFromUrl: '',
        remoteFromUrl: '',
        selectedBlueprint: 'cli_agent',
        conversationIdRef: { current: 'c1' },
        isRemoteAgent: false,
        isRemoteBackedTeam: false,
        isCliAgent: true,
        activeChatAgentId: 'cli_agent',
        currentCli: 'grok',
        activeRemoteId: '',
        dropdownAgentId: 'cli_agent',
        setSearchParams: vi.fn(),
        addToast: vi.fn(),
      }),
    )

    act(() => {
      result.current.applyCliRoutingChange(engineSwitch())
    })
    await flush()
    unmount()
    await flush()

    expect(warn).not.toHaveBeenCalled()
  })
})

describe('the #499 wipe is cancelled when the pane unmounts', () => {
  it('aborts the clear on unmount, and not before', async () => {
    const seen = stubFetch()
    document.cookie = 'csrftoken=fixture-csrf; path=/'

    const { result, unmount } = renderHook(() => useChatTurnOps(turnOpsOptions()))

    act(() => {
      result.current.clearCliSessionHistory()
    })
    await flush()

    const wipe = seen.filter((row) => row.url.includes('/chat/thread/'))
    expect(wipe).toHaveLength(1)
    expect(wipe[0].init.method).toBe('POST')
    expect(wipe[0].init.signal).toBeDefined()
    expect((wipe[0].init.signal as AbortSignal).aborted).toBe(false)

    unmount()
    await flush()

    expect((wipe[0].init.signal as AbortSignal).aborted).toBe(true)
  })
})

// A leaked `fetch` stub would silently decide the next case's result, so the
// teardown is unconditional rather than the last line of each test.
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
