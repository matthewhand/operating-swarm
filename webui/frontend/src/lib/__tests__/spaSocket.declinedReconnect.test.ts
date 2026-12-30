/**
 * The mux's own reconnect clock has the same decline gap this hook had.
 *
 * `spaSocket.ensureSocket` arms `registry.reconnectTimer` from `ws.onclose`, and
 * the three ways that close can decline — an intentional teardown, the 4401
 * auth gate, and an exhausted attempt budget — all `return` before the arm,
 * without clearing whatever the previous close left in the ref. A decline
 * therefore leaves the previous arm pending, and that arm's payload is
 * `ensureSocket()`: when it wins the race it opens a socket against the very
 * session the server just refused.
 *
 * Reaching it needs nothing exotic. A drop arms the clock; anything that calls
 * `ensureSocket` while the clock is counting down creates a socket immediately
 * instead of waiting for it (a chat send while disconnected does exactly that);
 * if THAT socket is the one refused, the refusal declines while the first arm is
 * still in hand, and nothing owns it any more.
 *
 * So the clear belongs with the decision here too, before the three returns and
 * not inside the arming path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetSpaReconnectState,
  resetSpaSocketForTests,
  sendSpaChat,
  spaLastCloseCode,
  subscribeSpa,
} from '../spaSocket'

class FakeWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: (() => void) | null = null
  send = vi.fn()
  close = vi.fn(() => {
    this.readyState = 3
    this.onclose?.(new CloseEvent('close', { code: 1000 }))
  })

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  /** The server closed us: an opaque drop, or the session gate. */
  drop(code: number) {
    this.readyState = 3
    this.onclose?.(new CloseEvent('close', { code }))
  }
}

const noop = () => {}

beforeEach(() => {
  resetSpaSocketForTests()
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.useFakeTimers()
})

afterEach(() => {
  // Whatever the last close decided, the clock is drained.
  expect(vi.getTimerCount()).toBe(0)
  resetSpaSocketForTests()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('spaSocket: a declined reconnect cancels the pending arm', () => {
  it('a 4401 refusal on a second socket leaves no timer from the drop before it', () => {
    subscribeSpa('conv-A', noop)
    const first = FakeWebSocket.instances[0]
    first.open()

    // An unexpected drop arms the mux's own backoff clock.
    first.drop(1006)
    expect(vi.getTimerCount()).toBe(1)

    // A chat send while disconnected opens a socket immediately rather than
    // waiting for that clock — so the refused socket is not the one the clock
    // belongs to, and the clock is still in hand here.
    sendSpaChat('conv-A', JSON.stringify({ type: 'chat.ping' }))
    const second = FakeWebSocket.instances.at(-1)!
    expect(FakeWebSocket.instances).toHaveLength(2)

    second.drop(4401)
    expect(spaLastCloseCode()).toBe(4401)
    // The refusal cancelled the clock rather than inheriting it.
    expect(vi.getTimerCount()).toBe(0)

    vi.advanceTimersByTime(60_000)
    // No third socket against the session that was just refused.
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('still reconnects once on its own clock after a drop nothing declines', () => {
    subscribeSpa('conv-A', noop)
    FakeWebSocket.instances[0].open()
    FakeWebSocket.instances[0].drop(1006)

    vi.advanceTimersByTime(999)
    expect(FakeWebSocket.instances).toHaveLength(1)

    vi.advanceTimersByTime(1)
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears sticky 4401 close code on open and on manual resetSpaReconnectState', () => {
    subscribeSpa('conv-A', noop)
    const first = FakeWebSocket.instances[0]
    first.open()
    first.drop(4401)
    expect(spaLastCloseCode()).toBe(4401)

    sendSpaChat('conv-A', JSON.stringify({ type: 'chat.ping' }))
    const second = FakeWebSocket.instances.at(-1)!
    second.open()
    expect(spaLastCloseCode()).toBeNull()

    second.drop(1006)
    expect(vi.getTimerCount()).toBe(1)
    resetSpaReconnectState()
    expect(spaLastCloseCode()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })
})

