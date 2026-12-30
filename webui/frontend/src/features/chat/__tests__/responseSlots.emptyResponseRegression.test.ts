/**
 * #2123 follow-up — the five transcript properties the operator named, asked as
 * separate questions so a pass cannot hide a fail next to it.
 *
 * The report under test is "empty response above questions". That phrase names a
 * PRESENTATION, so each candidate cause is stated as its own assertion instead of
 * being folded into one green:
 *
 *   1. tool and question events both project (the rows exist and keep their content)
 *   2. a second question is its own card and stays independently answerable
 *   3. the answer-selected response lands in a NEW assistant bubble
 *   4. leaving and returning keeps the in-progress state
 *   5. a content-free placeholder is omitted WITHOUT hiding an error, an action
 *      card or tool chrome
 *
 * (5) is the one with a live defect and it is deliberately the narrowest: the
 * placeholder rule is allowed to drop a bubble that carries NOTHING, and is not
 * allowed to drop a bubble whose only content is a thing the operator needs.
 */
import { describe, it, expect } from 'vitest'
import {
  attachQuestionRow,
  answerQuestion,
  appendChunk,
  openContainerSlot,
  finalizeContainer,
} from '../responseSlots'
import { mergeLiveThreadRows } from '../liveThreadMerge'
import type { ChatMessage } from '../chatMessages'
import type { DecisionQuestion } from '../../../lib/decisionQuestion'

const TS = '2026-10-03T00:00:00.000Z'
const q = (id: string, ask: string, choices: string[] = ['a', 'b']): DecisionQuestion => ({
  id,
  ask,
  choices,
  other: 'Other',
})

describe('1 — tool and question events both project', () => {
  it('keeps a tool row that ran before asking, and adds the card after it', () => {
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows = appendChunk(rows, 'C', 'Reading the file. ', TS)
    rows[rows.length - 1] = {
      ...rows[rows.length - 1]!,
      tools: [{ id: 't1', name: 'read', status: 'done' }],
    } as ChatMessage
    rows = attachQuestionRow(rows, q('q1', 'Which file?'), true, TS)

    expect(rows).toHaveLength(2)
    expect(rows[0]?.tools).toHaveLength(1)
    expect(rows[0]?.streaming).toBe(false)
    expect(rows[1]?.question?.id).toBe('q1')
    // Both rows belong to the one backend container.
    expect(rows.map((r) => r.containerId ?? r.key)).toEqual(['C', 'C'])
  })
})

describe('2 — a second question is its own card', () => {
  it('projects two asked questions as two rows and keeps the first answered', () => {
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows = appendChunk(rows, 'C', 'Lead-in. ', TS)
    rows = attachQuestionRow(rows, q('q1', 'First?'), true, TS)
    rows = answerQuestion(rows, 'q1', TS)
    rows = appendChunk(rows, 'C', 'Working on it. ', TS)
    rows = attachQuestionRow(rows, q('q2', 'Second?'), true, TS)

    const cards = rows.filter((r) => r.question)
    expect(cards.map((c) => c.question?.id)).toEqual(['q1', 'q2'])
    // The first card is answered; the second is NOT, so its options stay live.
    expect(cards[0]?.questionAnswered).toBe(true)
    expect(cards[1]?.questionAnswered).toBe(false)
    // The second card carries its own question: an inert reuse of the first card's
    // payload would make both cards answer with the first question's wording.
    expect(cards[1]?.question?.ask).toBe('Second?')
  })

  it('answers the SECOND card without re-closing the first one', () => {
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows = attachQuestionRow(rows, q('q1', 'First?'), true, TS)
    rows = answerQuestion(rows, 'q1', TS)
    rows = appendChunk(rows, 'C', 'Working. ', TS)
    rows = attachQuestionRow(rows, q('q2', 'Second?'), true, TS)
    expect(rows.map((r) => r.questionAnswered)).toEqual([true, undefined, false])
    rows = answerQuestion(rows, 'q2', TS, 'question-q2')
    // The fourth row is the reply slot the second answer opens — its own bubble,
    // which is property 3 again on the second question.
    expect(rows.map((r) => r.questionAnswered)).toEqual([true, undefined, true, undefined])
    expect(rows[3]?.streaming).toBe(true)
    expect(rows[3]?.question).toBeUndefined()
    // Exactly one card changed: a shared id resolving to the first card would have
    // left q2 open and is what makes the second card's options inert.
    expect(rows.filter((r) => r.questionAnswered === true)).toHaveLength(2)
  })
})

describe('3 — the answer-selected response lands in a NEW bubble', () => {
  it('opens a fresh streaming slot after the card, not inside it', () => {
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows = attachQuestionRow(rows, q('q1', 'Which?'), true, TS)
    expect(rows).toHaveLength(1) // nothing to answer into yet
    rows = answerQuestion(rows, 'q1', TS)
    expect(rows).toHaveLength(2)
    const slot = rows[rows.length - 1]!
    expect(slot.question).toBeUndefined()
    expect(slot.streaming).toBe(true)
    expect(slot.text).toBe('')
    // The card itself is frozen: an animation inside it is the reported defect.
    expect(rows[0]?.streaming).toBe(false)
    expect(rows[0]?.questionAnswered).toBe(true)
  })
})

describe('4 — leaving and returning keeps the in-progress state', () => {
  it('carries the open reply slot back across a switch away and back', () => {
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows = attachQuestionRow(rows, q('q1', 'Which?'), true, TS)
    rows = answerQuestion(rows, 'q1', TS)
    rows = appendChunk(rows, 'C', 'Half a ', TS)

    // The operator switches to another conversation and back. Nothing is running
    // in the registry, so this is the cold merge path — the case where an
    // in-flight turn's rows used to disappear.
    const merged = mergeLiveThreadRows(rows, [], false)
    expect(merged.map((r) => r.key)).toEqual(rows.map((r) => r.key))
    expect(merged[merged.length - 1]?.text).toBe('Half a ')
    expect(merged.filter((r) => r.question)).toHaveLength(1)
  })
})

describe('5 — a content-free placeholder is omitted without hiding real content', () => {
  const askOver = (extra: Partial<ChatMessage> = {}): ChatMessage[] => {
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows[0] = { ...rows[0]!, ...extra } as ChatMessage
    return attachQuestionRow(rows, q('q1', 'Which?'), true, TS)
  }

  it('drops a slot that carries nothing at all', () => {
    const rows = askOver()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.question?.id).toBe('q1')
  })

  it('KEEPS a slot whose only content is a terminal config error flag', () => {
    // `lib/cliSessionRecovery.ts` reads the FLAG, not the copy, so a row the
    // server flagged is the row whose recovery banner depends on it surviving.
    const rows = askOver({ fatalConfigError: true })
    expect(rows).toHaveLength(2)
    expect(rows[0]?.fatalConfigError).toBe(true)
    expect(rows[1]?.question?.id).toBe('q1')
  })

  it('KEEPS a slot whose only content is a delegated action card', () => {
    const rows = askOver({ asTool: { kind: 'subtask', title: 'Subtask' } as unknown as ChatMessage['asTool'] })
    expect(rows).toHaveLength(2)
    expect(rows[0]?.asTool).toBeTruthy()
  })

  it('KEEPS a slot whose only content is a PR-opened card', () => {
    const rows = askOver({ prOpened: { type: 'pr_opened', number: 7 } as unknown as ChatMessage['prOpened'] })
    expect(rows).toHaveLength(2)
    expect(rows[0]?.prOpened).toBeTruthy()
  })

  it('KEEPS a slot whose only content is a teammate task card', () => {
    const rows = askOver({ teammateTask: { taskId: 't1' } as unknown as ChatMessage['teammateTask'] })
    expect(rows).toHaveLength(2)
    expect(rows[0]?.teammateTask).toBeTruthy()
  })

  it('KEEPS a slot whose only content is a subagent fan-out', () => {
    const rows = askOver({ subagentFanOut: { subagents: [] } as unknown as ChatMessage['subagentFanOut'] })
    expect(rows).toHaveLength(2)
    expect(rows[0]?.subagentFanOut).toBeTruthy()
  })

  it('KEEPS a slot whose only content is the operator reactions on the turn', () => {
    const rows = askOver({ reactions: [{ emoji: '👍', count: 1 }] as unknown as ChatMessage['reactions'] })
    expect(rows).toHaveLength(2)
    expect(rows[0]?.reactions).toHaveLength(1)
  })

  it('KEEPS a slot whose only content is tool chrome', () => {
    const rows = askOver({ tools: [{ id: 't1', name: 'read', status: 'done' }] })
    expect(rows).toHaveLength(2)
    expect(rows[0]?.tools).toHaveLength(1)
  })

  it('still splits a cumulative final across the slices that already showed text', () => {
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows = appendChunk(rows, 'C', 'Lead. ', TS)
    rows = attachQuestionRow(rows, q('q1', 'Which?'), true, TS)
    rows = answerQuestion(rows, 'q1', TS)
    rows = appendChunk(rows, 'C', 'Done.', TS)
    // The server's cumulative text for the whole container.
    rows = finalizeContainer(rows, 'C', 'Lead. Done.', TS)
    // The head was already on the sealed slice, so only the remainder is repeated.
    expect(rows.filter((r) => r.text.trim().length > 0).map((r) => r.text)).toEqual([
      'Lead. ',
      'Done.',
    ])
  })
})