/**
 * The frontend session gate must agree with the backend `sessions`
 * declaration, and must fail safe for kinds it does not know.
 *
 * The source of truth is the backend, and it lives in exactly two places:
 *   - `src/swarm/core/remote_impls/_wiring.py` — the per-harness
 *     `capabilities=` literal, one `register_harness` block per impl.
 *   - `src/swarm/core/remote_harness.py` — the `capabilities_for()` fallback
 *     set, used for an impl that is not registered yet.
 *
 * `SESSION_KINDS` in `remoteSessions.ts` is a *mirror* of that truth. It
 * drifted: `openmuse` was missing, so an OpenMuse seat rendered no session
 * history even though its adapter enumerates tasks. These tests pin the
 * mirror to the backend row-by-row, so the next drift fails here.
 */
import { describe, expect, it } from 'vitest'
import { remoteListsSessions } from '../remoteSessions'

/**
 * Every remote impl id the backend registers, with the `sessions` value its
 * harness declares. Verified by enumerating `capabilities_for(rid)` over
 * `swarm.core.remote_harness._REGISTRY` — a registered harness's own
 * `capabilities` wins over the `capabilities_for()` fallback, and the two
 * agree. Each row names the symbol that declares the value, never a line
 * number: the registrations move whenever a harness gains a capability, and a
 * stale `:317` is worse than no pointer at all.
 */
const BACKEND_SESSIONS_DECLARATION: ReadonlyArray<readonly [kind: string, sessions: boolean]> = [
  // anythingllm — `capabilities_for("anythingllm")` → sessions=True
  ['anythingllm', true],
  // flowise — `capabilities_for("flowise")` → sessions=True
  ['flowise', true],
  // herdr — `capabilities_for("herdr")` → sessions=False
  //   (in the fallback set for interrogate/server_managed only). Herdr lists
  //   panes/members; it does not own resumable session history.
  ['herdr', false],
  // hermes — `capabilities_for("hermes")` → sessions=True
  ['hermes', true],
  // n8n — `capabilities_for("n8n")` → sessions=True
  ['n8n', true],
  // octop — `RemoteCapabilities(sessions=True, server_managed_context=True, ...)`
  ['octop', true],
  // omb — `capabilities_for("omb")` → sessions=False.
  //   `operate=True` (bots), but listing bots is not resuming sessions.
  ['omb', false],
  // openmuse — `RemoteCapabilities(sessions=True, agents=False,
  //   elicit_questions=True, server_managed_context=True, ...)`; a task is the
  //   resumable unit and its id is the session id. Also in the fallback set.
  //   THE REGRESSION: this id was missing from SESSION_KINDS.
  ['openmuse', true],
  // openwebui — `capabilities_for("openwebui")` → sessions=True
  ['openwebui', true],
  // rakazo — `capabilities_for("rakazo")` → sessions=False
  ['rakazo', false],
  // swarm — `capabilities_for("swarm")` → sessions=False
  ['swarm', false],
  // trueforge — `RemoteCapabilities(routines=True, sessions=True, elicit_questions=True)`
  ['trueforge', true],
]

describe('session gate agrees with the backend declaration', () => {
  it.each(BACKEND_SESSIONS_DECLARATION)(
    'kind %s → sessions=%s (backend is the source of truth)',
    (kind, sessions) => {
      expect(remoteListsSessions({ id: kind, kind })).toBe(sessions)
    },
  )

  it('reports true for an OpenMuse seat, the kind the gate used to hide', () => {
    // The live bug: an OpenMuse seat showed no session history in the UI even
    // though `src/swarm/core/remote_impls/openmuse.py` enumerates tasks.
    expect(remoteListsSessions({ id: 'openmuse', kind: 'openmuse' })).toBe(true)
  })

  it('covers the OpenMuse alias spellings, since the URL param is unnormalised', () => {
    // Chat passes `?remote=` straight through as `kind` (`ChatPage.tsx`), so
    // `open-muse` / `open_muse` must resolve like `openmuse`.
    expect(remoteListsSessions({ id: 'open-muse', kind: 'open-muse' })).toBe(true)
    expect(remoteListsSessions({ id: 'open_muse', kind: 'open_muse' })).toBe(true)
  })

  it('keeps named instances of the prefix-matched kinds working', () => {
    expect(remoteListsSessions({ id: 'octop-lab', kind: 'octop-lab' })).toBe(true)
    expect(remoteListsSessions({ id: 'trueforge_prod', kind: 'trueforge_prod' })).toBe(true)
    expect(remoteListsSessions({ id: 'tf_local', kind: 'tf_local' })).toBe(true)
  })
})

describe('the session gate fails safe', () => {
  it('claims nothing for an unknown or future kind', () => {
    // A kind nobody has declared must not get session history the adapter
    // may not be able to resume — agent rows presented as sessions.
    expect(remoteListsSessions({ id: 'brandnewharness', kind: 'brandnewharness' })).toBe(false)
    expect(remoteListsSessions({ id: 'openmuseish', kind: 'openmuseish' })).toBe(false)
    expect(remoteListsSessions({ id: 'openmuse-lab', kind: 'openmuse-lab' })).toBe(false)
  })

  it('claims nothing for an empty or missing remote', () => {
    expect(remoteListsSessions({ id: '' })).toBe(false)
    expect(remoteListsSessions({ id: '', kind: '' })).toBe(false)
  })

  it('lets an explicit backend sessions:false overrule the mirror', () => {
    // `remotesCatalog.ts` normalises capabilities to strict booleans, so a
    // `false` is a real declaration, not "unknown". A backend that withdraws
    // sessions must win over the hardcoded list — the mirror is a fallback
    // for the unknown, never an override of the known.
    expect(remoteListsSessions({ id: 'openmuse', kind: 'openmuse', capabilities: { sessions: false } })).toBe(
      false,
    )
    expect(
      remoteListsSessions({ id: 'trueforge', kind: 'trueforge', capabilities: { sessions: false } }),
    ).toBe(false)
  })

  it('trusts an explicit backend sessions:true for any kind', () => {
    // A dynamically loaded plugin declares its own capabilities in
    // `capabilities_for()`; a named instance of any kind can carry them.
    expect(remoteListsSessions({ id: 'acme', kind: 'acme', capabilities: { sessions: true } })).toBe(
      true,
    )
    expect(remoteListsSessions({ id: 'omb-lab', kind: 'omb-lab', capabilities: { sessions: true } })).toBe(
      true,
    )
  })
})
