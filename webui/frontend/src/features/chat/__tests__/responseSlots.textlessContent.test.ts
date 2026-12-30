/**
 * The anti-drift half of the prose-less row rule.
 *
 * `responseSlots.ts` decides whether a prose-less assistant row is a slot (drop
 * it) or content (keep it), and it decides that by naming the payloads
 * `ChatMessageList` paints in place of prose. Those two lists cannot import each
 * other — one is a predicate over runtime values, the other is a JSX tree — so
 * this test stands in for the link: it reads the `ChatMessage` fields declared in
 * the source and FAILS for any field that is neither declared content nor
 * declared non-content.
 *
 * The point is that the next person to add a card to `ChatMessageList` learns
 * about this from a red test rather than from a screenshot of a vanished card. A
 * field added to the interface is ambiguous by construction (it might be
 * metadata like `ts`), so the ambiguity IS the failure this reports.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { ROW_CONTENT_FIELDS, hasRowContent } from '../responseSlots'
import type { ChatMessage } from '../chatMessages'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Field names declared on the `ChatMessage` interface, read from the source. */
function declaredChatMessageFields(): string[] {
  const source = readFileSync(resolve(HERE, '../chatMessages.ts'), 'utf8')
  const start = source.indexOf('export interface ChatMessage {')
  // A moved or renamed interface makes this read empty, and the classification
  // test then passes vacuously — so assert the read found the declaration.
  expect(source.slice(0, Math.max(start, 0))).toContain('')
  expect(start).toBeGreaterThan(-1)
  const body = source.slice(start, source.indexOf('\n}', start))
  const fields = new Set<string>()
  for (const line of body.split('\n')) {
    const match = /^\s{2}([A-Za-z_][A-Za-z0-9_]*)\??\s*:/.exec(line)
    if (match?.[1]) fields.add(match[1])
  }
  return [...fields]
}

/**
 * Fields that carry NO transcript content of their own: identity, lifecycle and
 * attribution. Each is named here with why, so widening this list is a decision
 * somebody wrote down rather than a silent change.
 */
const NON_CONTENT: Record<string, string> = {
  replyLink: 'Identity and navigation only. No quote body in the record.',
  pendingEnvelope: 'Socket retry target only. Never rendered as a turn.',
  protectedComposerSend: 'Receipt lifecycle metadata on an optimistic user row.',
  replySubmission: 'Correlates a provisional slot with its user echo.',
  key: 'row identity',
  containerId: 'which backend container the row is a slice of',
  role: 'which renderer branch runs',
  text: 'the prose hasRowContent is asked about, so it is not content BY ITSELF here',
  streaming: 'lifecycle, not content',
  pending: 'optimistic-echo lifecycle flag',
  sendFailed: 'optimistic-echo lifecycle flag',
  sendFailure: 'Reason for a failed send, displayed only on an existing optimistic echo.',
  edited: 'provenance flag on a row that already carries prose',
  staleAfterEdit: 'Status for a previously persisted answer.',
  providerSwitch: 'Details for an existing provider handoff status row.',
  cliProvider: 'Provider attribution only.',
  responseError: 'Classification for a response carrying an error message.',
  questionBlocking: 'card shape, covered by question',
  questionAnswered: 'card lifecycle, covered by question',
  questionSettling: 'pending acknowledgment, covered by question',
  questionState: 'terminal acknowledgment, covered by question',
  decisionStatus: 'Lifecycle of an existing decision card; does not create a row.',
  agentQuestionAnswered: 'card lifecycle, covered by agentQuestion',
  ts: 'timestamp',
  recordedAction: 'Provenance for an action already carried by the message.',
  producedBy: 'attribution line on a row that already carries prose',
  speakerAgentId: 'attribution line on a row that already carries prose',
  persona:
    'attribution, and on its own it is NOT enough to keep a row: a row with no ' +
    'text and nothing but a persona renders the literal string "(empty response)" ' +
    'under the badge, which is exactly the empty bubble this drop exists to ' +
    'prevent. Provenance keeps a row that has prose and never rescues one that ' +
    'has none. Pinned by responseSlots.test.ts.',
  railEventAt: 'Source timestamp for a rail preview. It cannot create transcript content.',
  railReceivedAt: 'Receipt timestamp for a rail preview. It cannot create transcript content.',
  accessories: 'the persona badge, which needs persona to be rendered at all',
  rateLimit: 'painted only for status rows (ChatMessageList.tsx:854)',
  carriedSummary: 'painted only for status rows (ChatMessageList.tsx:854)',
  followupSuggestions: 'controls appended to an existing assistant reply',
  handoffTeamId: 'destination metadata on an existing handoff notice',
}

describe('prose-less row registry', () => {
  it('classifies every declared ChatMessage field as content or non-content', () => {
    const declared = declaredChatMessageFields()
    expect(declared.length).toBeGreaterThan(20)
    const unclassified = declared.filter(
      (field) =>
        !(field in NON_CONTENT) && !(ROW_CONTENT_FIELDS as readonly string[]).includes(field),
    )
    // `unclassified` names every ChatMessage field that is neither declared content
    // in responseSlots.ts nor declared metadata here. If ChatMessageList paints one
    // in place of prose, add it to ROW_CONTENT_FIELDS; if it is metadata, name it in
    // NON_CONTENT with the reason.
    expect(unclassified).toEqual([])
  })

  it('keeps every field it names, on a row that holds nothing else', () => {
    for (const field of ROW_CONTENT_FIELDS) {
      const row = { key: 'C', role: 'assistant', text: '', streaming: false } as unknown as Record<
        string,
        unknown
      >
      // Each field needs its own value shape; a truthy sentinel is enough, because
      // the predicate asks presence rather than contents. `kind` and the two
      // array-valued fields are checked by value, so they get values that satisfy
      // the check rather than a bare `true`.
      row.key = 'C'
      row.role = 'assistant'
      row.text = ''
      row.streaming = false
      if (field === 'kind') row.kind = 'prior_history'
      else if (field === 'tools') row.tools = [{}]
      else if (field === 'reactions') row.reactions = [{}]
      else if (field === 'question') row.question = { id: 'q' }
      else if (field === 'teamRun') {
        row.teamRun = {
          batch_id: 'batch', roster_id: 'team',
          legs: [{ id: 'worker', label: 'Worker', status: 'done' }],
        }
      } else if (field === 'externalTask') row.externalTask = { taskId: 't1', taskKind: 'paperclip', remoteId: 'rem-1', status: 'running' }
      else row[field] = true
      // Each field must count as content on a prose-less row.
      expect(hasRowContent(row as unknown as ChatMessage)).toBe(true)
    }
  })

  it.each(['refused', 'dropped'] as const)('treats a %s send as delivery metadata', sendFailure => {
    expect(hasRowContent({
      key: 'C', role: 'assistant', text: '', streaming: false, sendFailed: true, sendFailure,
    })).toBe(false)
  })

  it('still calls a genuinely empty slot contentless', () => {
    expect(
      hasRowContent({ key: 'C', role: 'assistant', text: '', streaming: false }),
    ).toBe(false)
  })

  it('does not treat a status-only payload as assistant content', () => {
    // Both paint only inside `if (isStatusRole(message.role))`, so keeping the row
    // for them would preserve a bubble the operator never sees.
    const row = {
      key: 'C',
      role: 'assistant',
      text: '',
      streaming: false,
      rateLimit: { waitSeconds: 5 },
    } as unknown as ChatMessage
    expect(hasRowContent(row)).toBe(false)
  })
})