/**
 * One backend container, more than one bubble: the transcript's reply-slot
 * projection.
 *
 * The defect this exists for
 * --------------------------
 * Operator feedback: "TrueForge five-option question works, but response animation
 * reuses question speech bubble; subsequent question options inert."
 *
 * Read from the wire rather than guessed
 * -------------------------------------
 * The server mints ONE assistant container per turn — `message-response-<uuid>` —
 * and streams every piece of that turn into it (`consumers.py::_run_chat_turn_body`
 * sends the container, `stubs_mixin.respond_with_blueprint` appends each
 * `_oob_append_html` into it, and the final replaces it with the whole turn). An
 * `ask_user` pause does NOT end that turn: `elicit_user_question` awaits a
 * `question_answer` frame inside the same run, so the reply after the answer comes
 * back on the SAME container id.
 *
 * Row identity in the transcript WAS container identity. So the chat did the only
 * thing it could: it grafted the question onto the row the reply was still going to
 * arrive in, and the reply animated inside the question's own bubble.
 *
 * Why this is fixable without touching the protocol
 * -------------------------------------------------
 * Nothing in the protocol says a container is one bubble. It says a container is
 * one MESSAGE — one canonical `ChatMessage` row, one owner, one final. The
 * transcript is a projection of that message, and a projection may be one-to-many:
 *
 *   slice 1   the text said before the question  (frozen, keeps its own text)
 *   question  the question, as its own historical row
 *   slice 2   the reply after the answer         (a fresh response slot)
 *
 * All three rows carry the same `containerId`, so the backend still owns exactly
 * one message and still sends exactly one final. The split is derived from the rows
 * themselves: no second conversation store, no parallel row array, no new liveness
 * flag — and `liveThreadMerge` keeps working unchanged, because a slot IS a row.
 *
 * The rules, in one place
 * ----------------------
 * - `containerOf` — the backend container a row belongs to. Absent means the row's
 *   own key, which is what every row minted before this module had, so nothing
 *   changes for them.
 * - a QUESTION row is never a slice. It is the boundary between two slices, and it
 *   records the container it interrupted so the answer can find it again.
 * - the OPEN slice for a container is its last non-question row, and only while no
 *   question row for that container follows it. That is what "sealed" means here:
 *   nothing extra to store, because a question in the transcript IS the seal.
 * - a cumulative final is SPLIT, not copied: the text the earlier slices already
 *   show is the head, and the last slice receives the remainder.
 */
import type { DecisionQuestion } from '../../lib/decisionQuestion'
import type { ChatMessage } from './chatMessages'

/**
 * Key prefix of a slot that has no container yet.
 *
 * Minted at Send, before the server names the container, so the pre-first-token
 * window has a row the indicator can live on. `assistant_start` adopts it (see
 * {@link adoptOpenSlot}) instead of appending a second row.
 */
export const OPEN_SLOT_PREFIX = 'slot-open-'

/** The backend container a visual row belongs to. */
export function containerOf(row: ChatMessage): string {
  return row.containerId || row.key
}

/** A row that carries a question rather than a reply. */
export function isQuestionRow(row: ChatMessage): boolean {
  return Boolean(row.question || row.agentQuestion)
}

/**
 * The payloads an ASSISTANT row is real content by, prose or no prose.
 *
 * This is one registry, not two predicates, because the question it answers is
 * one question: "if this row's `text` were empty, would the transcript still
 * paint something?" `isBareRow` is the negation of that, so a field cannot be
 * half-registered — the earlier split between "content" and "text-less content"
 * is exactly how a card became droppable without anybody deciding it should be.
 *
 * The text-less entries are not decoration. Each is a branch `ChatMessageList`
 * takes for a row whose `text` is empty, so a row carrying only one of them
 * already renders as something other than an empty bubble:
 *
 * | field             | painted as                                         | renderer branch            |
 * | ----------------- | -------------------------------------------------- | -------------------------- |
 * | `subagentFanOut`  | `SubagentFanOutBlock`                              | ChatMessageList.tsx:729    |
 * | `subagentLifecycle` | `SubagentLifecycleLine`                           | ChatMessageList.tsx        |
 * | `teammateTask`    | `TeammateTaskCard`                                 | ChatMessageList.tsx:736    |
 * | `prOpened`        | the PR-opened card (REQ-71)                        | ChatMessageList.tsx:750    |
 * | `asTool`          | the delegated-action card (REQ-156)                | ChatMessageList.tsx:778    |
 * | `kind`            | `SystemPreloadPill` (`prior_history`)              | ChatMessageList.tsx:825    |
 * | `reactionOnly`    | `MessageReactionPills`, standing in for the prose  | ChatMessageList.tsx:1222   |
 * | `reactions`       | `MessageReactionPills`, beside whatever prose there is | ChatMessageList.tsx:1335 |
 *
 * `fatalConfigError` is here for a different reason: it is a FLAG, and
 * `lib/cliSessionRecovery.ts` treats the flag itself as sufficient
 * (`isFatalConfigErrorMessage` returns on `fatalConfigError === true` before it
 * ever reads the copy). A row the server flagged but wrote no prose for is
 * therefore the exact row whose recovery banner depends on the flag surviving.
 *
 * `tools`, `rawResponse`, `persona`, `question` and `agentQuestion` complete the
 * list. They were honoured before this registry existed; naming them here is what
 * lets the anti-drift test treat the list as complete instead of partial.
 *
 * Deliberately NOT here: `rateLimit` and `carriedSummary`. Both are painted only
 * inside `if (isStatusRole(message.role))` (ChatMessageList.tsx:854 onwards), so
 * an assistant row carrying one paints nothing. Listing them would keep a row the
 * operator cannot see.
 *
 * MAINTENANCE: this list mirrors `ChatMessageList`'s branches.
 * `__tests__/responseSlots.textlessContent.test.ts` fails if a declared
 * `ChatMessage` field is neither listed here nor named as non-content, so the
 * drift is reported by a test rather than by a screenshot of a vanished card.
 */
export const ROW_CONTENT_FIELDS = [
  // prose-adjacent: honoured by the old predicate, named here for completeness
  'rawResponse',
  'tools',
  'question',
  'agentQuestion',
  // painted INSTEAD of prose
  'subagentFanOut',
  'subagentLifecycle',
  'teammateTask',
  'prOpened',
  'asTool',
  'kind',
  'reactionOnly',
  'reactions',
  // Saved team results render their own outcome list, even without prose.
  'teamRun',
  // external task receipt (PR #2165)
  'externalTask',
  // a flag the recovery owner reads without reading the copy
  'fatalConfigError',
] as const satisfies readonly (keyof ChatMessage)[]

/** Does this row carry something the transcript paints, whatever its prose says? */
export function hasRowContent(row: ChatMessage): boolean {
  if (row.kind === 'prior_history') return true
  if (row.reactionOnly) return true
  if ((row.reactions ?? []).length > 0) return true
  if (row.fatalConfigError === true) return true
  if (row.prOpened) return true
  if (row.teammateTask) return true
  if (row.subagentFanOut) return true
  if (row.subagentLifecycle) return true
  if (row.asTool) return true
  if (row.teamRun) return true
  if (row.externalTask) return true
  if (row.rawResponse) return true
  if ((row.tools ?? []).length > 0) return true
  if (isQuestionRow(row)) return true
  return false
}

/**
 * An assistant row with nothing written in it yet: a slot, not a reply.
 *
 * "Nothing" is the absence of prose AND of everything the row would otherwise be
 * rendered as — see {@link hasRowContent}. Dropping a slot is the point: an empty
 * bubble above a question card is chrome for nothing. Dropping a row that carries
 * an error flag, an action card or tool chrome would hide the only thing the
 * operator has to act on, which is why this predicate is a conjunction of
 * absences rather than a length test.
 *
 * The drop this gates is only ever allowed to remove chrome for nothing, and
 * "nothing" has to mean what the RENDERER means by it — not "no prose".
 * `ChatMessageBubble` decides that with `hasSupplementalContent`, and
 * `ChatMessageList` never sets it for an assistant row, so the two rules have
 * to agree here or the transcript lies in whichever direction they disagree:
 *
 * - A row carrying structured content has something to SHOW even when it has
 *   nothing to say, and dropping it would take the operator's emoji reaction,
 *   the PR/teammate/delegated-action card or their CLI recovery affordance with
 *   it. The bubble that was never there was the only thing that could have gone.
 * - `persona` is not content on its own. Provenance is worth keeping on a row
 *   that streamed something, and there the prose already keeps it; a row with
 *   NO text and nothing but a persona renders one literal string —
 *   `ChatMessageBubble` prints `(empty response)` under it. That is the exact
 *   shape this drop exists to prevent: an empty bubble above the card. So
 *   provenance keeps a row that has prose, and never rescues one that has none.
 *
 * `rawResponse` and `tools` DO keep a text-empty row, and correctly: the first
 * exposes the unstripped terminal output through the row actions, the second
 * renders a tool badge. Both are content a reader can act on.
 */
function isBareRow(row: ChatMessage): boolean {
  return !row.text.trim() && !hasRowContent(row)
}

/** A slot the server has not named a container for yet. */
export function isUnboundSlot(row: ChatMessage): boolean {
  return (
    row.role === 'assistant' &&
    row.streaming === true &&
    !row.containerId &&
    !row.text.trim() &&
    !isQuestionRow(row)
  )
}

/** The newest row that carries reply text rather than a question. */
export function lastSliceIndex(rows: ChatMessage[]): number {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!
    if (row.role === 'assistant' && !isQuestionRow(row)) return index
  }
  return -1
}

/** The newest assistant row, whatever state it is in. */
export function lastAssistantIndex(rows: ChatMessage[]): number {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]?.role === 'assistant') return index
  }
  return -1
}

/**
 * The open slice of `containerId`, or `-1`.
 *
 * An empty `containerId` asks for the slot that has no container yet — the
 * optimistic row, which belongs to nobody until `assistant_start` names it.
 */
export function openSlotIndex(rows: ChatMessage[], containerId: string): number {
  let found = -1
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!
    if (isQuestionRow(row)) continue
    if (containerId ? containerOf(row) === containerId : isUnboundSlot(row)) {
      found = index
    }
  }
  // A question for this container closes the slice above it: everything the run
  // says next belongs to the slot the ANSWER opens, not to the one the question
  // interrupted. Deriving the seal from the transcript is what keeps this a
  // projection rather than a store — there is no flag to fall out of sync with the
  // rows it describes.
  if (found !== -1 && containerId) {
    for (let index = found + 1; index < rows.length; index += 1) {
      const row = rows[index]!
      if (isQuestionRow(row) && containerOf(row) === containerId) return -1
    }
  }
  return found
}

/** A slot waiting for its container, by key. */
export function openSlotKey(counter: number, stamp: number): string {
  return `${OPEN_SLOT_PREFIX}${counter}-${stamp}`
}

/**
 * The key for a NEW slice of `containerId`.
 *
 * The first slice keeps the container id as its key — that is what every row has
 * always been addressed by — and later slices are suffixed, so a slice can never
 * collide with another container that happens to share the id's prefix.
 */
export function nextSliceKey(rows: ChatMessage[], containerId: string): string {
  const taken = rows.some(
    (row) => !isQuestionRow(row) && containerOf(row) === containerId,
  )
  if (!taken) return containerId
  let slice = 2
  while (rows.some((row) => row.key === `${containerId}~${slice}`)) slice += 1
  return `${containerId}~${slice}`
}

/** Bind an optimistic slot to the container the server just opened. */
export function adoptOpenSlot(rows: ChatMessage[], containerId: string): ChatMessage[] {
  const index = openSlotIndex(rows, '')
  if (index === -1) return rows
  return rows.map((row, at) =>
    at === index ? { ...row, key: containerId, containerId } : row,
  )
}

/** Open a container: adopt the optimistic slot, keep a live slice, else append. */
export function openContainerSlot(
  rows: ChatMessage[],
  containerId: string,
  ts: string,
): ChatMessage[] {
  if (openSlotIndex(rows, '') !== -1) return adoptOpenSlot(rows, containerId)
  if (openSlotIndex(rows, containerId) !== -1) return rows
  return [
    ...rows,
    {
      key: containerId,
      containerId,
      role: 'assistant',
      text: '',
      streaming: true,
      ts,
    } satisfies ChatMessage,
  ]
}

/** Append a chunk to the open slice of its container, opening one if needed. */
export function appendChunk(
  rows: ChatMessage[],
  containerId: string,
  text: string,
  ts: string,
): ChatMessage[] {
  const index = openSlotIndex(rows, containerId)
  if (index !== -1) {
    return rows.map((row, at) => (at === index ? { ...row, text: row.text + text } : row))
  }
  return [
    ...rows,
    {
      key: nextSliceKey(rows, containerId),
      containerId,
      role: 'assistant',
      text,
      streaming: true,
      ts,
    } satisfies ChatMessage,
  ]
}

/**
 * The text a cumulative final contributes to its LAST slice.
 *
 * A final carries the whole container, so handing it to the last slice verbatim
 * would reprint the text the earlier slices already show. The head is what those
 * slices hold; when the final continues it, the remainder is this slice's share.
 *
 * When it does NOT continue the head — a replayed chunk doubled a slice, a lost
 * chunk left a gap — there is no sound split, so the final is used whole: the
 * server is the authority on what the message says, and the failure mode is a
 * repeated sentence rather than a silently truncated reply.
 */
export function projectFinalText(
  rows: ChatMessage[],
  finalText: string,
  containerId: string,
  openIndex: number,
): string {
  // The head is what the slices ABOVE the open one are showing. The open slice's
  // own accumulated text is part of what the final carries and must be replaced by
  // it, not subtracted from it — including it here would make the head equal the
  // final and blank the reply.
  const head = rows
    .map((row, index) => ({ row, index }))
    .filter(
      ({ row, index }) =>
        index !== openIndex && !isQuestionRow(row) && containerOf(row) === containerId,
    )
    .map(({ row }) => row.text)
    .join('')
  if (!head) return finalText
  return finalText.startsWith(head) ? finalText.slice(head.length) : finalText
}

/**
 * Close the turn: the last slice takes the final's share and stops streaming.
 *
 * The earlier slices keep the text they were showing. `extra` is the payload the
 * single-container case already wrote onto its row (attribution, raw response, a
 * question fence); a field it does not name must not erase what the row already
 * established.
 */
/** Finalize a typed execution failure as timeline chrome, not a bot reply. */
export function finalizeTransportError(
  rows: ChatMessage[], containerId: string, text: string, ts: string,
  replyLink?: ChatMessage['replyLink'],
): ChatMessage[] {
  if (rows.some(row => row.key === containerId && row.kind === 'transport_error')) return rows
  const adopted = rows.some(row => containerOf(row) === containerId)
    ? rows : adoptOpenSlot(rows, containerId)
  const link = replyLink ?? adopted.find(row => containerOf(row) === containerId)?.replyLink
  // Keep actual structured tool/question/receipt cards; remove only the
  // response prose and stop the streaming placeholder on this failed turn.
  const next = adopted.filter(row => containerOf(row) !== containerId ||
      isQuestionRow(row) || row.tools?.length || row.externalTask || row.asTool || row.teamRun)
    .map(row => containerOf(row) === containerId ? {
      ...row, key: row.key === containerId ? `${containerId}~activity` : row.key,
      text: '', streaming: false,
    } : row)
  return [...next, { key: containerId, role: 'status', kind: 'transport_error',
    text, ts, streaming: false, responseError: true, replyLink: link }]
}

export function finalizeContainer(
  rows: ChatMessage[],
  containerId: string,
  finalText: string,
  ts: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage[] {
  let index = openSlotIndex(rows, containerId)
  let next = rows
  if (index === -1) {
    /* No open slice for this container.
     *
     * An UNBOUND slot is this container's, not a stray: `submitUserText` opened it
     * for exactly this turn and the server may finalise a turn without ever sending
     * a separate `assistant_start` (the mux delivers only the replacement partial).
     * Leaving it streaming would pin the turn open forever — no stop, no publish, no
     * composer release — so it is adopted here, exactly as `assistant_start` adopts
     * it, and the final lands in the slot the operator was already watching.
     */
    if (openSlotIndex(rows, '') !== -1) {
      next = adoptOpenSlot(rows, containerId)
      index = openSlotIndex(next, containerId)
    }
  }
  const projected = projectFinalText(rows, finalText, containerId, index)
  if (index === -1) {
    return [
      ...next,
      {
        key: nextSliceKey(next, containerId),
        containerId,
        role: 'assistant',
        text: projected,
        streaming: false,
        ts,
        ...extra,
      } satisfies ChatMessage,
    ]
  }
  rows = next
  return rows.map((row, at) => {
    if (at !== index) return row
    const merged: ChatMessage = { ...row, ...extra, text: projected, streaming: false }
    return {
      ...merged,
      rawResponse: merged.rawResponse ?? row.rawResponse,
      question: merged.question ?? row.question,
      questionBlocking: merged.questionBlocking ?? row.questionBlocking,
    }
  })
}

function sameChoices(a: string[] | undefined, b: string[]): boolean {
  if (!a || a.length !== b.length) return false
  return a.every((choice, index) => choice === b[index])
}

/**
 * Whether this frame is a question already on screen.
 *
 * A redelivered frame — a reconnect replay, a reconnect that re-opens the paused
 * run — must not add a second card, and must not resurrect one already answered.
 * Identity is the id AND the payload: `ask_user` numbers its questions per run, so
 * the SAME id can legitimately arrive again in a later run with a different
 * question, and that one is a new card rather than a replay. Comparing the payload
 * is what tells the two apart.
 *
 * The run itself IS on the wire — `turn_started` carries `turn_id`, and the
 * transport tags the frame with the conversation it is for — but neither reaches
 * this function: it is handed rows, and a transcript row records the container a
 * message is a slice of, not the turn that is writing it. So the run is read off
 * the rows instead, by the rule below, rather than claimed to be unavailable.
 */
export function isReplayOfQuestion(rows: ChatMessage[], question: DecisionQuestion): boolean {
  for (let at = 0; at < rows.length; at += 1) {
    const row = rows[at]!
    const asked = row.question
    if (!asked || asked.id !== question.id) continue
    if (question.managed) return true
    if (asked.ask !== question.ask || !sameChoices(asked.choices, question.choices)) continue
    // Same id, same words. Whether that is the SAME question depends on whether its
    // run is still the current one, and the transcript already knows: a different
    // container appearing after this card means another turn has started since, so
    // the card belongs to a run that is over and the frame is a new question that
    // happens to repeat it. Without that, two runs asking `q1` with byte-identical
    // wording would collapse into one card.
    const cardContainer = containerOf(row)
    const newerRun = rows
      .slice(at + 1)
      .some((later) => !isQuestionRow(later) && containerOf(later) !== cardContainer)
    if (!newerRun) return true
  }
  return false
}

/** A question-row key no other row in this transcript uses. */
function uniqueQuestionKey(rows: ChatMessage[], questionId: string): string {
  const base = `question-${questionId}`
  if (!rows.some((row) => row.key === base)) return base
  let suffix = 2
  while (rows.some((row) => row.key === `${base}-${suffix}`)) suffix += 1
  return `${base}-${suffix}`
}

/**
 * Attach a blocking question as its own historical row.
 *
 * The row it interrupts is sealed — `streaming: false`, so the eye-dots and the stop
 * slot leave it — or dropped when it holds nothing at all, which is the ordinary
 * case for a remote seat that asked before writing a word: an empty bubble above
 * the card would be chrome for nothing. Text, tools and provenance on that row are
 * never dropped, so a turn that streamed before asking keeps what it streamed.
 *
 * The question row records the container it interrupted. That is the correlation
 * the answer needs: {@link answerQuestion} reopens the reply slot on exactly that
 * container, so the run's continuation lands in a bubble the question never owned.
 */
export function attachQuestionRow(
  rows: ChatMessage[],
  question: DecisionQuestion,
  blocking: boolean,
  ts: string,
): ChatMessage[] {
  if (isReplayOfQuestion(rows, question)) return rows
  const open = lastSliceIndex(rows)
  const interrupted = open === -1 ? null : rows[open]!
  const drop = interrupted !== null && isBareRow(interrupted)
  const sealed = drop
    ? rows.filter((_, at) => at !== open)
    : open === -1
      ? rows
      : rows.map((row, at) => (at === open ? { ...row, streaming: false } : row))
  const questionRow: ChatMessage = {
    key: uniqueQuestionKey(sealed, question.id),
    role: 'assistant',
    text: '',
    streaming: false,
    ts,
    question,
    questionBlocking: blocking,
    questionAnswered: false,
    ...(interrupted ? { containerId: containerOf(interrupted) } : {}),
  }
  return [...sealed, questionRow]
}

/**
 * Answer a question: close ITS card, and open the reply slot its run continues in.
 *
 * Scoped to the card that was clicked, never to "the question" — an id the server
 * reuses across runs, a stale acknowledgement and a replayed frame must all leave
 * every other card exactly as it was. The new slot carries the container the
 * question interrupted, so the chunks and the cumulative final that follow resolve
 * to it instead of to the row the question interrupted.
 */
export function answerQuestion(
  rows: ChatMessage[],
  questionId: string,
  ts: string,
  rowKey?: string,
): ChatMessage[] {
  /* Which card this answer belongs to.
   *
   * `rowKey` — the row the operator actually clicked — decides it, and the id is
   * only CHECKED against that row. Resolving by id alone would find the FIRST
   * question carrying it, and since `ask_user` numbers per run, a second run's `q1`
   * would grey the first run's `q1` instead of its own card. That is the same
   * cross-talk the projection removes everywhere else, arriving through the answer
   * path instead of the render path — so the clicker's own row is the identity, and
   * a stale click on a row whose question no longer matches is refused rather than
   * applied to whatever happens to share the id.
   */
  const index =
    rowKey === undefined
      ? rows.findIndex((row) => row.question?.id === questionId)
      : rows.findIndex((row) => row.key === rowKey && row.question?.id === questionId)
  if (index === -1) return rows
  const asked = rows[index]!
  if (asked.questionAnswered === true) return rows
  const answered = rows.map((row, at) =>
    at === index ? { ...row, questionAnswered: true } : row,
  )
  // A non-blocking fence is answered by sending a message, which is a new turn on
  // a new container: there is no continuation to open a slot for.
  if (asked.questionBlocking === false) return answered
  const containerId = asked.containerId || ''
  if (!containerId) return answered
  if (openSlotIndex(answered, containerId) !== -1) return answered
  return [
    ...answered,
    {
      key: nextSliceKey(answered, containerId),
      containerId,
      role: 'assistant',
      text: '',
      streaming: true,
      ts,
    } satisfies ChatMessage,
  ]
}
/** Only a receipt for the exact managed wire ID closes a blocking card. */
export function settleManagedQuestion(rows: ChatMessage[], id: string,
  state: import('../../lib/decisionQuestion').QuestionTerminalState, resume: boolean, ts: string): ChatMessage[] {
  const row = rows.find(candidate => candidate.question?.managed && candidate.question.id === id)
  if (!row || row.questionAnswered) return rows
  const next = resume ? answerQuestion(rows, id, ts, row.key) : rows
  return next.map(candidate => candidate.key === row.key
    ? {...candidate, questionAnswered: true, questionSettling: false, questionState: state}
    : candidate)
}
