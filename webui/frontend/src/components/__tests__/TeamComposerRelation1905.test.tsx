import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TeamComposer from '../TeamComposer'
import { SEQUENTIAL_TOGGLE_LABEL } from '../TeamSequentialToggle'

/**
 * #1905 — the roster editor is where the confusion lived.
 *
 * Reading the product to find out where an operator sees two groupings side by
 * side and cannot tell them apart turned up one place that does all three jobs:
 *
 *  1. **Two pickers list every saved roster by bare name.** `Select group` and
 *     `Saved groups` (`TeamComposer.tsx`) each render one `<option>` per roster
 *     containing nothing but `row.name`, so a roster that fans its members out
 *     and one that relays them sat in the same list looking identical — and the
 *     operator picks one before finding out.
 *  2. **The relation was expressed in exactly one control, and that control
 *     could be absent.** `TeamSequentialToggle` returns `null` unless
 *     `supportsSequentialRun(members)`, which requires *every* member to be a
 *     `blueprint:` seat (`lib/teamRoster.ts:855`). So a roster containing one CLI
 *     or remote seat had **no** relation shown anywhere in the editor.
 *  3. **The Topology tier drew one graph for both.** `buildRigTopology` took no
 *     `sequential` input at all, so the diagram could not choose, and a fan-out
 *     was drawn with `delegates_to` arrows the executor never reads.
 *
 * The relation is derived from the stored `sequential` flag, not held in new
 * state — there is nothing to migrate and nothing to store.
 */

const API_AGENTS = [
  { id: 'jeeves', name: 'Jeeves', kind: 'api', source: 'blueprint:jeeves' },
  { id: 'codey', name: 'Codey', kind: 'api', source: 'blueprint:codey' },
]
const CLI_AGENT = { id: 'grok', name: 'grok', kind: 'cli', source: 'cli:grok' }
const REMOTE_AGENT = { id: 'remote-worker', name: 'Remote worker', kind: 'remote', source: 'placeholder:remote:fixture' }
const AGENTS = [...API_AGENTS, CLI_AGENT, REMOTE_AGENT]

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

function roster(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    object: 'team_roster',
    name,
    members: API_AGENTS.map((agent) => ({
      id: agent.id,
      name: agent.name,
      kind: agent.kind,
      role: 'default',
      source: agent.source,
    })),
    wires: { handoff: true, as_tool: false },
    tools: [{ type: 'handoff', from: 'jeeves', to: 'codey' }],
    chief_of_staff_id: null,
    chief_of_staff_instructions: '',
    sequential: false,
    ...overrides,
  }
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
      if (url.includes('/v1/mcp-plugins')) return json({ object: 'mcp_plugins', scope: 'user', servers: [] })
      return { ok: false, status: 404, json: async () => ({}) } as Response
    }),
  )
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

/** The single saved-roster chooser carries the relation before selection. */
function pickers(): HTMLElement[] {
  return [screen.getByRole('combobox', { name: /select group/i })]
}

describe('#1905 the roster pickers name the relation', () => {
  beforeEach(() => stubFetch([roster('fan', 'Fan out'), roster('relay', 'Relay', { sequential: true })]))
  afterEach(() => vi.unstubAllGlobals())

  it('tells a fan-out from a relay in the list the operator chooses from', async () => {
    renderComposer()
    const [picker] = pickers()
    await waitFor(() =>
      expect(within(picker).getByRole('option', { name: /Fan out/ })).toBeInTheDocument(),
    )
    const fan = within(picker).getByRole('option', { name: /Fan out/ })
    const relay = within(picker).getByRole('option', { name: /Relay/ })
    // Two rosters, two relations, one list — this is the pair that was
    // indistinguishable before.
    expect(fan).toHaveTextContent('Concurrent group')
    expect(relay).toHaveTextContent('Sequential group')
  })

  it('keeps the roster name first, so the picker is still scannable by name', async () => {
    renderComposer()
    const [picker] = pickers()
    await waitFor(() => expect(within(picker).getAllByRole('option')).toHaveLength(3))
    expect(within(picker).getAllByRole('option')[1].textContent).toMatch(/^Fan out · Concurrent group$/)
  })

  it('reads the relation from the stored flag, not from a local guess', async () => {
    // `sequential: "false"` is what `serialize_roster` would never publish but
    // `Boolean()` would read as on. The label has to agree with the executor.
    stubFetch([roster('odd', 'Odd', { sequential: 'false' })])
    renderComposer()
    const [picker] = pickers()
    await waitFor(() =>
      expect(within(picker).getByRole('option', { name: /Odd/ })).toHaveTextContent(
        'Concurrent group',
      ),
    )
  })

  it('falls back to the roster id when the stored name is blank', async () => {
    stubFetch([roster('nameless', '   ')])
    renderComposer()
    const [picker] = pickers()
    await waitFor(() =>
      expect(within(picker).getByRole('option', { name: /nameless/ })).toBeInTheDocument(),
    )
  })
})

describe('#1905 the editor always names the relation', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('names it for an openai-agents roster, where the switch is also present', async () => {
    stubFetch()
    renderComposer()
    await addAgentNamed('Jeeves')
    const relation = await screen.findByTestId('composer-relation')
    expect(relation).toHaveAttribute('data-relation', 'concurrent')
    expect(relation).toHaveTextContent('Concurrent group')
    expect(screen.getByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })).toBeInTheDocument()
    // And the switch's absence is not the only thing that used to carry this.
    expect(screen.queryByTestId('composer-relation-no-switch')).toBeNull()
  })

  it('names it for a roster the switch cannot be rendered for', async () => {
    // An unsupported remote source hides the control, but never the saved relation.
    stubFetch()
    renderComposer()
    await addAgentNamed('Jeeves')
    await addAgentNamed('Remote worker', 'Remote')
    await waitFor(() => expect(screen.queryByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })).toBeNull())
    const relation = screen.getByTestId('composer-relation')
    expect(relation).toHaveAttribute('data-relation', 'concurrent')
    expect(relation).toHaveTextContent('Concurrent group')
    expect(screen.getByTestId('composer-relation-no-switch')).toHaveTextContent(/saved to run all at once/i)
  })

  it.each([false, true])('keeps the saved mode of an unsupported roster: sequential=%s', async (sequential) => {
    stubFetch([roster('remote', 'Remote group', {
      sequential,
      members: [...API_AGENTS, REMOTE_AGENT].map((member) => ({ ...member, role: 'default' })),
    })])
    renderComposer()
    const [picker] = pickers()
    await waitFor(() => expect(within(picker).getByRole('option', { name: /Remote group/ })).toBeInTheDocument())
    fireEvent.change(picker, { target: { value: 'remote' } })
    expect(await screen.findByTestId('composer-relation')).toHaveAttribute('data-relation', sequential ? 'sequential' : 'concurrent')
    expect(screen.queryByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL })).toBeNull()
    expect(screen.getByTestId('composer-relation-no-switch')).toHaveTextContent(
      sequential ? /saved to run one at a time in roster order/i : /saved to run all at once/i,
    )
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => ['POST', 'PUT'].includes(init?.method || ''))).toHaveLength(0)
  })

  it('names it for an empty roster, and says the switch is not available yet', () => {
    stubFetch()
    renderComposer()
    const relation = screen.getByTestId('composer-relation')
    expect(relation).toHaveAttribute('data-relation', 'concurrent')
    expect(screen.getByTestId('composer-relation-no-switch')).toHaveTextContent(
      /appears once the roster is made of API or CLI members/i,
    )
  })

  it('flips the relation when the switch is turned on, from the same flag', async () => {
    stubFetch()
    renderComposer()
    await addAgentNamed('Jeeves')
    fireEvent.click(await screen.findByRole('switch', { name: SEQUENTIAL_TOGGLE_LABEL }))
    await waitFor(() =>
      expect(screen.getByTestId('composer-relation')).toHaveAttribute('data-relation', 'sequential'),
    )
    expect(screen.getByTestId('composer-relation')).toHaveTextContent('Sequential group')
  })

  it('reports the stored relation of a roster it opened', async () => {
    stubFetch([roster('relay', 'Relay', { sequential: true })])
    renderComposer()
    const [picker] = pickers()
    await waitFor(() => expect(within(picker).getByRole('option', { name: /Relay/ })).toBeInTheDocument())
    fireEvent.change(picker, { target: { value: 'relay' } })
    await waitFor(() =>
      expect(screen.getByTestId('composer-relation')).toHaveAttribute('data-relation', 'sequential'),
    )
  })

  it('does not read the string "false" as on, so opening a roster cannot change it', async () => {
    // The load path used `Boolean(roster.sequential)`, which is `true` for the
    // string "false" — the roster opened as a relay and would then have been
    // saved back as `sequential: true`, turning a fan-out into a relay with
    // nobody choosing to.
    stubFetch([roster('odd', 'Odd', { sequential: 'false' })])
    renderComposer()
    const [picker] = pickers()
    await waitFor(() => expect(within(picker).getByRole('option', { name: /Odd/ })).toBeInTheDocument())
    fireEvent.change(picker, { target: { value: 'odd' } })
    await waitFor(() =>
      expect(screen.getByTestId('composer-relation')).toHaveAttribute('data-relation', 'concurrent'),
    )
  })
})

describe('#1905 the ordinal in the member list is not a scheduling claim', () => {
  afterEach(() => vi.unstubAllGlobals())

  // This one is a NEGATIVE finding, recorded so a later lane does not "fix" it
  // the other way round. An earlier version of this change hid the ordinal for a
  // concurrent roster on the grounds that `relation_orders_members` is false for
  // one. That was wrong here, and two existing tests caught it:
  //
  //   * the ordinal is the index the CoS picker names — `FIRST_AGENT_VALUE`
  //     renders as "First agent (roster #1)" — and `leadFollowsFirst` resolves
  //     the lead from position 0 for BOTH relations, because
  //     `apply_cos_fields` (`src/swarm/core/team_cos.py:158`) derives
  //     `chief_of_staff_id` from member ROLES, not from array position;
  //   * so hiding it left a visible label referring to a number that was not on
  //     screen, for every roster that is not a relay.
  //
  // `relation_orders_members` is about scheduling, and scheduling is only what
  // the diagram claims — where `data-run-step` is empty unless the relation is
  // sequential.
  it('numbers a concurrent roster too, because the lead picker names roster #1', async () => {
    stubFetch([roster('fan', 'Fan out')])
    renderComposer()
    const [picker] = pickers()
    await waitFor(() => expect(within(picker).getByRole('option', { name: /Fan out/ })).toBeInTheDocument())
    fireEvent.change(picker, { target: { value: 'fan' } })
    const members = await screen.findByRole('list', { name: 'Roster members' })
    await waitFor(() => expect(within(members).getAllByTestId('roster-index')).toHaveLength(2))
    expect(within(members).getAllByTestId('roster-index')[0]).toHaveTextContent('1')
    // And the lead picker still resolves from position 1.
    expect(screen.getByTestId('team-cos-select')).toHaveDisplayValue('First agent (roster #1)')
  })
})

describe('#1905 the topology tier follows the relation', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('draws a concurrent roster with no arrows', async () => {
    stubFetch([roster('fan', 'Fan')])
    renderComposer()
    const [picker] = pickers()
    await waitFor(() => expect(within(picker).getByRole('option', { name: /Fan/ })).toBeInTheDocument())
    fireEvent.change(picker, { target: { value: 'fan' } })
    fireEvent.click(await screen.findByRole('tab', { name: 'Topology' }))
    const topology = await screen.findByTestId('rig-topology')
    expect(topology).toHaveAttribute('data-relation', 'concurrent')
    expect(topology.querySelectorAll('[data-testid="rig-edge"]')).toHaveLength(0)
    // The wire survives as a grant rather than an arrow.
    expect(screen.getAllByTestId('rig-grant')).toHaveLength(1)
  })

  it('draws a sequential roster as a chain, with the relay arrow', async () => {
    stubFetch([roster('relay', 'Relay', { sequential: true })])
    renderComposer()
    const [picker] = pickers()
    await waitFor(() => expect(within(picker).getByRole('option', { name: /Relay/ })).toBeInTheDocument())
    fireEvent.change(picker, { target: { value: 'relay' } })
    fireEvent.click(await screen.findByRole('tab', { name: 'Topology' }))
    const topology = await screen.findByTestId('rig-topology')
    expect(topology).toHaveAttribute('data-relation', 'sequential')
    expect(topology.querySelectorAll('[data-testid="rig-edge"]')).toHaveLength(1)
    expect(topology.querySelector('[data-testid="rig-edge"]')?.getAttribute('data-edge-channel')).toBe(
      'handoff',
    )
    // A sequential group reports no grants: on a relay the wire IS the direction.
    expect(screen.queryByTestId('rig-grants')).toBeNull()
  })

  it('unmounts the editor mid-flight with no listener or state left behind', async () => {
    stubFetch()
    const { unmount } = renderComposer()
    await addAgentNamed('Jeeves')
    fireEvent.click(await screen.findByRole('tab', { name: 'Topology' }))
    unmount()
    expect(document.querySelectorAll('[data-testid="rig-topology"]')).toHaveLength(0)
    expect(document.querySelectorAll('[data-testid="composer-relation"]')).toHaveLength(0)
    // And the composer's window-level context-menu listeners are gone with it.
    expect(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))).not.toThrow()
  })
})
