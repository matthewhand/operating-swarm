import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import RigTopologyView from '../RigTopologyView'
import { buildRigTopology } from '../../lib/rigTopology'

/**
 * #1905 — the diagram is drawn for the **relation** between members, and the
 * relation is derived from the stored `sequential` flag by `buildRigTopology`,
 * which is the same flag `execute_roster` reads.
 *
 * The premise this file used to carry was that one drawing served every roster:
 * a lead box on the left, arrows to every other member, "one edge per wire the
 * roster declares". That is wrong for a concurrent roster and the error is
 * load-bearing rather than cosmetic — `execute_roster` gathers one task per
 * member and contains no occurrence of `handoff`, `as_tool` or `tools`, so an
 * arrow drawn there asserts a relay that never happens. `relation_has_edges` in
 * `src/swarm/core/grouping.py` is True for `sequential` and only for
 * `sequential`; these tests assert the view implements it.
 *
 * A concurrent roster still keeps its declared wires, because they are what the
 * lead is *granted*. What is dropped is the claim that they order the run — so
 * "zero arrows" is asserted alongside "the grants are still all reported",
 * which is the pair that makes this a redrawing rather than a deletion.
 */

const MEMBERS = [
  { id: 'lead', name: 'Lead', kind: 'api', role: 'default' },
  { id: 'impl', name: 'Implementer', kind: 'api', role: 'engineer' },
  { id: 'qa', name: 'QA', kind: 'cli', role: 'gate' },
]

const TOOLS = [
  { type: 'handoff' as const, from: 'lead', to: 'impl' },
  { type: 'as_tool' as const, agent: 'qa' },
]

const topology = buildRigTopology({
  id: 'build-rig',
  name: 'Build Rig',
  chief_of_staff_id: 'lead',
  members: MEMBERS,
  tools: TOOLS,
})

function sequentialTopology() {
  return buildRigTopology({
    id: 'build-rig',
    name: 'Build Rig',
    chief_of_staff_id: 'lead',
    members: MEMBERS,
    tools: TOOLS,
    sequential: true,
  })
}

describe('#1222 RigTopologyView', () => {
  it('renders one node per member with role/kind metadata and the lead flag', () => {
    const { container } = render(<RigTopologyView topology={topology} />)
    const nodes = container.querySelectorAll('[data-testid="rig-node"]')
    expect(nodes).toHaveLength(3)
    expect(container.querySelector('[data-node-id="lead"]')?.getAttribute('data-lead')).toBe('true')
    expect(container.querySelector('[data-node-id="qa"]')?.getAttribute('data-node-role')).toBe('gate')
    expect(container.querySelector('[data-node-id="qa"]')?.getAttribute('data-node-kind')).toBe('cli')
  })

  it('shows the empty state when the rig has no members', () => {
    render(<RigTopologyView topology={buildRigTopology({ id: 'empty', members: [] })} />)
    expect(screen.getByTestId('rig-topology-empty')).toBeInTheDocument()
  })

  it('scrolls the diagram on narrow viewports instead of shrinking labels below readable size', () => {
    render(<RigTopologyView topology={topology} />)
    const wrapper = screen.getByTestId('rig-topology-scroll')
    expect(wrapper.className).toContain('overflow-x-auto')
    const svg = screen.getByTestId('rig-topology-svg')
    // The SVG keeps its natural width as a floor, so the viewBox text is never
    // scaled below its authored size on a narrow pane.
    expect(svg.style.minWidth).toMatch(/^\d+px$/)
  })
})

describe('#1905 the drawing is chosen by the relation', () => {
  it('draws no arrows for a concurrent roster, because none are run direction', () => {
    const { container } = render(<RigTopologyView topology={topology} />)
    expect(container.querySelectorAll('[data-testid="rig-edge"]')).toHaveLength(0)
    expect(screen.getByTestId('rig-topology')).toHaveAttribute('data-relation', 'concurrent')
    expect(screen.getByTestId('rig-topology')).toHaveAttribute('data-relation-has-edges', 'false')
  })

  it("keeps every declared wire for a concurrent roster, as grants on the lead", () => {
    render(<RigTopologyView topology={topology} />)
    // The wires are not deleted — they are what the lead is given. Losing them
    // would throw away the `handoff` / `as_tool` distinction that
    // `rig_topology.py` goes out of its way to preserve.
    const grants = screen.getAllByTestId('rig-grant')
    expect(grants).toHaveLength(2)
    const channels = grants.map((grant) => grant.getAttribute('data-grant-channel'))
    expect(channels).toEqual(['handoff', 'as_tool'])
    // And it says so: a grant is a tool, not a step in the run.
    expect(screen.getByTestId('rig-grants')).toHaveTextContent(/do not order the run/i)
  })

  it("still reports the concurrent roster's wires to a screen reader", () => {
    render(<RigTopologyView topology={topology} />)
    // Removing the arrows must not remove the information. The sr-only list is
    // the accessible rendering of the same edges.
    const list = screen.getByTestId('rig-edge-list')
    expect(list).toHaveTextContent(/lead delegates to impl/)
    expect(list).toHaveTextContent(/lead collaborates with qa/)
  })

  it('draws one arrow per declared wire for a sequential roster, keeping each kind', () => {
    const { container } = render(<RigTopologyView topology={sequentialTopology()} />)
    const edges = container.querySelectorAll('[data-testid="rig-edge"]')
    expect(edges).toHaveLength(2)
    const kinds = Array.from(edges).map((e) => e.getAttribute('data-edge-kind'))
    expect(kinds).toContain('delegates_to')
    expect(kinds).toContain('collaborates_with')
    const delegating = container.querySelector('[data-from="lead"][data-to="impl"]')
    expect(delegating?.getAttribute('data-edge-kind')).toBe('delegates_to')
    expect(screen.getByTestId('rig-topology')).toHaveAttribute('data-relation', 'sequential')
  })

  it('numbers a sequential roster and does not number a concurrent one', () => {
    // `execute_roster` reads member order only when `sequential` is set, so an
    // ordinal next to a concurrent member claims a schedule nothing consults.
    const sequential = render(<RigTopologyView topology={sequentialTopology()} />)
    const steps = Array.from(sequential.container.querySelectorAll('[data-testid="rig-node"]')).map(
      (node) => node.getAttribute('data-run-step'),
    )
    expect(steps).toEqual(['1', '2', '3'])
    sequential.unmount()

    const concurrent = render(<RigTopologyView topology={topology} />)
    const blanks = Array.from(concurrent.container.querySelectorAll('[data-testid="rig-node"]')).map(
      (node) => node.getAttribute('data-run-step'),
    )
    expect(blanks).toEqual(['', '', ''])
  })

  it('names the relation on the diagram, in words', () => {
    // A screenshot of this pane is the thing that has to carry the relation,
    // because the drawing alone cannot: two boxes with no arrows between them
    // look like an unfinished graph unless the caption says why.
    const concurrent = render(<RigTopologyView topology={topology} />)
    expect(screen.getByTestId('rig-relation')).toHaveTextContent(/Concurrent group/)
    concurrent.unmount()

    render(<RigTopologyView topology={sequentialTopology()} />)
    expect(screen.getByTestId('rig-relation')).toHaveTextContent(/Sequential group/)
  })

  it('calls a sequential roster with no declared direction unconfigured', () => {
    const noEdges = buildRigTopology({
      id: 'chain',
      name: 'Chain',
      members: MEMBERS,
      sequential: true,
    })
    render(<RigTopologyView topology={noEdges} />)
    expect(screen.getByTestId('rig-topology-unconfigured')).toHaveTextContent(/not configured yet/i)
  })

  it('does not call a concurrent roster with no wires unconfigured', () => {
    // The two relations fail for opposite reasons. Simultaneity is not expressed
    // as arrows, so demanding edges here would flag every correct concurrent
    // group as broken.
    const noEdges = buildRigTopology({ id: 'fan', name: 'Fan', members: MEMBERS })
    render(<RigTopologyView topology={noEdges} />)
    expect(screen.queryByTestId('rig-topology-unconfigured')).toBeNull()
  })

  it('labels the diagram for a screen reader with the relation, not just the name', () => {
    render(<RigTopologyView topology={topology} />)
    const svg = screen.getByRole('img')
    expect(svg).toHaveAccessibleName(/Concurrent group/)
  })

  it('unmounts with no pending work, leaving the document clean', () => {
    // The view registers no listeners, so the contract is that unmounting twice
    // — and unmounting before the roster resolves — throws nothing and leaves
    // nothing behind.
    const { unmount } = render(<RigTopologyView topology={topology} />)
    unmount()
    expect(() => unmount()).not.toThrow()
    expect(document.querySelectorAll('[data-testid="rig-topology"]')).toHaveLength(0)
  })
})