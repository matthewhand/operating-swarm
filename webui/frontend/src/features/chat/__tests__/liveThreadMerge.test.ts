/**
 * The merge rule a hydrate commits through, asserted as a function.
 *
 * `ChatPage.hydrateLiveTurn.test.tsx` proves the behaviour end to end through a
 * real mount and real SPA envelopes. This file pins the rule itself, because the
 * rule pulls in three directions and a change to any of them has to be caught
 * without a browser.
 *
 * The three inputs, and what each one is for:
 *
 *   - the BUCKET is per-conversation but has no notion of a turn finishing:
 *     `streaming` is never cleared on a socket that died mid-turn, so on its own
 *     it keeps a spinner alive forever.
 *   - the turn REGISTRY (`lib/agentTurns`) knows when a turn ends, and each entry
 *     records the conversation its bookend was observed in — the mux tags every
 *     `spa.frame` with the `conversationId` it was addressed to, and a chat's own
 *     socket knows the conversation it subscribed to.
 *   - an UNCONFIRMED USER ECHO is neither of those. It is a promise to the
 *     operator that their words have not reached the server and can be resent, and
 *     that stays true whatever the assistant is doing.
 *
 * The bucket and the registry each veto the other, and the registry is asked a
 * question about a CONVERSATION rather than a seat. The case that forces the
 * distinction is in `describe('the same seat, two conversations')` below: a seat
 * whose turn here finished while you were reading elsewhere, and which has already
 * started its next turn there.
 */
import { describe, expect, it } from 'vitest'
import {
  conversationTurnIsActive,
  isAssistantLiveRow,
  isUnconfirmedUserEcho,
  isWaitingQuestion,
  mergeLiveThreadRows,
} from '../liveThreadMerge'
import type { ChatMessage } from '../chatMessages'
import { isConversationTurnActive, type TurnSnapshot } from '../../../lib/agentTurns'

/** The conversation the transcript under test is a projection of. */
const CONV = 'conv-a'
/** A second conversation belonging to the SAME seat — the cross-talk case. */
const OTHER_CONV = 'conv-b'

const turn = (
  turnId: string,
  state: 'running' | 'finished',
  agentId: string,
  conversationId?: string,
) =>
  ({
    turnId,
    agentId,
    state,
    activeTool: null,
    ...(conversationId ? { conversationId } : {}),
  }) as never

const runningHere = { 'turn-1': turn('turn-1', 'running', 'codey', CONV) } as TurnSnapshot
const finishedHere = { 'turn-1': turn('turn-1', 'finished', 'codey', CONV) } as TurnSnapshot
const peerSeatRunning = { 'turn-9': turn('turn-9', 'running', 'stewie', CONV) } as TurnSnapshot

const row = (over: Partial<ChatMessage> & { key: string }): ChatMessage => ({
  role: 'assistant',
  text: '',
  streaming: false,
  ...over,
})

const live = row({ key: 'message-response-1', streaming: true, text: 'partial' })
const committed = row({ key: 'hist-0-user', role: 'user', text: 'a question' })
const lostSend = row({
  key: 'user-pending-1-1700000000000',
  role: 'user',
  text: 'never confirmed',
  sendFailed: true,
})
const awaitingReply = row({
  key: 'user-pending-2-1700000000001',
  role: 'user',
  text: 'sent, no answer yet',
  pending: true,
})

describe('which rows the database provably cannot hold', () => {
  it('splits them: a row of the live turn, and an echo nobody confirmed', () => {
    expect(isAssistantLiveRow(row({ key: 'a', streaming: true }))).toBe(true)
    expect(isUnconfirmedUserEcho(row({ key: 'b', role: 'user', pending: true }))).toBe(true)
    expect(isUnconfirmedUserEcho(row({ key: 'c', role: 'user', sendFailed: true }))).toBe(true)
  })

  it('counts nothing a committed transcript can produce', () => {
    expect(isAssistantLiveRow(committed)).toBe(false)
    expect(isUnconfirmedUserEcho(committed)).toBe(false)
    expect(isAssistantLiveRow(row({ key: 'd', streaming: false }))).toBe(false)
    expect(isUnconfirmedUserEcho(row({ key: 'd', role: 'user', pending: false }))).toBe(false)
    // `undefined` is not `true`: a row that never carried the flag is neither,
    // and a truthiness check would have said otherwise.
    const bare = { key: 'e' } as unknown as ChatMessage
    expect(isAssistantLiveRow(bare)).toBe(false)
    expect(isUnconfirmedUserEcho(bare)).toBe(false)
  })

  it('keeps the two halves from standing in for each other', () => {
    // An echo is retained on its own authority and must NOT stand in for a live
    // turn: a conversation holding one failed echo and nothing else is idle.
    expect(isUnconfirmedUserEcho(lostSend)).toBe(true)
    expect(isUnconfirmedUserEcho(awaitingReply)).toBe(true)
    expect(isAssistantLiveRow(lostSend)).toBe(false)
    expect(isAssistantLiveRow(awaitingReply)).toBe(false)
    expect(isAssistantLiveRow(live)).toBe(true)
    // An UNANSWERED question is part of the live turn even though it is not
    // streaming: the seat is waiting on the operator, and the card must come back.
    const asked = row({ key: 'question-q1', question: { id: 'q1' } as never, questionBlocking: true })
    expect(isWaitingQuestion(asked)).toBe(true)
    expect(isAssistantLiveRow(asked)).toBe(true)
    expect(isAssistantLiveRow(row({ key: 'q-answered', question: { id: 'q2' } as never, questionAnswered: true }))).toBe(
      false,
    )
    // An echo flag on a non-user row is not an echo of anything the operator typed.
    expect(isUnconfirmedUserEcho(row({ key: 'assistant-pending', pending: true }))).toBe(false)
  })
})

describe('the registry and the bucket each have a veto', () => {
  it('is active only when this bucket is live AND this seat is running HERE', () => {
    expect(conversationTurnIsActive([live], CONV, 'codey', runningHere)).toBe(true)
  })

  it('refuses on a registry turn for a DIFFERENT seat', () => {
    // The peer case. Stewie's turn is running in this conversation and this
    // transcript is Codey's: a seat match must not be satisfied by a peer.
    expect(conversationTurnIsActive([live], CONV, 'codey', peerSeatRunning)).toBe(false)
    // Even when the bucket IS live — which is what makes this the interesting
    // half: a live row plus somebody else's turn is still not this seat's turn.
    expect(conversationTurnIsActive([live], CONV, 'codey', runningHere)).toBe(true)
  })

  it('refuses when the turn has finished, however live the bucket still looks', () => {
    // Nothing clears `streaming` on a socket that closed mid-turn, so a finished
    // registry entry is the only thing that retires a stuck row.
    expect(conversationTurnIsActive([live], CONV, 'codey', finishedHere)).toBe(false)
  })

  it('refuses when the bucket holds nothing live, however busy the seat is', () => {
    // A seat running in ANOTHER conversation must not put a spinner here.
    expect(conversationTurnIsActive([committed], CONV, 'codey', runningHere)).toBe(false)
    expect(conversationTurnIsActive([], CONV, 'codey', runningHere)).toBe(false)
    expect(conversationTurnIsActive(undefined, CONV, 'codey', runningHere)).toBe(false)
    // An unconfirmed echo is not the live TURN, so it cannot make a bucket look
    // like one that is working.
    expect(conversationTurnIsActive([lostSend], CONV, 'codey', runningHere)).toBe(false)
  })

  it('refuses on a nameless face or a nameless conversation rather than matching anything', () => {
    expect(conversationTurnIsActive([live], CONV, '', runningHere)).toBe(false)
    expect(conversationTurnIsActive([live], CONV, null, runningHere)).toBe(false)
    expect(conversationTurnIsActive([live], '', 'codey', runningHere)).toBe(false)
    expect(conversationTurnIsActive([live], '   ', 'codey', runningHere)).toBe(false)
    expect(conversationTurnIsActive([live], null, 'codey', runningHere)).toBe(false)
  })

  it('refuses a turn the transport named no conversation for', () => {
    // Absence is not evidence. A registry entry with no provenance can still
    // light the rail and the header, and it can never claim a transcript.
    const unobserved = { 'turn-x': turn('turn-x', 'running', 'codey') } as TurnSnapshot
    expect(conversationTurnIsActive([live], CONV, 'codey', unobserved)).toBe(false)
    expect(isConversationTurnActive(CONV, 'codey', unobserved)).toBe(false)
  })
})

describe('the same seat, two conversations', () => {
  // The measured counterexample: conversation A left with a streaming row, A's
  // turn FINISHED while the operator was away, and the same bot started a turn in
  // B. Seat-level liveness is true, so a seat-scoped rule restores A's abandoned
  // row — a spinner whose turn is over and whose bookend has been delivered.
  const aFinishedBStarted = {
    'turn-a': turn('turn-a', 'finished', 'codey', CONV),
    'turn-b': turn('turn-b', 'running', 'codey', OTHER_CONV),
  } as TurnSnapshot

  it('does not treat the seat\'s turn in another conversation as this one', () => {
    expect(conversationTurnIsActive([live], CONV, 'codey', aFinishedBStarted)).toBe(false)
    expect(isConversationTurnActive(CONV, 'codey', aFinishedBStarted)).toBe(false)
    // …and the conversation that IS working still answers for itself.
    expect(isConversationTurnActive(OTHER_CONV, 'codey', aFinishedBStarted)).toBe(true)
    // Nothing is carried back into the finished conversation.
    expect(mergeLiveThreadRows([], [live], false)).toHaveLength(0)
  })

  it('needs the conversation AND the seat on the SAME entry', () => {
    // Two facts that are each true and together mean nothing: this seat is
    // running a turn over THERE, and another seat is running one in HERE.
    const crossed = {
      'turn-here': turn('turn-here', 'running', 'stewie', CONV),
      'turn-there': turn('turn-there', 'running', 'codey', OTHER_CONV),
    } as TurnSnapshot
    expect(isConversationTurnActive(CONV, 'codey', crossed)).toBe(false)
    expect(conversationTurnIsActive([live], CONV, 'codey', crossed)).toBe(false)
  })

  it('resolves the seat through its aliases, so a team member answers for its team', () => {
    const memberTurn = {
      'turn-m': turn('turn-m', 'running', 'team:demo-team#codey', CONV),
    } as TurnSnapshot
    expect(isConversationTurnActive(CONV, 'codey', memberTurn)).toBe(true)
    expect(isConversationTurnActive(CONV, 'team:demo-team#codey', memberTurn)).toBe(true)
    // A member turn does not answer for the team as a whole.
    expect(isConversationTurnActive(CONV, 'team:demo-team', memberTurn)).toBe(false)
    // …and the conversation still decides: the same member turn elsewhere does not.
    expect(isConversationTurnActive(OTHER_CONV, 'codey', memberTurn)).toBe(false)
  })
})

describe('merging a snapshot that cannot yet hold the rows it is missing', () => {
  it('appends the live rows after the canonical ones, keeping their identity', () => {
    const merged = mergeLiveThreadRows([committed], [committed, live], true)
    expect(merged.map((r) => r.key)).toEqual(['hist-0-user', 'message-response-1'])
    // Same object, so React reuses the mounted row: no lost focus, no re-run of
    // the tool-badge attach, no new bubble.
    expect(merged[1]).toBe(live)
  })

  it('keeps the tool cards and phase chrome that live on the carried row', () => {
    // A tool badge and a question card are properties of the streaming row, and
    // they are the reason the running indicator is worth preserving rather than
    // a bare "something is happening" line.
    const withTools = row({
      key: 'message-response-2',
      streaming: true,
      text: 'working',
      tools: [{ id: 'tool-1', name: 'read_file', status: 'running' } as never],
      question: { id: 'q1' } as never,
      questionBlocking: true,
    })
    const merged = mergeLiveThreadRows([committed], [withTools], true)
    expect(merged[1]).toBe(withTools)
    expect(merged[1].tools).toHaveLength(1)
    expect(merged[1].questionBlocking).toBe(true)
  })

  it('returns the snapshot ITSELF when there is nothing to carry', () => {
    // Same reference, so the common case cannot churn a keyed list: a hydrate
    // that has nothing live to preserve must be indistinguishable, to React, from
    // a hydrate that did not merge at all.
    const hydrated = [committed]
    expect(mergeLiveThreadRows(hydrated, undefined, true)).toBe(hydrated)
    expect(mergeLiveThreadRows(hydrated, [committed], true)).toBe(hydrated)
    expect(mergeLiveThreadRows(hydrated, [], true)).toBe(hydrated)
    // And when the turn is over, the snapshot wins outright — identity again.
    expect(mergeLiveThreadRows(hydrated, [committed, live], false)).toBe(hydrated)
    expect(mergeLiveThreadRows(hydrated, [], false)).toBe(hydrated)
  })

  it('never doubles a row the snapshot already carries', () => {
    // A reordered or replayed frame must not be able to double a turn. The normal
    // socket order makes this unreachable, which is exactly why it needs a test
    // rather than a comment.
    const hydrated = [committed, live]
    const merged = mergeLiveThreadRows(hydrated, [committed, live], true)
    expect(merged).toBe(hydrated)
    expect(merged.filter((r) => r.key === 'message-response-1')).toHaveLength(1)
  })

  it('does not invent a row: with no live row there is nothing to add', () => {
    const hydrated = [committed]
    expect(mergeLiveThreadRows(hydrated, [], true)).toBe(hydrated)
    // Nothing here fabricates an assistant reply; a hydrate of an empty snapshot
    // stays empty.
    expect(mergeLiveThreadRows([], [], true)).toEqual([])
  })
})

describe('an unconfirmed user echo outlives the turn it was sent into', () => {
  // The second measured counterexample. `turnIsRunning: false` is the ordinary
  // state of a quiet conversation, and gating the resend offer on the assistant
  // being busy deleted it there — the operator's unsent words, and the only
  // affordance for sending them again, simply gone.
  it('keeps a failed send while the conversation is idle', () => {
    const merged = mergeLiveThreadRows([], [lostSend], false)
    expect(merged).toHaveLength(1)
    expect(merged[0]).toBe(lostSend)
    expect(merged[0].sendFailed).toBe(true)
  })

  it('keeps it alongside committed history, in transcript order', () => {
    const merged = mergeLiveThreadRows([committed], [committed, lostSend], false)
    expect(merged.map((r) => r.key)).toEqual(['hist-0-user', lostSend.key])
  })

  it('keeps a send the server has not acknowledged yet, for the same reason', () => {
    const merged = mergeLiveThreadRows([], [awaitingReply], false)
    expect(merged.map((r) => r.key)).toEqual([awaitingReply.key])
  })

  it('identifies an echo by its row id, never by what it says', () => {
    // Two different sends of the same words are two rows with two ids. If the
    // merge matched on text, the snapshot's committed copy would retire BOTH
    // offers and the operator would lose the resend for the one that failed.
    const sameWords = row({
      key: 'user-pending-2-1700000000002',
      role: 'user',
      text: 'never confirmed',
      sendFailed: true,
    })
    const hydrated = [committed, row({ key: 'hist-1-user', role: 'user', text: 'never confirmed' })]
    const merged = mergeLiveThreadRows(hydrated, [lostSend, sameWords], false)
    expect(merged.map((r) => r.key)).toEqual([
      'hist-0-user',
      'hist-1-user',
      lostSend.key,
      sameWords.key,
    ])
  })

  it('does not double an echo the snapshot already carries', () => {
    const hydrated = [committed, lostSend]
    const merged = mergeLiveThreadRows(hydrated, [committed, lostSend], false)
    expect(merged).toBe(hydrated)
    expect(merged.filter((r) => r.key === lostSend.key)).toHaveLength(1)
  })

  it('still drops an echo the server acknowledged', () => {
    // Acknowledgement is the flags being cleared, not the words being repeated.
    const acknowledged = row({ key: 'user-1-1', role: 'user', text: 'hello' })
    expect(mergeLiveThreadRows([], [acknowledged], false)).toEqual([])
  })
})
