import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import SessionPicker from './SessionPicker'
import { osSessionListState } from '../lib/agentSessions'
import type { AgentSession } from '../lib/scaleOutSessions'

function session(
  id: string,
  title: string,
  snippet: string,
  status: AgentSession['status'],
  startedAt: number,
): AgentSession {
  return {
    id,
    agentId: 'codey',
    title,
    snippet,
    status,
    startedAt,
    updatedAt: startedAt,
  }
}

const FIXTURE: AgentSession[] = [
  session('run-1', 'Task one', 'alpha work', 'running', 4_000),
  session('run-2', 'Task two', 'bravo work', 'running', 3_000),
  session('run-3', 'Task three', 'charlie work', 'running', 2_000),
  session('run-4', 'Task four', 'delta work', 'running', 1_000),
  session('fin-1', 'Old job', 'finished fixture', 'finished', 500),
]

function renderPicker(onSelect = vi.fn(), onClose = vi.fn()) {
  return {
    onSelect,
    onClose,
    ...render(
      <SessionPicker
        open
        agentName="Codey"
        sessions={FIXTURE}
        listState={osSessionListState({ rows: FIXTURE })}
        onClose={onClose}
        onSelect={onSelect}
      />,
    ),
  }
}

describe('SessionPicker', () => {
  it('lists four running sessions plus a finished fixture and filters by snippet', () => {
    renderPicker()

    const dialog = screen.getByRole('dialog', { name: 'Codey sessions' })
    const options = within(dialog).getAllByRole('option')
    expect(options).toHaveLength(5)
    expect(options.map((row) => row.getAttribute('data-session-id'))).toEqual([
      'run-1',
      'run-2',
      'run-3',
      'run-4',
      'fin-1',
    ])
    expect(within(dialog).getByText('finished fixture', { exact: false })).toBeInTheDocument()

    fireEvent.change(screen.getByRole('combobox', { name: /Filter Codey sessions/i }), {
      target: { value: 'finished' },
    })
    const narrowed = within(dialog).getAllByRole('option')
    expect(narrowed).toHaveLength(1)
    expect(narrowed[0]).toHaveAttribute('data-session-id', 'fin-1')
  })

  it('marks the open conversation without selecting it, and Enter still chooses the active row', () => {
    const onSelect = vi.fn()
    render(
      <SessionPicker
        open
        agentName="Codey"
        currentSessionId="run-2"
        sessions={FIXTURE}
        listState={osSessionListState({ rows: FIXTURE })}
        onClose={() => undefined}
        onSelect={onSelect}
      />,
    )
    const current = screen.getByRole('option', { name: /Task two/i })
    expect(current).toHaveAttribute('aria-current', 'true')
    expect(current).toHaveAttribute('data-current', 'true')
    expect(current).toHaveTextContent('Current')
    expect(
      screen.getAllByRole('option').filter((row) => row.getAttribute('aria-current') === 'true'),
    ).toHaveLength(1)
    expect(onSelect).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'ArrowDown' })
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0][0].id).toBe('run-3')
  })

  it('selects the clicked session id', () => {
    const { onSelect, onClose } = renderPicker()
    fireEvent.click(screen.getByRole('option', { name: /Task two/i }))
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0][0].id).toBe('run-2')
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps the new-chat action available when the list is empty, named for the seat', () => {
    const onNew = vi.fn()
    const onClose = vi.fn()
    render(
      <SessionPicker
        open
        agentName="Codey"
        sessions={[]}
        listState={osSessionListState({ rows: [] })}
        onClose={onClose}
        onSelect={() => undefined}
        onNewSession={onNew}
      />,
    )
    expect(screen.getByText('no sessions yet')).toBeInTheDocument()
    // Named for the SEAT, so the button says what it will open. A generic
    // "New session" told the operator nothing about which of the rail's seats
    // this footer belonged to.
    fireEvent.click(screen.getByRole('button', { name: /^Codey chat$/i }))
    expect(onNew).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalled()
  })

  it('falls back to a generic label when no seat is named', () => {
    // An empty interpolation would render a leading space and the word
    // "chat", which claims to name something it cannot.
    render(
      <SessionPicker
        open
        agentName=""
        sessions={[]}
        listState={osSessionListState({ rows: [] })}
        onClose={() => undefined}
        onSelect={() => undefined}
        onNewSession={() => undefined}
      />,
    )
    const button = screen.getByRole('button', { name: /chat/i })
    expect(button.textContent).toBe('New chat')
  })

  it('shows the empty copy when nothing matches', () => {
    render(
      <SessionPicker
        open
        agentName="Codey"
        sessions={[]}
        listState={osSessionListState({ rows: [] })}
        onClose={() => undefined}
        onSelect={() => undefined}
      />,
    )
    expect(screen.getByText('no sessions yet')).toBeInTheDocument()
  })

  it('renders a Manage Team footer link when sessions are for a team', () => {
    const onClose = vi.fn()
    render(
      <SessionPicker
        open
        title="Core Team"
        sessions={[
          {
            id: 'core-team:alice',
            groupId: 'core-team',
            groupKind: 'team',
            memberId: 'alice',
            title: 'Alice',
            snippet: 'coder',
            status: 'running',
            startedAt: 1000,
            href: '/chat?team=core-team&session=alice',
          },
        ]}
        listState={osSessionListState({ rows: FIXTURE })}
        onClose={onClose}
        onSelect={() => undefined}
      />,
    )
    const link = screen.getByRole('link', { name: /Manage Team/i })
    expect(link).toBeInTheDocument()
    expect(link).toHaveAttribute('href', '/teams/#core-team')
    fireEvent.click(link)
    expect(onClose).toHaveBeenCalled()
  })
})
