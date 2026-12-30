/**
 * A reaction click persists only when the row has finished streaming and the
 * socket can accept the frame. A down socket must not paint a reaction the
 * server never stored.
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../chatMessages'
import { useChatTurnOps, type UseChatTurnOpsOptions } from '../useChatTurnOps'

function harness(
  messages: ChatMessage[],
  ws: { readyState: number; send: ReturnType<typeof vi.fn> } | null,
) {
  let threads: Record<string, ChatMessage[]> = { codey: messages }
  const addToast = vi.fn()
  const setThreads = (
    updater: (prev: Record<string, ChatMessage[]>) => Record<string, ChatMessage[]>,
  ) => {
    threads = updater(threads)
  }
  const options: UseChatTurnOpsOptions = {
    selectedBlueprint: 'codey',
    setSearchParams: vi.fn(),
    messages,
    submitUserText: vi.fn(),
    conversationId: 'c1',
    threadKey: 'codey',
    threads,
    setThreads,
    wsRef: { current: ws as unknown as WebSocket },
    lastUserTextRef: { current: '' },
    conversationIdRef: { current: 'c1' },
    messagesEditable: false,
    setAwaitingAssistant: vi.fn(),
    setEditingKey: vi.fn(),
    addToast,
  }
  const hook = renderHook(() => useChatTurnOps(options))
  return { hook, addToast, getThreads: () => threads }
}

describe('toggleMessageReaction persist gate', () => {
  it('does not paint or send a reaction on a streaming row', () => {
    const send = vi.fn()
    const { hook, getThreads } = harness(
      [{ key: 'a', role: 'assistant', text: '…', streaming: true }],
      { readyState: 1, send },
    )
    act(() => {
      hook.result.current.toggleMessageReaction(0, '👍')
    })
    expect(getThreads().codey[0].reactions).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })

  it('does not paint a reaction when the socket cannot persist it', () => {
    const send = vi.fn()
    const { hook, addToast, getThreads } = harness(
      [{ key: 'a', role: 'assistant', text: 'hello', streaming: false }],
      { readyState: 3, send },
    )
    act(() => {
      hook.result.current.toggleMessageReaction(0, '👍')
    })
    expect(getThreads().codey[0].reactions).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Could not save reaction' }),
    )
  })

  it('paints and sends when the row is settled and the socket is open', () => {
    const send = vi.fn()
    const { hook, addToast, getThreads } = harness(
      [{ key: 'a', role: 'assistant', text: 'hello', streaming: false }],
      { readyState: 1, send },
    )
    act(() => {
      hook.result.current.toggleMessageReaction(0, '👍')
    })
    expect(getThreads().codey[0].reactions?.[0]?.emoji).toBe('👍')
    expect(send).toHaveBeenCalledWith('{"reaction":{"index":0,"emoji":"👍"}}')
    expect(addToast).not.toHaveBeenCalled()
  })
})
