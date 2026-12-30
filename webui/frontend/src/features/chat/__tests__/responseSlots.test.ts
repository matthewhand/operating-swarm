import { describe, it, expect } from 'vitest'
import {
  appendChunk,
  attachQuestionRow,
  answerQuestion,
  finalizeContainer,
  finalizeTransportError,
  openContainerSlot,
  openSlotIndex,
  projectFinalText,
  nextSliceKey,
  containerOf,
} from '../responseSlots'
import type { ChatMessage } from '../chatMessages'
import type { DecisionQuestion } from '../../../lib/decisionQuestion'
import { PR_OPENED_TYPE } from '../../../lib/prOpened'
import { TEAMMATE_TASK_TYPE } from '../../../lib/teammateTask'
import { DELEGATED_ACTION_TYPE } from '../../../lib/delegatedAction'
import type { ToolCallState } from '../../../lib/safety'

const TS = '2026-10-03T00:00:00.000Z'
const q = (id: string, ask: string, choices: string[] = ['a', 'b']): DecisionQuestion => ({
  id,
  ask,
  choices,
  other: 'Other',
})
const keys = (rows: ChatMessage[]) => rows.map((r) => r.key)
const texts = (rows: ChatMessage[]) => rows.map((r) => r.text)
const tool = { id: 't1', name: 'read_document', status: 'done' } as unknown as ToolCallState

/** The whole operator path on ONE container, as the server actually drives it. */
function questionExchange() {
  let rows: ChatMessage[] = []
  rows = openContainerSlot(rows, 'C', TS)
  rows = appendChunk(rows, 'C', 'Lead-in. ', TS)
  rows = attachQuestionRow(rows, q('q1', 'Which profile?'), true, TS)
  rows = answerQuestion(rows, 'q1', TS)
  rows = appendChunk(rows, 'C', 'Reply.', TS)
  return rows
}

describe('reply-slot projection', () => {
  it('keeps typed transport failures as one terminal status and genuine prose as assistant', () => {
    const rows = appendChunk(openContainerSlot([], 'C', TS), 'C', 'partial', TS)
    const failed = finalizeTransportError(rows, 'C', 'invalid model', TS)
    expect(failed).toEqual([expect.objectContaining({ role: 'status', kind: 'transport_error', text: 'invalid model', streaming: false })])
    expect(finalizeTransportError(failed, 'C', 'invalid model', TS)).toEqual(failed)
    const real = finalizeContainer(rows, 'C', 'invalid model', TS)
    expect(real[0].role).toBe('assistant')
  })
  it('puts the pre-question text, the question and the reply on three rows of one container', () => {
    const rows = questionExchange()
    expect(keys(rows)).toEqual(['C', 'question-q1', 'C~2'])
    expect(texts(rows)).toEqual(['Lead-in. ', '', 'Reply.'])
    // One backend container, three visual rows — and the identity is on the rows,
    // not in a side table, so it cannot outlive or contradict them.
    expect(rows.map(containerOf)).toEqual(['C', 'C', 'C'])
  })

  it('opens a fresh slot on answer and leaves the answered card frozen', () => {
    const rows = questionExchange()
    expect(rows[1]?.questionAnswered).toBe(true)
    // The interrupted slice stops streaming, so its eye-dots and stop slot leave it.
    expect(rows[0]?.streaming).toBe(false)
    // The reply slot is the live one.
    expect(rows[2]?.streaming).toBe(true)
  })

  it('has the slot open BEFORE any reply byte arrives', () => {
    // Asserted at the moment of the answer, not after the next chunk. A projection
    // that only mints a slot lazily when text arrives would satisfy the trace above
    // and still leave the operator looking at a frozen card with nothing working
    // while the seat thinks — which for a remote harness is a long, silent wait.
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows = appendChunk(rows, 'C', 'Lead-in. ', TS)
    rows = attachQuestionRow(rows, q('q1', 'Which profile?'), true, TS)
    rows = answerQuestion(rows, 'q1', TS)
    expect(keys(rows)).toEqual(['C', 'question-q1', 'C~2'])
    expect(rows[2]).toMatchObject({ text: '', streaming: true, containerId: 'C' })
  })

  it('splits the cumulative final by its head instead of copying it', () => {
    const rows = questionExchange()
    const out = finalizeContainer(rows, 'C', 'Lead-in. Reply.', TS)
    expect(texts(out)).toEqual(['Lead-in. ', '', 'Reply.'])
    expect(out.every((r) => r.streaming === false)).toBe(true)
  })

  it('keeps the whole final when it does not continue the head', () => {
    // The reconnect case a split cannot resolve. Repeating a sentence is a smaller
    // lie than truncating a reply, so the server stays authoritative.
    const rows = questionExchange()
    const out = finalizeContainer(rows, 'C', 'Something else entirely.', TS)
    expect(out[2]?.text).toBe('Something else entirely.')
    expect(out[0]?.text).toBe('Lead-in. ')
  })

  it('drops the head rule that would blank a reply (property falsifier)', () => {
    // If projectFinalText counted the OPEN slice in its head, the head would equal
    // the final and the reply would be blanked. This is that mutation's inverse.
    const rows = questionExchange()
    const openIndex = openSlotIndex(rows, 'C')
    expect(openIndex).toBe(2)
    expect(projectFinalText(rows, 'Lead-in. Reply.', 'C', openIndex)).toBe('Reply.')
    // Counting every slice — the bug this signature rules out — yields ''.
    expect(projectFinalText(rows, 'Lead-in. Reply.', 'C', -1)).toBe('')
  })

  it('never lets a question row be a slice, so a card cannot hold a reply', () => {
    const rows: ChatMessage[] = attachQuestionRow([], q('q1', 'Which?'), true, TS)
    expect(openSlotIndex(rows, '')).toBe(-1)
    expect(openSlotIndex(rows, 'C')).toBe(-1)
    // A chunk for a container with only a question on screen opens a slice instead
    // of writing into the card.
    const withChunk = appendChunk(rows, 'C', 'Reply.', TS)
    expect(keys(withChunk)).toEqual(['question-q1', 'C'])
    expect(withChunk[0]?.text).toBe('')
    expect(withChunk[1]?.text).toBe('Reply.')
  })

  it('scopes an answer to the question id, never to "the" question', () => {
    const rows = questionExchange()
    // A stale acknowledgement for a question that is not in this transcript.
    expect(answerQuestion(rows, 'q-not-here', TS)).toBe(rows)
    // Answering q1 twice does not mint a second reply slot.
    const again = answerQuestion(rows, 'q1', TS)
    expect(keys(again)).toEqual(['C', 'question-q1', 'C~2'])
  })

  it('ignores a stale click whose row is gone, even when another row shares the id', () => {
    // The shape a late click takes: the card the operator clicked was replaced (a
    // reconnect, a hydrate) between rendering the button and running its handler.
    // Falling back to "the first question with this id" would apply the decision to
    // a different question on a different turn, so a stale callback must change
    // nothing at all.
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    rows = attachQuestionRow(rows, q('shared', 'First ask?', ['one']), true, TS)
    rows = attachQuestionRow(rows, q('shared', 'Second ask?', ['two']), true, TS)
    const before = rows
    expect(answerQuestion(rows, 'shared', TS, 'question-shared-9')).toBe(before)
    expect(rows[1]?.questionAnswered).not.toBe(true)
    expect(rows[2]?.questionAnswered).not.toBe(true)
  })

  it('does not re-open a reply slot the server already opened', () => {
    let rows = questionExchange()
    rows = appendChunk(rows, 'C', 'Reply.', TS)
    const reopened = answerQuestion(rows, 'q1', TS)
    expect(keys(reopened)).toEqual(['C', 'question-q1', 'C~2'])
  })

  it('mints a slice key that cannot collide with another container', () => {
    const rows: ChatMessage[] = [
      { key: 'C', containerId: 'C', role: 'assistant', text: 'a', streaming: false, ts: TS },
      { key: 'C~2', containerId: 'C', role: 'assistant', text: 'b', streaming: false, ts: TS },
      // A DIFFERENT container whose id happens to share the prefix.
      { key: 'C~2~x', role: 'assistant', text: 'other', streaming: false, ts: TS },
    ]
    expect(nextSliceKey(rows, 'C')).toBe('C~3')
    expect(nextSliceKey([], 'C')).toBe('C')
  })

  it('drops a bare slot a question interrupts, and keeps one that has content', () => {
    // Nothing written yet: the slot is chrome for nothing, so it goes and the card
    // takes its place in the transcript.
    const bare: ChatMessage[] = openContainerSlot([], 'C', TS)
    expect(keys(attachQuestionRow(bare, q('q1', 'Which?'), true, TS))).toEqual(['question-q1'])
    // Something written: that text is the run's, so the row stays.
    expect(keys(attachQuestionRow(questionExchange().slice(0, 1), q('q1', 'Which?'), true, TS))).toEqual([
      'C',
      'question-q1',
    ])
  })

  it('never drops a row whose only content is something it SHOWS', () => {
    /* The drop above removes chrome for nothing. These rows have no text, and
     * something to show anyway — an emoji-only turn is empty BY DEFINITION, a
     * prior-history row is a pill, and a terminal CLI/config failure is marked
     * precisely because its text is not the message. Each of these would be lost
     * with the row, so the property under test is that none of them ever is.
     *
     * Every case walks the real path: a container is opened, the row is handed
     * its payload, and an `ask_user` card interrupts it. */
    const cases: Array<[string, Partial<ChatMessage>]> = [
      ['an emoji-only turn', { reactionOnly: true, reactions: [{ emoji: '👍', count: 1 }] }],
      ['a prior-history pill', { kind: 'prior_history' }],
      ['a terminal CLI/config failure', { fatalConfigError: true }],
      ['a PR-opened result', { prOpened: { type: PR_OPENED_TYPE, number: 7 } }],
      ['a delegated action', { asTool: { type: DELEGATED_ACTION_TYPE, workerPersona: 'scout' } }],
      ['a teammate task', { teammateTask: { type: TEAMMATE_TASK_TYPE, title: 'Run the probe' } }],
      ['a subagent fan-out', { subagentFanOut: { subagents: [] } }],
      ['a subagent lifecycle line', { subagentLifecycle: { type: 'subagent_lifecycle', phase: 'started', names: ['A'], ids: ['a'], text: 'A started working' } }],
    ]
    for (const [label, payload] of cases) {
      const opened = openContainerSlot([], 'C', TS)
      const withPayload: ChatMessage[] = [{ ...opened[0]!, ...payload }]
      expect(keys(attachQuestionRow(withPayload, q('q1', 'Which?'), true, TS)), label).toEqual([
        'C',
        'question-q1',
      ])
    }
    // The falsifier for the rule itself: the same row WITHOUT its payload is
    // still dropped. If that stops being true the predicate is keeping rows for
    // some unrelated reason, and this test would be passing vacuously.
    expect(keys(attachQuestionRow(openContainerSlot([], 'C', TS), q('q1', 'Which?'), true, TS))).toEqual([
      'question-q1',
    ])
    // `tools` and `rawResponse` DO keep a text-empty row, and each for a reason a
    // reader can act on — a tool badge, and the unstripped terminal output. Named
    // here so a later narrowing of this predicate has to argue with them.
    const keptByTool: ChatMessage[] = [{ ...openContainerSlot([], 'C', TS)[0]!, tools: [tool] }]
    expect(keys(attachQuestionRow(keptByTool, q('q1', 'Which?'), true, TS))).toEqual(['C', 'question-q1'])
    const keptByRaw: ChatMessage[] = [
      { ...openContainerSlot([], 'C', TS)[0]!, rawResponse: 'Traceback …' },
    ]
    expect(keys(attachQuestionRow(keptByRaw, q('q1', 'Which?'), true, TS))).toEqual(['C', 'question-q1'])
  })

  it('drops a row whose ONLY content is a persona, which renders "(empty response)"', () => {
    /* The reported symptom, read off the source rather than guessed at.
     *
     * `ChatMessageBubble` prints `(empty response)` when a row has no prose, no
     * audio and no supplemental content; `ChatMessageList` never passes
     * `hasSupplementalContent` for an assistant row. A persona is chrome on an
     * empty bubble, not content — so a row holding nothing but one used to
     * survive the drop here, and what the operator saw was `(empty response)`
     * sitting directly ABOVE the question card.
     *
     * `rawResponse` and `tools` are the two exemptions that are real content, and
     * they are asserted in the case above. */
    const personaOnly: ChatMessage[] = [
      { ...openContainerSlot([], 'C', TS)[0]!, persona: 'Reviewer' },
    ]
    expect(keys(attachQuestionRow(personaOnly, q('q1', 'Which?'), true, TS))).toEqual(['question-q1'])
    // The falsifier: provenance on a row that DID say something still keeps it,
    // which is what the old `!row.persona` clause was actually protecting.
    const prose: ChatMessage[] = [
      { ...openContainerSlot([], 'C', TS)[0]!, persona: 'Reviewer', text: 'Checking the pane.' },
    ]
    expect(keys(attachQuestionRow(prose, q('q1', 'Which?'), true, TS))).toEqual(['C', 'question-q1'])
  })

  it('keeps a non-blocking fence from opening a slot (it is a new turn)', () => {
    let rows: ChatMessage[] = []
    rows = openContainerSlot(rows, 'C', TS)
    const fence = ['Pick one:', '```question', '{"id":"f1"}', '```'].join('\n')
    rows = finalizeContainer(rows, 'C', fence, TS)
    const withFence = attachQuestionRow(rows, q('f1', 'Pick one?'), false, TS)
    const answered = answerQuestion(withFence, 'f1', TS)
    expect(keys(answered)).toEqual(['C', 'question-f1'])
  })

  it('adopts an optimistic slot instead of duplicating it', () => {
    const optimistic: ChatMessage[] = [
      { key: 'slot-open-1-1', role: 'assistant', text: '', streaming: true, ts: TS },
    ]
    const adopted = openContainerSlot(optimistic, 'message-response-real', TS)
    expect(keys(adopted)).toEqual(['message-response-real'])
    expect(containerOf(adopted[0]!)).toBe('message-response-real')
    // A second start for the same container is a no-op, not a second row.
    expect(openContainerSlot(adopted, 'message-response-real', TS)).toBe(adopted)
  })
})
it('only exact managed receipt closes its own card; cancellation and duplicate never mint a reply on a stopped turn', async () => {
  const {settleManagedQuestion}=await import('../responseSlots')
  const one={...q('managed1','Which?'),managed:true,turnId:'first'}
  const two={...q('managed2','Other?'),managed:true,turnId:'second'}
  const rows=attachQuestionRow(attachQuestionRow([],one,true,TS),two,true,TS)
  const settled=settleManagedQuestion(rows,'managed1','cancelled',false,TS)
  expect(settled.find(row=>row.question?.id==='managed1')).toMatchObject({questionAnswered:true,questionState:'cancelled'})
  expect(settled.find(row=>row.question?.id==='managed2')?.questionAnswered).toBe(false)
  expect(settleManagedQuestion(settled,'managed1','answered',true,TS)).toBe(settled)
  expect(settleManagedQuestion(settled,'wrong','answered',true,TS)).toBe(settled)
})
