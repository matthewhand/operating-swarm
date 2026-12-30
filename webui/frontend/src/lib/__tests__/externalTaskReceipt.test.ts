/**
 * The `external_task` receipt, as the browser reads it.
 *
 * Two properties matter and both are refusals, which is why each test pairs a
 * negative with the positive that makes it mean something:
 *
 * 1. **It is not an answer.** A receipt carries the correlated upstream
 *    identity and the state at submission. It must never grow a `text` or a
 *    `result` field, because a card that reads like a reply is how a delegation
 *    gets reported as a conversation. Asserting "no text" on its own would pass
 *    against a parser that returns nothing at all, so every test also asserts a
 *    parsed reference.
 * 2. **It is one persisted record.** The same payload the server stored in
 *    `ChatMessage.extra` must arrive intact through the hydrate parser, so the
 *    browser and a reload cannot disagree about which task was submitted.
 */
import { describe, expect, it } from 'vitest'

import { parseExternalTaskReceipt } from '../externalTaskReceipt'
import { parseThreadMessage } from '../agentChat'

const RECEIPT = {
  source: 'paperclip',
  task_ref: 'paperclip:issue:37f9a1c2-0000-4000-8000-000000000001',
  task_id: '37f9a1c2-0000-4000-8000-000000000001',
  task_identifier: 'OSI-4',
  task_status: 'backlog',
  state: 'submitted',
  idempotency_key: 'swarm:0123456789abcdef0123456789abcdef0123456789ab',
  assignee_agent_id: '',
  task_created: true,
  replayed: false,
  deduplication_reason: '',
  cancellation_state: '',
  error: '',
}

describe('parseExternalTaskReceipt', () => {
  it('keeps the correlated reference and the submission state', () => {
    const receipt = parseExternalTaskReceipt(RECEIPT)
    expect(receipt).not.toBeNull()
    expect(receipt?.task_ref).toBe(RECEIPT.task_ref)
    expect(receipt?.idempotency_key).toBe(RECEIPT.idempotency_key)
    expect(receipt?.state).toBe('submitted')
    expect(receipt?.task_created).toBe(true)
    expect(receipt?.replayed).toBe(false)
  })

  it('carries no reply text and no result', () => {
    const receipt = parseExternalTaskReceipt(RECEIPT)
    expect(receipt).not.toBeNull()
    for (const forbidden of ['text', 'response', 'content', 'result', 'session_id']) {
      expect(Object.keys(receipt ?? {})).not.toContain(forbidden)
    }
  })

  it('reads a receipt with no reference as absent, not as a half-card', () => {
    expect(parseExternalTaskReceipt({})).toBeNull()
    expect(parseExternalTaskReceipt({ task_id: 'abc' })).toBeNull()
    expect(parseExternalTaskReceipt({ task_ref: '   ' })).toBeNull()
    expect(parseExternalTaskReceipt(null)).toBeNull()
    expect(parseExternalTaskReceipt([RECEIPT])).toBeNull()
    expect(parseExternalTaskReceipt('paperclip:issue:x')).toBeNull()
    expect(parseExternalTaskReceipt('{not json')).toBeNull()
  })

  it('treats only real booleans as flags', () => {
    const receipt = parseExternalTaskReceipt({
      ...RECEIPT,
      task_created: 'true',
      replayed: 1,
    })
    expect(receipt?.task_created).toBe(false)
    expect(receipt?.replayed).toBe(false)
  })

  it('reports a replay as a replay rather than a second task', () => {
    const receipt = parseExternalTaskReceipt({
      ...RECEIPT,
      task_created: false,
      replayed: true,
      deduplication_reason: 'idempotency_key',
    })
    expect(receipt?.replayed).toBe(true)
    expect(receipt?.task_created).toBe(false)
    expect(receipt?.deduplication_reason).toBe('idempotency_key')
  })

  it('keeps cancellation and failure distinguishable', () => {
    expect(parseExternalTaskReceipt({ ...RECEIPT, state: 'cancelled' })?.state).toBe('cancelled')
    expect(parseExternalTaskReceipt({ ...RECEIPT, state: 'failed' })?.state).toBe('failed')
    expect(parseExternalTaskReceipt({ ...RECEIPT, state: 'terminal' })?.state).toBe('terminal')
    // An upstream word this client does not render collapses to a known state
    // rather than to a new one.
    expect(parseExternalTaskReceipt({ ...RECEIPT, state: 'in_review' })?.state).toBe('submitted')
  })

  // #2119: the words Paperclip's read op emits for "it finished". The server
  // resolves both to `terminal`; this client re-reads the same payload, so it
  // must agree. Before the fix both collapsed to `submitted`, which claims the
  // task never executed.
  it('resolves a finished task to terminal rather than to submitted', () => {
    expect(parseExternalTaskReceipt({ ...RECEIPT, state: 'result' })?.state).toBe('terminal')
    expect(parseExternalTaskReceipt({ ...RECEIPT, state: 'terminal_no_result' })?.state).toBe(
      'terminal',
    )
    // Upstream's own word survives alongside it: the state is the projection,
    // `task_status` is the fact.
    const finished = parseExternalTaskReceipt({
      ...RECEIPT,
      state: 'result',
      task_status: 'done',
    })
    expect(finished?.state).toBe('terminal')
    expect(finished?.task_status).toBe('done')
  })

  it('accepts the JSON-encoded form a stringly-typed column can hold', () => {
    const receipt = parseExternalTaskReceipt(JSON.stringify(RECEIPT))
    expect(receipt?.task_ref).toBe(RECEIPT.task_ref)
  })
})

describe('the hydrate parser carries the receipt onto the row', () => {
  it('exposes the stored receipt and leaves an ordinary row alone', () => {
    const withReceipt = parseThreadMessage({
      role: 'assistant',
      content: 'Paperclip accepted task OSI-4.',
      external_task: RECEIPT,
    })
    expect(withReceipt?.external_task?.task_ref).toBe(RECEIPT.task_ref)

    const without = parseThreadMessage({
      role: 'assistant',
      content: 'An ordinary answer.',
    })
    expect(without?.external_task).toBeUndefined()
  })

  it('drops an unusable receipt instead of projecting half a card', () => {
    const row = parseThreadMessage({
      role: 'assistant',
      content: 'A row whose receipt named no task.',
      external_task: { state: 'submitted' },
    })
    expect(row).not.toBeNull()
    expect(row?.external_task).toBeUndefined()
  })
})
