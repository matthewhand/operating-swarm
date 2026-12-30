/**
 * One seat-id rule, two consumers.
 *
 * The server keys a team member's turn with a `<seat>#<member>` lock key so
 * two members' turns interleave. The turn registry used to strip only kind
 * prefixes, so a lookup for the member never matched its own turn and the
 * member animated nothing — in the rail, in the chat header, or in the
 * running-card set built off the same snapshot.
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { agentIdCandidates, openAgentId } from '../agentIdKeys'
import {
  applyTurnFrame,
  isAgentTurnActive,
  reduceTurnFrame,
  resetTurnRegistry,
  type TurnSnapshot,
} from '../agentTurns'
import { openIdForRunningAgent } from '../runningCards'

const started = (turnId: string, agentId: string) =>
  ({ kind: 'turn_started' as const, turnId, agentId })

describe('openAgentId', () => {
  it('opens the member seat out of a team lock key', () => {
    expect(openAgentId('team:demo-team#codey')).toBe('codey')
    expect(openAgentId('demo-team#codey')).toBe('codey')
    // A team conversation names no blueprint, so the key arrives seat-less.
    expect(openAgentId('#codey')).toBe('codey')
  })

  it('strips a kind prefix and leaves a plain id alone', () => {
    expect(openAgentId('team:demo-team')).toBe('demo-team')
    expect(openAgentId('blueprint:codey')).toBe('codey')
    expect(openAgentId('codey')).toBe('codey')
    expect(openAgentId('')).toBe('')
  })

  it('never opens onto the fan-out sentinel', () => {
    expect(openAgentId('demo-team#all')).toBe('demo-team#all')
  })

  it('is the same rule the running cards resolve lock keys with', () => {
    for (const id of ['team:demo-team#codey', '#codey', 'moa#panelist', 'team:demo-team', '']) {
      expect(openIdForRunningAgent(id)).toBe(openAgentId(id))
    }
  })
})

describe('agentIdCandidates', () => {
  it('offers the member segment of a lock key', () => {
    expect(agentIdCandidates('team:demo-team#codey')).toContain('codey')
    expect(agentIdCandidates('#codey')).toContain('codey')
  })

  it('does not offer the seat half, so a member answer cannot light the roster', () => {
    expect(agentIdCandidates('team:demo-team#codey')).not.toContain('demo-team')
    expect(agentIdCandidates('team:demo-team#codey')).not.toContain('team:demo-team')
  })

  it('still resolves a kind-prefixed seat and a plain id', () => {
    expect(agentIdCandidates('team:demo-team')).toEqual(['team:demo-team', 'demo-team'])
    expect(agentIdCandidates('codey')).toEqual(['codey'])
    expect(agentIdCandidates('')).toEqual([])
  })
})

describe('isAgentTurnActive on a team member turn', () => {
  let snap: TurnSnapshot

  beforeEach(() => {
    resetTurnRegistry()
    snap = {}
  })

  it('sees the member as working while its turn runs', () => {
    snap = applyTurnFrame(snap, started('t1', 'team:demo-team#codey'))
    expect(isAgentTurnActive('codey', snap)).toBe(true)
    expect(isAgentTurnActive('team:demo-team#codey', snap)).toBe(true)
    // Siblings and the team itself are not the answering seat.
    expect(isAgentTurnActive('stewie', snap)).toBe(false)
    expect(isAgentTurnActive('team:demo-team', snap)).toBe(false)
  })

  it('sees the member of a seat-less team key', () => {
    snap = applyTurnFrame(snap, started('t1', '#codey'))
    expect(isAgentTurnActive('codey', snap)).toBe(true)
  })

  it('stops seeing the member once its turn finishes', () => {
    snap = applyTurnFrame(snap, started('t1', 'team:demo-team#codey'))
    snap = applyTurnFrame(snap, { kind: 'turn_finished', turnId: 't1', agentId: 'team:demo-team#codey' })
    expect(isAgentTurnActive('codey', snap)).toBe(false)
  })

  it('reports several members working at once under a fan-out', () => {
    snap = applyTurnFrame(snap, started('t1', 'team:demo-team#codey'))
    snap = applyTurnFrame(snap, started('t2', 'team:demo-team#stewie'))
    expect(isAgentTurnActive('codey', snap)).toBe(true)
    expect(isAgentTurnActive('stewie', snap)).toBe(true)
  })

  it('binds a tool phase to the member turn it belongs to', () => {
    snap = applyTurnFrame(snap, started('t1', 'team:demo-team#codey'))
    snap = reduceTurnFrame(snap, {
      kind: 'tool_status',
      id: 'call-1',
      name: 'read_file',
      status: 'running',
      agentId: 'team:demo-team#codey',
    })
    expect(snap.t1?.activeTool?.name).toBe('read_file')
  })
})