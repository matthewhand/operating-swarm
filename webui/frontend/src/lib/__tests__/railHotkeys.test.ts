/**
 * #1088 — Alt+Up / Alt+Down sequential rail navigation (Herdr parity).
 *
 * Replaces REQ-172's Alt+1..9 slot model, which collided with native browser
 * tab switching (Alt+1..8 on Linux/Windows). The navigable sequence is the
 * rail's visual order: visible pins first, then every row in the uncollapsed
 * sections — no 9-slot cap, no spill. Movement clamps at the boundaries.
 */
import { describe, expect, it } from 'vitest'
import { chatHrefForRowId } from '../agentNotifications'
import {
  activeRailNavIndex,
  computeRailNavSequence,
  herdrChatHref,
  stepRailNav,
  type RailRow,
} from '../railHotkeys'

const mockRows: RailRow[] = [
  { kind: 'agent', id: 'agent-1', agent: { id: 'agent-1', name: 'Agent 1' } },
  { kind: 'agent', id: 'agent-2', agent: { id: 'agent-2', name: 'Agent 2' } },
  { kind: 'team', id: 'team-alpha', team: { id: 'alpha', name: 'Team Alpha' } },
  { kind: 'remote', id: 'remote-omb', remote: { id: 'omb', label: 'OpenMousBot' } },
  { kind: 'agent', id: 'agent-5', agent: { id: 'agent-5', name: 'Agent 5' } },
]

describe('#1088 computeRailNavSequence — rail visual order', () => {
  it('lists visible pins first, then all rows in order — no 9-slot cap', () => {
    const pins = [
      { id: 'pin-1', name: 'Pin 1' },
      { id: 'pin-2', name: 'Pin 2' },
    ]
    const seq = computeRailNavSequence({ visiblePins: pins, orderedRows: mockRows })
    expect(seq.map((t) => t.id)).toEqual([
      'pin-1',
      'pin-2',
      'agent-1',
      'agent-2',
      'team-alpha',
      'remote-omb',
      'agent-5',
    ])
    // more than 9 entries is fine now
    const manyRows = Array.from({ length: 12 }, (_, i) => ({
      kind: 'agent' as const,
      id: `agent-${i + 1}`,
      agent: { id: `agent-${i + 1}`, name: `Agent ${i + 1}` },
    }))
    const big = computeRailNavSequence({ visiblePins: [], orderedRows: manyRows })
    expect(big).toHaveLength(12)
  })

  it('kind-aware hrefs survive the model change (REQ-171B / #543)', () => {
    const seq = computeRailNavSequence({
      visiblePins: [
        { id: 'codey', name: 'Codey' },
        { id: 'team:demo', name: 'Demo' },
        { id: 'remote:omb', name: 'OpenMousBot' },
        { id: 'herdr:w3:p1', name: 'w3:p1', kind: 'herdr' },
      ],
      orderedRows: mockRows,
    })
    expect(seq[0]).toMatchObject({ id: 'codey', href: '/chat?blueprint=codey' })
    expect(seq[1]).toMatchObject({ id: 'team:demo', href: '/chat?team=demo' })
    expect(seq[2]).toMatchObject({ id: 'remote:omb', href: '/chat?remote=omb' })
    expect(seq[3]).toMatchObject({
      id: 'herdr:w3:p1',
      href: '/chat?remote=herdr&session=w3%3Ap1',
      isHerdr: true,
    })
    expect(seq[4]).toMatchObject({ id: 'agent-1', href: '/chat?blueprint=agent-1' })
    expect(seq[6]).toMatchObject({ id: 'team-alpha', href: '/chat?team=alpha' })
    expect(seq[8]).toMatchObject({ id: 'agent-5', href: '/chat?blueprint=agent-5' })
  })
})

describe('#1088 activeRailNavIndex — resolve the current row from the URL', () => {
  const seq = computeRailNavSequence({
    visiblePins: [{ id: 'pin-1', name: 'Pin 1' }],
    orderedRows: mockRows,
  })

  it('matches ?blueprint= rows', () => {
    expect(activeRailNavIndex(seq, '?blueprint=agent-2')).toBe(2)
  })
  it('matches ?team= and ?remote= rows', () => {
    expect(activeRailNavIndex(seq, '?team=alpha')).toBe(3)
    expect(activeRailNavIndex(seq, '?remote=omb')).toBe(4)
  })
  it('matches herdr sessions and pins', () => {
    const withHerdr = computeRailNavSequence({
      visiblePins: [{ id: 'herdr:p1', name: 'p1', kind: 'herdr' }],
      orderedRows: [],
    })
    expect(activeRailNavIndex(withHerdr, '?remote=herdr&session=p1')).toBe(0)
  })
  it('returns -1 when nothing matches (no navigation anchor)', () => {
    expect(activeRailNavIndex(seq, '?blueprint=unknown-agent')).toBe(-1)
  })
})

describe('#1088 stepRailNav — sequential movement with boundary clamping', () => {
  const seq = computeRailNavSequence({
    visiblePins: [{ id: 'pin-1', name: 'Pin 1' }],
    orderedRows: mockRows,
  })

  it('Alt+Down advances through pins into unpinned rows and across sections', () => {
    expect(stepRailNav(seq, 0, 1)?.id).toBe('agent-1')
    expect(stepRailNav(seq, 1, 1)?.id).toBe('agent-2')
    expect(stepRailNav(seq, 2, 1)?.id).toBe('team-alpha')
    expect(stepRailNav(seq, 3, 1)?.id).toBe('remote-omb')
  })
  it('Alt+Up walks back the same path', () => {
    expect(stepRailNav(seq, 1, -1)?.id).toBe('pin-1')
    expect(stepRailNav(seq, 4, -1)?.id).toBe('team-alpha')
  })
  it('clamps at the boundaries instead of wrapping or escaping', () => {
    expect(stepRailNav(seq, 0, -1)?.id).toBe('pin-1')
    expect(stepRailNav(seq, seq.length - 1, 1)?.id).toBe('agent-5')
  })
  it('an unanchored current index (-1) starts from the top on Alt+Down', () => {
    expect(stepRailNav(seq, -1, 1)?.id).toBe('pin-1')
    expect(stepRailNav(seq, -1, -1)?.id).toBe('pin-1')
  })
})

describe('#543 herdrChatHref — herdr seats are URL-addressable (unchanged)', () => {
  it('builds a chat URL whose session IS the agent target', () => {
    expect(herdrChatHref('herdr:p1')).toBe('/chat?remote=herdr&session=p1')
    expect(herdrChatHref('p1')).toBe('/chat?remote=herdr&session=p1')
  })

  it('encodes agent names that share an id shape with URL params', () => {
    expect(herdrChatHref('herdr:w3:p1')).toBe('/chat?remote=herdr&session=w3%3Ap1')
  })

  it('chatHrefForRowId maps herdr seats to their chat URL (not /teams)', () => {
    expect(chatHrefForRowId('herdr:p1')).toBe('/chat?remote=herdr&session=p1')
  })
})

describe('#1088 computeRailNavSequence — pinned ids win over their unpinned rows', () => {
  // `orderedRows` still carries the pinned ids in their old section positions:
  // the sequence must honour the pin-grid order and never revisit a pin below.
  const pinnedRows: RailRow[] = [
    { kind: 'agent', id: 'agent-1', agent: { id: 'agent-1', name: 'Agent 1' } },
    { kind: 'agent', id: 'agent-3', agent: { id: 'agent-3', name: 'Agent 3' } },
    { kind: 'agent', id: 'agent-2', agent: { id: 'agent-2', name: 'Agent 2' } },
    { kind: 'agent', id: 'agent-4', agent: { id: 'agent-4', name: 'Agent 4' } },
  ]
  const pins = [
    { id: 'agent-2', name: 'Agent 2' },
    { id: 'agent-4', name: 'Agent 4' },
  ]

  it('emits pinned ids first, in pin-grid order', () => {
    const seq = computeRailNavSequence({ visiblePins: pins, orderedRows: pinnedRows })
    expect(seq.slice(0, 2).map((t) => t.id)).toEqual(['agent-2', 'agent-4'])
    expect(seq.slice(0, 2).every((t) => t.kind === 'pin')).toBe(true)
  })

  it('does not visit a pinned row again in its unpinned section position', () => {
    const seq = computeRailNavSequence({ visiblePins: pins, orderedRows: pinnedRows })
    expect(seq.map((t) => t.id)).toEqual(['agent-2', 'agent-4', 'agent-1', 'agent-3'])
    expect(seq.filter((t) => t.id === 'agent-2')).toHaveLength(1)
    expect(seq.filter((t) => t.id === 'agent-4')).toHaveLength(1)
  })

  it('keeps unpinned rows in their rail/section order after the pin segment', () => {
    const seq = computeRailNavSequence({ visiblePins: pins, orderedRows: pinnedRows })
    expect(seq.slice(2).map((t) => t.id)).toEqual(['agent-1', 'agent-3'])
    expect(seq.slice(2).every((t) => t.kind === 'agent')).toBe(true)
  })

  it('keeps target ids unique and stable even with duplicate rows', () => {
    const dupes: RailRow[] = [
      { kind: 'agent', id: 'agent-1', agent: { id: 'agent-1', name: 'Agent 1' } },
      { kind: 'agent', id: 'agent-1', agent: { id: 'agent-1', name: 'Agent 1' } },
      { kind: 'agent', id: 'agent-2', agent: { id: 'agent-2', name: 'Agent 2' } },
    ]
    const seq = computeRailNavSequence({ visiblePins: pins, orderedRows: dupes })
    const ids = seq.map((t) => t.id)
    expect(ids).toEqual(['agent-2', 'agent-4', 'agent-1'])
    expect(new Set(ids).size).toBe(ids.length)
  })
})

/**
 * The caller owns the ordering — this function does not regroup.
 *
 * Every fixture above passes rows whose array order already happens to match the
 * rail's rendered order, which made the wrong input invisible here: a caller can
 * hand over the flat, pre-section catalog order indefinitely and this suite
 * stays green, because a pure function cannot know what the rail drew.
 *
 * So this block uses a fixture whose order is deliberately NOT grouped by
 * section — the kinds interleave, exactly as the flat catalog order interleaves
 * them — and pins the rule that the sequence is the order handed over, verbatim,
 * pins first. If a future change starts sorting or bucketing rows in here, this
 * is what catches it.
 */
describe('computeRailNavSequence — the caller owns the ordering', () => {
  // Not grouped by section: remote, CLI, team, API, remote, agent.
  const interleaved: RailRow[] = [
    { kind: 'remote', id: 'remote:herdr', remote: { id: 'herdr', label: 'Herdr' } },
    { kind: 'agent', id: 'cli_1', agent: { id: 'cli_1', name: 'CLI One', kind: 'cli' } },
    { kind: 'team', id: 'team:squad', team: { id: 'squad', name: 'Squad' } },
    { kind: 'agent', id: 'api_agent', agent: { id: 'api_agent', name: 'API Agent' } },
    { kind: 'remote', id: 'remote:swarmx', remote: { id: 'swarmx', label: 'SwarmX' } },
    { kind: 'agent', id: 'rakazo', agent: { id: 'rakazo', name: 'Rakazo' } },
  ]
  const pins = [{ id: 'support', name: 'Support' }]

  it('preserves the handed-over order verbatim — no regrouping by kind or section', () => {
    const seq = computeRailNavSequence({ visiblePins: pins, orderedRows: interleaved })
    expect(seq.map((t) => t.id)).toEqual([
      'support',
      'remote:herdr',
      'cli_1',
      'team:squad',
      'api_agent',
      'remote:swarmx',
      'rakazo',
    ])
    // Explicitly not bucketed: the two remotes stay where they were handed,
    // with a CLI seat and a team between them.
    expect(seq.map((t) => t.id).filter((id) => id.startsWith('remote:'))).toEqual([
      'remote:herdr',
      'remote:swarmx',
    ])
    expect(seq.map((t) => t.kind)).toEqual([
      'pin',
      'remote',
      'agent',
      'team',
      'agent',
      'remote',
      'agent',
    ])
  })

  it('a collapsed section reaches the caller as an absent row, never as a regroup', () => {
    // Collapsing is the caller's filter, applied before this function is called.
    // Its only job here is to not resurrect the row — the contract the
    // integration test actually exercises end to end.
    const withRemoteCollapsed = interleaved.filter((row) => row.id !== 'remote:herdr')
    const seq = computeRailNavSequence({
      visiblePins: pins,
      orderedRows: withRemoteCollapsed,
    })
    expect(seq.map((t) => t.id)).toEqual([
      'support',
      'cli_1',
      'team:squad',
      'api_agent',
      'remote:swarmx',
      'rakazo',
    ])
    expect(seq.some((t) => t.id === 'remote:herdr')).toBe(false)
  })
})
