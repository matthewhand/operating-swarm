/**
 * One parse per turn, not one per render, in the real bubble.
 *
 * The transcript re-renders on every streamed token, and the bubble body
 * re-renders whenever its own state moves (the stream-replies toggle) even
 * though the text on screen is unchanged. Re-parsing on either is pure waste,
 * and the turn being parsed is the longest one in the app — a CLI reply full of
 * terminal chrome.
 *
 * FAIL-BEFORE: re-rendering with unchanged content called the parser twice.
 * With the bubble calling the parser directly, "once across both renders"
 * fails at 2.
 */
import { act, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/messageArtifacts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/messageArtifacts')>()
  return { ...actual, extractThinkingBlock: vi.fn(actual.extractThinkingBlock) }
})

import { extractThinkingBlock } from '../lib/messageArtifacts'
import { __resetMessageArtifactsMemoForTests } from '../lib/messageArtifactsMemo'
import { STREAM_REPLIES_CHANGED_EVENT } from '../lib/streamReplies'
import { ChatMessageBubble } from './ChatMessageBubble'

const parse = extractThinkingBlock as unknown as ReturnType<typeof vi.fn>
const parseCalls = () => parse.mock.calls.length

/** A reply in the shape the stripper exists for: box chrome around real prose. */
const CLI_REPLY = [
  'Here is what changed.',
  '┃ ┃ ┃ ┃ Build GLM-5.3-Flash ╹▀▀▀▀ 35.3K (4%) ctrl+p commands',
  'The deploy is green.',
].join('\n')

function renderBubble(text: string) {
  return render(
    <ChatMessageBubble
      role="assistant"
      agentName="Codey"
      text={text}
      streaming={false}
      editing={false}
      onCancelEdit={() => {}}
      onSaveEdit={() => {}}
    />,
  )
}

/** The bubble body re-renders on this event with the text on screen unchanged. */
function rerenderWithoutChangingText() {
  act(() => {
    window.dispatchEvent(new CustomEvent(STREAM_REPLIES_CHANGED_EVENT))
  })
}

beforeEach(() => {
  __resetMessageArtifactsMemoForTests()
  parse.mockClear()
})

describe('the bubble parses its text once, not once per render', () => {
  it('does not re-parse a turn whose text has not changed', () => {
    renderBubble(CLI_REPLY)
    expect(screen.getByTestId('chat-md')).toBeInTheDocument()
    expect(parseCalls()).toBe(1)

    rerenderWithoutChangingText()
    expect(parseCalls()).toBe(1)

    rerenderWithoutChangingText()
    expect(parseCalls()).toBe(1)
  })

  it('re-parses when the turn text actually changes', () => {
    const view = renderBubble('First half of the answer.')
    expect(parseCalls()).toBe(1)

    view.rerender(
      <ChatMessageBubble
        role="assistant"
        agentName="Codey"
        text="First half of the answer, and then some more."
        streaming={false}
        editing={false}
        onCancelEdit={() => {}}
        onSaveEdit={() => {}}
      />,
    )
    expect(parseCalls()).toBe(2)
    expect(screen.getByTestId('chat-md')).toHaveTextContent('and then some more')
  })

  it('leaves the rendered turn identical across a re-render that changed nothing', () => {
    renderBubble(CLI_REPLY)
    const before = screen.getByTestId('chat-md').innerHTML

    rerenderWithoutChangingText()

    expect(screen.getByTestId('chat-md').innerHTML).toBe(before)
    // The chrome line is stripped, so it is absent from what the user sees.
    expect(screen.getByTestId('chat-md')).not.toHaveTextContent('Build GLM-5.3-Flash')
    expect(screen.getByTestId('chat-md')).toHaveTextContent('The deploy is green.')
  })

  it('still renders the thinking block, and its disclosure still toggles', () => {
    // The parse decides whether this block exists at all, so a memo that
    // returned the wrong record would silently drop it. The `<details>`
    // `onToggle` is the only way the user opens and closes it.
    const onToggleThinking = vi.fn()
    render(
      <ChatMessageBubble
        role="assistant"
        agentName="Codey"
        text={'<think>\nweighing options A and B\n</think>\nWe recommend A.'}
        streaming={false}
        editing={false}
        onCancelEdit={() => {}}
        onSaveEdit={() => {}}
        onToggleThinking={onToggleThinking}
      />,
    )

    const block = screen.getByTestId('chat-thinking-block')
    expect(block).toBeInTheDocument()
    expect(block).not.toHaveAttribute('open')
    expect(screen.getByTestId('chat-thinking-content')).toHaveTextContent('weighing options A and B')
    expect(screen.getByTestId('chat-md')).toHaveTextContent('We recommend A.')

    act(() => {
      block.setAttribute('open', '')
      block.dispatchEvent(new Event('toggle', { bubbles: false }))
    })
    expect(onToggleThinking).toHaveBeenCalledWith(true)
  })
})
