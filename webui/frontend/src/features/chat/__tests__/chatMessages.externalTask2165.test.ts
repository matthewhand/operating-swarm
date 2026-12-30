/*
 * The row owner must carry the receipt, or the card is unreachable.
 *
 * `chatMessageFromThreadRow` is where a wire row becomes the `ChatMessage` the
 * transcript renders. `parseThreadMessage` (the REST/WS reader) already parses
 * `external_task`, and the card already renders from `message.externalTask` —
 * but if this owner dropped the field, the card would be dead code that only
 * the component test could see. These tests hold the owner itself.
 *
 * The fixtures are the receipts measured against the live Paperclip instance.
 */
import { describe, expect, it } from 'vitest'
import { chatMessageFromThreadRow } from '../chatMessages'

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

function row(overrides: Record<string, unknown> = {}) {
  return {
    role: 'assistant',
    content: 'Paperclip accepted task 0da60f35. This is an acceptance receipt, not a completed task.',
    external_task: { ...LIVE_ACCEPTANCE },
    ...overrides,
  } as never
}

describe('chatMessageFromThreadRow — the external task receipt', () => {
  it('carries the receipt onto the rendered row', () => {
    const message = chatMessageFromThreadRow(row(), 0)
    expect(message.externalTask?.task_ref).toBe('paperclip:issue:0da60f35-85e5-422c-86de-276b8e5bac25')
    expect(message.externalTask?.state).toBe('submitted')
    expect(message.externalTask?.task_created).toBe(true)
    expect(message.externalTask?.replayed).toBe(false)
  })

  it("keeps the seat's own line: the receipt is beside the bubble, not instead of it", () => {
    const message = chatMessageFromThreadRow(row(), 0)
    expect(message.text).toContain('acceptance receipt, not a completed task')
  })

  it('leaves it unset when the row carries no receipt', () => {
    // Same contract as `agentQuestion`: the owner always assigns the field, so a
    // row with no payload carries `undefined` rather than a half-built receipt.
    const message = chatMessageFromThreadRow({ role: 'assistant', content: 'hello' } as never, 0)
    expect(message.externalTask).toBeUndefined()
  })

  it('omits it for a payload naming no task reference', () => {
    const message = chatMessageFromThreadRow(row({ external_task: { ...LIVE_ACCEPTANCE, task_ref: '' } }), 0)
    expect(message.externalTask).toBeUndefined()
  })

  it('does not trust a non-boolean replay flag', () => {
    const message = chatMessageFromThreadRow(
      row({ external_task: { ...LIVE_ACCEPTANCE, replayed: 'false', task_created: 'true' } }),
      0,
    )
    expect(message.externalTask?.replayed).toBe(false)
    expect(message.externalTask?.task_created).toBe(false)
  })
})
