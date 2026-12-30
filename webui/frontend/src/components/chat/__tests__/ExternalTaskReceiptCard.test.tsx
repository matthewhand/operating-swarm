/*
 * The external task receipt must be VISIBLE, and it must not say anything the
 * board did not say.
 *
 * The receipt already reached the browser and was parsed there; this card is the
 * missing half, so these tests assert the rendered card an operator reads. The
 * fixtures are the two receipts this lane measured against the live Paperclip
 * instance — the acceptance as OS received it, and the read-back after an
 * operator moved the task to `done` — transcribed field for field, so the
 * assertions are about real payload shapes rather than invented ones.
 *
 * Each refusal is paired with the thing that must still work:
 *  - no result text on the card, while the upstream status word still shows;
 *  - a replay reads as a replay, while a real creation still reads as one;
 *  - an unconfirmed cancellation is not drawn as a cancellation;
 *  - a payload with no `task_ref` renders nothing at all.
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ExternalTaskReceiptCard } from '../ExternalTaskReceiptCard'
import { parseExternalTaskReceipt } from '../../../lib/externalTaskReceipt'

/** Live receipt #1 — the acceptance OS recorded at submission time. */
const LIVE_ACCEPTANCE = {
  source: 'paperclip',
  task_ref: 'paperclip:issue:0da60f35-85e5-422c-86de-276b8e5bac25',
  task_id: '0da60f35-85e5-422c-86de-276b8e5bac25',
  task_identifier: 'OSI-12',
  task_status: 'todo',
  state: 'submitted',
  idempotency_key: 'swarm:4615230b9bcb1cd1adb87d6f7e565bec8cf4d86d80947778',
  assignee_agent_id: 'cbd4713f-a150-48e7-85f7-4125b117040c',
  task_created: true,
  replayed: false,
  deduplication_reason: '',
  cancellation_state: '',
  error: '',
}

/** Live receipt #2 — the read-back after the operator's own transition. */
const LIVE_TERMINAL = {
  ...LIVE_ACCEPTANCE,
  task_ref: 'paperclip:issue:e94401f6-19ba-4dab-bb6c-73e99b66a820',
  task_id: 'e94401f6-19ba-4dab-bb6c-73e99b66a820',
  task_identifier: 'OSI-14',
  task_status: 'done',
  state: 'terminal',
  assignee_agent_id: '',
}

function receiptOf(payload: Record<string, unknown>) {
  const parsed = parseExternalTaskReceipt(payload)
  expect(parsed).not.toBeNull()
  return parsed!
}

describe('ExternalTaskReceiptCard', () => {
  it('names the task, its upstream id and its correlation key', () => {
    render(<ExternalTaskReceiptCard receipt={receiptOf(LIVE_ACCEPTANCE)} />)
    expect(screen.getByTestId('external-task-ref').textContent).toBe(
      'paperclip:issue:0da60f35-85e5-422c-86de-276b8e5bac25',
    )
    expect(screen.getByTestId('external-task-identifier').textContent).toBe('OSI-12')
    expect(screen.getByTestId('external-task-key').textContent).toBe(
      'swarm:4615230b9bcb1cd1adb87d6f7e565bec8cf4d86d80947778',
    )
    expect(screen.getByTestId('external-task-assignee').textContent).toBe(
      'cbd4713f-a150-48e7-85f7-4125b117040c',
    )
  })

  it('says it is an acceptance receipt and not a completed task', () => {
    render(<ExternalTaskReceiptCard receipt={receiptOf(LIVE_ACCEPTANCE)} />)
    expect(screen.getByTestId('external-task-line').textContent).toContain('acceptance receipt')
    expect(screen.getByTestId('external-task-line').textContent).toContain('not a completed task')
  })

  it("reports upstream's own status word, with the OS state beside it", () => {
    render(<ExternalTaskReceiptCard receipt={receiptOf(LIVE_TERMINAL)} />)
    expect(screen.getByTestId('external-task-state').textContent).toBe('done')
    // The OS word is shown separately, so a card can never announce a state the
    // board did not report — here `done` (upstream) and `Terminal` (OS).
    expect(screen.getByTestId('external-task-os-state').textContent).toBe('Terminal')
    expect(screen.getByTestId('external-task-receipt-card').dataset.taskState).toBe('terminal')
  })

  it('shows no result, because the receipt carries none', () => {
    const receipt = receiptOf(LIVE_TERMINAL)
    expect('result' in receipt).toBe(false)
    const { container } = render(<ExternalTaskReceiptCard receipt={receipt} />)
    expect(container.textContent?.toLowerCase()).not.toContain('result:')
    expect(container.textContent).not.toContain('undefined')
    expect(container.textContent).not.toContain('[object Object]')
  })

  it('reads a replay as a replay and a creation as a creation', () => {
    const { unmount } = render(
      <ExternalTaskReceiptCard
        receipt={receiptOf({ ...LIVE_ACCEPTANCE, task_created: false, replayed: true, deduplication_reason: 'idempotency_key' })}
      />,
    )
    expect(screen.getByTestId('external-task-line').textContent).toContain('replayed the task it already had')
    expect(screen.getByTestId('external-task-receipt-card').dataset.taskReplayed).toBe('true')
    unmount()

    render(<ExternalTaskReceiptCard receipt={receiptOf(LIVE_ACCEPTANCE)} />)
    expect(screen.getByTestId('external-task-receipt-card').dataset.taskReplayed).toBe('false')
    expect(screen.getByTestId('external-task-line').textContent).toContain('accepted this submission')
  })

  it.each([
    ['unknown', 'Execution unknown'],
    ['cancel_requested', 'Cancellation requested'],
  ])('preserves %s alongside the upstream issue status', (state, label) => {
    render(<ExternalTaskReceiptCard receipt={receiptOf({ ...LIVE_ACCEPTANCE, task_status: 'in_progress', state })} />)
    expect(screen.getByTestId('external-task-receipt-card')).toHaveAttribute('data-task-state', state)
    expect(screen.getByTestId('external-task-state')).toHaveTextContent('in_progress')
    expect(screen.getByTestId('external-task-os-state')).toHaveTextContent(label)
    expect(screen.queryByText('Submitted')).toBeNull()
    expect(screen.queryByText('Cancelled')).toBeNull()
  })

  it('does not draw a cancellation the board never confirmed', () => {
    // Live case: OS stopped observing an unstarted task, upstream stayed in
    // `backlog`, and OS said so. The card must not show a cancellation.
    const receipt = receiptOf({ ...LIVE_ACCEPTANCE, task_status: 'backlog', state: 'submitted' })
    const { container } = render(<ExternalTaskReceiptCard receipt={receipt} />)
    expect(screen.queryByTestId('external-task-cancellation')).toBeNull()
    expect(container.textContent?.toLowerCase()).not.toContain('cancel')
  })

  it('does show a cancellation and an error when the board recorded both', () => {
    render(
      <ExternalTaskReceiptCard
        receipt={receiptOf({
          ...LIVE_ACCEPTANCE,
          task_status: 'cancelled',
          state: 'cancelled',
          cancellation_state: 'cancel_requested',
          error: 'worker stopped before reporting',
        })}
      />,
    )
    expect(screen.getByTestId('external-task-state').textContent).toBe('cancelled')
    expect(screen.getByTestId('external-task-cancellation').textContent).toBe('cancel_requested')
    expect(screen.getByTestId('external-task-error').textContent).toBe('worker stopped before reporting')
  })

  it('shows upstream\'s own word beside OS\'s when a run was cancelled mid-flight', () => {
    // Live 2026-10-04: the run row was `cancelled` while the Paperclip issue row
    // still read `in_progress`. OS reports the execution it can prove and labels
    // the disagreement instead of hiding either word.
    render(
      <ExternalTaskReceiptCard
        receipt={receiptOf({
          ...LIVE_ACCEPTANCE,
          task_ref: 'paperclip:issue:de45b4d1-9848-40b7-996c-0556e099f6c1',
          task_identifier: 'OSI-20',
          task_status: 'in_progress',
          state: 'cancelled',
          cancellation_state: '',
          error: '',
        })}
      />,
    )
    expect(screen.getByTestId('external-task-state').textContent).toBe('in_progress')
    expect(screen.getByTestId('external-task-os-state').textContent).toBe('Cancelled')
    expect(screen.queryByTestId('external-task-error')).toBeNull()
  })

  it('renders nothing for a payload that names no task', () => {
    const parsed = parseExternalTaskReceipt({ ...LIVE_ACCEPTANCE, task_ref: '' })
    expect(parsed).toBeNull()
  })

  it('offers a keyboard-reachable copy control for the reference', () => {
    render(<ExternalTaskReceiptCard receipt={receiptOf(LIVE_ACCEPTANCE)} />)
    const copy = screen.getByRole('button', {
      name: 'Copy the task reference paperclip:issue:0da60f35-85e5-422c-86de-276b8e5bac25',
    })
    expect(copy.tagName).toBe('BUTTON')
    expect(copy).not.toHaveAttribute('disabled')
  })
})
