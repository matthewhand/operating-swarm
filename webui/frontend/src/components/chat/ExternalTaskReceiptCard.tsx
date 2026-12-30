/*
 * One external task receipt, rendered as the acceptance record it is.
 *
 * A seat whose delegated unit is a *task* (Paperclip today, anything declaring
 * a tasks capability tomorrow) hands the operator an upstream id and a
 * lifecycle, not an answer. This card exists so that record has a visible home:
 * before it, the receipt reached the browser and was parsed, and the only place
 * an operator could read it was the transcript line the seat wrote — which
 * names the task but cannot show its state, whether upstream created or
 * replayed it, or the identity that correlates it.
 *
 * Four refusals, each of which a naive card would break:
 *
 *  - **No result text.** `ExternalTaskReceipt` deliberately has no `result`
 *    field (the server refuses it: a result belongs to the task reference at
 *    read time, not to the moment of submission). A card that grew one would be
 *    rendering a cached answer as though the upstream board had just replied.
 *  - **Upstream's own word is the label.** The OS state (`submitted`,
 *    `running`, `terminal`, `failed`, `cancelled`) is a *projection*; upstream's
 *    `task_status` is the fact. Where they disagree, upstream wins and the OS
 *    word is shown as the secondary badge, so a card cannot announce
 *    "completed" over a task upstream still calls `in_review`.
 *  - **A replay says so.** `replayed` is rendered as a replay, never as a
 *    creation: conflating the two is how a second delegation ends up presented
 *    as a first.
 *  - **No task reference, no card.** `parseExternalTaskReceipt` returns `null`
 *    without one, so this component is only ever handed a reference it could
 *    re-read.
 */
import { useState } from 'react'

import { Card } from '../DaisyUI'
import type { ExternalTaskReceipt, ExternalTaskState } from '../../lib/externalTaskReceipt'

/** The OS state's own words, so the badge never invents a lifecycle. */
const STATE_WORDS: Record<ExternalTaskState, string> = {
  submitted: 'Submitted',
  running: 'Running',
  terminal: 'Terminal',
  failed: 'Failed',
  cancelled: 'Cancelled',
  cancel_requested: 'Cancellation requested',
  unknown: 'Execution unknown',
}

export interface ExternalTaskReceiptCardProps {
  receipt: ExternalTaskReceipt
}

function badgeClass(state: ExternalTaskState): string {
  if (state === 'failed') return 'badge-error'
  if (state === 'cancelled') return 'badge-ghost'
  if (state === 'terminal') return 'badge-success'
  if (state === 'running') return 'badge-info'
  if (state === 'cancel_requested') return 'badge-warning'
  return 'badge-neutral'
}

export function ExternalTaskReceiptCard({ receipt }: ExternalTaskReceiptCardProps) {
  const [copied, setCopied] = useState(false)

  const copyReference = async () => {
    // A clipboard that refuses is not an error worth a card: the reference is
    // selectable text either way, so the failure is swallowed rather than
    // surfaced as a toast about a receipt that already reads correctly.
    try {
      await navigator.clipboard?.writeText(receipt.task_ref)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <Card
      bordered
      compact
      className="os-external-task card-sm w-full max-w-xl border-base-content/20 border-l-4 bg-base-200/40"
      data-testid="external-task-receipt-card"
      data-task-state={receipt.state}
      data-task-replayed={receipt.replayed ? 'true' : 'false'}
      role="group"
      aria-label={`External task receipt for ${receipt.task_ref}`}
    >
      <div className="os-external-task__head flex flex-wrap items-center gap-2">
        <span className="os-external-task__source text-xs font-bold uppercase tracking-wide">
          {receipt.source || 'external'} task
        </span>
        <span
          className={`os-external-task__state badge badge-sm ${badgeClass(receipt.state)}`}
          data-testid="external-task-state"
        >
          {/* Upstream's word first: it is the fact this card is reporting. */}
          {receipt.task_status || STATE_WORDS[receipt.state]}
        </span>
        {receipt.task_status && receipt.task_status.toLowerCase() !== STATE_WORDS[receipt.state].toLowerCase() ? (
          <span
            className="os-external-task__os-state badge badge-sm badge-outline"
            data-testid="external-task-os-state"
            title="The state OS records for this receipt"
          >
            {STATE_WORDS[receipt.state]}
          </span>
        ) : null}
      </div>

      <p className="os-external-task__line mt-2 text-xs" data-testid="external-task-line">
        {receipt.replayed
          ? 'Upstream replayed the task it already had for this submission. No new task was created.'
          : 'Upstream accepted this submission. This is an acceptance receipt, not a completed task.'}
      </p>

      <dl className="os-external-task__facts mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">
        {receipt.task_identifier ? (
          <>
            <dt className="font-semibold opacity-70">Upstream id</dt>
            <dd data-testid="external-task-identifier">{receipt.task_identifier}</dd>
          </>
        ) : null}
        <dt className="font-semibold opacity-70">Reference</dt>
        <dd className="flex min-w-0 items-center gap-1">
          <span className="os-external-task__ref truncate font-mono" data-testid="external-task-ref">
            {receipt.task_ref}
          </span>
          <button
            type="button"
            className="os-external-task__copy btn btn-ghost btn-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary"
            aria-label={`Copy the task reference ${receipt.task_ref}`}
            onClick={copyReference}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </dd>
        {receipt.assignee_agent_id ? (
          <>
            <dt className="font-semibold opacity-70">Worker</dt>
            <dd className="truncate font-mono" data-testid="external-task-assignee">
              {receipt.assignee_agent_id}
            </dd>
          </>
        ) : null}
        {receipt.idempotency_key ? (
          <>
            <dt className="font-semibold opacity-70">Correlation key</dt>
            <dd className="truncate font-mono" data-testid="external-task-key">
              {receipt.idempotency_key}
            </dd>
          </>
        ) : null}
        {receipt.cancellation_state ? (
          <>
            <dt className="font-semibold opacity-70">Cancellation</dt>
            <dd data-testid="external-task-cancellation">{receipt.cancellation_state}</dd>
          </>
        ) : null}
        {receipt.error ? (
          <>
            <dt className="font-semibold opacity-70">Upstream error</dt>
            <dd className="whitespace-pre-wrap" data-testid="external-task-error">
              {receipt.error}
            </dd>
          </>
        ) : null}
      </dl>
    </Card>
  )
}
