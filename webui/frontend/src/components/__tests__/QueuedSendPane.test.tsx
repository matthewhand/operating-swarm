import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueuedSendPane } from '../QueuedSendPane'
import {
  QUEUED_PANE_MAX_HEIGHT_CLASS,
  type QueuedSendRow,
} from '../../lib/chatQueue'

function row(id: string, text: string): QueuedSendRow {
  return { id, text, createdAt: 1 }
}

describe('QueuedSendPane (REQ-90)', () => {
  it('renders nothing when the queue is empty', () => {
    const { container } = render(
      <QueuedSendPane
        rows={[]}
        onChangeText={vi.fn()}
        onDelete={vi.fn()}
        onHoldIdsChange={vi.fn()}
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('caps the pane at one-third and lists labelled queued rows', () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      row(`q${index}`, `queued follow-up ${index}`),
    )
    render(
      <QueuedSendPane
        rows={many}
        maxHeightPx={300}
        onChangeText={vi.fn()}
        onDelete={vi.fn()}
        onHoldIdsChange={vi.fn()}
      />,
    )
    const pane = screen.getByTestId('queued-send-pane')
    expect(pane).toHaveClass('os-queued-pane')
    expect(pane).toHaveClass(QUEUED_PANE_MAX_HEIGHT_CLASS)
    expect(pane).toHaveClass('overflow-y-auto')
    expect(pane.style.maxHeight).toBe('300px')
    expect(screen.getAllByTestId('queued-row')).toHaveLength(12)
    expect(screen.getAllByText('Queued').length).toBe(12)
    expect(screen.getAllByTestId('queued-row')[0]).toHaveAttribute('data-status', 'queued')
  })

  it('keeps edits private until Save and restores focus when editing closes', async () => {
    const user = userEvent.setup()
    const onChangeText = vi.fn()
    const onHoldIdsChange = vi.fn()
    render(
      <QueuedSendPane
        rows={[row('q1', 'original')]}
        onChangeText={onChangeText}
        onDelete={vi.fn()}
        onHoldIdsChange={onHoldIdsChange}
      />,
    )
    const edit = () => screen.getByRole('button', { name: 'Edit queued message: original' })
    await user.click(edit())
    expect(onHoldIdsChange).toHaveBeenCalledWith(['q1'])
    const editor = screen.getByRole('textbox', { name: 'Edit queued message' })
    expect(editor).toHaveFocus()
    fireEvent.change(editor, { target: { value: 'discard this' } })
    fireEvent.keyDown(editor, { key: 'Escape', isComposing: true })
    expect(editor).toHaveFocus()
    expect(editor).toHaveValue('discard this')
    await user.tab()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    expect(onChangeText).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(edit()).toHaveFocus()
    expect(onHoldIdsChange).toHaveBeenLastCalledWith([])

    await user.click(edit())
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit queued message' }), {
      target: { value: 'revised' },
    })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onChangeText).toHaveBeenCalledExactlyOnceWith('q1', 'revised')
    expect(edit()).toHaveFocus()
  })

  it('deletes a queued row so it never sends', () => {
    const onDelete = vi.fn()
    render(
      <QueuedSendPane
        rows={[row('q1', 'drop me')]}
        onChangeText={vi.fn()}
        onDelete={onDelete}
        onHoldIdsChange={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete queued message: drop me' }))
    expect(onDelete).toHaveBeenCalledWith('q1')
  })
})

describe('QueuedSendPane (#1232 send-immediately)', () => {
  it('renders a per-row send-immediately button that fires with the row id', () => {
    const onRequestSend = vi.fn()
    render(
      <QueuedSendPane
        rows={[row('q1', 'first'), row('q2', 'second')]}
        onChangeText={vi.fn()}
        onDelete={vi.fn()}
        onHoldIdsChange={vi.fn()}
        onRequestSend={onRequestSend}
      />,
    )
    const buttons = screen.getAllByTestId('queued-row-send')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]).toHaveAttribute('aria-label', 'Send now: first')
    expect(buttons[0]).toHaveAttribute('title', 'Send now')
    fireEvent.click(buttons[1])
    expect(onRequestSend).toHaveBeenCalledWith('q2')
  })

  it('send button is optional (legacy mounts without the prop still render)', () => {
    render(
      <QueuedSendPane
        rows={[row('q1', 'first')]}
        onChangeText={vi.fn()}
        onDelete={vi.fn()}
        onHoldIdsChange={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('queued-row-send')).not.toBeInTheDocument()
  })

  it('send button does not open the row editor', () => {
    const onRequestSend = vi.fn()
    render(
      <QueuedSendPane
        rows={[row('q1', 'first')]}
        onChangeText={vi.fn()}
        onDelete={vi.fn()}
        onHoldIdsChange={vi.fn()}
        onRequestSend={onRequestSend}
      />,
    )
    fireEvent.click(screen.getByTestId('queued-row-send'))
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(onRequestSend).toHaveBeenCalledTimes(1)
  })
})

describe('QueuedSendPane (#198 preview and prioritization)', () => {
  it('truncates previews to 80 chars with fade class and full text on hover', () => {
    render(
      <QueuedSendPane
        rows={[row('q1', `${'x'.repeat(120)} tail`)]}
        onChangeText={vi.fn()}
        onDelete={vi.fn()}
        onHoldIdsChange={vi.fn()}
      />,
    )
    const text = screen.getByRole('button', { name: /^Edit queued message: x{20}/ })
    expect(text).toHaveClass('is-truncated')
    expect(text).toHaveAttribute('title', `${'x'.repeat(120)} tail`)
    expect(text.textContent).toBe(`${'x'.repeat(80)}…`)
  })

  it('leaves short previews untouched', () => {
    render(
      <QueuedSendPane
        rows={[row('q1', 'short and sweet')]}
        onChangeText={vi.fn()}
        onDelete={vi.fn()}
        onHoldIdsChange={vi.fn()}
      />,
    )
    const text = screen.getByRole('button', { name: 'Edit queued message: short and sweet' })
    expect(text).not.toHaveClass('is-truncated')
    expect(text.textContent).toBe('short and sweet')
  })

  it('labels the selected row and prevents a second priority action', () => {
    render(<QueuedSendPane
      rows={[row('q1', 'first')]}
      onChangeText={vi.fn()}
      onDelete={vi.fn()}
      onHoldIdsChange={vi.fn()}
      onRequestSend={vi.fn()}
      sendingRowId="q1"
      waitingLabel="Waiting for tool"
    />)
    const waiting = screen.getByRole('button', { name: 'Waiting for tool: first' })
    expect(waiting).toHaveTextContent('Waiting for tool')
    expect(waiting).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete queued message: first' })).toBeEnabled()
  })

  // #1093 (6): the Clear-all affordance is retired — per-row close buttons
  // cover the same job, so no header strip is reserved.
  it('renders no Clear-all control at all (#1093)', () => {
    render(
      <QueuedSendPane
        rows={[row('q1', 'first'), row('q2', 'second')]}
        onChangeText={vi.fn()}
        onDelete={vi.fn()}
        onHoldIdsChange={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('queued-clear-all')).toBeNull()
    expect(screen.queryByText('Clear all')).toBeNull()
  })
})
