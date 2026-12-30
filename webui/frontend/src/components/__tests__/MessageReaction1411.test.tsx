import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ToastProvider } from '../DaisyUI'
import { ChatMessageBubble } from '../ChatMessageBubble'
import MessageReactionPills from '../MessageReactionPills'
import MessageRowActions from '../MessageRowActions'
import { THEME_REACTION_EMOJIS } from '../../lib/bubbleThemes/reactions'

/**
 * The picker cases moved to ReactionAgentOnly1927.test.tsx: the operator
 * palette is gone, so there is nothing left here to open.
 */
describe('#1411 the agent palette is the agent tool set', () => {
  it('keeps the reaction-only turn rendering with no text body', () => {
    render(
      <ChatMessageBubble
        role="assistant"
        agentName="Jeeves"
        text=""
        streaming={false}
        editing={false}
        reactionOnly
        onCancelEdit={() => {}}
        onSaveEdit={() => {}}
        theme="speech"
      >
        <MessageReactionPills
          alwaysVisible
          reactions={[{ emoji: '👍', count: 1, agentReacted: true }]}
        />
      </ChatMessageBubble>,
    )
    const row = screen.getByTestId('message-reactions-row')
    expect(screen.getByTestId('reaction-only-bubble')).toBeInTheDocument()
    expect(screen.getByTestId('chat-bubble')).toHaveAttribute('data-reaction-only', 'true')
    expect(screen.getByTestId('reaction-👍')).toHaveTextContent('👍')
    expect(screen.queryByText('ship it')).not.toBeInTheDocument()
    expect(row).toHaveAttribute('data-always-visible', 'true')
    expect(row.className).not.toContain('md:opacity-0')
    expect(screen.getByTestId('reaction-👍').className).not.toContain('opacity-45')
  })

  it('still exports the theme sets the agent tool is validated against', () => {
    // The palette is no longer a picker; it is the enum on the tool schema.
    expect(THEME_REACTION_EMOJIS.irc).not.toContain('🚀')
    expect(THEME_REACTION_EMOJIS.speech).toContain('🚀')
  })
})

describe('#1411 action row without a reaction control', () => {
  it('still mounts its other actions', () => {
    const onReply = vi.fn()
    render(
      <ToastProvider>
        <MessageRowActions text="hello" onReply={onReply} />
      </ToastProvider>,
    )
    const row = screen.getByTestId('os-message-row-actions')
    expect(row).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reply to message' }))
    expect(onReply).toHaveBeenCalled()
  })
})
