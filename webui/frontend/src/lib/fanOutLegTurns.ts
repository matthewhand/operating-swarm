/**
 * #1979 — a roster fan-out leg, as a turn in the turn registry the rail and the
 * chat header already read.
 *
 * The problem, in one sentence: a fan-out turn registers ONE turn, not one per
 * member. For `target="all"` the server keeps `member_key` empty and emits a
 * single `turn_started` keyed on the seat (`swarm/consumers.py`), so
 * `isAgentTurnActive(memberId)` is false for every member for the whole batch and
 * both the sidepane and the header are blind to a fan-out that is visibly
 * running. The per-member truth exists — `team_roster_executor` emits a
 * `fan_out_leg` frame per leg, and `delegation_registry` keeps the same
 * `queued -> running -> done` trail durably — it just never reached the
 * registry the rail reads.
 *
 * So this does not add a liveness store. It *derives turn bookends from the leg
 * frames that already arrive* and hands them to the existing reducer, so:
 *
 * - the rail row lights per member through the `isSeatWorking` predicate it
 *   already has (and, with #1982's seat motion, the seat breathes too);
 * - the header's group ring lights per member through the same predicate
 *   (`ChatPage`'s `headerGroupMembers`);
 * - there is exactly one answer to "is this seat running", which is the whole
 *   point. A second "am I animating" store is what produced the 7-second stale
 *   read in #1866 and the 2.1-unit avatar displacement in #1863.
 *
 * ## Why a synthetic `turn_id`, and why namespaced
 *
 * `AgentTurn.agentId` is a free-form id and `TurnSnapshot` is keyed by turn id,
 * so a leg is a legitimate turn. The id is namespaced `fanout:<batch>:<leg>`
 * because the server's own ids are opaque and must never collide with one, and
 * because a leg id alone would be ambiguous across batches. Namespacing also
 * keeps the leg turns out of the paths that act on a turn by id: `activeTurnFor`
 * matches on an exact `agentId`, and a leg's `agentId` is a bare member id that
 * no team/remote seat id can equal — which is exactly what #1814 established by
 * deliberately not offering the seat half of a lock key.
 *
 * ## Status mapping
 *
 * `running` opens a turn; `done` / `error` / `cancelled` close it; `queued`
 * does nothing at all. Not "closes it" — a `queued` frame that arrived after a
 * `running` one (a reconnect replaying the batch, a re-announced leg) must not
 * switch the member off mid-flight. `normalizeFanOutStatus` is reused from
 * `lib/runningCards` so the leg-status vocabulary has exactly one definition
 * and a new server status cannot be read two ways.
 *
 * Nothing is invented from a terminal frame alone: `reduceTurnFrame` ignores a
 * `turn_finished` for a turn it has never seen running, so a leg whose `running`
 * frame was lost never leaves a phantom face behind.
 */

import {
  applyTurnFrame,
  getTurnSnapshot,
  recordTurnFrame,
  type TurnBookendFrame,
  type TurnSnapshot,
} from './agentTurns'
import { normalizeFanOutStatus } from './runningCards'

/** Namespace for turn ids minted from roster legs. Never a server id. */
export const FAN_OUT_TURN_PREFIX = 'fanout'

/** One `fan_out_leg` frame, as the dispatcher hands it over. */
export interface FanOutLegTurnFrame {
  /** The roster member id — `FanOutEvent.leg_id`. Bare, never a lock key. */
  legId: string
  batchId?: string
  conversationId?: string
  status: string
}

/** True for a turn id this module minted, so callers can tell the two apart. */
export function isFanOutTurnId(turnId: string): boolean {
  return String(turnId || '').startsWith(`${FAN_OUT_TURN_PREFIX}:`)
}

/**
 * The turn id for one leg of one batch.
 *
 * A missing batch id is a real case: a leg frame whose `batch_id` did not
 * arrive still has to be foldable, and the batch only ever exists to keep two
 * concurrently-announced legs apart.
 */
export function fanOutTurnId(batchId: string, legId: string, conversationId?: string): string {
  const batch = String(batchId || '').trim() || 'no-batch'
  const leg = String(legId || '').trim()
  return conversationId
    ? `${FAN_OUT_TURN_PREFIX}:${JSON.stringify([conversationId, batch, leg])}`
    : `${FAN_OUT_TURN_PREFIX}:${batch}:${leg}`
}

/**
 * The bookend frames one leg transition produces.
 *
 * Pure, and the reason this module exists as a separate file: the mapping from a
 * leg status to registry transitions is the part that has to be right, and it is
 * testable with no React and no socket.
 */
export function fanOutLegTurnFrames(frame: FanOutLegTurnFrame): TurnBookendFrame[] {
  const legId = String(frame.legId || '').trim()
  if (!legId) return []
  const status = normalizeFanOutStatus(frame.status)
  const turnId = fanOutTurnId(frame.batchId ?? '', legId, frame.conversationId)
  if (status === 'running') {
    return [{ kind: 'turn_started', turnId, agentId: legId }]
  }
  if (status === 'done' || status === 'error' || status === 'cancelled') {
    return [{ kind: 'turn_finished', turnId, agentId: legId }]
  }
  // `queued`: not live, and not a retraction either.
  return []
}

/** Fold a leg transition into a snapshot. Pure; `prev` on no change. */
export function applyFanOutLegTurn(
  prev: TurnSnapshot,
  frame: FanOutLegTurnFrame,
): TurnSnapshot {
  let next = prev
  for (const bookend of fanOutLegTurnFrames(frame)) {
    next = applyTurnFrame(next, bookend, frame.conversationId)
  }
  return next
}

/**
 * Fold a leg transition into the process-wide turn registry.
 *
 * This is the write the rail reads: `rowsRender` and `RailSections` both resolve
 * `isSeatWorking` against `{ ...getTurnSnapshot(), ...agentTurns }`, so one
 * record here lights the seat in every surface that already asks.
 */
export function recordFanOutLegTurn(frame: FanOutLegTurnFrame): TurnSnapshot {
  let snapshot = getTurnSnapshot()
  for (const bookend of fanOutLegTurnFrames(frame)) {
    snapshot = recordTurnFrame(bookend, frame.conversationId)
  }
  return snapshot
}