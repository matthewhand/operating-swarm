/**
 * #1752 — two instances of one kind must never paint the same name.
 *
 * The defect
 * ----------
 * `parseRemote` resolves a remote row's title through `remoteDisplayName`, and hands
 * it only the two display fields:
 *
 *     remoteDisplayName({ title: rec.title, name: rec.name })
 *
 * `remoteDisplayName`'s own fallback chain is `title || name || id`, and with the id
 * withheld the chain bottoms out at the literal string `'Remote'`. So a remote whose
 * payload carries neither `title` nor `name` is painted as **"Remote"** — and two
 * instances of one kind that are both blank are painted as **two rows reading
 * "Remote"**, in the rail, in SearchPalette and in Settings' own row, which is
 * precisely the defect this issue reports ("two instances of one kind must be
 * distinguishable; the underlying id may stay stable").
 *
 * The composer row beside them was fixed for exactly this shape
 * (`remote.label?.trim() || remote.id`), which is why the same payload produces an id
 * in the composer dropdown and the word "Remote" in the rail row one screen over.
 *
 * The fix is to pass the id the parser is already holding, so the resolver's own
 * last-resort branch finally has something to name. Nothing else changes: a remote
 * WITH a title still shows it, and the OpenMousBot aliasing (which keys on the id
 * first) only becomes more reliable.
 */
import { describe, expect, it } from 'vitest'

import { parseRemote, remoteDisplayName } from '../remotesCatalog'

const KIND = 'openwebui'

function payload(extra: Record<string, unknown>): Record<string, unknown> {
  return { object: 'remote', id: 'openwebui-dev', kind: KIND, ...extra }
}

describe('a remote row with no display fields is named by its id, not by the word Remote', () => {
  it('a payload with neither title nor name falls back to the id', () => {
    const row = parseRemote(payload({}))
    expect(row).not.toBeNull()
    expect(row?.title).toBe('openwebui-dev')
  })

  it('two instances of one kind, both unnamed, are distinguishable', () => {
    const ops = parseRemote(payload({ id: 'openwebui' }))
    const dev = parseRemote(payload({ id: 'openwebui-dev' }))
    expect(ops?.title).toBe('openwebui')
    expect(dev?.title).toBe('openwebui-dev')
    expect(ops?.title).not.toBe(dev?.title)
  })

  it('a blank string is a blank string, not a name to fall back from', () => {
    const row = parseRemote(payload({ title: '   ' }))
    expect(row?.title).toBe('openwebui-dev')
  })

  it('a blank `name` does not mask the id either', () => {
    expect(parseRemote(payload({ name: '\t' }))?.title).toBe('openwebui-dev')
  })

  it('both display fields blank: still the id, still one name per instance', () => {
    expect(parseRemote(payload({ title: '  ', name: ' ' }))?.title).toBe('openwebui-dev')
  })

  it('a configured title still wins, and the (dev) suffix is untouched', () => {
    expect(parseRemote(payload({ title: 'Open WebUI (dev)' }))?.title).toBe('Open WebUI (dev)')
  })

  it('a name field is still honoured when there is no title', () => {
    expect(parseRemote(payload({ name: 'Integration box' }))?.title).toBe('Integration box')
  })

  it('the resolver itself is unchanged: given the id it names the id', () => {
    // The pin on the fix being at the CALL, not inside the shared resolver: every other
    // consumer passes whatever it has, and 'Remote' remains the answer when nothing at
    // all is known. Changing the fallback itself would rename seats in surfaces that
    // have no id to offer.
    expect(remoteDisplayName({ title: undefined, name: undefined })).toBe('Remote')
    expect(remoteDisplayName({ id: 'openwebui-dev', title: undefined, name: undefined })).toBe(
      'openwebui-dev',
    )
  })

  it('a remote with no id at all is still rejected rather than invented', () => {
    expect(parseRemote({ object: 'remote', kind: KIND })).toBeNull()
  })
})