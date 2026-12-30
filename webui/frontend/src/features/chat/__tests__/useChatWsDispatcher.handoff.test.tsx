/**
 * A handoff frame is announced; a tool-call frame is not.
 *
 * The two peer channels a seat graph can wire reach this same dispatcher and
 * have opposite doctrine, so the assertion is that they stay distinguishable
 * all the way to the row:
 *
 * * `handoff` — control moved, so the transfer is announced, and the notice
 *   lands as `status` chrome. It must NOT claim the assistant slot: the agent
 *   taking over is the single-active-speaker question, and answering it with an
 *   assistant row would make the transfer look like the callee had spoken.
 * * `tool_status` — a subtask, silent apart from its badge.
 *
 * Frames are built through `parseChatWsMessage`, so these run against the real
 * parser rather than a hand-rolled event object.
 */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { MutableRefObject } from 'react'
import { useChatWsDispatcher } from '../useChatWsDispatcher'
import { parseChatWsMessage } from '../../../lib/chatWs'
import type { ChatMessage } from '../chatMessages'
import { resetTurnRegistry } from '../../../lib/agentTurns'

vi.mock('../../../lib/railOrder', () => ({ notifyGenerationComplete: vi.fn() }))

type ThreadMap = Record<string, ChatMessage[]>

/**
 * The dispatcher's `setThreads` is a React setter, so this records what each
 * updater *produces* rather than relying on React to re-render. `start` is the
 * state the page would already be holding, and it seeds the updater's `prev`
 * so the real spread/dedupe logic runs against it.
 */
function dispatch(start: ChatMessage[] = []) {
  const produced: ThreadMap[] = []
  let prev: ThreadMap = { jeeves: start }
  const setThreads = (updater: ThreadMap | ((p: ThreadMap) => ThreadMap)) => {
    const next = typeof updater === 'function' ? updater(prev) : updater
    produced.push(next)
    prev = next
  }
  const attachToolToThread = vi.fn()
  const notifyCtxRef = {
    current: { agentId: 'jeeves', agentName: 'Jeeves', agentKind: 'api', blueprintId: 'jeeves' },
  } as MutableRefObject<{
    agentId: string | null
    agentName: string
    agentKind: string
    blueprintId: string
  }>
  const view = renderHook(() =>
    useChatWsDispatcher({
      activeChatAgentId: 'jeeves',
      attachQuestionToThread: vi.fn(),
      attachToolToThread,
      sendToolDecision: vi.fn(),
      threadKey: 'jeeves',
      useSuggestions: false,
      seatUnread: false,
      pinnedToBottomRef: { current: true },
      setContextUsage: vi.fn(),
      setAgentTurns: vi.fn() as never,
      setFanOutLegs: vi.fn(),
      setAuxTasks: vi.fn(),
      setSuggestionChips: vi.fn(),
      setThreads: setThreads as never,
      setUnreadIds: vi.fn(),
      selectedBlueprint: 'jeeves',
      userKeyCounterRef: { current: 0 },
      notifyCtxRef,
    }),
  )
  /** The thread state after the last dispatched frame. */
  const rows = (): ChatMessage[] => produced.length ? produced[produced.length - 1].jeeves ?? [] : start
  return { view, rows, produced, attachToolToThread }
}

/** The exact payload `swarm.core.turn_phase.emit_handoff` puts on the wire. */
const handoffFrame = (id = 'jeeves:handoff:cos->engineer:0') =>
  parseChatWsMessage(
    JSON.stringify({
      type: 'handoff',
      id,
      text: 'handoff: cos → engineer',
      from_agent: 'cos',
      to_agent: 'engineer',
      agent_id: 'jeeves',
    }),
  )

describe('handoff frames announce in chat', () => {
  beforeEach(() => resetTurnRegistry())
  afterEach(() => resetTurnRegistry())

  it('appends the notice as status chrome, not an assistant row', () => {
    const { view, rows } = dispatch()

    act(() => {
      view.result.current(handoffFrame())
    })

    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatchObject({
      key: 'jeeves:handoff:cos->engineer:0',
      role: 'status',
      text: 'handoff: cos → engineer',
      streaming: false,
    })
    // The load-bearing half: an assistant row here would read as the callee
    // having answered the user.
    expect(rows()[0].role).not.toBe('assistant')
  })

  it('renders the server line verbatim rather than re-deriving it', () => {
    const { view, rows } = dispatch()

    act(() => {
      view.result.current(
        parseChatWsMessage(
          JSON.stringify({
            type: 'handoff',
            id: 'h1',
            text: 'handoff → Engineer',
            from_agent: '',
            to_agent: 'Engineer',
          }),
        ),
      )
    })

    // A server/SPA formatter split would drift; the notice is one string.
    expect(rows()[0].text).toBe('handoff → Engineer')
  })

  it('does not attach a tool badge — a handoff is not a subtask', () => {
    const { view, attachToolToThread } = dispatch()

    act(() => {
      view.result.current(handoffFrame())
    })

    expect(attachToolToThread).not.toHaveBeenCalled()
  })

  it('carries no tool badge, because an announcement is not a speaker', () => {
    const { view, rows } = dispatch()

    act(() => {
      view.result.current(handoffFrame())
    })

    expect(rows()[0].tools).toBeUndefined()
  })

  it('keeps a redelivered frame from stacking a second notice', () => {
    const { view, rows } = dispatch()

    act(() => {
      view.result.current(handoffFrame())
    })
    act(() => {
      view.result.current(handoffFrame())
    })

    expect(rows()).toHaveLength(1)
  })

  it('stacks two genuinely different handoffs', () => {
    const { view, rows } = dispatch()

    act(() => {
      view.result.current(handoffFrame('a'))
    })
    act(() => {
      view.result.current(
        parseChatWsMessage(
          JSON.stringify({
            type: 'handoff',
            id: 'b',
            text: 'handoff: engineer → skeptic',
            from_agent: 'engineer',
            to_agent: 'skeptic',
          }),
        ),
      )
    })

    expect(rows().map((r) => r.text)).toEqual([
      'handoff: cos → engineer',
      'handoff: engineer → skeptic',
    ])
  })

  it('appends after the assistant row it was announced under', () => {
    const { view, rows } = dispatch([
      { key: 'message-response-1', role: 'assistant', text: 'on it', streaming: true },
    ])

    act(() => {
      view.result.current(handoffFrame())
    })

    expect(rows().map((r) => r.role)).toEqual(['assistant', 'status'])
  })

  it('a malformed handoff frame is dropped rather than rendered as an orphan', () => {
    const { view, produced } = dispatch()

    // No `text`: nothing was announced, so there is no notice to show.
    act(() => {
      view.result.current(
        parseChatWsMessage(
          JSON.stringify({
            type: 'handoff',
            id: 'h1',
            from_agent: 'cos',
            to_agent: 'engineer',
          }),
        ),
      )
    })

    expect(produced).toHaveLength(0)
  })

  it('a tool frame still lands on the tool path, not the notice path', () => {
    // The doctrine's second half, from the dispatcher's side: an `as_tool`
    // subtask reaches here as `tool_status` and never as a notice.
    const { view, produced, attachToolToThread } = dispatch()

    act(() => {
      view.result.current(
        parseChatWsMessage(
          JSON.stringify({
            type: 'tool_status',
            id: 'c1',
            name: 'consult_engineer',
            status: 'running',
            agent_id: 'jeeves',
          }),
        ),
      )
    })

    expect(attachToolToThread).toHaveBeenCalledTimes(1)
    // The tool badge is a tool badge; it appends nothing to the transcript.
    expect(produced).toHaveLength(0)
  })
})