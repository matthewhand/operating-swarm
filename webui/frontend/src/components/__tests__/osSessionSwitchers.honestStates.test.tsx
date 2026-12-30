/**
 * The OS-conversation session picker's honest answer, through the two navbar
 * switchers that own it (API seats and remote seats).
 *
 * Both list through `loadPickerSessions` / `fetchRemoteThreadSessions`, and both
 * used to answer a **failed request** with `setSessions([])`. An empty `sessions`
 * prop renders the picker's "no sessions yet" row, so a 404, a 500 or a dropped
 * socket was announced to the operator as *this seat has no conversations* —
 * the one false negative the control exists to prevent. Neither carried a
 * generation guard either, so a slow list for the previous seat could land under
 * the new seat's name.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { peekConversationIdForAgent, rememberVerifiedAgentConversation } from '../../lib/agentChat'
import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const loadPickerSessions = vi.fn()
const createAgentSession = vi.fn()
const fetchRemoteThreadSessions = vi.fn()
const navigate = vi.fn()
const onSelectSession = vi.fn()

vi.mock('../../lib/agentSessions', async () => {
  const actual = await vi.importActual<typeof import('../../lib/agentSessions')>(
    '../../lib/agentSessions',
  )
  return {
    ...actual,
    loadPickerSessions: (...args: unknown[]) => loadPickerSessions(...args),
    createAgentSession: (...args: unknown[]) => createAgentSession(...args),
  }
})
vi.mock('../../lib/remoteSessions', async () => {
  const actual = await vi.importActual<typeof import('../../lib/remoteSessions')>(
    '../../lib/remoteSessions',
  )
  return { ...actual, fetchRemoteThreadSessions: (...a: unknown[]) => fetchRemoteThreadSessions(...a) }
})
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return { ...actual, useNavigate: () => navigate }
})

const { default: ApiSessionSwitcher } = await import('../ApiSessionSwitcher')
const { default: RemoteSessionSwitcher } = await import('../RemoteSessionSwitcher')

function row(id: string, title: string) {
  return {
    id,
    memberId: id,
    agentId: 'api_agent',
    title,
    snippet: `${title} work`,
    status: 'running',
    startedAt: 1000,
    href: `/chat?agent=api_agent&session=${id}`,
  }
}

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function statusRow() {
  return screen.queryByTestId('os-session-list-status')
}

beforeEach(() => {
  loadPickerSessions.mockReset()
  createAgentSession.mockReset()
  fetchRemoteThreadSessions.mockReset()
  navigate.mockReset()
  onSelectSession.mockReset()
  createAgentSession.mockResolvedValue(row('new-conv', 'New chat'))
})

describe('ApiSessionSwitcher — the OS conversation list', () => {
  function renderSwitcher(agentId = 'api_agent', agentName = 'Aria') {
    const qc = client()
    const tree = (id: string, name: string) => (
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ApiSessionSwitcher agentId={id} agentName={name} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    return { qc, tree, view: render(tree(agentId, agentName)) }
  }

  it('says it is loading on the first frame, not that the seat has no conversations', async () => {
    let release: (value: unknown) => void = () => {}
    loadPickerSessions.mockImplementation(
      () => new Promise((resolve) => {
        release = resolve as (value: unknown) => void
      }),
    )
    renderSwitcher()
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))

    await waitFor(() => expect(statusRow()).not.toBeNull())
    expect(statusRow()).toHaveAttribute('data-status', 'loading')
    expect(screen.queryByText('no sessions yet')).toBeNull()

    release([row('c-1', 'First')])
    expect(await screen.findByText('First')).toBeInTheDocument()
  })

  it('reports a failed request in the transport’s words instead of "no sessions yet"', async () => {
    loadPickerSessions.mockRejectedValue(new Error('500 Internal Server Error'))
    renderSwitcher()
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))

    await waitFor(() => expect(statusRow()).not.toBeNull())
    expect(statusRow()).toHaveAttribute('data-status', 'request-error')
    expect(statusRow()).toHaveTextContent('500 Internal Server Error')
    expect(screen.queryByText('no sessions yet')).toBeNull()
  })

  it('reports a genuinely empty seat as empty', async () => {
    loadPickerSessions.mockResolvedValue([])
    renderSwitcher()
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))

    await waitFor(() => expect(statusRow()).not.toBeNull())
    expect(statusRow()).toHaveAttribute('data-status', 'empty')
    expect(statusRow()).toHaveTextContent('no sessions yet')
  })

  it('separates a query that matched nothing from a seat with no conversations', async () => {
    loadPickerSessions.mockResolvedValue([row('c-1', 'First'), row('c-2', 'Second')])
    renderSwitcher()
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2))

    fireEvent.change(screen.getByRole('combobox', { name: 'Filter sessions' }), {
      target: { value: 'zzz-nothing' },
    })
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'no-match'))
    expect(screen.queryByText('no sessions yet')).toBeNull()
  })

  it('marks the stored conversation and does not open or create one by showing the list', async () => {
    const owner = 'f'.repeat(64)
    __resetRailPreviewScopeForTests(owner)
    rememberVerifiedAgentConversation('api_agent', 'c-1', owner)
    loadPickerSessions.mockResolvedValue([row('c-1', 'First'), row('c-2', 'Second')])
    renderSwitcher()
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    const current = await screen.findByRole('option', { name: /First/ })
    expect(current).toHaveAttribute('aria-current', 'true')
    expect(current).toHaveTextContent('Current')
    const other = screen.getAllByRole('option').find((node) => node.getAttribute('data-session-id') === 'c-2')
    expect(other).not.toHaveAttribute('aria-current')
    expect(navigate).not.toHaveBeenCalled()
    expect(createAgentSession).not.toHaveBeenCalled()
    expect(peekConversationIdForAgent('api_agent')).toBe('c-1')
    __resetRailPreviewScopeForTests()
  })

  it('resumes the conversation the operator clicked', async () => {
    loadPickerSessions.mockResolvedValue([row('c-1', 'First'), row('c-2', 'Second')])
    renderSwitcher()
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2))

    const second = screen
      .getAllByRole('option')
      .find((node) => node.getAttribute('data-session-id') === 'c-2')!
    fireEvent.click(second)
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(String(navigate.mock.calls[0][0])).toContain('c-2')
  })

  it('keeps the newer seat’s rows and status when the superseded request fails late', async () => {
    // The #1353 provider filter already hides a previous seat's ROWS, so the
    // "stale rows are gone" assertion above is satisfied even with no guard at
    // all. What row filtering cannot prevent is a stale **answer**: the older
    // request's error/loading/status overwriting the newer seat's list. So this
    // case lets the new seat resolve FIRST and the superseded request fail
    // afterwards, and asserts the newer seat's own status and choices survive.
    const gates: Array<{
      resolve: (value: unknown) => void
      reject: (reason: unknown) => void
    }> = []
    loadPickerSessions.mockImplementation(
      () => new Promise((resolve, reject) => {
        gates.push({ resolve, reject })
      }),
    )
    const { tree, view } = renderSwitcher('api_agent', 'Aria')
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))

    view.rerender(tree('api_second', 'Bea'))
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))
    gates[1].resolve([row('fresh-1', 'Bea first')])
    expect(await screen.findByText('Bea first')).toBeInTheDocument()

    // Bea's list is on screen; now Aria's request fails. Its failure is Aria's.
    gates[0].reject(new Error('Aria upstream 503'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('Aria upstream 503')).toBeNull()
    // Choices remain: the status row is only drawn when the list has none.
    expect(statusRow()).toBeNull()
    expect(screen.getAllByRole('option')).toHaveLength(1)
    expect(screen.getByRole('option')).toHaveAttribute('data-session-id', 'fresh-1')

    fireEvent.click(screen.getByRole('option'))
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(String(navigate.mock.calls[0][0])).toContain('fresh-1')
  })

  it('closes on a seat swap and reopens on the new seat’s first frame', async () => {
    // The reset and the generation guard are two different mechanisms, and only
    // one of them was pinned above. Removing the reset alone leaves a palette
    // that stays open, still listing the seat the operator just left, until it
    // is closed by hand. This case pins the reset on its own.
    const gates: Array<(value: unknown) => void> = []
    loadPickerSessions.mockImplementation(
      () => new Promise((resolve) => {
        gates.push(resolve as (value: unknown) => void)
      }),
    )
    const { tree, view } = renderSwitcher('api_agent', 'Aria')
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))
    gates[0]([row('c-1', 'Aria first')])
    expect(await screen.findByText('Aria first')).toBeInTheDocument()

    view.rerender(tree('api_second', 'Bea'))
    await waitFor(() => expect(screen.queryByTestId('os-session-picker')).toBeNull())

    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))
    expect(screen.queryByText('Aria first')).toBeNull()
    gates[1]([row('c-2', 'Bea first')])
    expect(await screen.findByText('Bea first')).toBeInTheDocument()
  })

  it('drops a superseded seat’s response and reopens clean on the new seat', async () => {
    const gates: Array<(value: unknown) => void> = []
    loadPickerSessions.mockImplementation(
      () => new Promise((resolve) => {
        gates.push(resolve as (value: unknown) => void)
      }),
    )
    const { tree, view } = renderSwitcher('api_agent', 'Aria')
    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))

    view.rerender(tree('api_agent', 'Aria'))
    view.rerender(tree('api_second', 'Bea'))
    // The first seat's list lands late. It must not surface under Bea's name.
    gates[0]([row('stale-1', 'Stale one')])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('Stale one')).toBeNull()

    fireEvent.click(screen.getByTestId('os-api-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))
    gates[1]([row('fresh-1', 'Fresh one')])
    expect(await screen.findByText('Fresh one')).toBeInTheDocument()
    expect(screen.queryByText('Stale one')).toBeNull()
  })
})

describe('RemoteSessionSwitcher — the remote thread list', () => {
  function renderSwitcher(remoteId = 'herdr', remoteTitle = 'HerdR') {
    const qc = client()
    const tree = (id: string, title: string) => (
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <RemoteSessionSwitcher remoteId={id} remoteTitle={title} onSelectSession={onSelectSession} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    return { tree, view: render(tree(remoteId, remoteTitle)) }
  }

  it('reports a failed remote read instead of "no sessions yet"', async () => {
    fetchRemoteThreadSessions.mockRejectedValue(new Error('Gateway Timeout'))
    renderSwitcher()
    fireEvent.click(screen.getByTestId('os-remote-session-switcher'))

    await waitFor(() => expect(statusRow()).not.toBeNull())
    expect(statusRow()).toHaveAttribute('data-status', 'request-error')
    expect(statusRow()).toHaveTextContent('Gateway Timeout')
    expect(screen.queryByText('no sessions yet')).toBeNull()
  })

  it('lists the remote’s own threads and resumes the clicked one', async () => {
    fetchRemoteThreadSessions.mockResolvedValue([row('t-1', 'Thread one'), row('t-2', 'Thread two')])
    renderSwitcher()
    fireEvent.click(screen.getByTestId('os-remote-session-switcher'))
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2))

    fireEvent.click(
      screen.getAllByRole('option').find((n) => n.getAttribute('data-session-id') === 't-2')!,
    )
    expect(onSelectSession).toHaveBeenCalledWith('t-2')
  })

  it('drops a superseded remote’s response', async () => {
    const gates: Array<(value: unknown) => void> = []
    fetchRemoteThreadSessions.mockImplementation(
      () => new Promise((resolve) => {
        gates.push(resolve as (value: unknown) => void)
      }),
    )
    const { tree, view } = renderSwitcher('herdr', 'HerdR')
    fireEvent.click(screen.getByTestId('os-remote-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))

    view.rerender(tree('openmuse', 'OpenMuse'))
    gates[0]([row('stale-1', 'Stale thread')])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('Stale thread')).toBeNull()
  })

  it('keeps the newer remote’s status and choices when the superseded request REJECTS late', async () => {
    // The case the provider-scope filter cannot cover: #1353 drops a previous
    // remote's ROWS, so "no stale rows" is true even with no generation guard.
    // A late *failure* has no rows at all — it carries an error, and the picker
    // would render that error (and lose the newer remote's choices) unless the
    // switcher refuses to apply a superseded response. So: the new remote
    // resolves FIRST, the old remote's request rejects afterwards, and the new
    // remote's list must be exactly what the operator still sees.
    const gates: Array<{
      resolve: (value: unknown) => void
      reject: (reason: unknown) => void
    }> = []
    fetchRemoteThreadSessions.mockImplementation(
      () => new Promise((resolve, reject) => {
        gates.push({ resolve, reject })
      }),
    )
    const { tree, view } = renderSwitcher('herdr', 'HerdR')
    fireEvent.click(screen.getByTestId('os-remote-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))

    view.rerender(tree('openmuse', 'OpenMuse'))
    fireEvent.click(screen.getByTestId('os-remote-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))
    gates[1].resolve([row('fresh-1', 'OpenMuse thread')])
    expect(await screen.findByText('OpenMuse thread')).toBeInTheDocument()
    expect(statusRow()).toBeNull()

    // HerdR's request now fails. That failure belongs to HerdR, not to the
    // OpenMuse palette the operator is looking at.
    gates[0].reject(new Error('HerdR 502 Bad Gateway'))
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(screen.queryByText('HerdR 502 Bad Gateway')).toBeNull()
    expect(statusRow()).toBeNull()
    expect(screen.getAllByRole('option')).toHaveLength(1)
    expect(screen.getByRole('option')).toHaveAttribute('data-session-id', 'fresh-1')

    fireEvent.click(screen.getByRole('option'))
    expect(onSelectSession).toHaveBeenCalledWith('fresh-1')
  })

  it('closes on a remote swap and reopens on the new remote’s first frame', async () => {
    // Same reset-vs-guard split as the API seat, pinned for the remote owner.
    const gates: Array<(value: unknown) => void> = []
    fetchRemoteThreadSessions.mockImplementation(
      () => new Promise((resolve) => {
        gates.push(resolve as (value: unknown) => void)
      }),
    )
    const { tree, view } = renderSwitcher('herdr', 'HerdR')
    fireEvent.click(screen.getByTestId('os-remote-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))
    gates[0]([row('t-1', 'HerdR thread')])
    expect(await screen.findByText('HerdR thread')).toBeInTheDocument()

    view.rerender(tree('openmuse', 'OpenMuse'))
    await waitFor(() => expect(screen.queryByTestId('os-session-picker')).toBeNull())

    fireEvent.click(screen.getByTestId('os-remote-session-switcher'))
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))
    expect(screen.queryByText('HerdR thread')).toBeNull()
    gates[1]([row('t-2', 'OpenMuse thread')])
    expect(await screen.findByText('OpenMuse thread')).toBeInTheDocument()
  })
})