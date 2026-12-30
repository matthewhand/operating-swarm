/**
 * The `external_task` receipt: an external **task** submission, not an answer.
 *
 * A roster leg that delegates to a task harness (Paperclip today, anything
 * declaring a tasks capability tomorrow) hands the server an acceptance receipt
 * rather than a reply: the correlated upstream identity, the state at the time
 * of the submission, and whether upstream created the task or replayed one it
 * already had. The server stores exactly that object in the turn's `extra`, and
 * `thread_load.public_message` projects it onto the row, so this is a read of
 * one persisted record — not a second store and not a client-side invention.
 *
 * Two refusals, both load-bearing:
 *
 * - **No reply text.** A receipt has an id and a lifecycle, not a transcript.
 *   A parser that grew a `text` field would let the UI render a task id as
 *   though the upstream board had answered the operator.
 * - **No `result`.** The result is read from upstream's own recorded field at
 *   read time and belongs to the task reference, not to the moment of
 *   submission. A cached result on a receipt goes stale silently.
 *
 * A receipt without a `task_ref` is `null`, not a half-card: a card that names
 * no task cannot be re-read, and showing it would be a status line about
 * nothing.
 */

/** OS-side states a receipt may report. Mirrors `external_task.EXTERNAL_TASK_STATES`. */
export type ExternalTaskState = 'submitted' | 'running' | 'terminal' | 'failed' | 'cancelled'
  | 'cancel_requested' | 'unknown'

export const EXTERNAL_TASK_RECEIPT_TYPE = 'external_task' as const

export interface ExternalTaskReceipt {
  /** The upstream that owns the task, e.g. `paperclip`. */
  source: string
  /** Correlated reference, e.g. `paperclip:issue:<uuid>`. Required. */
  task_ref: string
  task_id: string
  /** Human upstream identifier, e.g. `OSI-4`. */
  task_identifier: string
  /** Upstream's own status word at submission time. */
  task_status: string
  /** OS state derived from the upstream status. */
  state: ExternalTaskState
  /** The identity this submission carried upstream, so a re-read can be tied to it. */
  idempotency_key: string
  assignee_agent_id: string
  /** Upstream created a NEW task. */
  task_created: boolean
  /** Upstream replayed the task it already had for this key. */
  replayed: boolean
  deduplication_reason: string
  cancellation_state: string
  error: string
}

const STATES: readonly ExternalTaskState[] = [
  'submitted',
  'running',
  'terminal',
  'failed',
  'cancelled',
  'cancel_requested',
  'unknown',
]

/**
 * Words a task harness's read op emits for "it finished", which the OS
 * vocabulary deliberately does not carry. Mirrors `_FINISHED_STATES` in
 * `swarm.core.external_task`; keep the two in step.
 *
 * Without these, the fail-closed default below mapped a task a worker had
 * already finished to `submitted` — "accepted and not executing yet", the
 * opposite of what the read had observed. Measured live 2026-10-05 against the
 * running instance: upstream status `done` with a recorded result.
 */
const FINISHED_STATES: ReadonlySet<string> = new Set(['result', 'terminal_no_result'])

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, limit)
}

/** Only a real boolean is a flag: `"false"` is not `false`. */
function flag(value: unknown): boolean {
  return value === true
}

/**
 * Parse one stored receipt, or `null`.
 *
 * Unknown upstream words collapse to `submitted` rather than to a new state the
 * reader does not know how to render, matching the server's own normalizer.
 */
export function parseExternalTaskReceipt(value: unknown): ExternalTaskReceipt | null {
  let raw: unknown = value
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      raw = JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  const taskRef = text(obj.task_ref, 128)
  if (!taskRef) return null

  const rawState = text(obj.state, 32).toLowerCase()
  // Checked before the OS vocabulary, matching the server's own ordering.
  const state: ExternalTaskState = FINISHED_STATES.has(rawState)
    ? 'terminal'
    : (STATES as readonly string[]).includes(rawState)
      ? (rawState as ExternalTaskState)
      : 'submitted'

  return {
    source: text(obj.source, 32),
    task_ref: taskRef,
    task_id: text(obj.task_id, 128),
    task_identifier: text(obj.task_identifier, 64),
    task_status: text(obj.task_status, 32),
    state,
    idempotency_key: text(obj.idempotency_key, 128),
    assignee_agent_id: text(obj.assignee_agent_id, 128),
    task_created: flag(obj.task_created),
    replayed: flag(obj.replayed),
    deduplication_reason: text(obj.deduplication_reason, 32),
    cancellation_state: text(obj.cancellation_state, 32),
    error: text(obj.error, 400),
  }
}
