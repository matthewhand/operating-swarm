/**
 * Hydrating a conversation must not throw away the turn it is in the middle of.
 *
 * What the operator reported: click away from an active chat and come back, and
 * the in-progress response indicators are gone. The rows the indicators are
 * mounted off were never lost by anything — they were OVERWRITTEN, by the
 * hydrate, with a database snapshot that cannot contain them.
 *
 * Why the snapshot cannot contain them
 * ------------------------------------
 * An assistant row is persisted when the turn finalises. Until then the only
 * record of a running turn is the client-side bucket in `ChatPage`'s `threads`
 * map: the streaming row the `assistant_start` frame minted, the tool cards
 * attached to it, the optimistic user echo. `hydrateThreadRows` reads committed
 * database rows, so hydrating is correct about history and silent about work in
 * flight. Replacing the bucket with it therefore deletes live state.
 *
 * What this module is, and deliberately is not
 * --------------------------------------------
 * It is a MERGE rule with one input that is not the row arrays: whether this
 * conversation's turn is still running, answered by the turn registry that
 * already owns that question (`lib/agentTurns` — the same store the rail avatar,
 * the chat header and the #1684 tool-phase badge read, fed by the whole-SPA tap
 * that keeps folding bookends for a conversation you have navigated away from).
 *
 * There is deliberately NO second is-running store here and NO flag that outlives
 * the registry. A second source of truth for "is this running" is a bug, not an
 * abstraction. The registry is the right owner because it already records the
 * conversation each bookend arrived in: the mux tags every `spa.frame` with the
 * `conversationId` it was addressed to, and a chat's own socket path knows the
 * conversation it subscribed to. So the question is asked of ONE registry entry
 * rather than inferred from a seat, and it needs THREE things to hold:
 *
 *   1. this conversation's own bucket held a row of the live TURN, and
 *   2. a running turn recorded against THIS conversation, and
 *   3. that same running turn belongs to this conversation's seat.
 *
 * Each of those is load-bearing, and the failures they rule out are different:
 *
 *   - a live row alone is not enough, because nothing retires `streaming` on a
 *     socket that closed mid-turn;
 *   - a running turn alone is not enough, because a peer conversation of the
 *     same seat is running something;
 *   - a running turn for this seat alone is not enough, and this is the case a
 *     seat-level check gets wrong in the field: a seat whose turn here has
 *     finished while you were reading another chat, and which has already begun
 *     its NEXT turn there. "This seat is busy" is true, and answering from it
 *     restores this conversation's abandoned streaming row — a spinner whose
 *     turn is over and whose bookend has already been delivered. Conversation 2
 *     and seat 3 must therefore hold on the SAME entry, which is what
 *     `isConversationTurnActive` asks; conjoining two separate lookups would
 *     fail in the same shape, since a running turn of this seat elsewhere plus a
 *     running turn of another seat here would satisfy it and mean nothing.
 *
 * An entry the transport gave no conversation for is not evidence about one, and
 * is never read as this conversation's own. There is no seat-only fallback: it
 * would restore exactly the false rows this rule exists to refuse.
 *
 * What is preserved, and on what authority
 * ----------------------------------------
 * Two independent classes of row, because two independent facts:
 *
 *   - ASSISTANT liveness — a row still streaming, and the projection around it
 *     (see `liveProjectionKeys`) — is preserved only while this conversation's
 *     own turn is running. Everything else in the snapshot wins, so a row that
 *     finished while you were away is not duplicated by the partial that
 *     preceded it.
 *   - an UNCONFIRMED USER ECHO — `pending`, or `sendFailed` after the grace
 *     watchdog gave up — is a promise made to the operator, not a phase of a
 *     turn. It is retained whatever the assistant is doing, because the two are
 *     separate lifecycle facts: "your words have not reached the server, resend
 *     is available" stays true after the turn ends, and gating it on assistant
 *     liveness silently deleted the resend offer from an idle conversation.
 *
 * Echoes are matched to the snapshot by ROW IDENTITY (`key`), never by their
 * text: the acknowledgement of an echo is the server clearing its flags, and
 * comparing words would let one message's text retire another's resend offer.
 */
import { getTurnSnapshot, isConversationTurnActive, type TurnSnapshot } from '../../lib/agentTurns'
import { containerOf } from './responseSlots'
import type { ChatMessage } from './chatMessages'

/**
 * A row of the live TURN — the assistant side, which a turn being in flight
 * governs.
 *
 * An UNANSWERED blocking question counts, and for a reason of its own: a
 * question card is deliberately not a streaming row — the seat is waiting on the
 * OPERATOR, not the other way round, and eye-dots on a card would misreport that
 * — so without this, returning to a conversation whose question is still on
 * screen would drop the card: the hydrate has no such row to give back, and the
 * operator loses a decision they never made.
 *
 * A user echo deliberately does NOT count here. It is retained on its own
 * authority (`isUnconfirmedUserEcho`), and letting it stand in for a live turn
 * would let a conversation that holds one failed echo and nothing else look
 * like a conversation in which work is happening.
 */
export function isAssistantLiveRow(row: ChatMessage): boolean {
  return row.streaming === true || isWaitingQuestion(row)
}

/**
 * An echo of something the server has never acknowledged — the rows a
 * committed-transcript read cannot produce, and the rows whose loss is the
 * operator losing an action rather than an animation.
 *
 * `pending` is the optimistic row between pressing Send and the server's
 * `user_echo`; `sendFailed` is that same row after the grace watchdog declared
 * the send lost, which is what puts the resend affordance on it. Both name a row
 * the database cannot hold, because neither has been committed anywhere.
 *
 * `role: 'user'` is required, not decoration: these flags describe a local
 * optimistic row, and an assistant row that happened to carry one would be
 * resurrected as a resend offer for text the operator never typed.
 */
export function isUnconfirmedUserEcho(row: ChatMessage): boolean {
  return row.role === 'user' && (row.pending === true || row.sendFailed === true)
}

/**
 * Every row the committed transcript provably cannot hold, split in two — a row
 * of the live turn, and an echo the server never confirmed — because they are
 * retained under DIFFERENT conditions and a union of them invites exactly the
 * mistake this correction removed: treating a failed send as evidence that a turn
 * is running. Callers ask for the half they mean.
 */

/** A blocking question the operator has not answered yet. */
export function isWaitingQuestion(row: ChatMessage): boolean {
  return Boolean(row.question) && row.questionAnswered !== true
}

/**
 * The rows belonging to a turn still in flight, as a set of keys.
 *
 * `isAssistantLiveRow` decides ONE row. This decides the PROJECTION: an assistant
 * message can be several bubbles (`features/chat/responseSlots`), and the frozen
 * ones — the text said before a question, and the question card itself — are not
 * live on their own account, yet they belong to the same turn as a slot that is.
 * Losing them on a hydrate would leave the operator with a reply bubble whose
 * question has vanished from under it, which is the same class of loss as losing
 * the live row.
 *
 * So every row sharing a CONTAINER with a live row is carried as well. Containers
 * come from the rows themselves (`containerOf`), and a hydrated history row's
 * container is its own key, so committed history can never be pulled in here. A
 * user echo has no container of its own to share, which is why the projection
 * needs no echo special-case.
 */
function liveProjectionKeys(rows: ChatMessage[]): Set<string> {
  const live = new Set(rows.filter(isAssistantLiveRow).map((row) => row.key))
  const containers = new Set(
    rows.filter((row) => live.has(row.key)).map((row) => containerOf(row)),
  )
  if (containers.size === 0) return live
  for (const row of rows) {
    if (containers.has(containerOf(row))) live.add(row.key)
  }
  return live
}

/**
 * Whether this conversation's own bookkeeping says work is still in flight.
 *
 * `previous` is the bucket as it stood before this hydrate replaced it.
 * `conversationId` is the SERVER-minted conversation this bucket is a projection
 * of — not the bucket key, which under `?session=` and `newChatPerTask` is a
 * composite the socket never sees — and `faceAgentId` is the seat whose face this
 * conversation speaks with, the same id the chat header resolves "is this seat
 * working" from.
 *
 * Defaults to the shared registry, which is the right default for the one caller
 * that runs at hydrate-commit time; the parameter exists so the rule can be
 * asserted against a fixed snapshot rather than against whatever the socket
 * happened to deliver.
 */
export function conversationTurnIsActive(
  previous: ChatMessage[] | undefined,
  conversationId: string | null | undefined,
  faceAgentId: string | null | undefined,
  snapshot: TurnSnapshot = getTurnSnapshot(),
): boolean {
  if (!previous || !previous.some(isAssistantLiveRow)) return false
  return isConversationTurnActive(conversationId, faceAgentId, snapshot)
}

/**
 * The database's rows, plus the rows it cannot hold.
 *
 * Returns `hydrated` ITSELF — same reference — whenever there is nothing to add,
 * so the overwhelmingly common case costs no allocation, produces no new array
 * identity for React to reconcile, and cannot be mistaken for a change.
 *
 * Surviving rows keep their object identity and therefore their key, so a row
 * that survives a hydrate is the same row React already had mounted: no
 * re-render of the bubble, no lost focus, no lost text selection, no re-run of
 * the tool badge attach. A row whose key the snapshot happens to carry is
 * dropped rather than duplicated, which is the belt to the registry's braces — it
 * cannot happen through the normal frame order (a `turn_finished` always follows
 * its `assistant_final` on the same socket) but a reordered or replayed frame
 * must not be able to double a turn either.
 *
 * `turnIsRunning` gates the ASSISTANT side only. An unconfirmed user echo is
 * carried either way: it is the operator's unsent words, and no amount of what
 * the assistant is doing retires them.
 */
const EMPTY_KEYS: ReadonlySet<string> = new Set<string>()

export function mergeLiveThreadRows(
  hydrated: ChatMessage[],
  previous: ChatMessage[] | undefined,
  turnIsRunning: boolean,
): ChatMessage[] {
  if (!previous || previous.length === 0) return hydrated
  const seen = new Set(hydrated.map((row) => row.key))
  const projection = turnIsRunning ? liveProjectionKeys(previous) : EMPTY_KEYS
  const carry: ChatMessage[] = []
  for (const row of previous) {
    if (seen.has(row.key)) continue
    if (projection.has(row.key) || isUnconfirmedUserEcho(row)) carry.push(row)
  }
  if (carry.length === 0) return hydrated
  return [...hydrated, ...carry]
}