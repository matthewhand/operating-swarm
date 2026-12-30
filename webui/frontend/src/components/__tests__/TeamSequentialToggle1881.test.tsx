import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TeamComposer from '../TeamComposer'
import TeamSequentialToggle, {
  SEQUENTIAL_TOGGLE_HINT,
  SEQUENTIAL_TOGGLE_LABEL,
} from '../TeamSequentialToggle'
import type { TeamRosterMember } from '../../lib/teamRoster'

/**
 * The sequential run mode for a roster the executor can sequence.
 *
 * "Sequential" serialises **execution**: the members run one at a time in
 * roster order and each is handed the replies before it. It is not a display
 * ordering of a concurrent fan-out.
 *
 * The switch is per roster and defaults off. It only appears where it means
 * something — a roster where every member is either an API `blueprint:` seat
 * or a `cli:` seat — so no team gets a dead control. It is a real
 * `<button role="switch">`, so it is in the tab order and Enter/Space activate
 * it as the platform guarantees, and the state it shows is the state the roster
 * was saved with.
 *
 * The scheduling itself is asserted on the Python side in
 * ``tests/core/test_team_roster_sequential_1881.py``; here it is the control
 * and its persistence.
 */

const API_MEMBERS: TeamRosterMember[] = [
  { id: 'alpha', name: 'Alpha', kind: 'api', role: 'default', source: 'blueprint:alpha' },
  { id: 'bravo', name: 'Bravo', kind: 'api', role: 'default', source: 'blueprint:bravo' },
]

const CLI_MEMBERS: TeamRosterMember[] = [
  { id: 'grok', name: 'grok', kind: 'cli', role: 'default', source: 'cli:grok' },
  { id: 'grok2', name: 'grok2', kind: 'cli', role: 'default', source: 'cli:grok2' },
]

const MIXED_API_CLI_MEMBERS: TeamRosterMember[] = [
  ...API_MEMBERS,
  { id: 'grok', name: 'grok', kind: 'cli', role: 'default', source: 'cli:grok' },
]

const REMOTE_MEMBERS: TeamRosterMember[] = [
  { id: 'acp', name: 'ACP', kind: 'remote', role: 'default', source: 'placeholder:remote:acp' },
  { id: 'alpha', name: 'Alpha', kind: 'api', role: 'default', source: 'blueprint:alpha' },
]

const AGENTS = [
  { id: 'jeeves', name: 'Jeeves', kind: 'api', source: 'blueprint:jeeves' },
  { id: 'codey', name: 'Codey', kind: 'api', source: 'blueprint:codey' },
  { id: 'grok', name: 'grok', kind: 'cli', source: 'cli:grok' },
  { id: 'acp', name: 'ACP', kind: 'remote', source: 'placeholder:remote:acp' },
]

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

function stubFetch(rosters: unknown[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/team-agents')) return json({ object: 'list', data: AGENTS })
      if (url.includes('/v1/team-rosters')) return json({ object: 'list', data: rosters })
      if (url.includes('/v1/marketplace')) {
        return json({
          object: 'marketplace_catalog',
          kind: 'teams',
          sources: ['os_team_pack'],
          external: true,
          items: [],
          warnings: [],
        })
      }
      if (url.includes('/v1/mcp-plugins')) {
        return json({ object: 'mcp_plugins', scope: 'user', servers: [] })
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response
    }),
  )
}

function renderToggle(members: TeamRosterMember[], on = false) {
  const onChange = vi.fn()
  const utils = render(
    <TeamSequentialToggle members={members} on={on} onChange={onChange} />,
  )
  return { onChange, ...utils }
}

function renderComposer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TeamComposer isOpen onClose={() => {}} />
    </QueryClientProvider>,
  )
}

async function addAgentNamed(name: string, kind: 'API' | 'CLI' | 'Remote' = 'API') {
  const available = await screen.findByRole('list', { name: /available agents list/i })
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${kind}\\b`, 'i') }))
  const row = within(available).getByText(name).closest('li') as HTMLElement
  fireEvent.click(within(row).getByRole('button', { name: 'Add' }))
}

async function openSavedRoster(id: string) {
  // The option only exists once the roster query resolves, and a change to a
  // value with no matching option silently resets the draft instead. Two
  // pickers list the same rosters, so scope the wait to the one under test.
  //
  // #1905: an option's accessible name is now "<name> · <relation>" so a fan-out
  // and a relay are distinguishable in the list the operator picks from. The
  // matcher is anchored rather than exact, and still asserts the roster is
  // listed under that name — the relation suffix is covered in
  // `TeamComposerRelation1905.test.tsx`.
  const picker = screen.getByRole('combobox', { name: /select group/i })
  await waitFor(() => expect(within(picker).getByRole('option', { name: /^Squad\b/ })).toBeInTheDocument())
  fireEvent.change(picker, { target: { value: id } })
}

function savedRoster(overrides: Record<string, unknown> = {}) {
  return {
    id: 'squad',
    object: 'team_roster',
    name: 'Squad',
    members: AGENTS.filter((a) => a.kind === 'api').map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      role: 'default',
      source: a.source,
    })),
    wires: { handoff: true, as_tool: true },
    tools: [],
    chief_of_staff_id: null,
    chief_of_staff_instructions: '',
    ...overrides,
  }
}

describe('the sequential switch itself', () => {
  beforeEach(() => stubFetch())
  afterEach(() => vi.unstubAllGlobals())

  it('offers no control for a roster with unsupported member kinds (remote)', () => {
    // Unsupported sources hide the control; this does not rewrite saved mode.
    renderToggle(REMOTE_MEMBERS)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByTestId('team-sequential-toggle')).toBeNull()
  })

  it('offers no control for an empty roster', () => {
    renderToggle([])
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('is a switch that reports its state and flips it', () => {
    const { onChange } = renderToggle(API_MEMBERS, false)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })

    expect(control).toHaveAttribute('aria-checked', 'false')
    expect(within(control).getByText('Off')).toBeInTheDocument()

    fireEvent.click(control)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('reports the stored On state rather than a local guess', () => {
    renderToggle(API_MEMBERS, true)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })

    expect(control).toHaveAttribute('aria-checked', 'true')
    expect(within(control).getByText('On')).toBeInTheDocument()
  })

  it('is reachable and operable from the keyboard', () => {
    const { onChange } = renderToggle(API_MEMBERS, false)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })

    // A native button is what makes Enter / Space activate it in a browser;
    // jsdom does not implement that UA mapping, so the contract under test is
    // the element type and its tab order, not a synthesised key event.
    expect(control.tagName).toBe('BUTTON')
    expect(control).toHaveAttribute('type', 'button')
    expect(control.tabIndex).toBe(0)
    control.focus()
    expect(document.activeElement).toBe(control)

    fireEvent.click(control)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('shows a visible focus ring rather than relying on the browser default', () => {
    renderToggle(API_MEMBERS, false)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })

    expect(control.className).toContain('focus-visible:ring-2')
    expect(control.className).toContain('focus-visible:ring-primary')
  })

  it('says that order matters, and points the switch at that copy', () => {
    renderToggle(API_MEMBERS, false)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    const describedBy = control.getAttribute('aria-describedby')

    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy!)).toHaveTextContent(SEQUENTIAL_TOGGLE_HINT)
    // Reordering a sequential roster changes what the group answers, so the
    // operator has to be told that before they drag a row.
    expect(SEQUENTIAL_TOGGLE_HINT).toMatch(/reordering/i)
  })

  it('respects reduced motion for its own transition', () => {
    renderToggle(API_MEMBERS, false)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    expect(control.className).toContain('motion-reduce:transition-none')
  })

  it('uses theme tokens rather than literal colours', () => {
    const { container } = renderToggle(API_MEMBERS, false)
    expect(container.innerHTML).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(container.innerHTML).not.toMatch(/\b(rgb|hsl)a?\(/)
  })
})

describe('the sequential switch in the composer', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('appears once the roster is all openai-agents, and persists when CLI members are added', async () => {
    stubFetch()
    renderComposer()

    expect(screen.queryByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })).toBeNull()

    await addAgentNamed('Jeeves')
    const control = await screen.findByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    expect(control).toHaveAttribute('aria-checked', 'false')

    // Adding a CLI member keeps the switch; only remote/nested/herdr/unknown block it.
    await addAgentNamed('grok', 'CLI')
    await waitFor(() =>
      expect(screen.queryByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })).toBeInTheDocument(),
    )
  })

  it('disappears when a remote member is added', async () => {
    stubFetch()
    renderComposer()

    await addAgentNamed('Jeeves')
    const control = await screen.findByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    expect(control).toHaveAttribute('aria-checked', 'false')

    await addAgentNamed('ACP', 'Remote')
    await waitFor(() =>
      expect(screen.queryByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })).toBeNull(),
    )
  })

  it('saves the choice with the roster, so it survives a reload', async () => {
    stubFetch()
    renderComposer()

    await addAgentNamed('Jeeves')
    fireEvent.click(await screen.findByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL }))
    fireEvent.change(screen.getByLabelText(/group name/i), { target: { value: 'Squad' } })

    const fetchMock = vi.mocked(fetch)
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input)
      if (init?.method === 'POST' || init?.method === 'PUT') {
        return json(savedRoster({ sequential: true }))
      }
      return stubbedResponse(url)
    })

    fireEvent.click(screen.getByRole('button', { name: /save roster/i }))

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
      expect(call).toBeTruthy()
      const body = JSON.parse(String((call![1] as RequestInit).body))
      expect(body.sequential).toBe(true)
    })
  })

  it('saves and reopens the mixed roster with the same member order', async () => {
    stubFetch()
    const firstView = renderComposer()
    await addAgentNamed('Jeeves')
    await addAgentNamed('grok', 'CLI')
    fireEvent.click(screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL }))
    fireEvent.change(screen.getByLabelText(/group name/i), { target: { value: 'Squad' } })
    let saved: (ReturnType<typeof savedRoster> & { sequential?: boolean }) | undefined
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).includes('/v1/team-rosters') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        saved = savedRoster({ ...body, id: 'squad' })
        return json(saved)
      }
      return stubbedResponse(String(input))
    })
    fireEvent.click(screen.getByRole('button', { name: /save roster/i }))
    await waitFor(() => expect(saved).toBeDefined())
    expect(saved!.sequential).toBe(true)
    expect(saved!.members.map((member) => member.id)).toEqual(['jeeves', 'grok'])
    firstView.unmount()

    stubFetch([saved!])
    renderComposer()
    await openSavedRoster('squad')
    expect(await screen.findByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })).toHaveAttribute('aria-checked', 'true')
    const list = await screen.findByRole('list', { name: 'Roster members' })
    const indices = within(list).getAllByTestId('roster-index')
    expect(indices).toHaveLength(2)
    expect(indices[0].closest('li')).toHaveTextContent('Jeeves')
    expect(indices[1].closest('li')).toHaveTextContent('grok')
  })

  it('restores the stored choice when the roster is reopened', async () => {
    stubFetch([savedRoster({ sequential: true })])
    renderComposer()

    await openSavedRoster('squad')

    const control = await screen.findByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    expect(control).toHaveAttribute('aria-checked', 'true')
    expect(within(control).getByText('On')).toBeInTheDocument()
  })

  it('defaults to off for a roster that was stored without the flag', async () => {
    stubFetch([savedRoster()])
    renderComposer()

    await openSavedRoster('squad')

    const control = await screen.findByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    expect(control).toHaveAttribute('aria-checked', 'false')
  })
})

describe('the sequential switch with a mixed API+CLI roster', () => {
  it.each([
    ['API then CLI', MIXED_API_CLI_MEMBERS],
    ['CLI then API', [...MIXED_API_CLI_MEMBERS].reverse()],
    ['CLI only', CLI_MEMBERS],
  ])('renders and supports keyboard activation for %s', async (_label, members) => {
    const user = userEvent.setup()
    const original = members.map((member) => ({ ...member }))
    const { onChange, rerender } = renderToggle(members)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    await user.tab()
    expect(control).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onChange.mock.calls).toEqual([[true]])
    rerender(<TeamSequentialToggle members={members} on onChange={onChange} />)
    await user.keyboard(' ')
    expect(onChange.mock.calls).toEqual([[true], [false]])
    expect(members).toEqual(original)
  })

  it('fires onChange with the requested value from a pointer click', () => {
    const { onChange } = renderToggle(MIXED_API_CLI_MEMBERS, false)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    fireEvent.click(control)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('keeps a focused switch as a single native activation target', () => {
    const { onChange } = renderToggle(MIXED_API_CLI_MEMBERS, false)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    control.focus()
    expect(document.activeElement).toBe(control)
    fireEvent.click(control)
    expect(onChange).toHaveBeenCalledWith(true)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('preserves the stored On state in the rendered switch', () => {
    renderToggle(MIXED_API_CLI_MEMBERS, true)
    const control = screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })
    expect(control).toHaveAttribute('aria-checked', 'true')
    expect(within(control).getByText('On')).toBeInTheDocument()
  })
})

/** The list responses, so a save can be intercepted without losing them. */
function stubbedResponse(url: string): Response {
  if (url.includes('/v1/team-agents')) return json({ object: 'list', data: AGENTS })
  if (url.includes('/v1/team-rosters')) return json({ object: 'list', data: [] })
  if (url.includes('/v1/mcp-plugins')) {
    return json({ object: 'mcp_plugins', scope: 'user', servers: [] })
  }
  return { ok: true, status: 200, json: async () => ({}) } as Response
}
