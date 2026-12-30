import { describe, expect, it, vi, type Mock } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import CliSessionPicker, { type CliSessionPickerProps } from './CliSessionPicker'
import {
  cliSessionListState,
  type CliProviderSession,
  type CliSessionList,
} from '../lib/cliSessions'

function session(
  id: string,
  title: string,
  snippet: string,
  updatedAt: string,
  source: CliProviderSession['source'] = 'provider',
): CliProviderSession {
  return { id, title, snippet, updated_at: updatedAt, source }
}

const FIXTURE: CliProviderSession[] = [
  session('sid-1', 'First', 'alpha work', '2026-09-05T12:00:00Z'),
  session('sid-2', 'Second', 'bravo work', '2026-09-05T11:00:00Z'),
  session('sid-3', 'Third', 'charlie work', '2026-09-04T12:00:00Z'),
]

/** A minimal server payload, so the state under test comes from the owner. */
function listPayload(over: Partial<CliSessionList> = {}): CliSessionList {
  return {
    object: 'cli_session_list',
    agent_id: 'cli_agent',
    cli: 'grok',
    can_list: true,
    list_capability: 'works',
    sessions: FIXTURE,
    recent: [],
    empty_reason: null,
    warning: null,
    activity_sot: 'provider',
    ...over,
  }
}

function renderPicker(extras: Partial<CliSessionPickerProps> = {}) {
  const onSelect = extras.onSelect ?? vi.fn()
  const onClose = extras.onClose ?? vi.fn()
  const onStartNew = extras.onStartNew ?? vi.fn()
  // Resolved from a real payload rather than hand-written, so these cases walk
  // the same path production does — including the `warning` channel the
  // component used to ignore.
  const listState =
    extras.listState ?? cliSessionListState({ list: listPayload() })
  return {
    onSelect,
    onClose,
    onStartNew,
    ...render(
      <CliSessionPicker
        open
        agentName="cli_agent"
        cli="grok"
        sessions={FIXTURE}
        listState={listState}
        onClose={onClose}
        onSelect={onSelect}
        onStartNew={onStartNew}
        {...extras}
      />,
    ),
  }
}

describe('CliSessionPicker', () => {
  it('keeps AGY IDs selectable without showing them as titles outside workspace mode', () => {
    const id = 'a960100c-b1a8-4520-8cfb-fafea20cf206'
    const row = session(id, id, '', '')
    const { onSelect } = renderPicker({ cli: 'agy', sessions: [row] })
    expect(screen.queryByText(id)).toBeNull()
    fireEvent.click(screen.getByText('Untitled session'))
    expect(onSelect).toHaveBeenCalledWith(row)
  })

  it('ranks an exact cwd first and searches hidden prompt text and paths', () => {
    const prompt = 'Inspect the latest changes '.repeat(6) + 'hidden-marker'
    const rows = [
      { ...FIXTURE[0], cwd: '/other/project' },
      { ...FIXTURE[1], cwd: '/current/project', title: prompt, snippet: prompt },
      { ...FIXTURE[2], folder: 'encoded-bucket' },
    ]
    const { onSelect } = renderPicker({ cli: 'codex', selectedFolder: '/current/project', sessions: rows })
    const first = screen.getAllByRole('option')[0]
    expect(first).toHaveTextContent('…')
    expect(first).toHaveTextContent('/current/project')
    expect(first).not.toHaveTextContent('hidden-marker')
    expect(screen.queryByText(/encoded-bucket/)).toBeNull()
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: '/other/project' } })
    expect(screen.getByRole('option')).toHaveTextContent('First')
    fireEvent.change(input, { target: { value: 'hidden-marker' } })
    fireEvent.click(screen.getByRole('option'))
    expect(onSelect).toHaveBeenCalledWith(rows[1])
  })

  it('pages large lists and searches beyond the first rendered page', () => {
    const rows = Array.from({ length: 111 }, (_, i) => session('ses_' + i, 'Task ' + i, '', ''))
    renderPicker({ cli: 'opencode', sessions: rows })
    expect(screen.getAllByRole('option')).toHaveLength(50)
    fireEvent.click(screen.getByRole('button', { name: /Show more sessions/ }))
    expect(screen.getAllByRole('option')).toHaveLength(100)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Task 110' } })
    expect(screen.getByRole('option')).toHaveTextContent('Task 110')
  })

  it('lists provider sessions and filters by snippet', () => {
    renderPicker()
    const dialog = screen.getByRole('dialog', { name: 'cli_agent sessions' })
    const options = within(dialog).getAllByRole('option')
    expect(options).toHaveLength(3)
    expect(options.map((row) => row.getAttribute('data-session-id'))).toEqual([
      'sid-1',
      'sid-2',
      'sid-3',
    ])

    fireEvent.change(screen.getByRole('combobox', { name: /Filter cli_agent sessions/i }), {
      target: { value: 'bravo' },
    })
    const narrowed = within(dialog).getAllByRole('option')
    expect(narrowed).toHaveLength(1)
    expect(narrowed[0]).toHaveAttribute('data-session-id', 'sid-2')
  })

  it('offers a paste-id row for an arbitrary session id', () => {
    const { onSelect } = renderPicker()
    fireEvent.change(screen.getByRole('combobox', { name: /Filter cli_agent sessions/i }), {
      target: { value: 'pasted-session-99' },
    })
    const paste = screen.getByRole('option', { name: /Use session pasted-session-99/i })
    expect(paste).toBeInTheDocument()
    fireEvent.click(paste)
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect((onSelect as Mock<(s: CliProviderSession) => void>).mock.calls[0][0].id).toBe('pasted-session-99')
  })

  it('navigates with the keyboard and selects on Enter', () => {
    const { onSelect } = renderPicker()
    const filter = screen.getByRole('combobox', { name: /Filter cli_agent sessions/i })
    fireEvent.keyDown(filter, { key: 'ArrowDown' })
    fireEvent.keyDown(filter, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect((onSelect as Mock<(s: CliProviderSession) => void>).mock.calls[0][0].id).toBe('sid-2')
  })

  it('never hijacks Enter or arrow navigation from the footer buttons', () => {
    const onManageSession = vi.fn()
    const { onSelect, onStartNew } = renderPicker({ onManageSession })
    const newButton = screen.getByTestId('cli-session-start-new')
    const manageButton = screen.getByTestId('cli-session-manage')

    fireEvent.keyDown(newButton, { key: 'ArrowDown' })
    fireEvent.keyDown(newButton, { key: 'Enter' })
    fireEvent.keyDown(manageButton, { key: 'Enter' })
    expect(onSelect).not.toHaveBeenCalled()
    expect(onStartNew).not.toHaveBeenCalled()
    expect(onManageSession).not.toHaveBeenCalled()

    fireEvent.click(newButton)
    fireEvent.click(manageButton)
    expect(onStartNew).toHaveBeenCalledTimes(1)
    expect(onManageSession).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('does not select during IME composition in the search field', () => {
    const { onSelect } = renderPicker()
    const filter = screen.getByRole('combobox', { name: /Filter cli_agent sessions/i })
    fireEvent.keyDown(filter, { key: 'Enter', isComposing: true })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('shows honest empty copy when the CLI cannot list', () => {
    // A DECLARED capability, and the payload that declares it: `codex` is
    // catalogued paste-only, so this is a fact about the CLI, not about the
    // request. It keeps its own sentence and its own `data-status`.
    renderPicker({
      sessions: [],
      listState: cliSessionListState({
        list: listPayload({
          sessions: [],
          can_list: false,
          list_capability: 'paste-only',
          empty_reason: "This CLI can't list sessions",
        }),
      }),
    })
    expect(screen.getByTestId('os-cli-session-list-status')).toHaveTextContent(
      "This CLI can't list sessions",
    )
    expect(screen.getByTestId('os-cli-session-list-status')).toHaveAttribute(
      'data-status',
      'paste-only',
    )
  })

  it('shows No sessions found when listable but empty', () => {
    renderPicker({
      sessions: [],
      listState: cliSessionListState({
        list: listPayload({ sessions: [], empty_reason: 'No sessions found' }),
      }),
    })
    expect(screen.getByTestId('os-cli-session-list-status')).toHaveTextContent(
      'No sessions found',
    )
    expect(screen.getByTestId('os-cli-session-list-status')).toHaveAttribute(
      'data-status',
      'empty',
    )
  })

  it('keeps both compact footer buttons at a minimum 44px hit target', () => {
    renderPicker()
    for (const testId of ['cli-session-start-new', 'cli-session-manage']) {
      const button = screen.getByTestId(testId)
      // The class contract is paired with real Chromium CSS-pixel measurements.
      expect(button).toHaveClass('min-h-[44px]', 'min-w-[44px]')
      expect(button).toHaveClass('btn-xs', 'btn-ghost')
    }
  })

  it('ends with a divider then Manage Session', () => {
    const onManageSession = vi.fn()
    const { onClose } = renderPicker({ onManageSession })
    const divider = screen.getByTestId('manage-surface-divider')
    expect(divider).toHaveAttribute('role', 'separator')
    const manage = screen.getByRole('button', { name: 'Manage Session' })
    expect(manage.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    fireEvent.click(manage)
    expect(onManageSession).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalled()
  })

  it('Start new session fires onStartNew', () => {
    const { onStartNew, onClose } = renderPicker()
    fireEvent.click(screen.getByTestId('cli-session-start-new'))
    expect(onStartNew).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalled()
  })

  it('Continue on another CLI hops the selected provider session', () => {
    const onContinueOn = vi.fn()
    const { onClose } = renderPicker({
      continueTargets: ['agy', 'opencode'],
      onContinueOn,
    })
    const select = screen.getByRole('combobox', { name: 'Continue on CLI' })
    fireEvent.change(select, { target: { value: 'agy' } })
    expect(onContinueOn).toHaveBeenCalledTimes(1)
    expect(onContinueOn.mock.calls[0][0].id).toBe('sid-1')
    expect(onContinueOn.mock.calls[0][1]).toBe('agy')
    expect(onClose).toHaveBeenCalled()
  })

  it('#569: the Continue-on select has a real surface, not the transparent ghost variant', () => {
    renderPicker({ continueTargets: ['agy'], onContinueOn: vi.fn() })
    const select = screen.getByRole('combobox', { name: 'Continue on CLI' })
    // `select-ghost` is transparent by design, which reads as an unstyled/broken
    // control inside the dialog.
    expect(select).not.toHaveClass('select-ghost')
    expect(select).toHaveClass('select-bordered')
  })
})
