/**
 * #1876 — a remote's agent names come from the harness, and a fallback is
 * visibly a fallback.
 *
 * Ground truth is the live harness, not a guess. `GET /api/v1/agents` on the
 * the first instance TrueForge (`http://127.0.0.1:8791`, `check_health` → `ok=True`,
 * `state=UP`, http 200 on `/healthz`) returns rows shaped like:
 *
 *   { "id": "01m2gjt0byjkrkmwnetvv01z9x", "name": "orchestrator", ... }
 *   { "id": "01m3d16wvyy8h6ceyx07tcs6k5", "name": "snarky-aux",  ... }
 *
 * So the harness's agent NAME is `name`, and its id is a 26-character ULID —
 * a machine handle with no human meaning at all. Two things follow, and both
 * were broken:
 *
 *  1. `humanizeRemoteAgentLabel` claims to recognise "an id that names nothing to
 *     a human", and only recognises `run_<digits>`. A ULID slipped straight
 *     through, so a row the harness gave no name for surfaced as
 *     `01m2gjt0byjkrkmwnetvv01z9x` — which reads as data, not as a fallback.
 *  2. `sessionsForRemote` fabricates one member for a remote that reported no
 *     agents at all (`rakazo`, `omb` — kinds whose harness declares
 *     `sessions=False`). That fabricated row was indistinguishable from a
 *     harness-named agent: same shape, and an href naming a session the harness
 *     never advertised.
 *
 * The other two seats from the report are asserted here too, because their
 * verdicts decide what a correct name is: `nemohermes`' harness is refusing TCP
 * so it names no agent and the honest rendering is no agent row at all, and
 * `trueforge`'s harness answers so its names are real and must arrive verbatim.
 */
import { describe, expect, it } from 'vitest'
import { humanizeRemoteAgentLabel, isOpaqueRemoteAgentId } from '../remoteAgentLabels'
import { sessionsForRemote } from '../sessionPicker'
import { parseRemote } from '../remotesCatalog'
import type { RemoteEntry } from '../remotesCatalog'

/** The two rows `GET /api/v1/agents` returned, with their human fields removed. */
const HARNESS_ROWS = [
  { id: '01m2gjt0byjkrkmwnetvv01z9x', name: 'orchestrator' },
  { id: '01m3d16wvyy8h6ceyx07tcs6k5', name: 'snarky-aux' },
]

const NAMELESS_HARNESS_ROW = { id: '01m2gjt0byjkrkmwnetvv01z9x' }

describe('#1876 — TrueForge agent names come from the harness', () => {
  it('derives the name from the harness field, never from the id it keys on', () => {
    // `humanizeAgentSlug` reshaping `snarky-aux` to `Snarky Aux` is the
    // documented, deliberate behaviour for a slug-shaped `name`, and it is not
    // what this is about. What matters is the SOURCE: the label must carry the
    // harness's `name`, and must never be the ULID the harness keys on.
    for (const row of HARNESS_ROWS) {
      const label = humanizeRemoteAgentLabel(row.id, row)
      expect(label).not.toBe(row.id)
      expect(label.toLowerCase()).toContain(row.name.toLowerCase().replace(/-/g, ' '))
    }
  })

  it('never presents a bare ULID as an agent name', () => {
    // The harness gave this row no name at all. Whatever we render, it must not
    // be the machine handle verbatim: that reads as data, not as a fallback.
    const label = humanizeRemoteAgentLabel(NAMELESS_HARNESS_ROW.id, NAMELESS_HARNESS_ROW)
    expect(label).not.toBe(NAMELESS_HARNESS_ROW.id)
    expect(isOpaqueRemoteAgentId(NAMELESS_HARNESS_ROW.id)).toBe(true)
  })

  it('recognises a ULID as a machine handle, and still leaves real ids alone', () => {
    expect(isOpaqueRemoteAgentId('01m2gjt0byjkrkmwnetvv01z9x')).toBe(true)
    expect(isOpaqueRemoteAgentId('01J8ZQ0F5K9H2M3N4P5Q6R7S8T')).toBe(true)
    // Existing contract, unchanged: these name something to a human.
    expect(isOpaqueRemoteAgentId('run_4711')).toBe(true)
    expect(isOpaqueRemoteAgentId('hermes-agent')).toBe(false)
    expect(isOpaqueRemoteAgentId('gpt-5')).toBe(false)
    expect(isOpaqueRemoteAgentId('Hermes')).toBe(false)
    expect(isOpaqueRemoteAgentId('orchestrator')).toBe(false)
    expect(isOpaqueRemoteAgentId('')).toBe(false)
  })

  it('leaves the pre-existing narrow-id contract alone', () => {
    expect(humanizeRemoteAgentLabel('run_4711', {})).toBe('Agent 4711')
    expect(humanizeRemoteAgentLabel('hermes-agent', {})).toBe('hermes-agent')
    expect(humanizeRemoteAgentLabel('anything', { name: 'software_dev' })).toBe('Software Dev')
    expect(humanizeRemoteAgentLabel('anything', { name: 'CoS' })).toBe('CoS')
  })

  it('a remote-agent row without a name falls back visibly, not to the ULID', () => {
    const entry = parseRemote({
      id: 'trueforge',
      kind: 'trueforge',
      title: 'TrueForge (the first instance)',
      configured: true,
      agents: [NAMELESS_HARNESS_ROW],
      capabilities: { sessions: false, list: true, send: true },
    }) as RemoteEntry
    expect(entry).not.toBeNull()
    const sessions = sessionsForRemote(entry)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].title).not.toBe(NAMELESS_HARNESS_ROW.id)
    expect(isOpaqueRemoteAgentId(sessions[0].title)).toBe(false)
  })
})

describe('#1876 — a remote that reported no agents says so', () => {
  it('the seat stand-in for `rakazo` is marked as a fallback, not an agent', () => {
    // Rakazo's harness is refusing TCP on 198.51.100.32:3100 and has named no
    // agent. The rail still needs a face for the row (#747), so the stand-in
    // stays — but it must announce itself, or it is indistinguishable from a
    // harness-reported agent.
    const rakazo = sessionsForRemote({
      id: 'rakazo',
      kind: 'rakazo',
      title: 'Rakazo (Windows2)',
      configured: true,
      agents: [],
      capabilities: { sessions: false, list: true, send: true },
    })
    expect(rakazo).toHaveLength(1)
    expect(rakazo[0].synthetic).toBe(true)
    expect(rakazo[0].title).not.toBe('Rakazo (Windows2)')
    expect(rakazo[0].snippet).toBe('Browse in Fleet')
    // And it must not advertise a session the harness never listed.
    expect(rakazo[0].href).not.toContain('session=')
  })

  it('a harness-named agent is never marked synthetic', () => {
    const rows = sessionsForRemote({
      id: 'trueforge',
      kind: 'trueforge',
      title: 'TrueForge (the first instance)',
      configured: true,
      agents: HARNESS_ROWS.map((r) => ({ ...r, startedAt: 1 })),
      capabilities: { sessions: false, list: true, send: true },
    })
    expect(rows.map((r) => r.title)).toEqual(['orchestrator', 'snarky-aux'])
    expect(rows.every((r) => r.synthetic === undefined)).toBe(true)
    expect(rows[0].href).toContain('session=01m2gjt0byjkrkmwnetvv01z9x')
  })

  it('`nemohermes` lists no agent at all — its harness names none', () => {
    // sessions=True for kind hermes: the seat enumerates its own sessions, so a
    // stand-in row would be a claim it cannot back.
    const nemohermes = sessionsForRemote({
      id: 'nemohermes',
      kind: 'hermes',
      title: 'NemoHermes (localhost)',
      configured: true,
      agents: [],
      capabilities: { sessions: true, list: true, send: true },
    })
    expect(nemohermes).toEqual([])
  })
})