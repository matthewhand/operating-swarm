/**
 * #1978 — the dispatcher folds a `seat_running` frame into the turn registry
 * beside the bookends it already folds.
 *
 * The gap was never "the rail cannot ask": `rowsRender` already resolves
 * `isSeatWorking` against the turn registry and `ChatPage`'s header ring already
 * resolves each member through its own snapshot. The gap was that a single-active
 * turn announced only the *seat* it ran on, so both panes had to guess which
 * participant was answering from wherever the composer happened to point.
 *
 * Two writes are pinned here for the same reason #1979 pinned two: there are two
 * readers and they must not be able to disagree — the process-wide registry (the
 * rail) and the page's own snapshot (the header).
 *
 * Driven through the real `parseChatWsMessage`, so the asserted shape is the one
 * the producer emits (`seat_id`, `agent_id`), not a hand-built object.
 */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import { useChatWsDispatcher } from '../useChatWsDispatcher'
import { parseChatWsMessage } from '../../../lib/chatWs'
import {
  getTurnSnapshot,
  isAgentTurnActive,
  resetTurnRegistry,
  runningTurns,
  type TurnSnapshot,
} from '../../../lib/agentTurns'

vi.mock('../../../lib/railOrder', () => ({ notifyGenerationComplete: vi.fn() }))

function dispatch() {
  const setAgentTurns = vi.fn()
  const setFanOutLegs = vi.fn()
  const notifyCtxRef = {
    current: { agentId: 'sdlc_handoff', agentName: 'Pipeline', agentKind: 'team', blueprintId: '' },
  } as MutableRefObject<{
    agentId: string | null
    agentName: string
    agentKind: string
    blueprintId: string
  }>
  const view = renderHook(() =>
    useChatWsDispatcher({
      activeChatAgentId: 'sdlc_handoff',
      attachQuestionToThread: vi.fn(),
      attachToolToThread: vi.fn(),
      sendToolDecision: vi.fn(),
      threadKey: 'team',
      useSuggestions: false,
      seatUnread: false,
      pinnedToBottomRef: { current: true },
      setContextUsage: vi.fn(),
      setAgentTurns: setAgentTurns as unknown as Dispatch<SetStateAction<TurnSnapshot>>,
      setFanOutLegs,
      setAuxTasks: vi.fn(),
      setSuggestionChips: vi.fn(),
      setThreads: vi.fn(),
      setUnreadIds: vi.fn(),
      selectedBlueprint: 'sdlc_handoff',
      userKeyCounterRef: { current: 0 },
      notifyCtxRef,
      disarmPendingSendWatchdog: vi.fn(),
    }),
  )
  return { view, setAgentTurns, setFanOutLegs }
}

/** The exact payload `turn_phase.emit_seat_running` sends. */
const seatFrame = (seatId: string, agentId = 'sdlc_handoff') =>
  parseChatWsMessage(
    JSON.stringify({ type: 'seat_running', seat_id: seatId, agent_id: agentId }),
  )

const turnStarted = (turnId: string) =>
  parseChatWsMessage(JSON.stringify({ type: 'turn_started', turn_id: turnId, agent_id: '' }))

const turnFinished = (turnId: string) =>
  parseChatWsMessage(JSON.stringify({ type: 'turn_finished', turn_id: turnId, agent_id: '' }))

/** The page's snapshot after the dispatcher's own folds, replayed. */
function pageSnapshot(setAgentTurns: ReturnType<typeof vi.fn>): TurnSnapshot {
  let snapshot: TurnSnapshot = {}
  for (const call of setAgentTurns.mock.calls) {
    const [arg] = call as [SetStateAction<TurnSnapshot>]
    snapshot = typeof arg === 'function' ? arg(snapshot) : arg
  }
  return snapshot
}

/**
 * The participant turns that are running, by agent id.
 *
 * Scoped to this module's namespace: a team send's own `turn_started` carries an
 * empty `agent_id` (there is no seat — the operator sent to a team), and that
 * enclosing turn is *supposed* to stay running for the whole turn. Counting it
 * here would make every assertion in this file about the wrong set.
 */
function participants(snapshot = getTurnSnapshot()): string[] {
  return runningTurns(snapshot)
    .filter((turn) => turn.turnId.startsWith('seat-running:'))
    .map((turn) => turn.agentId)
    .sort()
}

describe('#1978 seat_running dispatcher wiring', () => {
  beforeEach(() => {
    resetTurnRegistry()
  })
  afterEach(() => {
    resetTurnRegistry()
  })

  it('lights the announced participant in the registry the rail reads', () => {
    const { view } = dispatch()
    act(() => {
      view.result.current(turnStarted('turn-1'))
      view.result.current(seatFrame('ba'))
    })

    expect(isAgentTurnActive('ba')).toBe(true)
    // The seat the operator opened resolves no member row, so animating it is
    // the guess this frame replaces.
    expect(isAgentTurnActive('sdlc_handoff')).toBe(false)
  })

  it('the header reads the same answer from the page snapshot', () => {
    const { view, setAgentTurns } = dispatch()
    act(() => {
      view.result.current(turnStarted('turn-1'))
      view.result.current(seatFrame('ba'))
    })

    expect(isAgentTurnActive('ba', pageSnapshot(setAgentTurns))).toBe(true)
    expect(isAgentTurnActive('tester', pageSnapshot(setAgentTurns))).toBe(false)
  })

  it('a mid-run handoff moves the animation to the new participant', () => {
    const { view, setAgentTurns } = dispatch()
    act(() => {
      view.result.current(turnStarted('turn-1'))
      view.result.current(seatFrame('ba'))
    })
    act(() => {
      view.result.current(seatFrame('tester'))
    })

    // Mode B: only one participant is active at a time. The outgoing face must
    // not stay lit beside the incoming one.
    expect(participants()).toEqual(['tester'])
    expect(isAgentTurnActive('ba')).toBe(false)
    expect(isAgentTurnActive('tester')).toBe(true)
    // …in both readers.
    expect(isAgentTurnActive('ba', pageSnapshot(setAgentTurns))).toBe(false)
    expect(isAgentTurnActive('tester', pageSnapshot(setAgentTurns))).toBe(true)
  })

  it('turn_finished stands the participant down in both readers', () => {
    const { view, setAgentTurns } = dispatch()
    act(() => {
      view.result.current(turnStarted('turn-1'))
      view.result.current(seatFrame('ba'))
    })
    act(() => {
      view.result.current(turnFinished('turn-1'))
    })

    expect(isAgentTurnActive('ba')).toBe(false)
    // The page snapshot is advanced by the dispatcher's own bookend fold, which
    // is what retires the participant turn there too.
    expect(isAgentTurnActive('ba', pageSnapshot(setAgentTurns))).toBe(false)
  })

  it('does not retire the enclosing turn, so a Stop still has one to cancel', () => {
    const { view } = dispatch()
    act(() => {
      view.result.current(turnStarted('turn-1'))
    })
    act(() => {
      view.result.current(seatFrame('ba'))
    })

    const ids = Object.values(getTurnSnapshot()).map((t) => t.turnId)
    expect(ids).toContain('turn-1')
    expect(ids.some((id) => id.startsWith('seat-running:'))).toBe(true)
  })

  it('two turns of the same seat on two conversations stay independent', () => {
    const { view } = dispatch()
    act(() => {
      view.result.current(turnStarted('turn-1'))
      view.result.current(seatFrame('ba'))
    })
    act(() => {
      view.result.current(turnStarted('turn-2'))
      view.result.current(seatFrame('ba'))
    })
    act(() => {
      view.result.current(turnFinished('turn-1'))
    })

    // Closing the first must not switch the second conversation's face off.
    expect(isAgentTurnActive('ba')).toBe(true)
  })

  it('an announcement with no seat lights nothing and raises nothing', () => {
    const { view } = dispatch()
    expect(() => {
      act(() => {
        view.result.current(turnStarted('turn-1'))
        view.result.current(seatFrame(''))
      })
    }).not.toThrow()

    // The empty agent id here is the enclosing team turn's own, which is expected;
    // what must not appear is a participant turn naming nothing.
    expect(participants()).toEqual([])
  })

  it('a fan-out leg on the same seat is unaffected by an announcement', () => {
    const { view } = dispatch()
    act(() => {
      view.result.current(turnStarted('turn-1'))
      view.result.current(
        parseChatWsMessage(
          JSON.stringify({
            type: 'fan_out_leg',
            leg_id: 'cos',
            label: 'cos',
            status: 'running',
            kind: 'blueprint',
            open_id: 'cos',
            batch_id: 'b1',
          }),
        ),
      )
    })
    act(() => {
      view.result.current(seatFrame('ba'))
    })

    // Two namespaces; a team that fans out and then answers on a named member
    // must not darken the leg that is still running.
    expect(isAgentTurnActive('cos')).toBe(true)
    expect(isAgentTurnActive('ba')).toBe(true)
  })

  it('the running-card leg list gets no extra writes', () => {
    const { view, setFanOutLegs } = dispatch()
    act(() => {
      view.result.current(turnStarted('turn-1'))
      view.result.current(seatFrame('ba'))
    })

    // `fanOutLegs` feeds the transcript's running cards. An announcement is not a
    // leg, so it must not reach that store — a spurious card would claim the
    // runtime is running a member it never dispatched.
    expect(setFanOutLegs).not.toHaveBeenCalled()
  })
})