import { describe, expect, it } from 'vitest'

import { parseRemote } from '../remotesCatalog'

/**
 * `tasks` is the axis a client reads to know a remote's delegated unit is a
 * task, not a chat turn. A declared `false` and a key an older server never
 * sent must stay distinguishable for the same reason `agents` does: reading
 * "missing" as `false` would be fine here, but reading a *declared* `false` as
 * "no opinion" would silently re-enable chat-shaped affordances on a harness
 * that published the axis on purpose.
 */
describe('remote catalog: the tasks capability', () => {
  const row = (capabilities: Record<string, unknown>) => {
  // `parseRemote` is `| null` by contract, so a test that indexed it directly
  // would only pass because vitest does not type-check. Assert the row exists
  // before reading it, which also makes a parse regression name itself.
  const entry = parseRemote({ id: 'paperclip', title: 'Paperclip', capabilities })
  if (!entry) throw new Error('fixture row failed to parse')
  return entry
}

  it('carries a declared tasks=true through', () => {
    expect(row({ agents: true, sessions: false, tasks: true }).capabilities?.tasks).toBe(true)
  })

  it('normalises a declared tasks=false to false, not to absent', () => {
    const caps = row({ agents: true, sessions: true, tasks: false }).capabilities
    expect(caps?.tasks).toBe(false)
    // sessions is unaffected: one axis must not drag the other along
    expect(caps?.sessions).toBe(true)
  })

  it('treats an older server that never published the key as false', () => {
    expect(row({ sessions: true }).capabilities?.tasks).toBe(false)
  })

  it('leaves capabilities undefined when the row carries none', () => {
    expect(parseRemote({ id: 'hermes' })?.capabilities).toBeUndefined()
  })
})