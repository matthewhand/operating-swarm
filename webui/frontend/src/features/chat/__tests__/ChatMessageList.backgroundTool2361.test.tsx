/**
 * Tests for Issue #2361: Background slow tool call & Ctrl-B detachment in ChatMessageList.
 */
import { render, screen, fireEvent, act } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import { ToolCallPopup } from '../../../components/ToolCallPopup'
import {
  recordToolPhaseFrame,
  recordTurnFrame,
  resetTurnRegistry,
  type ToolPhaseFrame,
} from '../../../lib/agentTurns'
import { chatMessageListPropsFor } from './chatMessageListHarness'

vi.mock('../../lib/api', () => ({ configuredRemotes: () => [] }))

const toolFrame = (
  id: string,
  name: string,
  status: string,
  agentId: string,
  backgroundable = true,
): ToolPhaseFrame => ({ kind: 'tool_status', id, name, status, agentId, backgroundable, conversationId: 'conv1' })

const STREAMING_MESSAGE = {
  key: 'assistant-streaming-1',
  role: 'assistant',
  text: 'generating...',
  streaming: true,
  ts: '2026-10-18T08:00:00Z',
  tools: [
    { id: 'tool-call-1', name: 'slow_task', status: 'running', backgroundable: true },
  ],
}

function makeProps(overrides: Record<string, any> = {}) {
  const msg = overrides.messages ? overrides.messages[0] : STREAMING_MESSAGE
  return chatMessageListPropsFor(msg ? [msg] : [], {
    ToolCallPopup,
    ChatMessageBubble: function Bubble({ children, avatar, text }: any) {
      return (
        <div data-testid="chat-bubble">
          {avatar}
          <div>{text}</div>
          {children}
        </div>
      )
    },
    agentKind: 'api',
    isStreaming: true,
    isStreamingAssistant: true,
    activeChatAgentId: 'codey',
    selectedBlueprint: 'codey',
    threadKey: 'codey',
    conversationId: 'conv1',
    streamingMessage: msg,
    ...overrides,
  })
}

describe('ChatMessageList background tool detachment (#2361)', () => {
  beforeEach(() => {
    resetTurnRegistry()
  })

  it('renders Background button on RunningStopBadge when tool is in flight, and triggers sendDetachTool on click', () => {
    const sendDetachTool = vi.fn()
    act(() => {
      recordTurnFrame({ kind: 'turn_started', turnId: 't1', agentId: 'codey' }, 'conv1')
      recordToolPhaseFrame(toolFrame('call-1', 'slow_task', 'running', 'codey'))
    })

    render(<ChatMessageList {...makeProps({ sendDetachTool })} />)

    const bgBtn = screen.getByTestId('agent-row-background')
    expect(bgBtn).toBeInTheDocument()
    fireEvent.click(bgBtn)
    expect(sendDetachTool).toHaveBeenCalledWith('call-1')
  })

  it('intercepts Ctrl-B to detach in-flight tool call, preventing default browser action', () => {
    const sendDetachTool = vi.fn()
    act(() => {
      recordTurnFrame({ kind: 'turn_started', turnId: 't1', agentId: 'codey' }, 'conv1')
      recordToolPhaseFrame(toolFrame('call-1', 'slow_task', 'running', 'codey'))
    })

    render(<ChatMessageList {...makeProps({ sendDetachTool })} />)

    const event = new KeyboardEvent('keydown', {
      key: 'b',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    const prevented = !window.dispatchEvent(event)
    expect(prevented).toBe(true)
    expect(sendDetachTool).toHaveBeenCalledWith('call-1')
  })

  it('does NOT intercept Ctrl-B when no tool is in flight', () => {
    const sendDetachTool = vi.fn()
    act(() => {
      recordTurnFrame({ kind: 'turn_started', turnId: 't1', agentId: 'codey' }, 'conv1')
      // No tool active
    })

    render(<ChatMessageList {...makeProps({ sendDetachTool, messages: [{ ...STREAMING_MESSAGE, tools: [] }] })} />)

    const event = new KeyboardEvent('keydown', {
      key: 'b',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    window.dispatchEvent(event)
    expect(sendDetachTool).not.toHaveBeenCalled()
  })

  it('renders Background button in ToolCallPopup for running tools', () => {
    const sendDetachTool = vi.fn()
    render(<ChatMessageList {...makeProps({ sendDetachTool })} />)

    const detachBtn = screen.getByTestId('tool-detach-button')
    expect(detachBtn).toBeInTheDocument()
    fireEvent.click(detachBtn)
    expect(sendDetachTool).toHaveBeenCalledWith('tool-call-1')
  })

  it('offers only scoped eligible exact call controls, never ambiguous Ctrl-B', () => {
    const sendDetachTool = vi.fn()
    act(() => {
      recordTurnFrame({ kind: 'turn_started', turnId: 't1', agentId: 'codey' }, 'conv1')
      recordToolPhaseFrame(toolFrame('a', 'slow_task', 'running', 'codey', true))
      recordToolPhaseFrame(toolFrame('b', 'slow_task', 'running', 'codey', false))
      recordTurnFrame({ kind: 'turn_started', turnId: 't2', agentId: 'codey' }, 'other')
      recordToolPhaseFrame({ ...toolFrame('foreign', 'slow_task', 'running', 'codey'), conversationId: 'other' })
    })
    render(<ChatMessageList {...makeProps({ sendDetachTool, messages: [{
      ...STREAMING_MESSAGE, tools: [
        { id: 'a', name: 'slow_task', status: 'running', backgroundable: true },
        { id: 'b', name: 'slow_task', status: 'running', backgroundable: false },
      ],
    }] })} />)
    expect(screen.queryByTestId('agent-row-background')).not.toBeInTheDocument()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true }))
    expect(sendDetachTool).not.toHaveBeenCalled()
    const button = screen.getByTestId('tool-detach-button')
    fireEvent.click(button)
    expect(sendDetachTool).toHaveBeenCalledExactlyOnceWith('a')
  })

  it('renders Backgrounded status badge when tool status is backgrounded', () => {
    const backgroundedMessage = {
      ...STREAMING_MESSAGE,
      tools: [
        { id: 'tool-call-2', name: 'slow_task', status: 'backgrounded' },
      ],
    }
    render(<ChatMessageList {...makeProps({ messages: [backgroundedMessage] })} />)

    const badge = screen.getByTestId('tool-status-badge')
    expect(badge).toHaveTextContent('Backgrounded')
  })
})
