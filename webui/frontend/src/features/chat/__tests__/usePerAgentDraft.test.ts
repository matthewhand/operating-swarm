/**
 * #1331 + #2475 — durable chat composer drafts.
 *
 * Verifies the durable-draft contract across reload, multi-conversation/agent
 * scoping, submission lifecycle (key removal, protection of in-flight typing),
 * privacy guarantees (no unprompted server prefs sync), account isolation,
 * multi-tab sync, and resilient storage degradation.
 */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_DRAFTS_INITIALIZED_KEY,
  AGENT_DRAFTS_STORAGE_KEY,
  __resetAgentDraftsForTests,
  buildDraftKey,
  clearAgentDraft,
  clearAllDrafts,
  getAgentDraft,
  isDraftsSyncEnabled,
  moveDraftIfEmpty,
  removeSubmittedDraft,
  setAgentDraft,
  setDraftPrincipal,
  setDraftsSyncEnabled,
  usePerAgentDraft,
} from '../usePerAgentDraft'
import { fetchUserPrefs, saveUserPrefs } from '../../../lib/userPrefs'

vi.mock('../../../lib/userPrefs', () => ({
  fetchUserPrefs: vi.fn(async () => null),
  saveUserPrefs: vi.fn(async () => null),
}))

describe('#1331 + #2475 usePerAgentDraft', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAgentDraftsForTests()
  })

  it('keeps each agent draft in its own slot across a switch', () => {
    const { result, rerender } = renderHook(({ id }: { id: string }) => usePerAgentDraft(id), {
      initialProps: { id: 'agent-a' },
    })

    act(() => result.current[1]('draft for A'))
    expect(result.current[0]).toBe('draft for A')

    rerender({ id: 'agent-b' })
    expect(result.current[0]).toBe('')

    act(() => result.current[1]('draft for B'))
    expect(result.current[0]).toBe('draft for B')

    rerender({ id: 'agent-a' })
    expect(result.current[0]).toBe('draft for A')

    rerender({ id: 'agent-b' })
    expect(result.current[0]).toBe('draft for B')
  })

  it('persists to localStorage and restores both on reload (fresh module)', async () => {
    setAgentDraft('agent-a', 'alpha')
    setAgentDraft('agent-b', 'beta')
    expect(window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY)).toContain('alpha')

    vi.resetModules()
    const fresh = await import('../usePerAgentDraft')
    expect(fresh.getAgentDraft('agent-a')).toBe('alpha')
    expect(fresh.getAgentDraft('agent-b')).toBe('beta')
  })

  it('a cleared draft removes the key from localStorage and never resurfaces', () => {
    const { result, rerender } = renderHook(({ id }: { id: string }) => usePerAgentDraft(id), {
      initialProps: { id: 'agent-a' },
    })
    act(() => result.current[1]('temporary'))
    act(() => result.current[1](''))

    rerender({ id: 'agent-b' })
    rerender({ id: 'agent-a' })
    expect(result.current[0]).toBe('')
    expect(getAgentDraft('agent-a')).toBe('')

    // #2475: key is completely deleted from localStorage so empty keys do not accumulate
    expect(JSON.parse(window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY) ?? '{}')).toEqual({})
  })

  it('supports the updater-function form used by voice / typing-anywhere', () => {
    const { result } = renderHook(() => usePerAgentDraft('agent-a'))
    act(() => result.current[1]((prev) => prev + 'h'))
    act(() => result.current[1]((prev) => prev + 'i'))
    expect(result.current[0]).toBe('hi')
    expect(getAgentDraft('agent-a')).toBe('hi')
  })

  it('normalizes an empty agent id to the default agent slot', () => {
    setAgentDraft('', 'support draft')
    expect(getAgentDraft('')).toBe('support draft')
    expect(getAgentDraft('_default')).toBe('support draft')
  })

  describe('conversation and room scoping (#2475)', () => {
    it('builds scoped and bare keys properly', () => {
      expect(buildDraftKey('agent-a')).toBe('agent-a')
      expect(buildDraftKey('agent-a', 'thread-1')).toBe(`thread-1${'\u001f'}agent-a`)
      expect(buildDraftKey('', 'room:123')).toBe(`room:123${'\u001f'}_default`)
    })

    it('does not collide when a conversation id and an agent id both contain colons', () => {
      // remote seats use agent ids like "remote:box" and conversation ids that
      // can also contain colons. A colon joiner stores both pairs in one slot.
      setAgentDraft('box', 'one', 'remote-session:remote')
      setAgentDraft('remote:box', 'two', 'remote-session')
      expect(getAgentDraft('box', 'remote-session:remote')).toBe('one')
      expect(getAgentDraft('remote:box', 'remote-session')).toBe('two')
    })

    it('adopts a legacy per-agent draft into the first chat and does not copy it elsewhere', () => {
      setAgentDraft('grok', 'legacy hello')
      const first = renderHook(() => usePerAgentDraft('grok', 'thread-1'))
      expect(first.result.current[0]).toBe('legacy hello')
      const second = renderHook(() => usePerAgentDraft('grok', 'thread-2'))
      expect(second.result.current[0]).toBe('')
      const room = renderHook(() =>
        usePerAgentDraft('grok', 'room:alpha', { adoptLegacy: false }),
      )
      expect(room.result.current[0]).toBe('')
      expect(getAgentDraft('grok')).toBe('')
    })

    it('scopes independent drafts by conversationId for the same agent', () => {
      const { result, rerender } = renderHook(
        ({ agent, conv }: { agent: string; conv: string }) => usePerAgentDraft(agent, conv),
        {
          initialProps: { agent: 'grok', conv: 'thread-1' },
        },
      )

      act(() => result.current[1]('Question in thread 1'))
      expect(result.current[0]).toBe('Question in thread 1')

      rerender({ agent: 'grok', conv: 'thread-2' })
      expect(result.current[0]).toBe('')

      act(() => result.current[1]('Question in thread 2'))
      expect(result.current[0]).toBe('Question in thread 2')

      rerender({ agent: 'grok', conv: 'thread-1' })
      expect(result.current[0]).toBe('Question in thread 1')
    })

    it('scopes room chat drafts with room identifier', () => {
      setAgentDraft('critic', 'Room critique draft', 'room:alpha-room')
      expect(getAgentDraft('critic', 'room:alpha-room')).toBe('Room critique draft')
      // Independent from bare seat draft
      expect(getAgentDraft('critic')).toBe('')
    })
  })

  describe('submission lifecycle & race protection (#2475)', () => {
    it('removes only the submitted draft key on accepted send', () => {
      setAgentDraft('agent-a', 'alpha draft')
      setAgentDraft('agent-b', 'beta draft')

      const removed = removeSubmittedDraft('agent-a', 'alpha draft')
      expect(removed).toBe(true)
      expect(getAgentDraft('agent-a')).toBe('')
      expect(getAgentDraft('agent-b')).toBe('beta draft')

      const stored = JSON.parse(window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY) ?? '{}')
      expect(stored['agent-a']).toBeUndefined()
      expect(stored['agent-b']).toBe('beta draft')
    })

    it('preserves newer text typed while an async send is in flight', () => {
      setAgentDraft('agent-a', 'original send')

      // User continues typing while send is in flight
      setAgentDraft('agent-a', 'original send with additional typing')

      // Completed send attempts to clear with its snapshot text
      const removed = removeSubmittedDraft('agent-a', 'original send')
      expect(removed).toBe(false)

      // The draft retains the newer text
      expect(getAgentDraft('agent-a')).toBe('original send with additional typing')
    })

    it('removes conversation-scoped draft on accepted submit', () => {
      setAgentDraft('agent-a', 'scoped text', 'conv-123')
      const removed = removeSubmittedDraft('agent-a', 'scoped text', 'conv-123')
      expect(removed).toBe(true)
      expect(getAgentDraft('agent-a', 'conv-123')).toBe('')
    })

    it('does not delete another conversation draft when one submit is accepted', () => {
      setAgentDraft('critic', 'chat draft')
      setAgentDraft('critic', 'room draft', 'room:1')
      const removed = removeSubmittedDraft('critic', 'room draft', 'room:1')
      expect(removed).toBe(true)
      expect(getAgentDraft('critic', 'room:1')).toBe('')
      expect(getAgentDraft('critic')).toBe('chat draft')
    })

    it('keeps newer text that differs only by surrounding whitespace', () => {
      setAgentDraft('agent-a', 'hello ')
      const removed = removeSubmittedDraft('agent-a', 'hello')
      expect(removed).toBe(false)
      expect(getAgentDraft('agent-a')).toBe('hello ')
    })

    it('moves a placeholder room draft onto the agent that later owns the box', () => {
      setAgentDraft('room', 'typed before members loaded', 'room:1')
      setAgentDraft('builder', 'already there', 'room:1')
      moveDraftIfEmpty('room', 'builder', 'room:1')
      expect(getAgentDraft('builder', 'room:1')).toBe('already there')
      expect(getAgentDraft('room', 'room:1')).toBe('typed before members loaded')

      __resetAgentDraftsForTests()
      setAgentDraft('room', 'typed before members loaded', 'room:1')
      moveDraftIfEmpty('room', 'builder', 'room:1')
      expect(getAgentDraft('builder', 'room:1')).toBe('typed before members loaded')
      expect(getAgentDraft('room', 'room:1')).toBe('')
    })

    it('clearAgentDraft deletes the key on explicit discard', () => {
      setAgentDraft('agent-a', 'discard text')
      clearAgentDraft('agent-a')
      expect(getAgentDraft('agent-a')).toBe('')
      expect(JSON.parse(window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY) ?? '{}')['agent-a']).toBeUndefined()
    })

    it('clearAllDrafts wipes all drafts in memory and storage', () => {
      setAgentDraft('agent-a', 'draft 1')
      setAgentDraft('agent-b', 'draft 2')
      clearAllDrafts()
      expect(getAgentDraft('agent-a')).toBe('')
      expect(getAgentDraft('agent-b')).toBe('')
      expect(window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY)).toBe('{}')
    })
  })

  describe('privacy & server prefs sync policy (#2475)', () => {
    it('does NOT push drafts to server user preferences by default', async () => {
      vi.useFakeTimers()
      try {
        setAgentDraft('agent-a', 'private local typing')
        vi.advanceTimersByTime(2000)
        expect(saveUserPrefs).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('pushes to server user preferences only when sync is explicitly enabled', async () => {
      vi.useFakeTimers()
      try {
        setDraftsSyncEnabled(true)
        expect(isDraftsSyncEnabled()).toBe(true)

        setAgentDraft('agent-a', 'synced typing')
        vi.advanceTimersByTime(1000)
        expect(saveUserPrefs).toHaveBeenCalledWith({
          values: { message_drafts: { 'agent-a': 'synced typing' } },
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it('isolates the active draft on an account switch and restores it when that account returns', () => {
      setDraftPrincipal('user:alice')
      setAgentDraft('agent-a', "Alice's secret draft")
      expect(getAgentDraft('agent-a')).toBe("Alice's secret draft")

      setDraftPrincipal('user:bob')
      expect(getAgentDraft('agent-a')).toBe('')
      expect(window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY)).toBe('{}')
      setAgentDraft('agent-a', "Bob's draft")

      setDraftPrincipal('user:alice')
      expect(getAgentDraft('agent-a')).toBe("Alice's secret draft")
      setDraftPrincipal('user:bob')
      expect(getAgentDraft('agent-a')).toBe("Bob's draft")
    })

    it('syncs an opted-in deletion so a submitted draft is not seeded back from preferences', () => {
      vi.useFakeTimers()
      try {
        setDraftsSyncEnabled(true)
        setAgentDraft('agent-a', 'synced typing')
        vi.advanceTimersByTime(1000)
        vi.mocked(saveUserPrefs).mockClear()
        expect(removeSubmittedDraft('agent-a', 'synced typing')).toBe(true)
        vi.advanceTimersByTime(1000)
        expect(saveUserPrefs).toHaveBeenCalledWith({
          values: { message_drafts: {} },
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it('hides the previous account drafts when preferences resolve a different principal', async () => {
      setDraftPrincipal('user:alice')
      setAgentDraft('agent-a', "Alice's secret draft")
      window.localStorage.setItem(AGENT_DRAFTS_INITIALIZED_KEY, 'true')
      vi.mocked(fetchUserPrefs).mockResolvedValueOnce({
        object: 'user_preferences',
        principal: 'user:bob',
        guest: false,
        empty: false,
        favourites: [],
        hidden_agents: [],
        hostname_override: '',
        context_auto_compress_pct: 80,
        context_strategy: 'summarise',
        context_cull_trigger_pct: 80,
        context_cull_fraction_pct: 30,
        agent_dropdowns: {},
        values: {
          message_drafts: { 'agent-a': 'bob historical' },
        },
      } as never)
      renderHook(() => usePerAgentDraft('agent-a'))
      const pending = vi.mocked(fetchUserPrefs).mock.results.at(-1)?.value
      await act(async () => {
        await pending
      })
      expect(getAgentDraft('agent-a')).toBe('bob historical')
      expect(window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY)).not.toContain("Alice's secret draft")
    })

    it('never resurrects a deleted/submitted draft via stale preferences hydration', async () => {
      // Simulate historical draft present on server
      vi.mocked(fetchUserPrefs).mockResolvedValueOnce({
        object: 'user_preferences',
        principal: 'user:alice',
        guest: false,
        empty: false,
        favourites: [],
        hidden_agents: [],
        hostname_override: '',
        context_auto_compress_pct: 80,
        context_strategy: 'summarise',
        context_cull_trigger_pct: 80,
        context_cull_fraction_pct: 30,
        agent_dropdowns: {},
        values: {
          message_drafts: { 'agent-a': 'stale historical text' },
        },
      } as any)

      // Mark browser initialized (i.e. user had previously initialized or submitted)
      window.localStorage.setItem(AGENT_DRAFTS_INITIALIZED_KEY, 'true')

      const { result } = renderHook(() => usePerAgentDraft('agent-a'))
      const pending = vi.mocked(fetchUserPrefs).mock.results.at(-1)?.value
      await act(async () => {
        await pending
      })

      // Must remain empty, NOT resurrected from server prefs
      expect(result.current[0]).toBe('')
      expect(getAgentDraft('agent-a')).toBe('')
    })
  })

  describe('multi-tab synchronization (#2475)', () => {
    it('adopts draft updates written by another tab via storage event', () => {
      const { result } = renderHook(() => usePerAgentDraft('agent-a'))
      expect(result.current[0]).toBe('')

      act(() => {
        window.localStorage.setItem(
          AGENT_DRAFTS_STORAGE_KEY,
          JSON.stringify({ 'agent-a': 'draft from tab 2' }),
        )
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: AGENT_DRAFTS_STORAGE_KEY,
            newValue: JSON.stringify({ 'agent-a': 'draft from tab 2' }),
          }),
        )
      })

      expect(result.current[0]).toBe('draft from tab 2')
      expect(getAgentDraft('agent-a')).toBe('draft from tab 2')
    })

    it('accepts another tab clearing the submitted text and keeps newer local typing', () => {
      const key = buildDraftKey('agent-a', 'thread-1')
      setAgentDraft('agent-a', 'hello', 'thread-1')
      const previous = JSON.stringify({ [key]: 'hello' })
      setAgentDraft('agent-a', 'hello more', 'thread-1')
      act(() => {
        window.localStorage.setItem(AGENT_DRAFTS_STORAGE_KEY, '{}')
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: AGENT_DRAFTS_STORAGE_KEY,
            oldValue: previous,
            newValue: '{}',
          }),
        )
      })
      expect(getAgentDraft('agent-a', 'thread-1')).toBe('hello more')

      setAgentDraft('agent-a', 'sent text', 'thread-1')
      const beforeClear = window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY)
      act(() => {
        window.localStorage.setItem(AGENT_DRAFTS_STORAGE_KEY, '{}')
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: AGENT_DRAFTS_STORAGE_KEY,
            oldValue: beforeClear,
            newValue: '{}',
          }),
        )
      })
      expect(getAgentDraft('agent-a', 'thread-1')).toBe('')
    })
  })

  describe('multiline, Unicode, and resilient degradation (#2475)', () => {
    it('preserves multiline text and Unicode emojis verbatim', () => {
      const content = 'Line 1: 🤖 Agent Swarm\nLine 2: 🚀 Unicode 日本語 / العربية\n\tTabbed line 3'
      setAgentDraft('agent-a', content)
      expect(getAgentDraft('agent-a')).toBe(content)

      const stored = JSON.parse(window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY) ?? '{}')
      expect(stored['agent-a']).toBe(content)
    })

    it('degrades gracefully when localStorage throws quota or security error', () => {
      const setItemSpy = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
        throw new DOMException('QuotaExceededError')
      })

      const { result } = renderHook(() => usePerAgentDraft('agent-a'))
      // Typing must NOT throw
      expect(() => {
        act(() => result.current[1]('in-memory despite quota error'))
      }).not.toThrow()

      // In-memory store continues to function for active session
      expect(result.current[0]).toBe('in-memory despite quota error')
      expect(getAgentDraft('agent-a')).toBe('in-memory despite quota error')

      setItemSpy.mockRestore()
    })
  })
})
