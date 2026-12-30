/**
 * The Herdr status feed's reconnect clock had the same decline gap.
 *
 * `ensureSocket` arms `registry.reconnectTimer` from `socket.onclose`, and the
 * three ways that close can decline — an intentional teardown, the 4401 session
 * gate, an exhausted attempt budget — returned without clearing whatever the
 * previous close left in the ref. A decline therefore inherited the previous
 * arm, and that arm's payload is `ensureSocket()`: when it won the race it
 * opened a socket against the very session the server had just refused.
 *
 * Reaching it needs nothing exotic. A drop arms the clock; anything that
 * subscribes while the clock is counting down calls `ensureSocket`, which opens a
 * socket immediately instead of waiting for it. If THAT socket is the one
 * refused, the refusal declines while the first arm is still in hand and nothing
 * owns it any more.
 *
 * So the clear belongs with the decision here too, before the returns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  herdrStatusSocketState,
  resetHerdrStatusSocketForTests,
  subscribeHerdrStatusFeed,
} from '../herdrStatusSocket'

class FakeWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  send = vi.fn()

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
    this.onclose?.({ code })
  }
}

const noop = () => {}

beforeEach(() => {
  resetHerdrStatusSocketForTests()
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.useFakeTimers()
})

afterEach(() => {
  // Whatever the last close decided, the clock is drained.
  expect(vi.getTimerCount()).toBe(0)
  resetHerdrStatusSocketForTests()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('herdrStatusSocket: a declined reconnect cancels the pending arm', () => {
  it('a 4401 refusal on a second socket leaves no timer from the drop before it', () => {
    subscribeHerdrStatusFeed(noop)
    FakeWebSocket.instances[0].open()

    // An unexpected drop arms the feed's own backoff clock.
    FakeWebSocket.instances[0].drop(1006)
    expect(vi.getTimerCount()).toBe(1)

    // A later subscriber opens a socket immediately rather than waiting for that
    // clock, so the refused socket is not the one the clock belongs to — and the
    // clock is still in hand here.
    subscribeHerdrStatusFeed(noop)
    const second = FakeWebSocket.instances.at(-1)!
    expect(FakeWebSocket.instances).toHaveLength(2)

    second.drop(4401)
    expect(herdrStatusSocketState()).toBe('failed')
    // The refusal cancelled the clock rather than inheriting it.
    expect(vi.getTimerCount()).toBe(0)

    vi.advanceTimersByTime(60_000)
    // No third socket against the session that was just refused.
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('still reconnects once on its own clock after a drop nothing declines', () => {
    subscribeHerdrStatusFeed(noop)
    FakeWebSocket.instances[0].open()
    FakeWebSocket.instances[0].drop(1006)

    vi.advanceTimersByTime(999)
    expect(FakeWebSocket.instances).toHaveLength(1)

    vi.advanceTimersByTime(1)
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })
})