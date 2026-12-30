/**
 * The socket-status close path wrote to a `threadKey` captured when the effect
 * ran, so a transport drop mutated the seat the operator had already left and
 * left the seat they are watching stranded.
 *
 * WHY THE KEY CAN MOVE WITH EVERY DEPENDENCY STILL:
 * `threadKey` is `seatThreadKey(...)` in `pages/ChatPage.tsx` — a pure client
 * side map key (`blueprint`, `blueprint::session`, the conversation id under
 * `newChatPerTask`, a team id, a remote thread id). It is deliberately NOT a
 * dependency of the socket effect, because the effect tears the mux
 * subscription down and rebuilds it when a dependency moves. Two situations
 * move the key while nothing else moves, and both are committed asynchronously
 * so nothing re-runs the effect:
 *
 *   - `?session=` in the URL: two rail seats assigned the same blueprint share
 *     one conversation, so a seat switch changes the key and nothing else.
 *   - `newChatPerTask` flipping (a settings fetch, or the editor's
 *     `AGENT_SETTINGS_CHANGED_EVENT`) while the seat's session is resolved, so
 *     `conversationId` stays pinned and the key becomes the conversation id.
 *
 * WHAT THE CLOSE PATH IS SUPPOSED TO INTERRUPT — the direction matters, and it
 * is the opposite of the intuitive one. There is one socket for the whole SPA
 * (`lib/spaSocket.ts`, ADR-017 PR-4). `subscribeSpa` binds a CONVERSATION, and
 * `conversationId` is already a declared dependency, so the subscription is
 * never stale. A close therefore carries no seat ownership at all: it says the
 * transport dropped for everybody. The rows that cannot survive that are the
 * ones on screen — a `streaming` row whose server will never send another
 * frame, and a `pending` echo nothing will ever confirm. Writing the interrupt
 * to the departed seat leaves a spinner that no re-hydrate will ever clear on
 * the seat the operator is actually reading, which is the damaging half; the
 * departed seat getting its optimistic echoes failed is the benign half.
 *
 * Every test below drives the real hook: real `useState` for the page's own
 * `threads` record, a real re-render to move the seat, and status delivered
 * through the real `onSpaStatus` fan-out. Nothing here is asserted against the
 * source text of the hook.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { useState } from 'react'
import type { ChatWsEvent } from '../../../lib/chatWs'
import type { SpaStatus, SpaStatusListener, SpaSubscription } from '../../../lib/spaSocket'
import type { ChatMessage } from '../chatMessages'

/** The mux's live status subscribers — the real `onSpaStatus` fan-out. */
const statusListeners = new Set<SpaStatusListener>()
/** Every `subscribeSpa` conversation, so a re-subscribe is observable. */
const subscribeCalls: string[] = []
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
    conversationId: string,
    _listener: (event: ChatWsEvent) => void,
  ): SpaSubscription => {
    subscribeCalls.push(conversationId)
    return { release: () => {} }
  },
  sendSpaChat: () => {},
}))

// Stubbed, not counted: under `act()` React defers the `setThreads` updater, so
// the hook's `interrupted` flag is still false when it reads it synchronously
// and the announcement never fires here. Asserting a count would assert a
// tautology, so these exist only to keep the real notification side effects out
// of the test.
vi.mock('../../../lib/railOrder', () => ({ notifyGenerationComplete: () => {} }))

vi.mock('../../../lib/agentNotifications', () => ({ maybeNotifyAgentTurn: () => {} }))

const { useChatWebSocket } = await import('../useChatWebSocket')

/** Deliver a status the way the mux does: fan out to every live subscriber. */
function emitStatus(status: SpaStatus): void {
  for (const listener of [...statusListeners]) listener(status)
}

const row = (key: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  key,
  role: 'assistant',
  text: key,
  streaming: false,
  ...over,
})

/** A pending echo plus a mid-stream assistant row: what a live seat looks like. */
function seatRows(prefix: string): ChatMessage[] {
  return [
    row(`${prefix}-echo`, { role: 'user', pending: true }),
    row(`${prefix}-stream`, { streaming: true }),
  ]
}

/** Rail seats on one blueprint sharing one `?session=` conversation. */
const SEAT_A = 'bp::sess-7'
const SEAT_B = 'bp2::sess-7'
const SEAT_C = 'bp3::sess-7'
const SEAT_D = 'bp4::sess-7'
const CONVERSATION = 'sess-7'

interface HarnessProps {
  threadKey: string
  conversationId?: string
  rows?: Record<string, ChatMessage[]>
  onRead: (read: () => Record<string, ChatMessage[]>) => void
}

/**
 * The page's own state, so the assertions are on the record a user would see
 * and not on how many times a setter was called. `runtimeBlueprint` and
 * `conversationId` are held constant across the seat switch — that is the whole
 * premise, and the test proves it by asserting no re-subscribe happened.
 */
function SeatThreads({ threadKey, conversationId = CONVERSATION, rows, onRead }: HarnessProps) {
  const [threads, setThreads] = useState<Record<string, ChatMessage[]>>(
    () => rows ?? { [SEAT_A]: seatRows('a'), [SEAT_B]: seatRows('b') },
  )
  onRead(() => threads)
  useChatWebSocket({
    connectAttempt: 0,
    conversationId,
    runtimeBlueprint: 'bp',
    teamFromUrl: '',
    remoteFromUrl: '',
    threadKey,
    wsRef: { current: null },
    handleWsEventRef: { current: () => {} },
    notifyCtxRef: { current: { agentId: null, agentName: 'seat' } },
    setStatus: () => {},
    setAuthRejected: () => {},
    setAwaitingAssistant: () => {},
    setThreads,
    // Deliberately inert here: these tests are about WHERE the write lands.
    // The reconnect clock is asserted in the idempotency test below, which
    // passes a counting setter.
    setConnectAttempt: () => {},
    disarmPendingSendWatchdogRef: { current: null },
  })
  return null
}

beforeEach(() => {
  vi.useFakeTimers()
  statusListeners.clear()
  subscribeCalls.length = 0
  lastCloseCode = 1006
})

afterEach(() => {
  // Every path must leave the reconnect clock drained: a leaked timer fires
  // against an unmounted page.
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
})

describe('useChatWebSocket: the close path interrupts the seat on screen', () => {
  it('a drop after an A→B seat switch clears B and leaves A byte-identical', () => {
    let read: () => Record<string, ChatMessage[]> = () => ({})
    const before = { [SEAT_A]: seatRows('a'), [SEAT_B]: seatRows('b') }
    const view = render(
      <SeatThreads
        threadKey={SEAT_A}
        rows={before}
        onRead={(r) => {
          read = r
        }}
      />,
    )
    const seatAAtMount = read()[SEAT_A]

    // Seat A → seat B. Same blueprint, same ?session= conversation, so no
    // declared dependency of the socket effect moved.
    view.rerender(
      <SeatThreads
        threadKey={SEAT_B}
        rows={before}
        onRead={(r) => {
          read = r
        }}
      />,
    )
    // The premise, asserted rather than assumed: still one subscriber, one
    // subscription. If this ever changes, the effect is re-running and the
    // staleness under test has moved somewhere else.
    expect(statusListeners.size).toBe(1)
    expect(subscribeCalls).toEqual([CONVERSATION])

    act(() => emitStatus('closed'))

    // NEGATIVE: the seat the operator left is untouched — same array identity,
    // so nothing was rewritten at all, not merely rewritten to equal values.
    expect(read()[SEAT_A]).toBe(seatAAtMount)
    expect(read()[SEAT_A][0].sendFailed).toBeUndefined()
    expect(read()[SEAT_A][1].streaming).toBe(true)

    // POSITIVE: the seat on screen recovers from the drop.
    expect(read()[SEAT_B][0].sendFailed).toBe(true)
    expect(read()[SEAT_B][1].streaming).toBe(false)
    // `pending` stays so the resend affordance is offered.
    expect(read()[SEAT_B][0].pending).toBe(true)

    view.unmount()
  })

  it('a drop does not conjure a thread for a seat the operator left', () => {
    // Seat A was never hydrated, so the record holds only the seat on screen.
    // The close handler's `failStalePendingSends(prev[key] ?? [])` writes an
    // empty array for whatever key it names, so a stale key silently INVENTS a
    // transcript for an abandoned seat.
    let read: () => Record<string, ChatMessage[]> = () => ({})
    const rows = { [SEAT_B]: seatRows('b') }
    const view = render(
      <SeatThreads
        threadKey={SEAT_A}
        rows={rows}
        onRead={(r) => {
          read = r
        }}
      />,
    )
    view.rerender(
      <SeatThreads
        threadKey={SEAT_B}
        rows={rows}
        onRead={(r) => {
          read = r
        }}
      />,
    )

    act(() => emitStatus('closed'))

    expect(Object.keys(read())).toEqual([SEAT_B])
    expect(read()[SEAT_B][0].sendFailed).toBe(true)
    expect(read()[SEAT_B][1].streaming).toBe(false)

    view.unmount()
  })

  it('the drop lands on an unhydrated live seat, not on the seat it replaced', () => {
    // The mirror of the case above: the live seat has no rows yet. The write
    // still belongs to it (it is the seat being watched) and must not resurrect
    // the previous seat's key.
    let read: () => Record<string, ChatMessage[]> = () => ({})
    const view = render(
      <SeatThreads
        threadKey={SEAT_A}
        onRead={(r) => {
          read = r
        }}
      />,
    )
    view.rerender(
      <SeatThreads
        threadKey={SEAT_C}
        onRead={(r) => {
          read = r
        }}
      />,
    )

    act(() => emitStatus('closed'))

    expect(read()[SEAT_C]).toEqual([])
    expect(read()[SEAT_A][1].streaming).toBe(true)

    view.unmount()
  })

  it('a second close for the same drop does not re-arm the reconnect clock', () => {
    // `setStatus` fans out on every transition and the effect also reads the
    // status synchronously at setup, so a drop is not guaranteed to arrive
    // exactly once. Scheduling a fresh backoff timer per delivery overwrote the
    // ref without clearing the old handle, so the earlier timer survived the
    // unmount that was supposed to drain it.
    let read: () => Record<string, ChatMessage[]> = () => ({})
    const setConnectAttempt = vi.fn()
    function Harness() {
      const [threads, setThreads] = useState<Record<string, ChatMessage[]>>(() => ({
        [SEAT_A]: seatRows('a'),
      }))
      read = () => threads
      useChatWebSocket({
        connectAttempt: 0,
        conversationId: CONVERSATION,
        runtimeBlueprint: 'bp',
        teamFromUrl: '',
        remoteFromUrl: '',
        threadKey: SEAT_A,
        wsRef: { current: null },
        handleWsEventRef: { current: () => {} },
        notifyCtxRef: { current: { agentId: 'agent-1', agentName: 'seat' } },
        setStatus: () => {},
        setAuthRejected: () => {},
        setAwaitingAssistant: () => {},
        setThreads,
        setConnectAttempt,
        disarmPendingSendWatchdogRef: { current: null },
      })
      return null
    }
    const view = render(<Harness />)
    expect(read()[SEAT_A][0].pending).toBe(true)

    act(() => emitStatus('closed'))
    // Reconnect/backoff is owned solely by spaSocket.ts (no competing hook timer).
    expect(vi.getTimerCount()).toBe(0)
    const afterFirst = read()[SEAT_A]

    // The same drop, delivered again. Nothing about the record changed, so a
    // second delivery has nothing to do.
    act(() => emitStatus('closed'))
    expect(vi.getTimerCount()).toBe(0)
    // No second rewrite of the transcript: same array identity, so the rows
    // were not re-mapped rather than re-mapped to equal values.
    expect(read()[SEAT_A]).toBe(afterFirst)

    // No competing hook-level reconnect bump fires.
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(setConnectAttempt).toHaveBeenCalledTimes(0)

    view.unmount()
  })

  it('the seat switch does not churn the sticky mux subscription', () => {
    // Why the key is read through a ref and not added to the deps: the mux
    // socket is shared and sticky, so a client-side map-key change cannot change
    // what it is subscribed to. Re-running the effect would release and rebuild
    // the subscription, resetting status and backoff for nothing.
    const view = render(
      <SeatThreads threadKey={SEAT_A} onRead={() => {}} />,
    )
    for (const key of [SEAT_B, SEAT_C, SEAT_D]) {
      view.rerender(<SeatThreads threadKey={key} onRead={() => {}} />)
    }
    expect(statusListeners.size).toBe(1)
    expect(subscribeCalls).toEqual([CONVERSATION])
    view.unmount()
  })

  it('a declared dependency change still re-establishes the socket', () => {
    // Non-regression guard, and the counterpart to the "does not churn" one
    // above. It shows the harness can observe a socket that DOES move when the
    // effect re-runs, which is what makes the staleness failures attributable
    // to a stale key rather than to a subscription that never moves.
    let read: () => Record<string, ChatMessage[]> = () => ({})
    const rows = { [SEAT_A]: seatRows('a'), 'bp::sess-8': seatRows('c') }
    const view = render(
      <SeatThreads
        threadKey={SEAT_A}
        conversationId={CONVERSATION}
        rows={rows}
        onRead={(r) => {
          read = r
        }}
      />,
    )
    expect(statusListeners.size).toBe(1)
    expect(subscribeCalls).toEqual([CONVERSATION])

    // `conversationId` IS a declared dependency, so this tears the socket down
    // and rebuilds it for the new conversation.
    view.rerender(
      <SeatThreads
        threadKey={SEAT_A}
        conversationId="sess-8"
        rows={rows}
        onRead={(r) => {
          read = r
        }}
      />,
    )
    expect(statusListeners.size).toBe(1)
    expect(subscribeCalls).toEqual([CONVERSATION, 'sess-8'])

    // Teardown releases the subscriber, so a later drop has nowhere to land.
    view.unmount()
    expect(statusListeners.size).toBe(0)
    expect(read()[SEAT_A][1].streaming).toBe(true)
  })
})