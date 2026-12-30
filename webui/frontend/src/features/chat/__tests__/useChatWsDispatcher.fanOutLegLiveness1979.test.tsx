/**
 * #1979 — the dispatcher folds a `fan_out_leg` frame into the turn registry
 * beside the `fanOutLegs` fold it already did.
 *
 * The gap was never "the rail cannot ask": `rowsRender` and `RailSections`
 * already resolve `isSeatWorking` against the turn registry, and `ChatPage`'s
 * header ring already resolves each member through it. The gap was that a
 * fan-out turn registers ONE turn (`swarm/consumers.py` leaves `member_key`
 * empty for `target="all"`), so nothing ever wrote a running turn for a
 * member and both panes sat still through a visibly-running batch.
 *
 * Two writes are pinned here because there are two readers, and they must not
 * be able to disagree: the process-wide registry (`recordFanOutLegTurn`, which
 * the rail reads through `getTurnSnapshot()`) and the page's own snapshot
 * (`setAgentTurns`, which the header reads). One store, two readers — a second
 * "am I animating" store is exactly what produced #1866's seven-second stale
 * read.
 *
 * Driven through the real `parseChatWsMessage` so the asserted shape is the one
 * the producer emits (`leg_id`, `status`, `batch_id`), not a hand-built object.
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
  type TurnSnapshot,
} from '../../../lib/agentTurns'
import type { FanOutLeg } from '../../../lib/runningCards'

vi.mock('../../../lib/railOrder', () => ({ notifyGenerationComplete: vi.fn() }))

function dispatch() {
  const setAgentTurns = vi.fn()
  const setFanOutLegs = vi.fn()
  const notifyCtxRef = {
    current: { agentId: 'jeeves', agentName: 'Jeeves', agentKind: 'api', blueprintId: 'jeeves' },
  } as MutableRefObject<{
    agentId: string | null
    agentName: string
    agentKind: string
    blueprintId: string
  }>
  const view = renderHook(() =>
    useChatWsDispatcher({
      activeChatAgentId: 'jeeves',
      attachQuestionToThread: vi.fn(),
      attachToolToThread: vi.fn(),
      sendToolDecision: vi.fn(),
      threadKey: 'jeeves',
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
      selectedBlueprint: 'jeeves',
      userKeyCounterRef: { current: 0 },
      notifyCtxRef,
    }),
  )
  return { view, setAgentTurns, setFanOutLegs }
}

/** The exact payload `consumers._emit_fan_out_leg` sends. */
const legFrame = (legId: string, status: string, batchId = 'b1') =>
  parseChatWsMessage(
    JSON.stringify({
      type: 'fan_out_leg',
      leg_id: legId,
      label: legId,
      status,
      kind: 'blueprint',
      open_id: legId,
      batch_id: batchId,
    }),
  )

/** The page's snapshot after the dispatcher's own folds, replayed. */
function pageSnapshot(setAgentTurns: ReturnType<typeof vi.fn>): TurnSnapshot {
  let snapshot: TurnSnapshot = {}
  for (const call of setAgentTurns.mock.calls) {
    const [arg] = call as [SetStateAction<TurnSnapshot>]
    snapshot = typeof arg === 'function' ? arg(snapshot) : arg
  }
  return snapshot
}

describe('#1979 fan_out_leg dispatcher wiring', () => {
  beforeEach(() => {
    resetTurnRegistry()
  })

  afterEach(() => {
    resetTurnRegistry()
  })

  it('a running leg lights its member in the registry the rail reads', () => {
    const { view } = dispatch()
    act(() => {
      view.result.current(legFrame('ada', 'running'))
    })
    expect(isAgentTurnActive('ada')).toBe(true)
    expect(isAgentTurnActive('team:research')).toBe(false)
  })

  it('the header reads the same answer from the page snapshot', () => {
    // The header ring resolves each member through the page's own
    // `agentTurns`, not the global registry, so a fold that only touched the
    // global one would light the rail and leave the header still.
    const { view, setAgentTurns } = dispatch()
    act(() => {
      view.result.current(legFrame('ada', 'running'))
      view.result.current(legFrame('grace', 'running'))
    })
    const snapshot = pageSnapshot(setAgentTurns)
    expect(isAgentTurnActive('ada', snapshot)).toBe(true)
    expect(isAgentTurnActive('grace', snapshot)).toBe(true)
    expect(isAgentTurnActive('turing', snapshot)).toBe(false)
    expect(isAgentTurnActive('team:research', snapshot)).toBe(false)
  })

  it('N running legs are N running turns, and the transcript list is untouched', () => {
    const { view, setFanOutLegs } = dispatch()
    act(() => {
      for (const member of ['ada', 'grace', 'turing']) {
        view.result.current(legFrame(member, 'running'))
      }
    })
    const live = Object.values(getTurnSnapshot()).filter((t) => t.state === 'running')
    expect(live.map((t) => t.agentId).sort()).toEqual(['ada', 'grace', 'turing'])
    // The running cards read `fanOutLegs` and must keep getting exactly the
    // frames they got before — one `setFanOutLegs` per leg frame, no extra.
    expect(setFanOutLegs).toHaveBeenCalledTimes(3)
    expect(setFanOutLegs.mock.calls.every((call) => typeof call[0] === 'function')).toBe(true)
  })

  it('cancel_turn for one leg clears that member and leaves the siblings lit', () => {
    const { view } = dispatch()
    act(() => {
      view.result.current(legFrame('ada', 'running'))
      view.result.current(legFrame('grace', 'running'))
      view.result.current(legFrame('turing', 'running'))
      view.result.current(legFrame('grace', 'cancelled'))
    })
    const live = Object.values(getTurnSnapshot())
      .filter((t) => t.state === 'running')
      .map((t) => t.agentId)
      .sort()
    expect(live).toEqual(['ada', 'turing'])
  })

  it('a remote leg lights the same way', () => {
    const { view } = dispatch()
    act(() => {
      view.result.current(
        parseChatWsMessage(
          JSON.stringify({
            type: 'fan_out_leg',
            leg_id: 'worker-1',
            label: 'Worker 1',
            status: 'running',
            kind: 'remote',
            open_id: 'worker-1',
            batch_id: 'b2',
          }),
        ),
      )
    })
    expect(isAgentTurnActive('worker-1')).toBe(true)
  })

  it('the terminal frame clears the member in both readers', () => {
    const { view, setAgentTurns } = dispatch()
    act(() => {
      view.result.current(legFrame('ada', 'running'))
    })
    act(() => {
      view.result.current(legFrame('ada', 'done'))
    })
    expect(isAgentTurnActive('ada')).toBe(false)
    expect(isAgentTurnActive('ada', pageSnapshot(setAgentTurns))).toBe(false)
  })

  it('the leg list and the registry cannot be told apart by construction', () => {
    // Same status vocabulary, one fold site. If `applyFanOutLeg` and the
    // registry fold were derived from different normalisers, a status the card
    // reads as terminal could still be running in the rail.
    const { view, setFanOutLegs, setAgentTurns } = dispatch()
    act(() => {
      view.result.current(legFrame('ada', 'running'))
    })
    const [updater] = setFanOutLegs.mock.calls[0] as [
      (prev: FanOutLeg[]) => FanOutLeg[],
    ]
    const legs = updater([])
    expect(legs).toHaveLength(1)
    expect(legs[0].status).toBe('running')
    const [turnUpdater] = setAgentTurns.mock.calls[0] as [
      (prev: TurnSnapshot) => TurnSnapshot,
    ]
    const snapshot = turnUpdater({})
    expect(
      Object.values(snapshot).filter((t) => t.state === 'running').map((t) => t.agentId),
    ).toEqual([legs[0].id])
  })
})