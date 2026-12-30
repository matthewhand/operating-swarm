import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { SpaTapListener, SpaStatusListener } from '../../../lib/spaSocket'
import { useDelegations } from './Delegations'
import { parseTeamRosters } from '../../../lib/teamRosters'
import type { WorkbenchProps } from './TeamWorkbench'
import { condition } from '../../../components/sidebar/SeatSignal'

let frame: SpaTapListener
let status: SpaStatusListener
vi.mock('../../../lib/spaSocket', () => ({
  spaStatus: () => 'open',
  onSpaFrame: (fn: SpaTapListener) => { frame = fn; return { release: vi.fn() } },
  onSpaStatus: (fn: SpaStatusListener) => { status = fn; return { release: vi.fn() } },
}))

const [team] = parseTeamRosters([{ id: 'desk', name: 'Desk', chief_of_staff_id: 'chief',
  members: [{ id: 'chief', name: 'Chief' }, { id: 'writer', name: 'Writer' }] }])
const work: WorkbenchProps = { team, teams: [team], ready: true, target: 'all',
  turns: [], messages: [], queue: [], legs: [], onTeam: vi.fn(), onDraft: vi.fn() }

function leg(state: string, chat = 'desk', id = 'writer') {
  act(() => frame({ kind: 'fan_out_leg', batchId: 'batch', id, status: state,
    label: id, legKind: '', openId: '', href: '' }, chat))
}

describe('scoped delegation evidence', () => {
  it('excludes direct messages, chief, queued, other threads, duplicates and terminal replays', () => {
    const { result, rerender } = renderHook((target: string) =>
      useDelegations('desk', { ...work, target }), { initialProps: 'writer' })
    leg('running')
    expect(result.current.delegated).toBe(0)
    rerender('all')
    leg('running', 'elsewhere')
    expect(result.current.delegated).toBe(0)
    leg('running', 'desk', 'chief')
    expect(result.current.groups.Working).toEqual(['writer'])
    leg('running')
    leg('running')
    expect(result.current.delegated).toBe(1)
    leg('done')
    leg('running')
    expect(result.current.delegated).toBe(0)
  })
  it('clears live state on disconnect', () => {
    const { result } = renderHook(() => useDelegations('desk', work))
    leg('queued', 'desk', 'chief')
    leg('running')
    expect(result.current.delegated).toBe(1)
    act(() => status('closed'))
    expect(result.current.available).toBe(false)
    expect(result.current.delegated).toBe(0)
  })
  it('distinguishes failed checks from confirmed host outage', () => {
    expect(condition('401', false)).toBe('Access denied')
    expect(condition('connection refused', false)).toBe('Endpoint unreachable')
    expect(condition('unexpected', false)).toContain('unknown')
    expect(condition('host offline', true)).toBe('Status stale')
    expect(condition('host offline', false)).toBe('Host offline')
  })
})
