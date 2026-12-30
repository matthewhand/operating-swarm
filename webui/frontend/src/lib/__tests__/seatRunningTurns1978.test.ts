/**
 * #1978 — a single-active team turn announces the participant it is running,
 * and only that participant animates.
 *
 * Pure module tests, no React and no socket, because the mapping from one
 * announcement to registry transitions is the part that has to be right. The
 * wiring is pinned separately by
 * `useChatWsDispatcher.seatRunning1978.test.tsx`, and the parser contract by
 * `chatWs.seatRunning1978.test.ts`.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  isSeatRunningTurnId,
  isSeatRunningTurnFor,
  recordSeatRunningTurn,
  recordSeatTurnsFinished,
  seatRunningTurnId,
  seatTurnFrames,
} from '../seatRunningTurns'
import {
  getTurnSnapshot,
  isAgentTurnActive,
  recordTurnFrame,
  resetTurnRegistry,
  runningTurns,
} from '../agentTurns'

const TURN = 'turn-abc'

function announce(seatId: string, turnId = TURN) {
  recordSeatRunningTurn({ seatId, turnId })
}

/** Every running agent id in the registry, sorted. */
function live(): string[] {
  return runningTurns(getTurnSnapshot())
    .map((turn) => turn.agentId)
    .sort()
}

describe('#1978 single-active participant announcement', () => {
  beforeEach(() => {
    resetTurnRegistry()
  })

  it('announces the graph node id, not the seat the operator opened', () => {
    announce('ba')

    expect(live()).toEqual(['ba'])
    // The seat (`sdlc_handoff`) resolves no member row, so animating it would
    // be the guess this whole frame exists to replace.
    expect(isAgentTurnActive('sdlc_handoff')).toBe(false)
  })

  it('one announcement lights one member, never the whole roster', () => {
    announce('ba')

    // The defect was every face animating because the client had only the seat
    // to go on. Exactly one row lights.
    expect(live()).toEqual(['ba'])
    for (const seat of ['qa', 'engineer', 'tester']) {
      expect(isAgentTurnActive(seat)).toBe(false)
    }
  })

  it('a roster the runtime cannot name keeps every face still', () => {
    // The behaviour #1814 shipped: rather than guessing a member, announce
    // nothing. An empty seat id resolves no row, so nothing animates.
    recordSeatRunningTurn({ seatId: '', turnId: TURN })

    expect(live()).toEqual([])
  })

  it('a mid-run handoff stands the outgoing participant down', () => {
    announce('ba')
    announce('tester')

    // Mode B: only one participant is active at a time. The previous speaker
    // must not stay lit while the new one animates.
    expect(live()).toEqual(['tester'])
    expect(isAgentTurnActive('ba')).toBe(false)
    expect(isAgentTurnActive('tester')).toBe(true)
  })

  it('the turn ending stands the participant down', () => {
    announce('ba')
    recordSeatTurnsFinished(TURN)

    expect(live()).toEqual([])
    expect(isAgentTurnActive('ba')).toBe(false)
  })

  it('one turn ending does not disturb a concurrent turn on the same seat', () => {
    announce('ba', 'turn-1')
    announce('tester', 'turn-2')
    expect(live()).toEqual(['ba', 'tester'])

    recordSeatTurnsFinished('turn-1')

    // A seat can run two turns concurrently on different conversations; closing
    // one must not switch the other's face off.
    expect(live()).toEqual(['tester'])
  })

  it('an empty seat announces nothing and lights nothing', () => {
    recordSeatRunningTurn({ seatId: '', turnId: TURN })

    expect(live()).toEqual([])
    expect(runningTurns(getTurnSnapshot())).toHaveLength(0)
  })

  it('a frame with no seat id at all announces nothing', () => {
    recordSeatRunningTurn({ turnId: TURN })

    expect(runningTurns(getTurnSnapshot())).toHaveLength(0)
  })

  it('a whitespace-only seat id is silence, not a participant', () => {
    recordSeatRunningTurn({ seatId: '   ', turnId: TURN })

    expect(runningTurns(getTurnSnapshot())).toHaveLength(0)
  })

  it('announcing the same participant twice is idempotent', () => {
    announce('ba')
    announce('ba')

    // A reconnect can replay a batch; a second frame must not invent a second
    // turn or leave a retiring frame behind.
    expect(runningTurns(getTurnSnapshot())).toHaveLength(1)
    expect(live()).toEqual(['ba'])
  })

  it('a participant turn is namespaced away from a server turn id', () => {
    expect(isSeatRunningTurnId(seatRunningTurnId(TURN, 'ba'))).toBe(true)
    expect(isSeatRunningTurnId(TURN)).toBe(false)
    expect(isSeatRunningTurnId('fanout:batch:alpha')).toBe(false)
  })

  it('a participant turn belongs to exactly one enclosing turn', () => {
    const mine = seatRunningTurnId('turn-1', 'ba')
    expect(isSeatRunningTurnFor(mine, 'turn-1')).toBe(true)
    expect(isSeatRunningTurnFor(mine, 'turn-2')).toBe(false)
    // And it is never mistaken for a server turn id.
    expect(isSeatRunningTurnFor(TURN, 'turn-1')).toBe(false)
  })

  it('a turn with no id still gets a stable participant turn', () => {
    recordSeatRunningTurn({ seatId: 'ba' })
    expect(live()).toEqual(['ba'])

    // Re-announcing with no id must land on the same turn, not a second one.
    recordSeatRunningTurn({ seatId: 'ba' })
    expect(runningTurns(getTurnSnapshot())).toHaveLength(1)
  })

  it('the pure frame list is exactly the retire-then-light pair', () => {
    const frames = seatTurnFrames({ seatId: 'ba', turnId: TURN })
    expect(frames).toHaveLength(1)
    expect(frames[0]).toEqual({
      kind: 'turn_started',
      turnId: seatRunningTurnId(TURN, 'ba'),
      agentId: 'ba',
    })
  })

  it('the frame list is empty for a nameless participant', () => {
    expect(seatTurnFrames({ seatId: '', turnId: TURN })).toEqual([])
    expect(seatTurnFrames({})).toEqual([])
  })

  

  it('does not retire the enclosing turn or its tool phase', () => {
    recordTurnFrameFor(TURN, 'codey')
    announce('ba')

    // The enclosing turn is the seat's own turn, not a participant turn, so an
    // announcement must leave it running — otherwise a Stop for the turn would
    // find nothing to cancel.
    expect(isAgentTurnActive('codey')).toBe(true)
    expect(isAgentTurnActive('ba')).toBe(true)
  })

  it('a fan-out leg on the same seat survives an announcement', () => {
    recordTurnFrameFor('fanout:batch:alpha', 'alpha')
    announce('ba')

    // Two different namespaces; neither may cancel the other, or a team that
    // fans out on one seat would darken the other's face.
    expect(live()).toEqual(['alpha', 'ba'])
  })
})

/** Register a plain server-shaped turn, so namespace separation can be asserted. */
function recordTurnFrameFor(turnId: string, agentId: string): void {
  recordTurnFrame({ kind: 'turn_started', turnId, agentId })
}