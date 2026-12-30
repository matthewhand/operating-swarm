import { describe, expect, it } from 'vitest'
import {
  findSupportAgent,
  isSupportAgent,
  roleTone,
  sortSupportFirst,
} from '../supportAgents'

const agents = [
  { id: 'codey', role: null },
  { id: 'skeptic', role: 'skeptic' },
  { id: 'gate', role: 'gate' },
  { id: 'support', role: 'support' },
] as const

describe('supportAgents', () => {
  it('sorts support, then gate, then skeptic', () => {
    expect(sortSupportFirst([...agents]).map((a) => a.id)).toEqual([
      'support',
      'gate',
      'skeptic',
      'codey',
    ])
  })

  it('treats role=support as the Support agent', () => {
    expect(isSupportAgent({ id: 'helper', role: 'support' })).toBe(true)
    expect(findSupportAgent([...agents])?.id).toBe('support')
  })

  it('maps special roles to distinct tones', () => {
    // The hub's tone is its canonical role id. A stored `support` maps onto it —
    // recognition resolves the retired spelling — while `roleTone` on a seat that
    // carries no role at all still answers ''.
    expect(roleTone({ id: 'starter-support', role: 'primary' })).toBe('primary')
    expect(roleTone({ id: 'starter-support', role: 'support' })).toBe('primary')
    expect(roleTone({ id: 'gate', role: 'gate' })).toBe('gate')
    expect(roleTone({ id: 'skeptic', role: 'skeptic' })).toBe('skeptic')
    expect(roleTone({ id: 'codey', role: null })).toBe('')
  })
})
