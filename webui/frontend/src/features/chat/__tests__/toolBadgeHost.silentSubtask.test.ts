/**
 * An `as_tool` subtask must never occupy the assistant slot.
 *
 * Doctrine: a `handoff` callee becomes the user-facing speaker and is announced;
 * an `as_tool` callee runs a silent subtask and never speaks. The transcript-side
 * consequence is that **a tool badge may not mint the row that hosts it**. That
 * row *is* the assistant slot, and minting it is how a silent subtask used to
 * occupy it — as an empty bubble reporting `streaming: true` with nothing behind
 * it.
 *
 * These are pure-function tests over the merge, not rendering tests: the property
 * under test is which rows exist, so asserting on parsed rows is both sufficient
 * and immune to the renderer changing shape. Each case reads the result into a
 * local and asserts on that, because the invariant is "these rows exist with
 * these contents" — not "this accessor chain evaluated".
 */
import { describe, expect, it } from 'vitest'
import {
  attachToolBadge,
  flushPendingToolBadges,
  hostRowIndex,
  toolOnlyAssistantRows,
} from '../toolBadgeHost'
import type { PendingToolBadges } from '../toolBadgeHost'
import type { ChatMessage } from '../chatMessages'
import type { ToolCallState } from '../../../lib/safety'

const THREAD = 'jeeves'
const OTHER = 'bertha'

const tool = (id: string, extra: Partial<ToolCallState> = {}): ToolCallState =>
  ({ id, name: 'read_file', status: 'running', ...extra }) as ToolCallState

const assistant = (key: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  key,
  role: 'assistant',
  text: '',
  streaming: false,
  ...extra,
})

const user = (key: string): ChatMessage => ({
  key,
  role: 'user',
  text: 'go',
  streaming: false,
})

const badgesOn = (row?: ChatMessage): ToolCallState[] => row?.tools ?? []
const roles = (messages: ChatMessage[]): string[] => messages.map((row) => row.role)
const keys = (messages: ChatMessage[]): string[] => messages.map((row) => row.key)

/** The rows a thread holds after a flush, or `[]` when it holds none. */
const rowsOf = (
  threads: Record<string, ChatMessage[]>,
  threadKey: string,
): ChatMessage[] => threads[threadKey] ?? []

describe('a tool frame with no assistant row', () => {
  it('adds no row at all', () => {
    const before: ChatMessage[] = [user('u1')]
    const after = attachToolBadge(before, tool('call-1'), THREAD, {})
    // The whole transcript, value for value: no minted host, no mutated input.
    expect(after.messages).toEqual(before)
    expect(keys(before)).toEqual(['u1'])
    expect(roles(before)).toEqual(['user'])
  })

  it('never produces an assistant row whose only content is a badge', () => {
    // A whole tool-only turn: four phases on one call, then a second call.
    const phases = [
      tool('call-1'),
      tool('call-1', { status: 'done' }),
      tool('call-2'),
      tool('call-2', { status: 'error' }),
    ]
    const walked = phases.reduce(
      (state, phase) => {
        const next = attachToolBadge(state.messages, phase, THREAD, state.pending)
        return { messages: next.messages, pending: next.pending }
      },
      { messages: [user('u1')] as ChatMessage[], pending: {} as PendingToolBadges },
    )

    expect(roles(walked.messages)).toEqual(['user'])
    expect(toolOnlyAssistantRows(walked.messages)).toEqual([])

    const settled = flushPendingToolBadges(
      { [THREAD]: walked.messages },
      walked.pending,
    )
    const rows = rowsOf(settled.threads, THREAD)
    expect(roles(rows)).toEqual(['user'])
    expect(toolOnlyAssistantRows(rows)).toEqual([])
  })

  it('queues the badge rather than losing it', () => {
    const after = attachToolBadge([], tool('call-1'), THREAD, {})
    const queued = after.pending[THREAD] ?? []
    expect(queued).toEqual([tool('call-1')])
  })

  it('a later phase for the same call replaces the queued one, not duplicates it', () => {
    const first = attachToolBadge([], tool('call-1'), THREAD, {})
    const second = attachToolBadge(
      [],
      tool('call-1', { status: 'done' }),
      THREAD,
      first.pending,
    )
    const queued = second.pending[THREAD] ?? []
    expect(queued).toEqual([tool('call-1', { status: 'done' })])
  })

  it('queues per thread, so another thread cannot inherit it', () => {
    const after = attachToolBadge([], tool('call-1'), THREAD, {})
    const elsewhere = after.pending[OTHER] ?? []
    expect(elsewhere).toEqual([])
  })
})

describe('the badge lands on the row that actually speaks', () => {
  it('hosts on the newest assistant row once one exists', () => {
    const queued: PendingToolBadges = { [THREAD]: [tool('call-1')] }
    const settled = flushPendingToolBadges(
      { [THREAD]: [user('u1'), assistant('a1')] },
      queued,
    )

    const rows = rowsOf(settled.threads, THREAD)
    expect(keys(rows)).toEqual(['u1', 'a1'])
    expect(badgesOn(rows[1])).toEqual([tool('call-1')])
    expect(badgesOn(rows[0])).toEqual([])
    // Queue drained: the badge has a home and must not be re-applied.
    expect(Object.keys(settled.pending)).toEqual([])
  })

  it('the newest assistant row wins, not the first', () => {
    const settled = flushPendingToolBadges(
      {
        [THREAD]: [
          assistant('a1', { text: 'first' }),
          user('u1'),
          assistant('a2', { text: 'second' }),
        ],
      },
      { [THREAD]: [tool('call-1')] },
    )
    const rows = rowsOf(settled.threads, THREAD)
    expect(badgesOn(rows[0])).toEqual([])
    expect(badgesOn(rows[2])).toEqual([tool('call-1')])
  })

  it('attaches straight to the host when the row is already there', () => {
    const rows = [user('u1'), assistant('a1', { text: 'thinking' })]
    const out = attachToolBadge(rows, tool('call-1'), THREAD, {})
    expect(Object.keys(out.pending)).toEqual([])
    const hosted = out.messages
    expect(badgesOn(hosted[1])).toEqual([tool('call-1')])
    expect(badgesOn(hosted[0])).toEqual([])
  })

  it('hostRowIndex names the last assistant row and -1 when there is none', () => {
    expect(hostRowIndex([])).toEqual(-1)
    expect(hostRowIndex([user('u1')])).toEqual(-1)
    expect(hostRowIndex([assistant('a1'), user('u1'), assistant('a2')])).toEqual(2)
  })
})

describe('the queue cannot outlive its thread', () => {
  it('drops badges for a thread that is no longer there', () => {
    const settled = flushPendingToolBadges(
      { [OTHER]: [] },
      { [THREAD]: [tool('call-1')] },
    )
    expect(Object.keys(settled.pending)).toEqual([])
    expect(rowsOf(settled.threads, THREAD)).toEqual([])
  })

  it('keeps a thread queued while its host has still not arrived', () => {
    const settled = flushPendingToolBadges(
      { [THREAD]: [user('u1')] },
      { [THREAD]: [tool('call-1')] },
    )
    const stillQueued = settled.pending[THREAD] ?? []
    expect(stillQueued).toEqual([tool('call-1')])
    expect(keys(rowsOf(settled.threads, THREAD))).toEqual(['u1'])
  })

  it('is a no-op when nothing is queued', () => {
    const threads = { [THREAD]: [user('u1')] }
    const settled = flushPendingToolBadges(threads, {})
    expect(settled.threads).toBe(threads)
    expect(Object.keys(settled.pending)).toEqual([])
  })

  it('does not mutate the rows it was handed', () => {
    const rows = [assistant('a1', { text: 'here' })]
    flushPendingToolBadges({ [THREAD]: rows }, { [THREAD]: [tool('call-1')] })
    expect(badgesOn(rows[0])).toEqual([])
  })
})

describe('the invariant itself', () => {
  it('toolOnlyAssistantRows does see a row that is only a badge', () => {
    // Guards the guard: an invariant helper that cannot fail proves nothing.
    const offender = assistant('tool-host-call-1', {
      streaming: true,
      tools: [tool('call-1')],
    })
    const found = toolOnlyAssistantRows([user('u1'), offender])
    expect(found).toEqual([offender])
  })

  it('a row with text, a persona or a raw response is not a badge host', () => {
    const withText = assistant('a1', { text: 'answer', tools: [tool('call-1')] })
    const withPersona = assistant('a2', { persona: 'ba', tools: [tool('call-1')] })
    const withRaw = assistant('a3', { rawResponse: '{}', tools: [tool('call-1')] })
    const found = toolOnlyAssistantRows([withText, withPersona, withRaw])
    expect(found).toEqual([])
  })
})
