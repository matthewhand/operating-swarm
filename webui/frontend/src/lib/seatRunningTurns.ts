/**
 * #1978 — the participant a single-active turn is running, as a turn in the
 * registry the rail and the header already read.
 *
 * The problem, in one sentence: a single-active turn announces the *seat* it ran
 * on (`sdlc_handoff`, often empty for a `?team=` send), while the runtime
 * decides which graph node answers — so the client has exactly one candidate and
 * has to guess from the composer, which is how a forced-sequence graph animates
 * whichever face the operator happened to name last.
 *
 * The truth already arrives on the wire. The server emits one `seat_running`
 * frame carrying the graph **node id** from the SDK's `on_start` hook — before
 * that agent's first model call, so the face is animating while the first token
 * is still in flight — and a callee announces itself the same way, which is what
 * makes a mid-run handoff name the new speaker with no second mechanism.
 *
 * So this adds no liveness store, exactly as `fanOutLegTurns` added none: it
 * folds one frame into the registry both panes already resolve `isSeatWorking`
 * against. One predicate answers "is this seat running" everywhere, which is the
 * whole point — a second "am I animating" store is what produced the stale reads
 * and the avatar displacement earlier.
 *
 * ## Why the announcement is not a second `turn_started` for the same turn
 *
 * The server already emits `turn_started` for this turn, keyed on the seat. If
 * that frame were re-emitted per participant the registry would hold two turns
 * for one turn, and the turn-id-keyed paths — a row's stop button, the cancel
 * frame that names an exact `turn_id` — would see a turn the server cannot
 * cancel. So the participant gets its own namespaced turn id, and the
 * enclosing turn's bookends stay untouched.
 *
 * ## Only one participant, by construction
 *
 * Mode B's contract is "only **one** participant is active at a time". An
 * announcement therefore *retires* whatever participant was announced for the
 * same turn before lighting the new one. That is what stops a mid-run handoff
 * leaving the outgoing face lit until the whole turn ends — and it is why the
 * retirement is driven by the announcement rather than by a second frame kind.
 *
 * ## Silent when the runtime cannot name a participant
 *
 * A frame with no seat announces nothing, because an empty id resolves no row
 * and lights nothing while still reading as "the runtime chose something". The
 * behaviour #1814 shipped — a roster whose personas have no agreeing member id
 * keeps every face still rather than guessing — falls out of that for free.
 */

import {
  applyTurnFrame,
  getTurnSnapshot,
  recordTurnFrame,
  type TurnBookendFrame,
  type TurnSnapshot,
} from './agentTurns'

/** Namespace for turn ids minted from a participant announcement. Never a server id. */
export const SEAT_RUNNING_TURN_PREFIX = 'seat-running'

export interface SeatRunningFrame {
  /** The graph node / roster member id. Empty or absent announces nothing. */
  seatId?: string
  /** The seat the turn was opened on. Scopes the announcement; not animated. */
  agentId?: string
  /** The server's opaque turn id, when the client knows it. Namespaces the turn. */
  turnId?: string
}

/** True for a turn id this module minted, so callers can tell the two apart. */
export function isSeatRunningTurnId(turnId: string): boolean {
  return String(turnId || '').startsWith(`${SEAT_RUNNING_TURN_PREFIX}:`)
}

/**
 * The turn id for one participant announcement.
 *
 * Scoped by the enclosing turn id, so two turns of the same seat cannot collide,
 * and by the seat id, so the entry participant and a mid-run callee are
 * distinct turns. Both matter: without the first, a second turn of the same seat
 * would inherit the first one's still-running state.
 */
export function seatRunningTurnId(turnId: string, seatId: string): string {
  const scope = String(turnId || '').trim() || 'no-turn'
  return `${SEAT_RUNNING_TURN_PREFIX}:${scope}:${String(seatId || '').trim()}`
}

/** True when `turnId` is a participant turn belonging to the enclosing `turnId`. */
export function isSeatRunningTurnFor(turnId: string, enclosingTurnId: string): boolean {
  const scope = String(enclosingTurnId || '').trim() || 'no-turn'
  return String(turnId || '').startsWith(`${SEAT_RUNNING_TURN_PREFIX}:${scope}:`)
}

/**
 * The announcement's bookends: retire every other participant, then light this
 * one.
 *
 * Read against `snapshot` rather than the global registry, because the rail and
 * the header resolve the same question against two different snapshots (the
 * process-wide one and the page's own `agentTurns`). Passing the snapshot in is
 * what lets both readers get the same answer from one derivation.
 */
export function seatTurnFrames(
  frame: SeatRunningFrame,
  snapshot: TurnSnapshot = getTurnSnapshot(),
): TurnBookendFrame[] {
  const seatId = String(frame.seatId || '').trim()
  if (!seatId) return []
  const enclosing = String(frame.turnId || '').trim()
  const retiring: TurnBookendFrame[] = []
  for (const turn of Object.values(snapshot)) {
    if (
      turn.state === 'running' &&
      isSeatRunningTurnFor(turn.turnId, enclosing) &&
      turn.turnId !== seatRunningTurnId(enclosing, seatId)
    ) {
      retiring.push({ kind: 'turn_finished', turnId: turn.turnId, agentId: turn.agentId })
    }
  }
  retiring.push({
    kind: 'turn_started',
    turnId: seatRunningTurnId(enclosing, seatId),
    agentId: seatId,
  })
  return retiring
}

/** Fold one announcement into a snapshot. Pure; `prev` when nothing changes. */
export function applySeatRunningTurn(
  prev: TurnSnapshot,
  frame: SeatRunningFrame,
): TurnSnapshot {
  let next = prev
  for (const bookend of seatTurnFrames(frame, prev)) {
    next = applyTurnFrame(next, bookend)
  }
  return next
}

/**
 * The bookends that stand down every participant announced for one turn.
 *
 * Driven by the turn's own ``turn_finished``, which the server guarantees for
 * every turn (the same guarantee the tool-phase layer leans on). Without it a
 * face would stay lit for as long as the registry lives.
 *
 * Read against `snapshot`, for the same two-reader reason as
 * :func:`seatTurnFrames`.
 */
export function seatTurnsFinishedFrames(
  enclosingTurnId: string,
  snapshot: TurnSnapshot = getTurnSnapshot(),
): TurnBookendFrame[] {
  return Object.values(snapshot)
    .filter(
      (turn) =>
        turn.state === 'running' && isSeatRunningTurnFor(turn.turnId, enclosingTurnId),
    )
    .map((turn) => ({
      kind: 'turn_finished' as const,
      turnId: turn.turnId,
      agentId: turn.agentId,
    }))
}

/** Fold the stand-downs into a snapshot. Pure; `prev` when nothing changes. */
export function applySeatTurnsFinished(
  prev: TurnSnapshot,
  enclosingTurnId: string,
): TurnSnapshot {
  let next = prev
  for (const bookend of seatTurnsFinishedFrames(enclosingTurnId, prev)) {
    next = applyTurnFrame(next, bookend)
  }
  return next
}

/** Fold the stand-downs into the process-wide turn registry. */
export function recordSeatTurnsFinished(enclosingTurnId: string): void {
  for (const bookend of seatTurnsFinishedFrames(enclosingTurnId)) {
    recordTurnFrame(bookend)
  }
}

/** Fold one announcement into the process-wide turn registry. */
export function recordSeatRunningTurn(frame: SeatRunningFrame): void {
  for (const bookend of seatTurnFrames(frame)) {
    recordTurnFrame(bookend)
  }
}