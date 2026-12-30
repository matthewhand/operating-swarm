/**
 * A reconnect that gets DECLINED has to cancel the arm that is already pending.
 *
 * `useChatWebSocket` keeps its own backoff clock on top of the mux's: every
 * close delivery arms one timer whose payload is `setConnectAttempt(n + 1)`,
 * which re-runs the socket effect and re-subscribes. The arm and the decision
 * are two halves of one step, and they used to be nested the wrong way round —
 * the clear sat INSIDE `if (shouldAutoReconnect(...))`, so it ran only on the
 * paths that re-armed. Every path that DECLINED — 4401 "session required", and
 * the exhausted-attempt cap — returned with the previous arm still pending.
 *
 * The failure is load-dependent because the leak is a race, not a constant: the
 * pending timer's payload re-subscribes through the mux, and whether it wins
 * against the refusal depends on how much real time the event loop got between
 * the refusal and the timer. When it wins, a socket opens against a session the
 * server just refused, and the sign-in CTA the decline exists to raise gets
 * replaced by a reconnect loop against the same gate.
 *
 * So the invariant these tests pin is the one the hook's own comment already
 * claims: one decision, one clear — and the clear belongs to the DECISION, not
 * to the re-arm that happens to follow it. A decline is as much a cancellation
 * as an arm is a schedule.
 *
 * Nothing here is asserted against the source text of the hook. Every test
 * drives the real hook through the real `onSpaStatus` fan-out and counts the
 * timers and the bumps the page would actually see.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import type { ChatWsEvent } from '../../../lib/chatWs'
import type { SpaStatus, SpaStatusListener, SpaSubscription } from '../../../lib/spaSocket'

/** The mux's live status subscribers — the real `onSpaStatus` fan-out. */
const statusListeners = new Set<SpaStatusListener>()
/** What the mux reports for the close under test. */
let lastCloseCode: number | null = 1006

vi.mock('../../../lib/spaSocket', () => ({
  spaStatus: () => 'connecting' as SpaStatus,
  spaLastCloseCode: () => lastCloseCode,
  onSpaStatus: (listener: SpaStatusListener): SpaSubscription => {
    statusListeners.add(listener)
    return {
      release: () => {
        statusListeners.delete(listener)
      },
    }
  },
  onSpaConversationError: (): SpaSubscription => ({ release: () => {} }),
  reconnectSpaSocket: () => {},
  subscribeSpa: (
    _conversationId: string,
    _listener: (event: ChatWsEvent) => void,
  ): SpaSubscription => ({ release: () => {} }),
  sendSpaChat: () => {},
}))

// Stubbed, not counted: under `act()` React defers the `setThreads` updater, so
// the hook's `interrupted` flag is still false when it reads it synchronously
// and the announcement never fires here. Asserting a count would assert a
// tautology, so these exist only to keep real notification side effects out.
vi.mock('../../../lib/railOrder', () => ({ notifyGenerationComplete: () => {} }))

vi.mock('../../../lib/agentNotifications', () => ({ maybeNotifyAgentTurn: () => {} }))

const { useChatWebSocket } = await import('../useChatWebSocket')

const { MAX_AUTO_RECONNECT_ATTEMPTS } = await import('../../../lib/chatReconnect')

/** Deliver a status the way the mux does: fan out to every live subscriber. */
function emitStatus(status: SpaStatus): void {
  for (const listener of [...statusListeners]) listener(status)
}

const setConnectAttempt = vi.fn()
const setAuthRejected = vi.fn()

/**
 * `connectAttempt` is pinned at 0 so the socket effect cannot re-run on its own:
 * every bump the hook makes is counted on the setter, which is what the page
 * would actually act on.
 */
function Harness() {
  useChatWebSocket({
    connectAttempt: 0,
    conversationId: 'conv-1',
    runtimeBlueprint: 'bp',
    teamFromUrl: '',
    remoteFromUrl: '',
    threadKey: 'bp',
    wsRef: { current: null },
    handleWsEventRef: { current: () => {} },
    notifyCtxRef: { current: { agentId: null, agentName: 'seat' } },
    setStatus: () => {},
    setAuthRejected,
    setAwaitingAssistant: () => {},
    setThreads: () => {},
    setConnectAttempt,
  })
  return null
}

beforeEach(() => {
  vi.useFakeTimers()
  statusListeners.clear()
  lastCloseCode = 1006
  setConnectAttempt.mockClear()
  setAuthRejected.mockClear()
})

afterEach(() => {
  // Nothing scheduled may outlive the page, whichever decision armed it.
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
})

describe('useChatWebSocket: reconnect is owned solely by spaSocket', () => {
  it('a 4401 refusal sets authRejected and leaves no competing hook timer', () => {
    const view = render(<Harness />)

    lastCloseCode = 1006
    act(() => emitStatus('closed'))
    expect(vi.getTimerCount()).toBe(0)

    lastCloseCode = 4401
    act(() => emitStatus('closed'))
    expect(setAuthRejected).toHaveBeenLastCalledWith(true)
    expect(vi.getTimerCount()).toBe(0)

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(setConnectAttempt).not.toHaveBeenCalled()

    view.unmount()
  })

  it('repeated drops never arm a competing hook-level backoff loop', () => {
    const view = render(<Harness />)

    for (let attempt = 0; attempt <= MAX_AUTO_RECONNECT_ATTEMPTS; attempt += 1) {
      lastCloseCode = 1006
      act(() => emitStatus('closed'))
      expect(vi.getTimerCount()).toBe(0)
    }

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(setConnectAttempt).not.toHaveBeenCalled()

    view.unmount()
  })

  it('a socket reopening clears status cleanly with zero pending timers', () => {
    const view = render(<Harness />)

    lastCloseCode = 1006
    act(() => emitStatus('closed'))
    expect(vi.getTimerCount()).toBe(0)

    act(() => emitStatus('open'))
    expect(vi.getTimerCount()).toBe(0)

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(setConnectAttempt).not.toHaveBeenCalled()

    view.unmount()
  })

  it('an ordinary drop delegates retry to spaSocket without bumping connectAttempt', () => {
    const view = render(<Harness />)

    lastCloseCode = 1006
    act(() => emitStatus('closed'))
    expect(vi.getTimerCount()).toBe(0)

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(setConnectAttempt).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    view.unmount()
  })
})