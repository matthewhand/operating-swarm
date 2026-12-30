import { Fragment, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ChatMessageBubble } from './ChatMessageBubble'
import { QuestionCard } from './QuestionCard'
import { ToolCallPopup } from './ToolCallPopup'

const props = {
  role: 'assistant' as const,
  agentName: 'Reviewer',
  text: '',
  streaming: false,
  editing: false,
  onCancelEdit: () => {},
  onSaveEdit: () => {},
}

describe('structured assistant content supplies the bubble without an empty-response label', () => {
  it.each(['speech', 'simple', 'irc'] as const)('keeps a real question answerable in %s', (theme) => {
    const choose = vi.fn()
    const { unmount } = render(
      <ChatMessageBubble {...props} theme={theme}>
        <QuestionCard
          question={{ id: 'q', ask: 'Which section?', choices: ['Settings', 'Chat'], other: 'Custom answer' }}
          onChoose={choose}
        />
      </ChatMessageBubble>,
    )
    expect(screen.queryByText('(empty response)')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Settings' }))
    expect(choose).toHaveBeenCalledWith('Settings')
    unmount()
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
  })

  it.each(['done', 'error', 'denied'] as const)('keeps a tool result with status %s visible', (status) => {
    render(
      <ChatMessageBubble {...props}>
        <ToolCallPopup tool={{ id: 't', name: 'read_document', status }} />
      </ChatMessageBubble>,
    )
    expect(screen.queryByText('(empty response)')).not.toBeInTheDocument()
    expect(screen.getByText('read_document')).toBeInTheDocument()
    expect(screen.getByTestId('tool-status-badge')).toHaveAttribute('data-status', status)
  })

  it('keeps tool approval controls usable', () => {
    const decide = vi.fn()
    render(
      <ChatMessageBubble {...props}>
        <ToolCallPopup tool={{ id: 't', name: 'write_document', status: 'running', needsApproval: true }} onDecision={decide} />
      </ChatMessageBubble>,
    )
    expect(screen.queryByText('(empty response)')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(decide).toHaveBeenCalledWith('deny')
  })

  it.each([
    ['absent', undefined],
    ['conditional false', [null, false, undefined, []]],
    ['empty nested fragments', <Fragment><Fragment>{null}</Fragment></Fragment>],
  ] satisfies [string, ReactNode][])('still reports a genuinely empty completion with %s children', (_label, children) => {
    render(<ChatMessageBubble {...props}>{children}</ChatMessageBubble>)
    expect(screen.getByText('(empty response)')).toBeInTheDocument()
  })

  it('keeps prose alongside structured content', () => {
    render(
      <ChatMessageBubble {...props} text="Read completed.">
        <ToolCallPopup tool={{ id: 't', name: 'read_document', status: 'done' }} />
      </ChatMessageBubble>,
    )
    expect(screen.getByText('Read completed.')).toBeInTheDocument()
    expect(screen.getByText('read_document')).toBeInTheDocument()
    expect(screen.queryByText('(empty response)')).not.toBeInTheDocument()
  })

  it('updates the fallback when structured content arrives or is removed', () => {
    const { rerender } = render(<ChatMessageBubble {...props} />)
    expect(screen.getByText('(empty response)')).toBeInTheDocument()
    rerender(
      <ChatMessageBubble {...props}>
        <ToolCallPopup tool={{ id: 't', name: 'read_document', status: 'done' }} />
      </ChatMessageBubble>,
    )
    expect(screen.queryByText('(empty response)')).not.toBeInTheDocument()
    expect(screen.getByText('read_document')).toBeInTheDocument()
    rerender(<ChatMessageBubble {...props} />)
    expect(screen.getByText('(empty response)')).toBeInTheDocument()
  })

  it('keeps the pending response indicator until a turn finishes', () => {
    const { container, rerender } = render(<ChatMessageBubble {...props} streaming />)
    expect(container.querySelector('.loading-dots')).toBeInTheDocument()
    expect(screen.queryByText('(empty response)')).not.toBeInTheDocument()
    rerender(<ChatMessageBubble {...props} />)
    expect(container.querySelector('.loading-dots')).not.toBeInTheDocument()
    expect(screen.getByText('(empty response)')).toBeInTheDocument()
  })
})
