import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { PENDING_SEND_GRACE_MS } from '../../lib/pendingSends'

type WsHandler = ((ev?: Event) => void) | null
class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []
  readyState = MockWebSocket.CONNECTING
  onopen: WsHandler = null
  onmessage: WsHandler = null
  onclose: WsHandler = null
  send = vi.fn()
  close = vi.fn(() => {
    this.readyState = 3
    this.onclose?.(new CloseEvent('close', { code: 1000 }))
  })
  url: string
  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }
  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
}

function renderChat(initialEntry = '/chat') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/**
 * Which scheduled work is still pending, by delay.
 *
 * `vi.getTimerCount()` alone cannot say *whose* work that is, and the answer
 * has to distinguish the grace watchdog from react-query's five-minute cache
 * collectors, which the harness (not the page) owns. So the fake timer source
 * is wrapped in a ledger: every `setTimeout` the page schedules is recorded
 * with its delay, and `clearTimeout` retires it. What survives `cleanup()` is
 * exactly the work that outlived its component.
 */
function ledgerTimers(): {
  survivingDelays: () => number[]
  restore: () => void
} {
  const pending = new Map<number, number>()
  // Both spellings: the page arms some timers as bare `setTimeout` and some as
  // `window.setTimeout`, and under vitest's jsdom they are not the same
  // binding. Missing one would make this ledger quietly incomplete.
  const scopes: Array<Record<string, unknown>> = [globalThis as never]
  if (typeof window !== 'undefined' && (window as unknown as object) !== (globalThis as unknown as object)) {
    scopes.push(window as never)
  }
  const saved = scopes.map((scope) => ({
    scope,
    set: scope.setTimeout as typeof setTimeout,
    clear: scope.clearTimeout as typeof clearTimeout,
  }))
  for (const { scope } of saved) {
    const fakedSet = scope.setTimeout as typeof setTimeout
    const fakedClear = scope.clearTimeout as typeof clearTimeout
    scope.setTimeout = ((fn: never, ms?: never, ...args: never[]) => {
      const id = fakedSet(fn, ms, ...args)
      pending.set(id as unknown as number, Number(ms) || 0)
      return id
    }) as unknown as typeof setTimeout
    scope.clearTimeout = ((id: never) => {
      pending.delete(id as unknown as number)
      return fakedClear(id)
    }) as unknown as typeof clearTimeout
  }
  return {
    survivingDelays: () => [...pending.values()],
    restore: () => {
      for (const { scope, set, clear } of saved) {
        scope.setTimeout = set
        scope.clearTimeout = clear
      }
    },
  }
}

describe('the pending-send grace watchdog does not outlive the page', () => {
  let ledger: ReturnType<typeof ledgerTimers>
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
    ledger = ledgerTimers()
  })
  afterEach(() => {
    ledger.restore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    resetConversationThreads()
  })

  async function sendOne(text: string) {
    renderChat('/chat?blueprint=codey')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: text } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    await screen.findByText(text)
  }

  it('arms the grace window on send', async () => {
    // The control: the delay being hunted below is real, and it is armed by
    // the send rather than inherited from the harness. Without this the
    // assertion below would pass for the wrong reason on a page that never
    // armed anything.
    await sendOne('nothing will confirm this')
    expect(ledger.survivingDelays()).toContain(PENDING_SEND_GRACE_MS)
  })

  it('disarms it when the page unmounts inside the grace window', async () => {
    // Navigating off /chat is the real unmount: React 18 no longer warns on a
    // setState against a dead fiber, so the leak was invisible in the app and
    // only surfaced as a late update in whichever test was still running.
    await sendOne('never confirmed')
    cleanup()
    expect(ledger.survivingDelays()).not.toContain(PENDING_SEND_GRACE_MS)
  })

  it('still fails the pending row when the page stays mounted', async () => {
    // The counterpart: disarming on unmount must not disarm the watchdog.
    await sendOne('grace elapses')
    expect(screen.queryByTestId('send-failed')).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PENDING_SEND_GRACE_MS + 500)
    })
    expect(screen.getByTestId('send-failed')).toBeTruthy()
  })
})