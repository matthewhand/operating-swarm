import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_CHAT_SESSIONS_KEY, __resetRailPreviewScopeForTests, getRailPreviewScope, refreshRailPreviewScope, ensureRailPreviewScope } from '../railPreviewScope'
import { loadAgentChatSessions, putAgentChatSession } from '../agentChatSessions'
import { getRowLastMessage, getScopedRowLastMessage } from '../chatTime'
import { fetchAgentThread } from '../agentChat'

const a = 'a'.repeat(64), b = 'b'.repeat(64)
const session = (text: string) => ({ conversationId: 'same-cid', messages: [
  { key: 'same-message', role: 'assistant' as const, text, receivedAt: '2026-12-28T21:01:00Z' },
] })
const prefs = (scope: string, guest = false) => ({
  ok: true, json: async () => ({ guest, rail_cache_scope: scope })
}) as Response

const snapshot = (scope: string, content: string) => new Response(JSON.stringify({
  rail_cache_scope: scope, agent_id:'sameSeat', conversation_id:'same-cid',
  messages:[{role:'assistant', content, ts:'2026-12-28T21:01:00Z'}],
}), {headers:{'Content-Type':'application/json'}})

beforeEach(() => { localStorage.clear(); __resetRailPreviewScopeForTests() })
afterEach(() => { vi.unstubAllGlobals(); __resetRailPreviewScopeForTests(); localStorage.clear() })
describe('owner-scoped rail cache', () => {
  it('never reads legacy, guest or unverified storage; server preview still works', async () => {
    localStorage.setItem(AGENT_CHAT_SESSIONS_KEY, JSON.stringify({ sameSeat: session('old private text') }))
    putAgentChatSession('sameSeat', session('unverified'))
    expect(loadAgentChatSessions()).toEqual({})
    expect(getRowLastMessage('sameSeat', [], {last_message: 'server', last_message_at: '2026-12-28T21:00:00Z'}).snippet).toBe('server')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(prefs(a, true)))
    await refreshRailPreviewScope()
    expect(getRailPreviewScope()).toBeNull()
    expect(getRowLastMessage('sameSeat').snippet).toBeNull()
  })
  it('keeps neither account’s previews after reopening a document', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(prefs(a)))
    await refreshRailPreviewScope()
    expect(getRailPreviewScope()).toBe(a)
    putAgentChatSession('sameSeat', session('A answer'))
    putAgentChatSession('otherSeat', session('other A seat'))
    expect(getRowLastMessage('sameSeat').snippet).toBe('A answer')
    expect(getRowLastMessage('otherSeat').snippet).toBe('other A seat')
    __resetRailPreviewScopeForTests()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(prefs(b)))
    await refreshRailPreviewScope()
    expect(getRowLastMessage('sameSeat').snippet).toBeNull()
    putAgentChatSession('sameSeat', session('B answer'))
    putAgentChatSession('sameSeat', session('stale A write'), a)
    expect(getRowLastMessage('sameSeat').snippet).toBe('B answer')
    __resetRailPreviewScopeForTests()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(prefs(a)))
    await refreshRailPreviewScope()
    expect(getRowLastMessage('sameSeat').snippet).toBeNull()
    expect(localStorage.getItem(AGENT_CHAT_SESSIONS_KEY + ':v2:' + a)).toBeNull()
  })
  it('revokes rather than reassigns an existing document when session owner changes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(prefs(a)))
    await refreshRailPreviewScope()
    putAgentChatSession('sameSeat', session('A answer'))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(prefs(b)))
    await refreshRailPreviewScope()
    expect(getRailPreviewScope()).toBeNull()
    putAgentChatSession('sameSeat', session('old component state'), a)
    putAgentChatSession('sameSeat', session('old component state'), b)
    expect(getRowLastMessage('sameSeat').snippet).toBeNull()
    __resetRailPreviewScopeForTests()
    await refreshRailPreviewScope()
    expect(getRowLastMessage('sameSeat').snippet).toBeNull()
  })
  it('never adopts a response started before first identity proof under a later account', async () => {
    let resolveThread: (response: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/chat/thread/')) return new Promise<Response>(resolve => { resolveThread = resolve })
      return Promise.resolve(prefs(b))
    }))
    const old = fetchAgentThread('sameSeat', 'same-cid', {railOwnerId:'sameSeat'})
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    await refreshRailPreviewScope()
    resolveThread(snapshot(a, 'Earlier account A'))
    await old
    expect(getRailPreviewScope()).toBe(b)
    expect(getScopedRowLastMessage('sameSeat', {rail_cache_scope:a, last_message:'Cached catalog A'}).snippet).toBeNull()
    expect(loadAgentChatSessions()).toEqual({})
    vi.mocked(fetch).mockResolvedValue(snapshot(b, 'Fresh account B'))
    await fetchAgentThread('sameSeat', 'same-cid', {railOwnerId:'sameSeat'})
    expect(getScopedRowLastMessage('sameSeat').snippet).toBe('Fresh account B')
    expect(getScopedRowLastMessage('otherSeat', {rail_cache_scope:b, last_message:'Catalog B'}).snippet).toBe('Catalog B')
  })
  it('discards a late bound A response after revocation, even for an unchanged address', async () => {
    __resetRailPreviewScopeForTests(a)
    let resolveThread: (response: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/chat/thread/')) return new Promise<Response>(resolve => { resolveThread = resolve })
      return Promise.resolve(prefs(b))
    }))
    const old = fetchAgentThread('sameSeat', 'same-cid', {railOwnerId:'sameSeat'})
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    await refreshRailPreviewScope()
    resolveThread(snapshot(a, 'Late A answer'))
    await old
    expect(getRailPreviewScope()).toBeNull()
    expect(loadAgentChatSessions()).toEqual({})
  })
  it('invalidates a pending first owner proof when another tab changes identity', async () => {
    let resolveInitial: (response: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveInitial = resolve }))
      .mockResolvedValue(prefs(b)))
    ensureRailPreviewScope()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    window.dispatchEvent(new StorageEvent('storage', {key:'swarm:rail-preview-owner-v2', newValue:b}))
    resolveInitial(prefs(a))
    await vi.waitFor(() => expect(getRailPreviewScope()).toBe(b))
    expect(getScopedRowLastMessage('sameSeat', {rail_cache_scope:a, last_message:'Old A'}).snippet).toBeNull()
  })
  it('revokes an active cache as soon as another account opens a new tab', async () => {
    __resetRailPreviewScopeForTests(a)
    ensureRailPreviewScope()
    putAgentChatSession('sameSeat', session('A answer'))
    window.dispatchEvent(new StorageEvent('storage', { key: 'swarm:rail-preview-owner-v2', newValue: b }))
    expect(getRailPreviewScope()).toBeNull()
    expect(getRowLastMessage('sameSeat').snippet).toBeNull()
    putAgentChatSession('sameSeat', session('late A write'), a)
    expect(getRowLastMessage('sameSeat').snippet).toBeNull()
  })
})
