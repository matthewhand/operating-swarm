import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  QUEUED_PANE_MAX_HEIGHT_CLASS,
  QUEUED_PANE_MAX_HEIGHT_STYLE,
  QUEUED_PREVIEW_MAX_CHARS,
  QUEUED_SENDS_KEY,
  clearQueuedSends,
  queueStorageId,
  canInterruptQueueTurn,
  drainHoldUntilStreamStarts,
  enqueueQueuedSend,
  generationIsInFlight,
  loadQueuedSends,
  nextDrainableQueuedSend,
  prependQueuedSend,
  queuedPaneMaxHeightPx,
  queuedPreviewIsTruncated,
  queuedPreviewText,
  removeQueuedSend,
  remoteQueueId,
  saveQueuedSends,
  suggestionChipText,
  updateQueuedSend,
  savedRemoteQueueEntries,
} from '../chatQueue'

function makeRow(id: string) {
  return { id, text: `queued ${id}`, createdAt: Date.now() }
}

describe('remote queue identities preserve remote and native session ownership', () => {
  beforeEach(() => {
    localStorage.removeItem(QUEUED_SENDS_KEY)
  })
  afterEach(() => {
    localStorage.removeItem(QUEUED_SENDS_KEY)
  })

  it('keeps sessions on the same remote isolated across a switch away and back', () => {
    const sessionA = remoteQueueId('openwebui', 'agent-a')
    const sessionB = remoteQueueId('openwebui', 'agent-b')
    saveQueuedSends(sessionA, [makeRow('session-a')])
    saveQueuedSends(sessionB, [makeRow('session-b')])

    expect(loadQueuedSends(sessionB).map((row) => row.id)).toEqual(['session-b'])
    expect(loadQueuedSends(sessionA).map((row) => row.id)).toEqual(['session-a'])
  })

  it('uses structured remote identity without splitting hyphenated ids', () => {
    const first = remoteQueueId('remote-a-b', 'session-c-d')
    const second = remoteQueueId('remote-a-b-c', 'session-d')
    saveQueuedSends(first, [makeRow('first')])
    saveQueuedSends(second, [makeRow('second')])

    expect(loadQueuedSends(first).map((row) => row.id)).toEqual(['first'])
    expect(loadQueuedSends(second).map((row) => row.id)).toEqual(['second'])
  })

  it('does not merge ambiguous legacy session keys into another session', () => {
    const legacyRows = [makeRow('legacy')]
    localStorage.setItem(QUEUED_SENDS_KEY, JSON.stringify({
      'remote-openwebui-agent-a': legacyRows,
    }))

    expect(loadQueuedSends(remoteQueueId('openwebui', 'agent-a'))).toEqual([])
    expect(loadQueuedSends('remote-openwebui-agent-a')).toEqual(legacyRows)
  })

  it('preserves draft text and attachments for ambiguous legacy rows', () => {
    const legacyRows = [
      { id: 'legacy-1', text: 'draft pending', createdAt: Date.now(),
        attachments: [{ id: 'att-1', name: 'file.txt' }] },
    ]
    localStorage.setItem(QUEUED_SENDS_KEY, JSON.stringify({
      'remote-herdr-sess-abc': legacyRows,
    }))

    expect(loadQueuedSends(remoteQueueId('herdr', 'sess-abc'))).toEqual([])
    expect(loadQueuedSends('remote-herdr-sess-abc')).toEqual(legacyRows)
  })

  it('keeps blueprint/native Pi queue scoped to conversationId without remote prefix', () => {
    saveQueuedSends('cli-agent-session-xyz', [makeRow('pi-row')])
    saveQueuedSends('api-blueprint-123', [makeRow('api-row')])

    expect(loadQueuedSends('cli-agent-session-xyz').map((r) => r.id)).toEqual(['pi-row'])
    expect(loadQueuedSends('api-blueprint-123').map((r) => r.id)).toEqual(['api-row'])
  })

  it('savedRemoteQueueEntries returns legacy and unbound entries without current session rows', () => {
    const legacyRows = [makeRow('legacy-1')]
    const unboundRows = [makeRow('unbound-1')]
    const sessionRows = [makeRow('session-1')]
    localStorage.setItem(QUEUED_SENDS_KEY, JSON.stringify({
      'remote-openwebui-agent-xyz': legacyRows,
      'remote-queue:["openwebui",""]': unboundRows,
      'remote-queue:["openwebui","agent-xyz"]': sessionRows,
    }))

    const entries = savedRemoteQueueEntries('openwebui', 'agent-xyz')
    expect(entries).toHaveLength(2)
    expect(entries.map(e => e.sourceKey).sort()).toEqual([
      'remote-openwebui-agent-xyz',
      'remote-queue:["openwebui",""]',
    ])
    expect(entries[0].rows).toEqual(legacyRows)
    expect(entries[1].rows).toEqual(unboundRows)
    expect(entries.every(e => e.destinationConfirmed === false)).toBe(true)
  })

  it('savedRemoteQueueEntries returns empty when no legacy/unbound entries exist', () => {
    const sessionRows = [makeRow('session-1')]
    localStorage.setItem(QUEUED_SENDS_KEY, JSON.stringify({
      'remote-queue:["openwebui","agent-xyz"]': sessionRows,
    }))

    expect(savedRemoteQueueEntries('openwebui', 'agent-xyz')).toEqual([])
  })
})

it('holds a refused history read through a reload until explicit retry', () => {
  const key = remoteQueueId('lab', 'saved')
  const row = { ...makeRow('refused'), manualOnly: true, remoteModel: { id: 'chosen', scope: 'owner' },
    attachments: [{ id: 'file', name: 'example.txt' }] }
  saveQueuedSends(key, [row])
  const saved = loadQueuedSends(key)
  expect(saved).toEqual([row])
  expect(nextDrainableQueuedSend(saved, [])).toBeNull()
  clearQueuedSends(key)
})

describe('#885 drain hold — mid-flight remote queueing', () => {
  it('drainHoldUntilStreamStarts pins the in-flight gate across the awaitingAssistant gap for remote seats', () => {
    // #229 clears awaitingAssistant when the seat re-evaluates; without the
    // hold the drain effect fires mid-turn and the row vanishes un-rendered.
    expect(drainHoldUntilStreamStarts('remote')).toBe(true)
    expect(drainHoldUntilStreamStarts('api')).toBe(false)
    expect(drainHoldUntilStreamStarts('cli')).toBe(false)
  })
})

describe('chatQueue (REQ-90)', () => {
  beforeEach(() => {
    localStorage.removeItem(QUEUED_SENDS_KEY)
  })

  afterEach(() => {
    localStorage.removeItem(QUEUED_SENDS_KEY)
  })

  it('persists queued rows with the conversation id', () => {
    const rows = enqueueQueuedSend([], 'first follow-up')
    saveQueuedSends('conv-a', rows)
    expect(loadQueuedSends('conv-a').map((row) => row.text)).toEqual(['first follow-up'])
    expect(loadQueuedSends('conv-b')).toEqual([])
  })

  it('restores queued rows after a simulated refresh', () => {
    saveQueuedSends('conv-a', enqueueQueuedSend([], 'still here'))
    expect(loadQueuedSends('conv-a')[0]?.text).toBe('still here')
  })

  it('drops an empty conversation key when the queue is cleared', () => {
    saveQueuedSends('conv-a', enqueueQueuedSend([], 'gone soon'))
    saveQueuedSends('conv-a', [])
    const raw = localStorage.getItem(QUEUED_SENDS_KEY)
    expect(raw).toBe('{}')
  })

  it('enqueues oldest-first and updates edited text', () => {
    let rows = enqueueQueuedSend([], 'alpha')
    rows = enqueueQueuedSend(rows, 'beta')
    expect(rows.map((row) => row.text)).toEqual(['alpha', 'beta'])
    rows = updateQueuedSend(rows, rows[0]!.id, 'alpha-edited')
    expect(rows[0]?.text).toBe('alpha-edited')
  })

  it('removes a deleted row so it never drains', () => {
    let rows = enqueueQueuedSend([], 'keep')
    rows = enqueueQueuedSend(rows, 'drop')
    const drop = rows[1]!
    rows = removeQueuedSend(rows, drop.id)
    expect(nextDrainableQueuedSend(rows, [])?.text).toBe('keep')
    expect(rows.some((row) => row.id === drop.id)).toBe(false)
  })

  it('skips a focused or dirty row and drains the next ready one', () => {
    let rows = enqueueQueuedSend([], 'editing')
    rows = enqueueQueuedSend(rows, 'ready')
    const held = nextDrainableQueuedSend(rows, [rows[0]!.id])
    expect(held?.text).toBe('ready')
    expect(nextDrainableQueuedSend(rows, [rows[0]!.id, rows[1]!.id])).toBeNull()
  })

  it('treats streaming or awaiting-assistant as in-flight', () => {
    expect(generationIsInFlight([{ streaming: true }], false)).toBe(true)
    expect(generationIsInFlight([{ streaming: false }], true)).toBe(true)
    expect(generationIsInFlight([{ streaming: false }], false)).toBe(false)
  })

  it('caps the pane at one-third of the transcript viewport', () => {
    expect(queuedPaneMaxHeightPx(900)).toBe(300)
    expect(QUEUED_PANE_MAX_HEIGHT_CLASS).toBe('max-h-[33%]')
    expect(QUEUED_PANE_MAX_HEIGHT_STYLE).toBe('33.333%')
  })

  it('reads chip-click text from the suggestion event', () => {
    const event = new CustomEvent('swarm:suggestion-chip', { detail: { text: 'chip prompt' } })
    expect(suggestionChipText(event)).toBe('chip prompt')
    expect(suggestionChipText(new Event('click'))).toBe('')
  })

  it('restores a failed drain at the front', () => {
    const row = enqueueQueuedSend([], 'retry-me')[0]!
    expect(prependQueuedSend([], row)[0]).toEqual(row)
  })

  // #223 — "Clear all" drops every row for one conversation, leaving others intact
  it('clears all rows for one conversation without touching other conversations', () => {
    saveQueuedSends('conv-a', enqueueQueuedSend([], 'a1'))
    saveQueuedSends('conv-a', [...loadQueuedSends('conv-a'), ...enqueueQueuedSend([], 'a2')])
    saveQueuedSends('conv-b', enqueueQueuedSend([], 'b1'))

    clearQueuedSends('conv-a')

    expect(loadQueuedSends('conv-a')).toEqual([])
    expect(loadQueuedSends('conv-b').map((row) => row.text)).toEqual(['b1'])
  })

  it('is a no-op for an unknown conversation', () => {
    saveQueuedSends('conv-b', enqueueQueuedSend([], 'b1'))
    clearQueuedSends('missing')
    expect(loadQueuedSends('conv-b')).toHaveLength(1)
  })

  // #198 — 80-char single-line previews with hover-reveal
  it('collapses whitespace and caps previews at 80 chars with an ellipsis', () => {
    expect(QUEUED_PREVIEW_MAX_CHARS).toBe(80)
    const long = 'a'.repeat(120)
    expect(queuedPreviewText(long)).toBe(`${'a'.repeat(80)}…`)
    const multiline = 'one\n\ntwo   three\tfour'
    expect(queuedPreviewText(multiline)).toBe('one two three four')
    expect(queuedPreviewText('  padded  ')).toBe('padded')
  })

  it('flags which previews are truncated (hover reveals full text)', () => {
    expect(queuedPreviewIsTruncated('a'.repeat(120))).toBe(true)
    expect(queuedPreviewIsTruncated('a'.repeat(80))).toBe(false)
    expect(queuedPreviewIsTruncated('a'.repeat(81))).toBe(true)
    expect(queuedPreviewIsTruncated('short')).toBe(false)
  })
})

describe('queue recipient isolation', () => {
  it('keeps a stale remote parameter from joining two team queues', () => {
    const key = queueStorageId('team-red', 'red', 'prior', 'alpha')
    expect(key).toBe('team-red')
    expect(queueStorageId('team-blue', 'blue', 'prior', 'alpha')).not.toBe(key)
    expect(queueStorageId('team-red', '', '', 'team-red')).not.toBe(key)
    const remote = remoteQueueId('prior', 'alpha')
    expect(queueStorageId(remote, '', '', remote)).not.toBe(remote)
  })

  it('only permits interruption when the member lock identifies the exact recipient', () => {
    expect(canInterruptQueueTurn('crew', 'alpha', 'team#alpha')).toBe(true)
    expect(canInterruptQueueTurn('crew', 'alpha', 'team#beta')).toBe(false)
    expect(canInterruptQueueTurn('crew', 'alpha', 'team')).toBe(false)
    expect(canInterruptQueueTurn('crew', 'all', 'team')).toBe(false)
    expect(canInterruptQueueTurn('crew', 'alpha,beta', 'team')).toBe(false)
  })
})
