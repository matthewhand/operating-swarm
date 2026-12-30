/**
 * Grouping taxonomy pane — the relation-to-visibility mapping, asserted in the
 * rendered tree.
 *
 * The load-bearing assertion is not that three components exist but that they
 * produce **visibly different output for the same shape of data**. A member list
 * reused three times would pass every "does it render" check and teach nothing,
 * so each test here names the property that distinguishes its relation from the
 * other two.
 */
import { render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupingTaxonomyPane } from '../GroupingTaxonomyPane'
import { UNASSIGNED_SECTION_ID } from '../../../../lib/railSections'
import { parseRosterForGrouping, parseSectionForGrouping } from '../../../../lib/groupingTaxonomy'
import { ConcurrentGroupingView } from '../ConcurrentGroupingView'
import { SectionGroupingView } from '../SectionGroupingView'
import { SequentialGroupingView } from '../SequentialGroupingView'

const MEMBERS = [
  { id: 'lead', name: 'Lead', kind: 'api', role: 'chief_of_staff', source: 'blueprint:lead' },
  { id: 'second', name: 'Second', kind: 'api', role: 'default', source: 'blueprint:second' },
]

function roster(over: Record<string, unknown> = {}) {
  return {
    id: 'squad',
    name: 'Squad',
    members: MEMBERS,
    wires: { handoff: false, as_tool: false },
    ...over,
  }
}

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

function withClient(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>)
}

describe('a Section shows grouping and nothing else', () => {
  it('names the relation in text, so it survives without colour or position', () => {
    render(
      <SectionGroupingView
        section={parseSectionForGrouping({ id: 'sec-1', name: 'Frontend', members: ['codey'] })}
      />,
    )
    const entry = screen.getByTestId('grouping-section-sec-1')
    expect(entry).toHaveAttribute('data-relation', 'none')
    expect(within(entry).getByTestId('grouping-relation')).toHaveTextContent('Section')
    expect(within(entry).getByTestId('grouping-relation')).toHaveTextContent('Grouping')
  })

  it('offers no order control — it has no edges, so an order would be a lie', () => {
    render(
      <SectionGroupingView
        section={parseSectionForGrouping({ id: 'sec-1', name: 'Frontend', members: ['codey'] })}
      />,
    )
    // No move buttons and no numbered chain: a Section renders a plain member
    // list, which is the honest shape for a relation of "none".
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryByRole('list', { name: /relay order/i })).toBeNull()
    expect(screen.queryAllByText(/^\d+$/)).toHaveLength(0)
  })

  it('states that nothing orders its members', () => {
    render(
      <SectionGroupingView
        section={parseSectionForGrouping({ id: 'sec-1', name: 'Frontend', members: ['codey'] })}
      />,
    )
    expect(screen.getByText(/nothing links them, so nothing orders them/i)).toBeInTheDocument()
  })

  it('reports an empty Section rather than rendering an empty box', () => {
    render(<SectionGroupingView section={parseSectionForGrouping({ id: 'sec-1', name: 'Empty' })} />)
    expect(screen.getByText(/no seats in this section yet/i)).toBeInTheDocument()
  })
})

describe('a concurrent group shows simultaneity', () => {
  const parsed = () => parseRosterForGrouping(roster())

  it('says everyone answers at once into one transcript', () => {
    render(<ConcurrentGroupingView roster={parsed()} />)
    const entry = screen.getByTestId('grouping-roster-squad')
    expect(entry).toHaveAttribute('data-relation', 'concurrent')
    expect(within(entry).getByTestId('grouping-relation')).toHaveTextContent('Concurrent group')
    // The distinguishing property, in words: a grid of avatars does not say it.
    expect(within(entry).getByTestId('grouping-transcript')).toHaveTextContent(/one transcript/i)
    expect(within(entry).getByTestId('grouping-transcript')).toHaveTextContent(/same time/i)
  })

  it('draws no chain and no order, because nothing reads member order here', () => {
    render(<ConcurrentGroupingView roster={parsed()} />)
    expect(screen.queryByRole('list', { name: /relay order/i })).toBeNull()
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('lists members as peers, not as steps', () => {
    render(<ConcurrentGroupingView roster={parsed()} />)
    expect(screen.getByRole('list', { name: /members of/i })).toBeInTheDocument()
    expect(screen.queryAllByText(/^\d+$/)).toHaveLength(0)
  })

  it('does not claim to be unconfigured just because it has no edges', () => {
    // Simultaneity is not expressed as arrows. Demanding edges here would flag
    // every correct concurrent group as broken.
    render(<ConcurrentGroupingView roster={parsed()} />)
    expect(screen.queryByTestId('grouping-unconfigured')).toBeNull()
  })
})

describe('a sequential group is a chain, not a box', () => {
  const parsed = () =>
    parseRosterForGrouping(
      roster({ sequential: true, tools: [{ type: 'handoff', to: 'second' }] }),
    )

  it('numbers the steps, so the order is visible rather than implied by position', () => {
    render(<SequentialGroupingView roster={parsed()} />)
    const entry = screen.getByTestId('grouping-roster-squad')
    expect(entry).toHaveAttribute('data-relation', 'sequential')
    const chain = within(entry).getByRole('list', { name: /relay order/i })
    const steps = within(chain).getAllByRole('listitem')
    expect(steps.map((s) => s.getAttribute('data-step'))).toEqual(['1', '2'])
    expect(steps.map((s) => s.getAttribute('data-member-id'))).toEqual(['lead', 'second'])
  })

  it('shows direction on the edge that reaches each step', () => {
    render(<SequentialGroupingView roster={parsed()} />)
    const wire = screen.getByRole('region', { name: 'Configured wiring' })
    expect(within(wire).getByText('Lead → Second')).toBeInTheDocument()
    expect(within(wire).getByText('Handoff')).toBeInTheDocument()
  })

  it('keeps as_tool distinct from handoff instead of collapsing both to "connected"', () => {
    render(
      <SequentialGroupingView
        roster={parseRosterForGrouping(
          roster({
            sequential: true,
            tools: [
              { type: 'handoff', to: 'second' },
              { type: 'as_tool', agent: 'second' },
            ],
          }),
        )}
      />,
    )
    // Both reach `second`, and the view says so differently for each — the
    // distinction rig_topology.py preserves in derived booleans.
    const wire = screen.getByRole('region', { name: 'Configured wiring' })
    expect(within(wire).getAllByRole('listitem')).toHaveLength(1)
    expect(within(wire).getByText('Handoff · As tool')).toBeInTheDocument()
  })

  it('shows relay order without inventing tool wiring', () => {
    render(<SequentialGroupingView roster={parseRosterForGrouping(roster({ sequential: true }))} />)
    expect(screen.queryByTestId('grouping-unconfigured')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Configured wiring' })).toBeNull()
    expect(within(screen.getByRole('list', { name: /relay order/i })).getAllByRole('listitem')).toHaveLength(2)
  })
})

describe('the pane shows the three side by side without a type switch', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          object: 'list',
          data: [
            roster(),
            roster({ id: 'chain', name: 'Chain', sequential: true, tools: [{ type: 'handoff', to: 'second' }] }),
          ],
        }),
      ),
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  it('renders a Section, a concurrent group and a sequential group in one pane', async () => {
    withClient(
      <GroupingTaxonomyPane
        railSections={{ sections: [{ id: 'sec-1', name: 'Frontend' }], membership: { codey: 'sec-1' } }}
      />,
    )
    expect(await screen.findByTestId('grouping-section-sec-1')).toBeInTheDocument()
    expect(await screen.findByTestId('grouping-roster-squad')).toHaveAttribute('data-relation', 'concurrent')
    expect(screen.getByTestId('grouping-roster-chain')).toHaveAttribute('data-relation', 'sequential')
  })

  it('offers no control that switches one grouping into another', () => {
    // The pane is a taxonomy, not a wizard. A type switch would say the three
    // are variations of one thing — the exact confusion this removes — and
    // would be a lie, because the relation comes from stored data.
    withClient(<GroupingTaxonomyPane />)
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('combobox', { name: /type|mode|relation/i })).toBeNull()
  })

  it('names each relation in prose before any group is listed', () => {
    withClient(<GroupingTaxonomyPane />)
    expect(screen.getByText(/only groups seats/i)).toBeInTheDocument()
    expect(screen.getByText(/answer at once into one transcript/i)).toBeInTheDocument()
    expect(screen.getByText(/hands off to the next, in order/i)).toBeInTheDocument()
  })

  it('counts the groups that are not configured yet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          object: 'list',
          data: [
            roster({ id: 'lonely', name: 'Lonely', sequential: true, members: [] }),
            roster(),
          ],
        }),
      ),
    )
    withClient(<GroupingTaxonomyPane />)
    const notice = await screen.findByTestId('grouping-unconfigured-count')
    expect(notice).toHaveTextContent(/1 group is not configured/i)
  })

  it('says so plainly when there are no groups yet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ object: 'list', data: [] })))
    withClient(<GroupingTaxonomyPane />)
    expect(await screen.findByText(/no groups registered yet/i)).toBeInTheDocument()
  })

  it('reports a load failure instead of rendering an empty taxonomy', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }) as Response))
    withClient(<GroupingTaxonomyPane />)
    expect(await screen.findByText(/groups could not be loaded/i)).toBeInTheDocument()
  })
})

describe('existing Sections and rosters are shown, not orphaned', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ object: 'list', data: [roster()] })))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reads Sections out of the store the rail already writes, under their own names', async () => {
    // Nothing is renamed and nothing is migrated: a Section that exists today
    // appears here with today's name and today's members.
    withClient(
      <GroupingTaxonomyPane
        railSections={{
          sections: [{ id: 'sec-1', name: 'Frontend' }, { id: 'sec-2', name: 'Backend' }],
          membership: { codey: 'sec-1', jeeves: 'sec-2' },
        }}
      />,
    )
    expect(await screen.findByRole('heading', { name: 'Frontend' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Backend' })).toBeInTheDocument()
    expect(within(screen.getByTestId('grouping-section-sec-1')).getByText('codey')).toBeInTheDocument()
  })

  it('does not list the implicit Unassigned bucket as a Section', async () => {
    // Unassigned is where seats with no Section land; it is not an
    // operator-created grouping and has no relation to show.
    withClient(
      <GroupingTaxonomyPane
        railSections={{
          sections: [
            { id: 'sec-1', name: 'Frontend' },
            { id: UNASSIGNED_SECTION_ID, name: 'Unassigned' },
          ],
          membership: { codey: 'sec-1', stray: UNASSIGNED_SECTION_ID },
        }}
      />,
    )
    expect(await screen.findByRole('heading', { name: 'Frontend' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Unassigned' })).toBeNull()
    expect(screen.queryByTestId(`grouping-section-${UNASSIGNED_SECTION_ID}`)).toBeNull()
  })

  it('shows an existing roster that predates the sequential flag as concurrent', async () => {
    // The migration case: such a roster really does fan its members out, so
    // reporting it as concurrent describes it accurately instead of
    // reclassifying it.
    withClient(<GroupingTaxonomyPane />)
    const entry = await screen.findByTestId('grouping-roster-squad')
    expect(entry).toHaveAttribute('data-relation', 'concurrent')
    // A working concurrent group is not reported as unconfigured, and there is
    // no "not configured yet" tally counting it.
    expect(within(entry).queryByTestId('grouping-unconfigured')).toBeNull()
    expect(screen.queryByTestId('grouping-unconfigured-count')).toBeNull()
  })
})

describe('unknown keys surface in the view rather than vanishing', () => {
  it('names the unrecognised field next to the group it came from', () => {
    render(
      <ConcurrentGroupingView roster={parseRosterForGrouping(roster({ seqeuntial: true }))} />,
    )
    const notice = screen.getByTestId('grouping-problems')
    expect(notice).toHaveTextContent(/seqeuntial/)
    expect(notice).toHaveTextContent(/unknown key/i)
  })

  it('announces the problem to assistive tech, not just paints it', () => {
    render(
      <ConcurrentGroupingView roster={parseRosterForGrouping(roster({ seqeuntial: true }))} />,
    )
    expect(screen.getByTestId('grouping-problems')).toHaveAttribute('role', 'status')
  })
})

describe('every group view names its relation in an accessible way', () => {
  it('labels each entry with its own heading so the list is navigable', () => {
    render(
      <>
        <SectionGroupingView section={parseSectionForGrouping({ id: 'sec-1', name: 'Frontend' })} />
        <ConcurrentGroupingView roster={parseRosterForGrouping(roster({ name: 'Together' }))} />
        <SequentialGroupingView
          roster={parseRosterForGrouping(
            roster({ id: 'chain', name: 'Chain', sequential: true }),
          )}
        />
      </>,
    )
    expect(screen.getByRole('heading', { name: 'Frontend' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Together' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Chain' })).toBeInTheDocument()
    expect(screen.getAllByRole('region').length).toBeGreaterThanOrEqual(3)
  })

  it('distinguishes the three types by name, not by colour or position alone', () => {
    // Every entry carries its relation as words. If this ever depends on a hue
    // or on being first in the list, it is unreadable in monochrome and silent
    // to a screen reader.
    render(
      <>
        <SectionGroupingView section={parseSectionForGrouping({ id: 'sec-1', name: 'Frontend' })} />
        <ConcurrentGroupingView roster={parseRosterForGrouping(roster({ name: 'Together' }))} />
        <SequentialGroupingView
          roster={parseRosterForGrouping(
            roster({ id: 'chain', name: 'Chain', sequential: true }),
          )}
        />
      </>,
    )
    const labels = screen.getAllByTestId('grouping-relation').map((el) => el.textContent ?? '')
    expect(labels).toEqual([
      expect.stringContaining('Section'),
      expect.stringContaining('Concurrent group'),
      expect.stringContaining('Sequential group'),
    ])
  })
})
