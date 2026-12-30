import { __resetRailPreviewScopeForTests } from '../railPreviewScope'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  getOrCreateAgentChatSession,
  loadAgentChatSessions,
  persistableMessages,
  putAgentChatSession,
  threadKeyForAgent,
} from '../agentChatSessions'

describe('agentChatSessions', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('uses a distinct persisted conversation id per agent', () => {
    const support = getOrCreateAgentChatSession('support')
    const hybrid = getOrCreateAgentChatSession('hybrid_team')
    const skeptic = getOrCreateAgentChatSession('skeptic')
    expect(support.conversationId).toBeTruthy()
    expect(hybrid.conversationId).toBeTruthy()
    expect(skeptic.conversationId).toBeTruthy()
    expect(support.conversationId).not.toBe(hybrid.conversationId)
    expect(hybrid.conversationId).not.toBe(skeptic.conversationId)
    expect(getOrCreateAgentChatSession('support').conversationId).toBe(
      support.conversationId,
    )
  })

  it('restores messages after put + reload', () => {
    const session = getOrCreateAgentChatSession('support')
    putAgentChatSession('support', {
      conversationId: session.conversationId,
      messages: [
        { key: 'u1', role: 'user', text: 'hi support' },
        { key: 'a1', role: 'assistant', text: 'hello from support' },
      ],
    })
    const again = getOrCreateAgentChatSession('support')
    expect(again.conversationId).toBe(session.conversationId)
    expect(again.messages).toEqual([
      { key: 'u1', role: 'user', text: 'hi support' },
      { key: 'a1', role: 'assistant', text: 'hello from support' },
    ])
    expect(loadAgentChatSessions().hybrid_team).toBeUndefined()
  })

  it('drops empty streaming stubs from persistable messages', () => {
    expect(
      persistableMessages([
        { key: 'u1', role: 'user', text: 'hi', streaming: false },
        { key: 'a1', role: 'assistant', text: '', streaming: true },
        { key: 'a2', role: 'assistant', text: 'done', streaming: false },
      ]),
    ).toEqual([
      { key: 'u1', role: 'user', text: 'hi' },
      { key: 'a2', role: 'assistant', text: 'done' },
    ])
  })

  it('treats a blank agent id as its own thread key', () => {
    expect(threadKeyForAgent('')).toBe('')
    expect(threadKeyForAgent('  support  ')).toBe('support')
  })
})

it('preserves explicit event and receiver instants through repeated persistence, without optimistic clocks', () => {
  const eventAt = '2026-12-28T21:00:00Z'
  const receivedAt = '2026-12-28T21:01:00Z'
  const rows = persistableMessages([
    { key: 'a', role: 'assistant', text: 'complete', streaming: false, ts: '2026-12-28T20:59:00Z', railEventAt: eventAt, railReceivedAt: receivedAt },
    { key: 'pending', role: 'assistant', text: 'streaming', streaming: true, ts: eventAt },
    { key: 'legacy', role: 'assistant', text: 'unknown', streaming: false, ts: eventAt },
  ])
  expect(rows).toEqual([
    { key: 'a', role: 'assistant', text: 'complete', ts: eventAt, receivedAt },
    { key: 'legacy', role: 'assistant', text: 'unknown' },
  ])
  putAgentChatSession('timestamp-test', { conversationId: 'c', messages: rows })
  expect(loadAgentChatSessions()['timestamp-test'].messages).toEqual(rows)
})

it('reconciles a prior receiver observation by exact reply identity only within the same conversation', () => {
  const receivedAt = '2026-12-28T21:01:00Z'
  putAgentChatSession('hydrated', { conversationId: 'first', messages: [
    { key: 'message-response-1', eventId: 'r1', role: 'assistant', text: 'answer', receivedAt },
  ] })
  putAgentChatSession('hydrated', { conversationId: 'first', messages: [
    { key: 'hist-0', eventId: 'r1', role: 'assistant', text: 'answer' },
    { key: 'hist-1', eventId: 'r2', role: 'assistant', text: 'answer' },
  ] })
  expect(loadAgentChatSessions().hydrated.messages.map(m => m.receivedAt)).toEqual([receivedAt, undefined])
  putAgentChatSession('hydrated', { conversationId: 'second', messages: [
    { key: 'hist-0', eventId: 'r1', role: 'assistant', text: 'answer' },
  ] })
  expect(loadAgentChatSessions().hydrated.messages[0].receivedAt).toBeUndefined()
})

beforeEach(() => __resetRailPreviewScopeForTests('a'.repeat(64)))
