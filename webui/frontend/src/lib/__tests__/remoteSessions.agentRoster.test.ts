/**
 * The agent-roster gate, and its mirror of the backend `agents` declaration.
 *
 * `capabilities_for()` gained an `agents` key because some harnesses have no
 * agent concept at all: an OpenMuse "agent" is a prompt string, so every row
 * its operate-list offered was really a *session* titled `Reply with exactly:
 * OK`, and selecting one wrote `?session=<task id>`. The backend now declares
 * `agents=False` for those harnesses and publishes it, and this gate is what the
 * navbar reads to leave the Agents control unmounted rather than greyed.
 *
 * The direction of the fallback is deliberately the opposite of
 * `remoteListsSessions`, and the asymmetry is the point:
 *
 *   - `sessions` must be CLAIMED. Unknown kinds answer `false` because a row
 *     presented as a resumable session that the adapter cannot resume is a
 *     404 waiting to happen.
 *   - `agents` needs no claim. Showing a picker over rows the harness just
 *     returned cannot break anything, so unknown kinds keep today's behaviour
 *     and only an explicit `agents: false` — or a kind known to be
 *     sessions-only — takes the control away. Every remote that really has a
 *     roster keeps it unchanged.
 *
 * The mirror is pinned id-by-id against the backend, exactly like
 * `SESSION_KINDS`, so the next drift fails here instead of in the navbar.
 */
import { describe, expect, it } from 'vitest'
import { remoteListsAgents, remoteListsSessions } from '../remoteSessions'
import { parseRemote } from '../remotesCatalog'

/** A catalog row as `GET /v1/remotes/` would deliver it. */
function hermesRow() {
  return {
    id: 'hermes',
    kind: 'hermes',
    title: 'Hermes',
    configured: true,
    agents: [],
    capabilities: { list: true, send: true, sessions: true },
  }
}

/**
 * Every remote impl id the backend registers, with the `agents` value its
 * harness declares. The backend side of this table is
 * `tests/core/test_openmuse_sessions_only.py`, which asserts
 * `capabilities_for(rid).agents` for the same ids.
 */
const BACKEND_AGENTS_DECLARATION: ReadonlyArray<readonly [kind: string, agents: boolean]> = [
  ['hermes', false],
  ['anythingllm', false],
  ['openwebui', true],
  ['flowise', true],
  ['n8n', true],
  ['omb', true],
  ['rakazo', true],
  ['herdr', true],
  ['swarm', true],
  ['octop', true],
  ['trueforge', true],
  // OpenMuse tasks are conversations, and its id is the
  // session id. `RemoteCapabilities(sessions=True, agents=False, ...)`.
  ['openmuse', false],
]

describe('the agent gate agrees with the backend declaration', () => {
  it.each(BACKEND_AGENTS_DECLARATION)(
    'kind %s → agents=%s (backend is the source of truth)',
    (kind, agents) => {
      expect(remoteListsAgents({ id: kind, kind })).toBe(agents)
    },
  )

  it('claims no roster for an OpenMuse seat or its alias spellings', () => {
    // Chat hands `?remote=` through unnormalised as the kind, so `open-muse`
    // and `open_muse` have to resolve like `openmuse`.
    expect(remoteListsAgents({ id: 'openmuse', kind: 'openmuse' })).toBe(false)
    expect(remoteListsAgents({ id: 'open-muse', kind: 'open-muse' })).toBe(false)
    expect(remoteListsAgents({ id: 'open_muse', kind: 'open_muse' })).toBe(false)
  })

  it('keeps a roster for a remote whose rows really are agents', () => {
    // Criterion: remotes that truly expose nested agents are unchanged.
    expect(remoteListsAgents({ id: 'hermes', kind: 'hermes' })).toBe(false)
    expect(remoteListsAgents({ id: 'omb', kind: 'omb' })).toBe(true)
    expect(remoteListsAgents({ id: 'herdr', kind: 'herdr' })).toBe(true)
    expect(remoteListsAgents({ id: 'trueforge', kind: 'trueforge' })).toBe(true)
  })

  it('is the inverse of the session gate for exactly the sessions-only kinds', () => {
    // OpenMuse, Hermes and AnythingLLM expose sessions but no native bot roster. A harness that is
    // sessions-only *and* has no roster has nothing to offer either control,
    // so the two gates must not both answer `false` for a kind that could.
    const sessionsOnly = BACKEND_AGENTS_DECLARATION.filter(([, agents]) => !agents).map(
      ([kind]) => kind,
    )
    expect(sessionsOnly).toEqual(['hermes','anythingllm','openmuse'])
    expect(sessionsOnly.map((kind) => remoteListsSessions({ id: kind, kind }))).toEqual([true,true,true])
  })

  it('keeps a roster for named instances of every agent-bearing kind', () => {
    expect(remoteListsAgents({ id: 'hermes-lab', kind: 'hermes-lab' })).toBe(false)
    expect(remoteListsAgents({ id: 'omb_public', kind: 'omb_public' })).toBe(true)
    expect(remoteListsAgents({ id: 'octop-lab', kind: 'octop-lab' })).toBe(true)
    expect(remoteListsAgents({ id: 'tf_local', kind: 'tf_local' })).toBe(true)
  })
})

describe('the agent gate reads an explicit declaration both ways', () => {
  it('lets an explicit agents:false overrule the mirror', () => {
    // `remotesCatalog.ts` normalises capabilities to strict booleans, so a
    // `false` is a real declaration, not "unknown".
    expect(
      remoteListsAgents({ id: 'hermes', kind: 'hermes', capabilities: { agents: false } }),
    ).toBe(false)
  })

  it('trusts an explicit agents:true from a plugin that declares its own', () => {
    // A dynamically loaded harness owns its metadata in `capabilities_for()`,
    // and the SPA has no other way to hear about it.
    expect(
      remoteListsAgents({ id: 'acme', kind: 'acme', capabilities: { agents: true } }),
    ).toBe(true)
  })

  it('treats a missing declaration as "no claim", keeping today’s behaviour', () => {
    // Both production call sites that gate the Agents control read a
    // configured remote row; before the rows load there is nothing to act on,
    // so an absent key must not unmount a control the operator already had.
    expect(remoteListsAgents({ id: '', kind: '' })).toBe(true)
    expect(remoteListsAgents({ id: 'brandnewharness', kind: 'brandnewharness' })).toBe(true)
    // Built-in Hermes has no native bot roster even if an older backend
    // advertised its model list as a roster.
    expect(remoteListsAgents({ id: 'hermes', kind: 'hermes', capabilities: {} })).toBe(false)
    expect(remoteListsAgents(parseRemote(hermesRow())!)).toBe(false)
    expect(
      remoteListsAgents(parseRemote({ ...hermesRow(), capabilities: { sessions: true, agents: true } })!),
    ).toBe(false)
  })

  it('reads a parsed sessions-only row as no roster', () => {
    const row = parseRemote({
      id: 'openmuse',
      kind: 'openmuse',
      title: 'OpenMuse',
      configured: true,
      agents: [],
      capabilities: { list: true, send: true, sessions: true, agents: false },
    })
    expect(remoteListsAgents(row!)).toBe(false)
  })
})
