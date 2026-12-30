/**
 * #1979 — a roster fan-out leg must reach the turn registry the rail and the
 * header already read, with no second liveness store.
 *
 * A fan-out turn registers ONE turn: for `target="all"` the server leaves
 * `member_key` empty and emits a single `turn_started` keyed on the seat
 * (`swarm/consumers.py`), so `isAgentTurnActive(memberId)` was false for every
 * member for the whole batch and both panes were blind to a fan-out that was
 * visibly running. The per-leg truth already arrived as `fan_out_leg` frames;
 * this module is where they become turns.
 *
 * Pure module tests, no React and no socket, because the mapping from a leg
 * status to registry transitions is the part that has to be right. The wiring is
 * pinned separately by `useChatWsDispatcher.fanOutLegLiveness1979.test.tsx` and
 * the rail effect by `AgentSidebar.test.tsx`.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  applyFanOutLegTurn,
  fanOutLegTurnFrames,
  fanOutTurnId,
  isFanOutTurnId,
  recordFanOutLegTurn,
} from '../fanOutLegTurns'
import {
  getTurnSnapshot,
  isAgentTurnActive,
  isConversationTurnActive,
  resetTurnRegistry,
  runningTurns,
} from '../agentTurns'

const TEAM = 'research'

function leg(legId: string, status: string, batchId = 'batch-1') {
  return { legId, status, batchId }
}

/** Everything running in the registry, by agent id. */
function live(snapshot = getTurnSnapshot()): string[] {
  return runningTurns(snapshot)
    .map((turn) => turn.agentId)
    .sort()
}

describe('#1979 fan-out leg liveness', () => {
  beforeEach(() => {
    resetTurnRegistry()
  })

  it('attributes a member leg to the exact observing conversation', () => {
    const start = leg('ada', 'running')
    recordFanOutLegTurn({ ...start, conversationId: 'team:research' })
    recordFanOutLegTurn({ ...start, conversationId: 'team:design' })
    expect(isConversationTurnActive('team:research', 'ada')).toBe(true)
    expect(isConversationTurnActive('team:research', 'research')).toBe(false)
    expect(isConversationTurnActive('team:another', 'ada')).toBe(false)
    recordFanOutLegTurn({ ...start, status: 'done', conversationId: 'team:design' })
    expect(isConversationTurnActive('team:design', 'ada')).toBe(false)
    expect(isConversationTurnActive('team:research', 'ada')).toBe(true)
  })

  it('a running leg lights exactly one member, and not the team', () => {
    recordFanOutLegTurn(leg('ada', 'running'))
    expect(isAgentTurnActive('ada')).toBe(true)
    // The team seat itself must stay dark. #1814 deliberately does not offer
    // the seat half of a lock key for the same reason: painting the whole team
    // as working is how a five-member roster ends up with five spinners.
    expect(isAgentTurnActive(`team:${TEAM}`)).toBe(false)
    expect(isAgentTurnActive(TEAM)).toBe(false)
  })

  it('a fan-out of N running legs shows N running faces', () => {
    // The requirement is per leg, not per seat: one spinner implying a single
    // thing is happening is the dishonest reading.
    recordFanOutLegTurn(leg('ada', 'running'))
    recordFanOutLegTurn(leg('grace', 'running'))
    recordFanOutLegTurn(leg('turing', 'running'))
    expect(live()).toEqual(['ada', 'grace', 'turing'])
    expect(runningTurns(getTurnSnapshot())).toHaveLength(3)
  })

  it('done, error and cancelled each clear only their own member', () => {
    recordFanOutLegTurn(leg('ada', 'running'))
    recordFanOutLegTurn(leg('grace', 'running'))
    recordFanOutLegTurn(leg('turing', 'running'))

    recordFanOutLegTurn(leg('grace', 'done'))
    recordFanOutLegTurn(leg('turing', 'error'))
    expect(live()).toEqual(['ada'])

    recordFanOutLegTurn(leg('ada', 'cancelled'))
    expect(live()).toEqual([])
  })

  it('a cancelled leg leaves its siblings lit', () => {
    // The cancel path is per leg (`cancel_turn {leg_id}`), so the registry has
    // to be too — otherwise one Stop would blank the whole roster.
    recordFanOutLegTurn(leg('ada', 'running'))
    recordFanOutLegTurn(leg('grace', 'running'))
    recordFanOutLegTurn(leg('ada', 'cancelled'))
    expect(live()).toEqual(['grace'])
  })

  it('a fan-out with no running leg leaves the roster still', () => {
    recordFanOutLegTurn(leg('ada', 'queued'))
    recordFanOutLegTurn(leg('grace', 'queued'))
    expect(live()).toEqual([])
    expect(runningTurns(getTurnSnapshot())).toHaveLength(0)
  })

  it('a queued frame that arrives after running does not switch the member off', () => {
    // A reconnect replays the batch, and `applyFanOutLeg` already tolerates a
    // re-announced leg. Treating `queued` as a retraction would drop a live
    // member's face mid-flight, which is worse than the duplicate card it would
    // be avoiding.
    recordFanOutLegTurn(leg('ada', 'running'))
    recordFanOutLegTurn(leg('ada', 'queued'))
    expect(isAgentTurnActive('ada')).toBe(true)
  })

  it('a terminal frame with no running frame leaves no phantom face', () => {
    // Nothing is invented from a terminal frame alone. A leg whose `running`
    // frame was lost must not light up on the way out — and must certainly not
    // stay lit, since the turn it would have referred to never existed.
    recordFanOutLegTurn(leg('ada', 'done'))
    expect(live()).toEqual([])
  })

  it('a remote leg participates on the same terms as any other', () => {
    // Remote legs carry `leg_id` and an `href`; the `href` is for the card's
    // destination, and liveness keys off `leg_id` like everything else. A leg
    // with no id at all cannot be attributed, so it must change nothing.
    recordFanOutLegTurn(leg('worker-1', 'running'))
    expect(isAgentTurnActive('worker-1')).toBe(true)
    recordFanOutLegTurn({ legId: '', status: 'running', batchId: 'batch-1' })
    expect(runningTurns(getTurnSnapshot())).toHaveLength(1)
  })

  it('mints namespaced turn ids so a leg never collides with a server turn', () => {
    const id = fanOutTurnId('batch-1', 'ada')
    expect(isFanOutTurnId(id)).toBe(true)
    // A server turn id is opaque and must not be mistaken for a leg, and a leg
    // id must not be mistaken for a server turn: `activeTurnFor` acts on a turn
    // by id when the Stop button names it.
    expect(isFanOutTurnId('turn-123')).toBe(false)
    expect(id).not.toBe('turn-123')
    // Two batches of the same member are two distinct turns.
    expect(fanOutTurnId('batch-1', 'ada')).not.toBe(fanOutTurnId('batch-2', 'ada'))
    // A frame whose batch id never arrived is still foldable.
    expect(fanOutTurnId('', 'ada')).toContain('ada')
    expect(isFanOutTurnId(fanOutTurnId('', 'ada'))).toBe(true)
  })

  it('maps leg statuses onto bookends, reusing the one status vocabulary', () => {
    expect(fanOutLegTurnFrames(leg('ada', 'running'))).toEqual([
      { kind: 'turn_started', turnId: fanOutTurnId('batch-1', 'ada'), agentId: 'ada' },
    ])
    for (const terminal of ['done', 'error', 'cancelled']) {
      expect(fanOutLegTurnFrames(leg('ada', terminal))).toEqual([
        { kind: 'turn_finished', turnId: fanOutTurnId('batch-1', 'ada'), agentId: 'ada' },
      ])
    }
    expect(fanOutLegTurnFrames(leg('ada', 'queued'))).toEqual([])
    // The server also emits past-tense spellings; `normalizeFanOutStatus` is
    // the single definition of that vocabulary, so they must not open a turn.
    expect(fanOutLegTurnFrames(leg('ada', 'completed'))).toEqual([
      { kind: 'turn_finished', turnId: fanOutTurnId('batch-1', 'ada'), agentId: 'ada' },
    ])
    expect(fanOutLegTurnFrames({ legId: '   ', status: 'running' })).toEqual([])
  })

  it('re-delivering the same running frame does not multiply the turn', () => {
    // `applyFanOutLeg` tolerates a duplicate frame on a reconnect, so the
    // registry fold has to as well: two turns for one leg is two faces.
    recordFanOutLegTurn(leg('ada', 'running'))
    recordFanOutLegTurn(leg('ada', 'running'))
    expect(runningTurns(getTurnSnapshot())).toHaveLength(1)
  })

  it('the pure reducer and the global recorder agree', () => {
    // The header reads the page's own snapshot and the rail reads the global
    // one. If the two folds disagreed, the header would answer a different
    // question than the rail — which is the bug class, not a cosmetic split.
    const frames = [leg('ada', 'running'), leg('grace', 'running')]
    let local = {}
    for (const frame of frames) local = applyFanOutLegTurn(local, frame)
    for (const frame of frames) recordFanOutLegTurn(frame)
    expect(runningTurns(local as never).map((t) => t.agentId).sort()).toEqual(
      runningTurns(getTurnSnapshot()).map((t) => t.agentId).sort(),
    )
  })

  it('a member-targeted turn and a fan-out leg for the same member share one answer', () => {
    // Both write to the same registry, so `isAgentTurnActive` cannot report the
    // member idle while one of them is running.
    recordFanOutLegTurn(leg('ada', 'running'))
    expect(isAgentTurnActive('team:research#ada')).toBe(true)
    recordFanOutLegTurn(leg('ada', 'done'))
    expect(isAgentTurnActive('team:research#ada')).toBe(false)
  })
})