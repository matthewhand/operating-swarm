import { describe, expect, it } from 'vitest'
import { herdrTargets } from '../../../lib/herdrTargets'

describe('Herdr workspace catalogue', () => {
  const good = { name: 'w4:p3', display: 'Worker (Studio)', workspace: 'Studio', source: 'agent', kind: 'herdr', state: 'idle' }
  const available = { remote: 'a', ok: true, data: { members: [good, { ...good, source: 'workspace', name: 'w3:p2' }] } }
  it('never routes a workspace id or a stale pane as an agent', () => {
    expect(herdrTargets('a', available)).toEqual([{ pane:'w4:p3', workspace:'Studio', label:'Worker (Studio)' }])
  })
  it.each([undefined, {}, { ...available, ok:false }, { ...available, remote:'b' }])('fails closed with missing, failed or foreign metadata', data => {
    expect(herdrTargets('a', data)).toEqual([])
  })
  it('allows a completed pane but rejects duplicate destinations', () => {
    const done = {...good, state:'done'}
    expect(herdrTargets('a',{...available,data:{members:[done]}})).toHaveLength(1)
    expect(herdrTargets('a',{...available,data:{members:[done,good]}})).toHaveLength(0)
  })
  it.each(['working', 'blocked', 'unknown', 'offline'])('refuses %s panes', state => {
    expect(herdrTargets('a', { ...available, data: { members: [{...good, state}] } })).toEqual([])
  })
})
