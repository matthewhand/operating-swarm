/**
 * #1902 — telling two chats with one agent apart.
 *
 * `railChatRows.ts` already made a chat its own rail row, so "two discussions
 * with one agent" is a shape the product has: several chat rows, all naming the
 * same `agentId`, differing only in `sessionId`. Nothing on screen distinguished
 * them. Every one of those rows drew the same face, so four parallel discussions
 * were four identical rows.
 *
 * The overlay is the fix, and this module is where the decision lives so no
 * surface can invent its own:
 *
 *   - **Only secondary instances carry it.** The FIRST chat for a seat is the
 *     plain face. A marker on every row marks nothing.
 *   - **It carries the index, not a bare `#`.** #1902 asked for a literal `#`
 *     and noted that four identical `#` faces are as indistinguishable as four
 *     plain ones. `#2`/`#3` costs the same to draw and answers "which one".
 *   - **It is not a durable handle.** The index is the chat's position in
 *     creation order among the seat's *live* chats, so closing the first chat
 *     renumbers the rest. That is a deliberate ceiling: a stable per-chat
 *     counter would need a durable store and nothing links to this by number
 *     yet, so a renumbering is a wrong "which one" answer rather than a wrong
 *     "how many" answer. Marked rather than hidden.
 *   - **A team seat never carries one.** A group chat shows several seats at
 *     once, legitimately; that is membership, not duplication. Conflating the
 *     two would put a discussion number on a face that is not a duplicate of
 *     anything.
 *   - **An unplaceable conversation carries nothing.** If the current
 *     conversation is not among the seat's chat rows, there is no index to
 *     state, and inventing one is the substitution this whole cluster refuses.
 *
 * A row's own id is the source of truth here, for `railChatRows`'s reason: a
 * record whose id and whose `agentId`/`sessionId` disagree is corrupt, not a
 * chat. Counting one would put a seat's only conversation at `#3`.
 */
import { parseRailChatRowId, type RailChatRow } from './railChatRows'

export interface SeatInstanceInput {
  /** The seat this conversation belongs to. Blank means nothing to number. */
  seatId?: string | null
  /** This conversation's id — a chat row's `sessionId`. */
  conversationId?: string | null
  /** Every chat row on this machine. Filtered to `seatId` here. */
  chatRows?: readonly RailChatRow[] | null
  /**
   * The seat's kind, when the page knows it. Only `'team'` changes the answer:
   * a team's face is its membership, so several visible seats are the product
   * working, not one seat duplicated.
   */
  kind?: string | null
}

export interface SeatInstancePlan {
  /** Usable chats for this seat. `0` when the seat is unknown. */
  total: number
  /** 1-based position in creation order, or `0` when unplaceable. */
  index: number
  /** True only for a numbered secondary instance. */
  secondary: boolean
  /** The overlay text (`#2`), or `null` for the plain face. */
  overlay: string | null
  /** Screen-reader text for the same fact, or `null` when there is none. */
  label: string | null
}

const NOTHING: SeatInstancePlan = {
  total: 0,
  index: 0,
  secondary: false,
  overlay: null,
  label: null,
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * One chat row's seat and session, or `''` for a row that is not a chat.
 *
 * The id is authoritative because `railChatRows` made it so; the fields are only
 * consulted when the row carries no parseable id, which a stored row always does.
 * A row whose fields contradict its id yields `''` rather than one of the two.
 */
function chatIdentity(row: unknown): { seatId: string; sessionId: string } {
  if (!row || typeof row !== 'object') return { seatId: '', sessionId: '' }
  const record = row as Partial<RailChatRow>
  const declaredSeat = trimmed(record.agentId)
  const declaredSession = trimmed(record.sessionId)
  const parsed = parseRailChatRowId(record.id)
  if (!parsed) return { seatId: declaredSeat, sessionId: declaredSession }
  if (declaredSeat && declaredSeat !== parsed.agentId) return { seatId: '', sessionId: '' }
  if (declaredSession && declaredSession !== parsed.sessionId) {
    return { seatId: '', sessionId: '' }
  }
  return { seatId: parsed.agentId, sessionId: parsed.sessionId }
}

/** One seat's usable chats, oldest first, with a total order so numbering is stable. */
function chatsForSeat(
  chatRows: readonly RailChatRow[] | null | undefined,
  seatId: string,
): Array<{ sessionId: string; createdAt: number }> {
  if (!Array.isArray(chatRows)) return []
  const rows: Array<{ sessionId: string; createdAt: number }> = []
  for (const candidate of chatRows) {
    const { seatId: rowSeat, sessionId } = chatIdentity(candidate)
    if (rowSeat !== seatId || !sessionId) continue
    const createdAt = Number.isFinite((candidate as RailChatRow)?.createdAt)
      ? ((candidate as RailChatRow).createdAt as number)
      : 0
    rows.push({ sessionId, createdAt })
  }
  return rows.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    // Same instant, two chats: order by id so the numbering is a function of the
    // data rather than of the sort's stability.
    return a.sessionId.localeCompare(b.sessionId)
  })
}

/**
 * Which discussion this conversation is, for one seat.
 *
 * Returns the plain face — `overlay: null` — for every case where a marker would
 * be decoration rather than information: an unknown seat, a team seat, a
 * conversation with no chat row, a seat with one chat, and the first chat itself.
 */
export function seatInstancePlan(input: SeatInstanceInput): SeatInstancePlan {
  const seatId = trimmed(input.seatId)
  const conversationId = trimmed(input.conversationId)
  if (!seatId || !conversationId) return NOTHING
  // Membership is not duplication. See the module note.
  if (trimmed(input.kind).toLowerCase() === 'team') return NOTHING

  const chats = chatsForSeat(input.chatRows, seatId)
  if (chats.length === 0) return NOTHING
  const total = chats.length
  const found = chats.findIndex((row) => row.sessionId === conversationId)
  if (found < 0) {
    // Not one of this seat's chats. No index to state, so nothing is drawn —
    // but the count is a fact about the seat and is still reported.
    return { ...NOTHING, total }
  }
  const index = found + 1
  if (total === 1 || index === 1) return { ...NOTHING, total, index }
  return {
    total,
    index,
    secondary: true,
    overlay: `#${index}`,
    label: `discussion ${index} of ${total}`,
  }
}
