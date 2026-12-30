import { __resetRailPreviewScopeForTests } from '../railPreviewScope'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  classifyErrorPreview,
  getRowLastMessage,
  selectLatestMessage,
  truncateSnippet,
  PREVIEW_SNIPPET_MAX_CHARS,
} from '../chatTime'
import {
  AGENT_CHAT_SESSIONS_EVENT,
  putAgentChatSession,
} from '../agentChatSessions'

describe('REQ-177: Rail preview snippet and live updates', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  describe('truncateSnippet', () => {
    it('returns short strings untouched and normalized', () => {
      expect(truncateSnippet('Hello world')).toBe('Hello world')
      expect(truncateSnippet('  Multi   space   words  ')).toBe('Multi space words')
    })

    it('truncates at maxChars and appends an ellipsis', () => {
      const longText = 'A'.repeat(120)
      const truncated = truncateSnippet(longText, 50)
      expect(truncated).toHaveLength(51) // 50 chars + 1 ellipsis
      expect(truncated.endsWith('…')).toBe(true)
    })

    it('uses PREVIEW_SNIPPET_MAX_CHARS (100) by default', () => {
      const longText = 'B'.repeat(150)
      const truncated = truncateSnippet(longText)
      expect(truncated).toHaveLength(PREVIEW_SNIPPET_MAX_CHARS + 1)
    })
  })

  describe('selectLatestMessage', () => {
    it('returns null for empty or invalid messages', () => {
      expect(selectLatestMessage([])).toBeNull()
      expect(selectLatestMessage([{ role: 'status', text: 'switched model' }])).toBeNull()
      expect(selectLatestMessage([{ role: 'assistant', text: '   ' }])).toBeNull()
    })

    it('prefers the latest assistant message over user messages', () => {
      const messages = [
        { role: 'user', text: 'Can you help me?', key: 'user-1' },
        { role: 'assistant', text: 'Certainly! How can I assist you?', key: 'asst-1' },
        { role: 'user', text: 'What is the weather?', key: 'user-2' },
      ]
      const selected = selectLatestMessage(messages)
      expect(selected).not.toBeNull()
      expect(selected?.role).toBe('assistant')
      expect(selected?.text).toBe('Certainly! How can I assist you?')
    })

    it('falls back to the latest user message if no assistant message exists', () => {
      const messages = [
        { role: 'user', text: 'First query', key: 'user-1' },
        { role: 'user', text: 'Follow-up query waiting for response', key: 'user-2' },
      ]
      const selected = selectLatestMessage(messages)
      expect(selected).not.toBeNull()
      expect(selected?.role).toBe('user')
      expect(selected?.text).toBe('Follow-up query waiting for response')
    })
  })

  describe('getRowLastMessage', () => {
    it('returns null snippet and placeholder description when thread is empty', () => {
      const res = getRowLastMessage('support', [], { description: 'Support agent description' })
      expect(res.snippet).toBe('Support agent description')
    })


    it('does not claim CLI activity is a message timestamp', () => {
      const res = getRowLastMessage('qwen', [], { description: 'Qwen agent' }, 1725500020000)
      expect(res.timestamp).toBeNull()
      const none = getRowLastMessage('qwen', [], { description: 'Qwen agent' })
      expect(none.timestamp).toBeNull()
    })

    it('resolves the latest assistant message from localStorage session', () => {
      putAgentChatSession('support', {
        conversationId: 'conv-123',
        messages: [
          { key: 'msg-user-1725500000000', role: 'user', text: 'Hello support' },
          { key: 'opaque-message-id', role: 'assistant', text: 'Hello! I am here to help you.', ts: '2024-09-05T05:33:25Z' },
        ],
      })

      const res = getRowLastMessage('support', [], { description: 'Support agent description' })
      expect(res.snippet).toBe('Hello! I am here to help you.')
      expect(res.timestamp).toBe(Date.parse('2024-09-05T05:33:25Z'))
    })

    it('falls back to latest user message if agent has not replied yet', () => {
      putAgentChatSession('codey', {
        conversationId: 'conv-456',
        messages: [
          { key: 'user-1-1725500010000', role: 'user', text: 'Please write a script for me', receivedAt: '2024-09-05T05:33:30Z' },
        ],
      })

      const res = getRowLastMessage('codey', [], { description: 'Code generator' })
      expect(res.snippet).toBe('Please write a script for me')
      expect(res.timestamp).toBe(Date.parse('2024-09-05T05:33:30Z'))
    })

    it('publishes the public rail event after storing a message for the verified account', () => {
      expect(AGENT_CHAT_SESSIONS_EVENT).toBe('swarm:agent-chat-sessions')
      let eventFired = false
      let detailAgent: string | undefined

      const listener = (event: Event) => {
        eventFired = true
        detailAgent = (event as CustomEvent).detail?.agentId
      }
      window.addEventListener(AGENT_CHAT_SESSIONS_EVENT, listener)

      putAgentChatSession('support', {
        conversationId: 'conv-123',
        messages: [
          { key: 'user-1-1725500000000', role: 'user', text: 'Hi' },
          { key: 'asst-1-1725500002000', role: 'assistant', text: 'Live assistant answer' },
        ],
      })

      expect(eventFired).toBe(true)
      expect(detailAgent).toBe('support')

      const res = getRowLastMessage('support')
      expect(res.snippet).toBe('Live assistant answer')

      window.removeEventListener(AGENT_CHAT_SESSIONS_EVENT, listener)
    })

    it('clears snippet without stale leftovers when thread is emptied', () => {
      putAgentChatSession('support', {
        conversationId: 'conv-123',
        messages: [
          { key: 'asst-1', role: 'assistant', text: 'Old message' },
        ],
      })

      expect(getRowLastMessage('support').snippet).toBe('Old message')

      // Emptied thread
      putAgentChatSession('support', {
        conversationId: 'conv-123',
        messages: [],
      })

      const res = getRowLastMessage('support', [], { description: 'Fallback description' })
      expect(res.snippet).toBe('Fallback description')
    })
  })
})

// #844 — server-derived activity snippets hydrate rail rows on first paint.
describe('#844 server snippet hydration', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('prefers the server last_message over the static description', () => {
    const res = getRowLastMessage(
      'remote-trueforge',
      [],
      { description: 'TrueForge remote', last_message: 'Refactored the sandbox loader' },
    )
    expect(res.snippet).toBe('Refactored the sandbox loader')
  })

  it('pairs the server snippet with the server instant', () => {
    const res = getRowLastMessage(
      'remote-trueforge',
      [],
      { last_message: 'Deployed PR #12', last_message_at: '2026-09-18T10:00:00+00:00' },
    )
    expect(res.snippet).toBe('Deployed PR #12')
    expect(res.timestamp).toBe(Date.parse('2026-09-18T10:00:00+00:00'))
  })

  it('server snippet wins over the local-session thread when both exist', () => {
    putAgentChatSession('support', {
      conversationId: 'conv-844',
      messages: [
        { key: 'msg-user-1725500000000', role: 'user', text: 'Local-only question' },
        { key: 'msg-asst-1725500005000', role: 'assistant', text: 'Local-only reply' },
      ],
    })
    const res = getRowLastMessage(
      'support',
      [],
      { description: 'Support', last_message: 'Fresher server-side answer' },
    )
    expect(res.snippet).toBe('Fresher server-side answer')
    expect(res.previewClass).toBe('reply')
  })

  it('classifies an API-error snippet as an error preview (#1441)', () => {
    expect(classifyErrorPreview('[API Error: 429]')).toBe('error')
    expect(classifyErrorPreview('No CLI backend is configured')).toBe('error')
    expect(classifyErrorPreview('shipped it')).toBe('reply')
    const res = getRowLastMessage(
      'remote-trueforge',
      [],
      {
        last_message: 'gateway reset',
        last_message_class: 'error',
      },
    )
    expect(res.snippet).toBe('gateway reset')
    expect(res.previewClass).toBe('error')
  })

  it('does not paint a user prompt or a quiet description as an error', () => {
    putAgentChatSession('remote-trueforge', {
      conversationId: 'conv-user-only',
      messages: [
        { key: 'msg-user-1725500000000', role: 'user', text: 'No CLI agents are configured.' },
      ],
    })
    const userOnly = getRowLastMessage('remote-trueforge', [])
    expect(userOnly.snippet).toBe('No CLI agents are configured.')
    expect(userOnly.previewClass).toBe('reply')

    const description = getRowLastMessage('quiet', [], {
      description: 'endpoint not configured',
    })
    expect(description.snippet).toBe('endpoint not configured')
    expect(description.previewClass).toBe('reply')
  })

  it('classifies a local assistant error from the full text, not the truncation', () => {
    const full = `${'ok '.repeat(40)}endpoint not configured`
    putAgentChatSession('remote-long', {
      conversationId: 'conv-long-error',
      messages: [{ key: 'msg-asst-1725500005000', role: 'assistant', text: full }],
    })
    const res = getRowLastMessage('remote-long', [])
    expect(res.snippet?.endsWith('…')).toBe(true)
    expect(res.snippet).not.toContain('endpoint not configured')
    expect(res.previewClass).toBe('error')
  })
})

describe('event-paired rail recency', () => {
  beforeEach(() => localStorage.clear())
  const older = '2026-12-28T21:00:00Z'
  const later = '2026-12-28T21:01:00Z'
  it('retains provider time ahead of a later local receive observation', () => {
    putAgentChatSession('a', { conversationId: 'c', messages: [
      { key: 'opaque', role: 'assistant', text: 'Provider reply', ts: older, receivedAt: later },
    ] })
    expect(getRowLastMessage('a')).toMatchObject({ snippet: 'Provider reply', timestamp: Date.parse(older) })
  })
  it('uses local completed-response receive time when provider instant is absent', () => {
    putAgentChatSession('a', { conversationId: 'c', messages: [
      { key: 'opaque', role: 'assistant', text: 'Observed reply', receivedAt: later },
    ] })
    expect(getRowLastMessage('a')).toMatchObject({ snippet: 'Observed reply', timestamp: Date.parse(later) })
  })
  it('never guesses an ID or combines a server timestamp and a different local snippet', () => {
    putAgentChatSession('a', { conversationId: 'c', messages: [
      { key: 'msg-asst-1725500005000', role: 'assistant', text: 'Undated reply' },
    ] })
    expect(getRowLastMessage('a', [], { last_message_at: later }, Date.parse(later)))
      .toMatchObject({ snippet: 'Undated reply', timestamp: null })
  })
  it('selects a complete newer local event rather than borrowing the older server pair', () => {
    putAgentChatSession('a', { conversationId: 'c', messages: [
      { key: 'opaque', role: 'assistant', text: 'New answer', receivedAt: later },
    ] })
    expect(getRowLastMessage('a', [], { last_message: 'Old error', last_message_at: older, last_message_class: 'error' }))
      .toMatchObject({ snippet: 'New answer', timestamp: Date.parse(later), previewClass: 'reply' })
  })
  it('shows no age for a native session updatedAt or opaque date on the message', () => {
    expect(getRowLastMessage('a', [{ updatedAt: Date.parse(later), snippet: 'Native session snippet' }]))
      .toMatchObject({ snippet: 'Native session snippet', timestamp: null })
    putAgentChatSession('a', { conversationId: 'c', messages: [
      { key: 'opaque', role: 'assistant', text: 'Unknown', ts: '2026-12-28' },
    ] })
    expect(getRowLastMessage('a').timestamp).toBeNull()
  })
})

beforeEach(() => __resetRailPreviewScopeForTests('a'.repeat(64)))


it('does not upgrade a historical import or insertion clock into an event', async () => {
  const { parseThreadMessage } = await import('../agentChat')
  const parsed = parseThreadMessage({
    role: 'assistant', content: 'old', ts: '2026-12-28T21:00:00Z', rail_time_unknown: true,
  })
  expect(parsed?.rail_time_unknown).toBe(true)
  const { chatMessageFromThreadRow } = await import('../../features/chat/chatMessages')
  expect(chatMessageFromThreadRow(parsed!, 0).railEventAt).toBeUndefined()
  const received = parseThreadMessage({role: 'assistant', content: 'old', ts: '2026-12-28T21:00:00Z',
    rail_time_unknown: true, received_at: '2026-12-28T21:02:00Z'})
  const row = chatMessageFromThreadRow(received!, 0)
  expect(row.railEventAt).toBeUndefined()
  expect(row.railReceivedAt).toBe('2026-12-28T21:02:00Z')
})
