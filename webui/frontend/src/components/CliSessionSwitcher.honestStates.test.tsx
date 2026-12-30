/**
 * The CLI session picker's four-way answer, end to end through the component
 * that owns the query.
 *
 * A `sessions: []` payload is not one thing. The header switcher used to reduce
 * it to two — "this CLI can't list sessions" and "No sessions found" — so all
 * of the following rendered as a finished, empty, healthy list:
 *
 * * the **first frame** of every open, before the response arrived;
 * * a **failed request** (500, dropped socket, refused folder) — the catch
 *   substituted the catalog's `paste-only` sentence, asserting a capability the
 *   server had not been asked about;
 * * a **provider list command that failed** — `list_provider_sessions` returns
 *   `can_list=True` with the reason in `warning`, and `list_cli_sessions` still
 *   fills `empty_reason` with "No sessions found". A timeout, a missing binary
 *   or a non-zero exit read as an empty store;
 * * a **query that matched nothing** — the same sentence as a genuinely empty
 *   seat.
 *
 * Each case below asserts the sentence AND the `data-status` that distinguishes
 * it, so renaming the copy cannot make these pass, and the status row's role is
 * asserted so it can never be walked by the arrow keys as though Enter would
 * choose it.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const fetchCliSessions = vi.fn()
const fetchCliAgents = vi.fn()
const selectCliSession = vi.fn()
const hopCliSession = vi.fn()
const navigate = vi.fn()
const toastError = vi.fn()
const toastInfo = vi.fn()

vi.mock('../lib/cliSessions', async () => {
  const actual = await vi.importActual<typeof import('../lib/cliSessions')>(
    '../lib/cliSessions',
  )
  return {
    ...actual,
    fetchCliSessions: (...args: unknown[]) => fetchCliSessions(...args),
    selectCliSession: (...args: unknown[]) => selectCliSession(...args),
  }
})
vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, fetchCliAgents: (...args: unknown[]) => fetchCliAgents(...args) }
})
vi.mock('../lib/cliSessionHop', async () => {
  const actual = await vi.importActual<typeof import('../lib/cliSessionHop')>(
    '../lib/cliSessionHop',
  )
  return {
    ...actual,
    hopCliSession: (...args: unknown[]) => hopCliSession(...args),
    dispatchCliSessionHopped: vi.fn(),
  }
})
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return { ...actual, useNavigate: () => navigate }
})
vi.mock('./DaisyUI', async () => {
  const actual = await vi.importActual<typeof import('./DaisyUI')>('./DaisyUI')
  return {
    ...actual,
    useToast: () => ({ error: toastError, info: toastInfo, success: vi.fn(), warn: vi.fn() }),
  }
})

const { default: CliSessionSwitcher } = await import('./CliSessionSwitcher')

type Row = { id: string; title: string; snippet: string; updated_at: string; source: string }

function row(id: string, title: string): Row {
  return { id, title, snippet: `${title} work`, updated_at: '2026-09-05T12:00:00Z', source: 'provider' }
}

function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    object: 'cli_session_list',
    agent_id: 'cli_agent',
    cli: 'grok',
    can_list: true,
    list_capability: 'works',
    sessions: [row('sid-1', 'First'), row('sid-2', 'Second')],
    recent: [],
    empty_reason: null,
    warning: null,
    activity_sot: 'provider',
    ...over,
  }
}

function renderSwitcher(props: Record<string, unknown> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CliSessionSwitcher agentId="cli_agent" cli="grok" agentName="Codey" {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function open(): void {
  fireEvent.click(screen.getByTestId('os-cli-session-switcher'))
}

function statusRow() {
  return screen.queryByTestId('os-cli-session-list-status')
}

beforeEach(() => {
  fetchCliSessions.mockReset()
  fetchCliAgents.mockReset()
  selectCliSession.mockReset()
  hopCliSession.mockReset()
  navigate.mockReset()
  toastError.mockReset()
  toastInfo.mockReset()
  fetchCliAgents.mockResolvedValue({ clis: ['grok', 'agy'] })
  selectCliSession.mockResolvedValue({
    object: 'cli_session_select',
    agent_id: 'cli_agent',
    cli: 'grok',
    conversation_id: 'conv-9',
    cli_session_id: 'sid-1',
    messages: [],
    status: 'resumed',
    collapsed_prior: false,
    import: 'none',
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CliSessionSwitcher — opening', () => {
  it('says it is loading on the first frame instead of claiming an empty list', async () => {
    let release: (value: unknown) => void = () => {}
    fetchCliSessions.mockImplementation(
      () => new Promise((resolve) => {
        release = resolve
      }),
    )
    renderSwitcher()
    open()

    // Before the response: a wait, named as one.
    await waitFor(() => expect(statusRow()).not.toBeNull())
    expect(statusRow()).toHaveAttribute('data-status', 'loading')
    expect(statusRow()).toHaveTextContent('Loading sessions…')
    expect(screen.queryByText('No sessions found')).toBeNull()
    expect(screen.queryByText("This CLI can't list sessions")).toBeNull()

    release(payload())
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2))
  })

  it('re-fetches on every open, so a session created since the last visit appears', async () => {
    fetchCliSessions.mockResolvedValueOnce(payload())
    renderSwitcher()
    open()
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2))

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fetchCliSessions.mockResolvedValueOnce(
      payload({ sessions: [row('sid-1', 'First'), row('sid-2', 'Second'), row('sid-3', 'Third')] }),
    )
    open()
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(3))
    expect(fetchCliSessions).toHaveBeenCalledTimes(2)
  })
})

describe('CliSessionSwitcher — why the list is empty', () => {
  it('reports a FAILED provider list command in the server’s words, not "No sessions found"', async () => {
    // Exactly what the server sends when `grok sessions list` times out or
    // exits non-zero: can_list stays true, `warning` carries the reason, and
    // empty_reason still reads "No sessions found".
    fetchCliSessions.mockResolvedValue(
      payload({
        sessions: [],
        recent: [],
        warning: 'Session list timed out',
        empty_reason: 'No sessions found',
      }),
    )
    renderSwitcher()
    open()

    await waitFor(() => expect(statusRow()).not.toBeNull())
    expect(statusRow()).toHaveAttribute('data-status', 'list-failed')
    expect(statusRow()).toHaveTextContent('Session list timed out')
    expect(screen.queryByText('No sessions found')).toBeNull()
  })

  it('reports a FAILED request in the transport’s words, never as a capability', async () => {
    fetchCliSessions.mockRejectedValue(new Error('Failed to fetch'))
    renderSwitcher()
    open()

    await waitFor(() => expect(statusRow()).not.toBeNull())
    expect(statusRow()).toHaveAttribute('data-status', 'request-error')
    expect(statusRow()).toHaveTextContent('Failed to fetch')
    // The sentence this used to render. It is a catalog fact about `codex`,
    // and nothing asked the catalog.
    expect(screen.queryByText("This CLI can't list sessions")).toBeNull()
  })

  it('keeps a declared paste-only CLI on its own honest sentence', async () => {
    // `codex` is catalogued paste-only: there is no verified non-interactive
    // list argv, so an empty list IS the answer and it must read as one.
    fetchCliSessions.mockResolvedValue(
      payload({
        cli: 'codex',
        can_list: false,
        list_capability: 'paste-only',
        sessions: [],
        recent: [],
        empty_reason: "This CLI can't list sessions",
      }),
    )
    renderSwitcher({ cli: 'codex' })
    open()

    await waitFor(() => expect(statusRow()).not.toBeNull())
    expect(statusRow()).toHaveAttribute('data-status', 'paste-only')
    expect(statusRow()).toHaveTextContent("This CLI can't list sessions")
    // Announced, and not an `option`: the arrow walk must never stop on it as
    // though Enter would resume it.
    expect(statusRow()).toHaveAttribute('role', 'status')
    expect(within(screen.getByRole('listbox')).queryAllByRole('option')).toHaveLength(0)
  })

  it('keeps a query from relabelling a seat that has no sessions at all', async () => {
    fetchCliSessions.mockResolvedValue(payload({ sessions: [], empty_reason: 'No sessions found' }))
    renderSwitcher()
    open()
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'empty'))

    // Typing cannot manufacture rows, so the answer cannot become "no match".
    fireEvent.change(screen.getByRole('combobox', { name: /Filter Codey sessions/i }), {
      target: { value: 'zzz-no-such-title' },
    })
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'empty'))
    expect(statusRow()).toHaveTextContent('No sessions found')
  })

  it('says a query matched nothing instead of repeating the seat’s own empty sentence', async () => {
    fetchCliSessions.mockResolvedValue(payload())
    renderSwitcher()
    open()
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2))

    fireEvent.change(screen.getByRole('combobox', { name: /Filter Codey sessions/i }), {
      target: { value: 'zzz-no-such-title' },
    })
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'no-match'))
    expect(statusRow()).toHaveTextContent('No sessions match “zzz-no-such-title”')
    expect(screen.queryByText('No sessions found')).toBeNull()
  })

  it('adds no status row when there is nothing to report, and Enter always picks a real session', async () => {
    fetchCliSessions.mockResolvedValue(payload())
    renderSwitcher()
    open()
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2))

    // Two sessions, nothing to say about the list: the listbox owns only
    // options, so no row can be walked as though Enter would choose it.
    expect(screen.queryByTestId('os-cli-session-list-status')).toBeNull()
    const listbox = screen.getByRole('listbox')
    expect(within(listbox).queryAllByRole('option')).toHaveLength(2)
    const filter = screen.getByRole('combobox', { name: /Filter Codey sessions/i })
    fireEvent.keyDown(filter, { key: 'ArrowDown' })
    fireEvent.keyDown(filter, { key: 'Enter' })
    await waitFor(() => expect(selectCliSession).toHaveBeenCalledTimes(1))
    expect(selectCliSession.mock.calls[0][0].sessionId).toBe('sid-2')
  })

  it('keeps a partial list listed while naming why it is partial', async () => {
    // The server's merge is provider ∪ swarm-recents; a list command that
    // failed still contributes the recents. The rows are real and must stay
    // pickable, and the reason must be visible rather than dropped.
    fetchCliSessions.mockResolvedValue(
      payload({ sessions: [row('sid-1', 'First')], warning: 'grok: list exited 1' }),
    )
    renderSwitcher()
    open()
    expect(await screen.findByText('First')).toBeInTheDocument()
    expect(statusRow()).toHaveAttribute('data-status', 'rows')
    expect(statusRow()).toHaveTextContent('grok: list exited 1')
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1)
  })
})

describe('CliSessionSwitcher — seat and route changes', () => {
  it('drops a superseded response instead of listing the previous seat’s sessions', async () => {
    const gates: Array<(value: unknown) => void> = []
    fetchCliSessions.mockImplementation(
      () => new Promise((resolve) => {
        gates.push(resolve as (value: unknown) => void)
      }),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = (agentId: string, agentName: string) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CliSessionSwitcher agentId={agentId} cli="grok" agentName={agentName} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const { rerender } = render(tree('cli_agent', 'Codey'))
    open()
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))

    // The operator switches seat while the first request is still in flight.
    rerender(tree('api_agent', 'Aria'))

    // The FIRST (superseded) response lands, carrying the old seat's rows.
    gates[0](payload({ sessions: [row('stale-1', 'Stale one')] }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText('Stale one')).toBeNull()

    // Reopen for the current seat: only its own rows may appear.
    open()
    await waitFor(() => expect(statusRow()).toHaveAttribute('data-status', 'loading'))
    gates[1](payload({ sessions: [row('fresh-1', 'Fresh one')] }))
    expect(await screen.findByText('Fresh one')).toBeInTheDocument()
    expect(screen.queryByText('Stale one')).toBeNull()
  })

  it('closes the picker when the seat changes, so the old seat cannot be resumed from it', async () => {
    fetchCliSessions.mockResolvedValue(payload())
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = (agentId: string, agentName: string) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CliSessionSwitcher agentId={agentId} cli="grok" agentName={agentName} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const { rerender } = render(tree('cli_agent', 'Codey'))
    open()
    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    rerender(tree('api_agent', 'Aria'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('CliSessionSwitcher — selecting', () => {
  it('keeps OMP selected when the named seat is reopened after navigation', async () => {
    fetchCliSessions.mockResolvedValue(
      payload({ agent_id: 'omp_agent', cli: 'omp', live_acp: true, sessions: [row('sid-B', 'Second')] }),
    )
    selectCliSession.mockResolvedValue({
      object: 'cli_session_select',
      agent_id: 'omp_agent',
      cli: 'omp',
      conversation_id: 'conv-B',
      cli_session_id: 'sid-B',
      messages: [],
      status: 'resumed',
      collapsed_prior: false,
      import: 'none',
    })
    renderSwitcher({ agentId: 'omp_agent', cli: 'omp', agentName: 'OMP' })
    open()
    const picker = await screen.findByRole('listbox')
    fireEvent.click(await within(picker).findByRole('option'))
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(selectCliSession.mock.calls[0][0]).toMatchObject({ liveAcp: true })
    const target = new URL(String(navigate.mock.calls[0][0]), 'http://localhost')
    expect(target.searchParams.get('session')).toBe('conv-B')
    expect(target.searchParams.get('cli')).toBe('omp')
  })

  it('keeps Pi selected when the named seat is reopened after navigation', async () => {
    fetchCliSessions.mockResolvedValue(
      payload({ agent_id: 'pi_agent', cli: 'pi', sessions: [row('sid-B', 'Second')] }),
    )
    selectCliSession.mockResolvedValue({
      object: 'cli_session_select',
      agent_id: 'pi_agent',
      cli: 'pi',
      conversation_id: 'conv-B',
      cli_session_id: 'sid-B',
      messages: [],
      status: 'resumed',
      collapsed_prior: false,
      import: 'none',
    })
    renderSwitcher({ agentId: 'pi_agent', cli: 'pi', agentName: 'Pi' })
    open()
    const picker = await screen.findByRole('listbox')
    fireEvent.click(await within(picker).findByRole('option'))
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    const target = new URL(String(navigate.mock.calls[0][0]), 'http://localhost')
    expect(target.searchParams.get('session')).toBe('conv-B')
    expect(target.searchParams.get('cli')).toBe('pi')
  })

  it('selects the session the operator actually clicked', async () => {
    fetchCliSessions.mockResolvedValue(
      payload({
        sessions: [
          row('sid-first', 'First'),
          row('sid-second', 'Second'),
          row('sid-third', 'Third'),
        ],
      }),
    )
    renderSwitcher()
    open()
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(3))

    const third = screen
      .getAllByRole('option')
      .find((node) => node.getAttribute('data-session-id') === 'sid-third')!
    fireEvent.click(third)

    await waitFor(() => expect(selectCliSession).toHaveBeenCalledTimes(1))
    expect(selectCliSession.mock.calls[0][0]).toMatchObject({
      agentId: 'cli_agent',
      cli: 'grok',
      sessionId: 'sid-third',
      title: 'Third',
    })
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(String(navigate.mock.calls[0][0])).toContain('conv-9')
  })
})