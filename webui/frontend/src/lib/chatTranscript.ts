/**
 * REQ-92 — CLI session-start status sits immediately before that turn's reply.
 *
 * Shared by the live WS reducer and hydrate so stream + reload keep one order.
 * Resume / same-session turns must not invent a "Started a new …" line.
 *
 * The four patterns below mirror `src/swarm/core/chat_transcript.py` one for
 * one. They did not once: this twin carried only the bare new-session and
 * resume forms, so three of the lines the backend actually emits were
 * unrecognised — a remote session (the copy carries an `on <label>` suffix),
 * a turn that recovered from a lost session, and a turn that refused to replay
 * one whose workspace had been deleted. An unrecognised notice is not
 * session chrome; it is laid down as an ordinary status row after the reply,
 * which loses the one sentence that says why the seat stopped resuming.
 *
 * The two sides now execute one corpus, `tests/fixtures/
 * cli_session_notice_parity.json`. `tests/core/
 * test_cli_session_notice_parity.py` records it from the Python matcher and
 * this file is checked against the same record, so moving one pattern makes the
 * *other* language's test go red instead of an operator noticing a missing
 * sentence after a reload.
 */

// _NEW_SESSION_RE
const NEW_SESSION_RE = /^Started a new \S+ session(?: on \S+)?\.?$/i
// _RESUME_SESSION_RE
const RESUME_SESSION_RE = /^Resumed \S+ session(?: on \S+)?\.?$/i
// _RECOVERED_SESSION_RE — the turn lost its stored session and started a new one.
const RECOVERED_SESSION_RE =
  /^The previous \S+ session was gone; started a new \S+ session(?: on \S+)?\.?$/i
// _WORKSPACE_GONE_SESSION_RE — the stored session's workspace was deleted, so
// no resume was attempted at all.
const WORKSPACE_GONE_SESSION_RE =
  /^The previous \S+ session'?s? workspace is gone; started a new \S+ session(?: on \S+)?\.?$/i
// _FORKED_SESSION_RE — the thread's native session was already held by a live
// process, so the turn started a separate one instead of becoming a second
// writer on the same thread.
const FORKED_SESSION_RE =
  /^The live \S+ session on this thread is busy; started a separate \S+ session(?: on \S+)?\.?$/i

/**
 * Every line the backend treats as CLI session chrome. Derived from the five so
 * the union and the predicates below cannot drift apart; there is one answer
 * per line and one place that knows it.
 */
export const CLI_SESSION_NOTICE_RE = new RegExp(
  [
    NEW_SESSION_RE,
    RESUME_SESSION_RE,
    RECOVERED_SESSION_RE,
    WORKSPACE_GONE_SESSION_RE,
    FORKED_SESSION_RE,
  ]
    .map((re) => `(${re.source})`)
    .join('|'),
  'i',
)

export function isCliSessionNoticeText(text: string | null | undefined): boolean {
  return CLI_SESSION_NOTICE_RE.test(String(text || '').trim())
}

/** A line that announces a *fresh* session — a lost one is a new one. */
export function isNewCliSessionNoticeText(text: string | null | undefined): boolean {
  const blob = String(text || '').trim()
  return (
    NEW_SESSION_RE.test(blob) ||
    RECOVERED_SESSION_RE.test(blob) ||
    WORKSPACE_GONE_SESSION_RE.test(blob) ||
    FORKED_SESSION_RE.test(blob)
  )
}

type TranscriptRow = {
  role: string
  text?: string
  content?: string
}

function rowText(row: TranscriptRow): string {
  return String(row.text ?? row.content ?? '').trim()
}

function lastUserIndex(messages: TranscriptRow[]): number {
  let last = -1
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'user') last = i
  }
  return last
}

function hopNoticeCovers(blob: string, needle: string): boolean {
  if (!blob || !needle || !NEW_SESSION_RE.test(needle)) return false
  const prefix = needle.replace(/\.$/, '')
  return blob.startsWith(prefix) && blob.includes(' → ')
}

function sameTurnNotice(blob: string, needle: string): boolean {
  return blob === needle || hopNoticeCovers(blob, needle)
}

export function transcriptAlreadyHasNotice<T extends TranscriptRow>(
  messages: T[],
  text: string,
): boolean {
  const needle = text.trim()
  if (!needle) return false
  const lastUser = lastUserIndex(messages)
  if (
    messages
      .slice(lastUser + 1)
      .some((row) => row.role === 'status' && sameTurnNotice(rowText(row), needle))
  ) {
    return true
  }
  if (!NEW_SESSION_RE.test(needle)) return false
  const prior = lastUser >= 0 ? messages.slice(0, lastUser + 1) : messages
  return prior.some((row) => row.role === 'status' && hopNoticeCovers(rowText(row), needle))
}

/** Insert a CLI session notice immediately before this turn's assistant row. */
export function insertCliSessionNotice<T extends TranscriptRow>(
  messages: T[],
  notice: T,
): T[] {
  const text = rowText(notice)
  if (!isCliSessionNoticeText(text)) {
    return [...messages, notice]
  }
  if (transcriptAlreadyHasNotice(messages, text)) {
    return messages
  }
  const lastUser = lastUserIndex(messages)
  const assistantIdx = messages.findIndex(
    (row, index) => index > lastUser && row.role === 'assistant',
  )
  if (assistantIdx === -1) {
    return [...messages, notice]
  }
  return [...messages.slice(0, assistantIdx), notice, ...messages.slice(assistantIdx)]
}
