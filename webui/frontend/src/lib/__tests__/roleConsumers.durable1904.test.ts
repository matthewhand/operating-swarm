/**
 * #1904 — the role wiring map is durable, not browser-local.
 *
 * The map used to live only in `localStorage`, so a wire-up configured on one
 * machine was invisible to every other browser and no backend code could read
 * it. These tests pin the three properties that make the server copy usable:
 *
 * 1. **It travels.** A wire-up written through one storage context is visible
 *    from another that shares nothing with it. This is the falsifier for "does
 *    not travel" — a `localStorage`-only store cannot pass it.
 * 2. **Migration does not lose wiring.** The old browser key is cleared only
 *    after the server has confirmed it holds the same map.
 * 3. **A damaged read is not "nothing is wired".** A corrupt server value must
 *    not clear a browser's wiring, and must not be overwritten by it.
 *
 * Behavioural throughout — the assertions read the store through its public
 * loaders and observe the network, rather than matching the module's text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ROLE_ASSIGNMENTS_KEY,
  ROLE_CONSUMERS_CHANGED_EVENT,
  ROLE_CONSUMERS_KEY,
  __resetRoleAssignmentsCacheForTests,
  flushRoleAssignmentsSync,
  hydrateRoleAssignments,
  loadAllRoleConsumerEdges,
  loadConsumerEdges,
  loadProviderEdges,
  loadRoleConsumers,
  providersWithConsumers,
  roleAssignmentsProblems,
  saveRoleConsumers,
  toggleRoleConsumer,
} from '../roleConsumers'
import {
  __resetUserPrefsCacheForTests,
  ROLE_ASSIGNMENTS_PROBLEMS_KEY,
  USER_PREFS_PATH,
} from '../userPrefs'

function jsonResponse(body: unknown, ok = true) {
  return {
    ok,
    status: ok ? 200 : 400,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response
}

/** The server's view of the world: one bag, shared by every storage context. */
function serverState(initial: Record<string, unknown> = {}) {
  const state = {
    bag: {
      object: 'user_preferences',
      empty: false,
      ...initial,
    } as Record<string, unknown>,
  }
  const patches: Array<Record<string, unknown>> = []
  return {
    state,
    patches,
    stub(opts: { failPatch?: boolean } = {}) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = String(init?.method ?? 'GET').toUpperCase()
          if (String(input).includes(USER_PREFS_PATH)) {
            if (method === 'PATCH') {
              if (opts.failPatch) return jsonResponse({ error: 'nope' }, false)
              const body = JSON.parse(String(init?.body ?? '{}'))
              patches.push(body)
              Object.assign(state.bag, body)
            }
            return jsonResponse({ ...state.bag, values: state.bag.values ?? {} })
          }
          return jsonResponse({ error: 'unexpected' }, false)
        }),
      )
    },
  }
}

/** Wipe every piece of client-side state this module and its peers keep. */
function freshStorageContext() {
  window.localStorage.clear()
  __resetUserPrefsCacheForTests()
  __resetRoleAssignmentsCacheForTests()
  // A pending debounced PATCH would otherwise fire into the next test's server.
  void flushRoleAssignmentsSync()
}

beforeEach(() => {
  freshStorageContext()
})

afterEach(() => {
  vi.unstubAllGlobals()
  freshStorageContext()
})

describe('role wiring survives a different storage context', () => {
  it('reads a wire-up written by another browser that shares no storage', async () => {
    // The server is the only thing both browsers have in common here: the second
    // context starts with an empty localStorage and no cache, exactly as a
    // different machine would. If the map were still browser-local, this
    // assertion would see nothing wired.
    const server = serverState()
    server.stub()

    // Browser A: wire codey to charles' suggestions role.
    saveRoleConsumers('charles', 'suggestions', ['codey'])
    await flushRoleAssignmentsSync()
    expect(server.patches).toHaveLength(1)
    expect(server.patches[0][ROLE_ASSIGNMENTS_KEY]).toEqual({
      charles: { suggestions: ['codey'] },
    })

    // Browser B: brand-new storage, same server.
    freshStorageContext()
    const result = await hydrateRoleAssignments()
    expect(result.adopted).toBe(true)
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])
    expect(loadProviderEdges('charles')).toEqual([
      { providerId: 'charles', role: 'suggestions', consumerId: 'codey' },
    ])
    expect(loadConsumerEdges('codey')).toEqual([
      { providerId: 'charles', role: 'suggestions', consumerId: 'codey' },
    ])
    expect(providersWithConsumers()).toEqual(['charles'])
  })

  it('is readable synchronously after hydrate so pills and the editor render', async () => {
    // The loaders are sync by contract — a component renders from them without
    // awaiting. Hydrate has to leave that path populated.
    const server = serverState({
      [ROLE_ASSIGNMENTS_KEY]: { charles: { suggestions: ['codey', 'stewie'] } },
    })
    server.stub()
    await hydrateRoleAssignments()
    expect(loadAllRoleConsumerEdges()).toEqual([
      { providerId: 'charles', role: 'suggestions', consumerId: 'codey' },
      { providerId: 'charles', role: 'suggestions', consumerId: 'stewie' },
    ])
  })

  it('lets the server value win over a stale local cache', async () => {
    // Two browsers: the newer server write must not be undone by whichever
    // browser happens to hold the older cached copy.
    const server = serverState({
      [ROLE_ASSIGNMENTS_KEY]: { charles: { suggestions: ['stewie'] } },
    })
    server.stub()
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { suggestions: ['codey'] } }),
    )
    await hydrateRoleAssignments()
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['stewie'])
  })

  it('announces the change so already-mounted editors and pills refresh', async () => {
    const server = serverState({
      [ROLE_ASSIGNMENTS_KEY]: { charles: { skeptic: ['codey'] } },
    })
    server.stub()
    let fired = 0
    const listener = () => {
      fired += 1
    }
    window.addEventListener(ROLE_CONSUMERS_CHANGED_EVENT, listener)
    try {
      await hydrateRoleAssignments()
    } finally {
      window.removeEventListener(ROLE_CONSUMERS_CHANGED_EVENT, listener)
    }
    expect(fired).toBeGreaterThan(0)
  })
})

describe('a wire-up made here reaches the server for the next browser', () => {
  it('persists a toggle as a server-side wiring map', async () => {
    // The local cache is not the record any more — the PATCH body is.
    const server = serverState()
    server.stub()
    toggleRoleConsumer('charles', 'engineer', 'stewie')
    await flushRoleAssignmentsSync()
    expect(server.patches[0][ROLE_ASSIGNMENTS_KEY]).toEqual({
      charles: { engineer: ['stewie'] },
    })
  })

  it('unwiring one provider does not disturb another', async () => {
    // The map is PATCHed whole, so the write has to carry the edges it did not
    // touch too — otherwise the last write wins and a browser silently drops
    // wiring configured elsewhere.
    const server = serverState()
    server.stub()
    toggleRoleConsumer('charles', 'engineer', 'stewie')
    toggleRoleConsumer('grok', 'gate', 'codey')
    await flushRoleAssignmentsSync()
    expect(server.state.bag[ROLE_ASSIGNMENTS_KEY]).toEqual({
      charles: { engineer: ['stewie'] },
      grok: { gate: ['codey'] },
    })

    toggleRoleConsumer('grok', 'gate', 'codey')
    await flushRoleAssignmentsSync()
    expect(server.state.bag[ROLE_ASSIGNMENTS_KEY]).toEqual({
      charles: { engineer: ['stewie'] },
    })
  })
})

describe('localStorage migration', () => {
  it('writes pre-existing browser wiring up before clearing the old key', async () => {
    // A wiring made before this change lives only in this browser's key. It has
    // to reach the server *first*; only a confirmed write may retire the key.
    const server = serverState()
    server.stub()
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { suggestions: ['codey', 'stewie'] } }),
    )

    const result = await hydrateRoleAssignments()
    expect(result.imported).toBe(true)
    expect(server.patches[0][ROLE_ASSIGNMENTS_KEY]).toEqual({
      charles: { suggestions: ['codey', 'stewie'] },
    })
    expect(window.localStorage.getItem(ROLE_CONSUMERS_KEY)).toBeNull()
  })

  it('still serves the imported wiring synchronously once the legacy key retires', async () => {
    // Retiring the migration source must not empty the read cache. The loaders are
    // synchronous — a consumer pill or a wire-up checkbox renders off them without
    // awaiting anything — so if the cache went with the legacy key, wiring the
    // operator can see on the server would read as "nothing wired" in the UI until
    // the next hydrate. That is the mirror image of the damage case: a stored fact
    // reporting as absent.
    const server = serverState()
    server.stub()
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { suggestions: ['codey', 'stewie'] } }),
    )

    const result = await hydrateRoleAssignments()
    expect(result.imported).toBe(true)
    // The migration source is gone, and gone for the right reason.
    expect(window.localStorage.getItem(ROLE_CONSUMERS_KEY)).toBeNull()
    // The synchronous loaders still answer with the wiring, not with nothing.
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey', 'stewie'])
    expect(loadProviderEdges('charles')).toEqual([
      { providerId: 'charles', role: 'suggestions', consumerId: 'codey' },
      { providerId: 'charles', role: 'suggestions', consumerId: 'stewie' },
    ])
    expect(providersWithConsumers()).toEqual(['charles'])
  })

  it('keeps the old key and its wiring when the write up fails', async () => {
    // Losing a wiring to a failed migration is the failure this ordering exists
    // to prevent. The next hydrate must be able to retry from the intact key.
    const server = serverState()
    server.stub({ failPatch: true })
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { suggestions: ['codey'] } }),
    )

    const result = await hydrateRoleAssignments()
    expect(result.imported).toBe(false)
    expect(window.localStorage.getItem(ROLE_CONSUMERS_KEY)).not.toBeNull()
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])

    // Retry: with the server reachable the wiring lands and the key retires.
    server.stub()
    freshStorageContext()
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { suggestions: ['codey'] } }),
    )
    const retry = await hydrateRoleAssignments()
    expect(retry.imported).toBe(true)
    expect(server.patches.at(-1)?.[ROLE_ASSIGNMENTS_KEY]).toEqual({
      charles: { suggestions: ['codey'] },
    })
    expect(window.localStorage.getItem(ROLE_CONSUMERS_KEY)).toBeNull()
  })

  it('does not import when the server already holds wiring', async () => {
    // Importing here would silently discard the server's copy in favour of one
    // browser's cache.
    const server = serverState({
      [ROLE_ASSIGNMENTS_KEY]: { charles: { gate: ['stewie'] } },
    })
    server.stub()
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { gate: ['codey'] } }),
    )
    const result = await hydrateRoleAssignments()
    expect(result.imported).toBe(false)
    expect(loadRoleConsumers('charles', 'gate')).toEqual(['stewie'])
    expect(server.patches).toHaveLength(0)
  })
})

describe('a damaged read is not "nothing is wired"', () => {
  it('keeps local wiring and reports problems when the server value is damaged', async () => {
    // The whole point of `role_assignments_problems`. Without it a corrupt row
    // normalizes to a partial map indistinguishable from a clean one, and a
    // browser that trusted it would drop wiring it still holds.
    const server = serverState({
      [ROLE_ASSIGNMENTS_KEY]: {},
      [ROLE_ASSIGNMENTS_PROBLEMS_KEY]: [
        "role_assignments['charles']['shaptic'] is not a known role.",
      ],
    })
    server.stub()
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { suggestions: ['codey'] } }),
    )

    const result = await hydrateRoleAssignments()
    expect(result.adopted).toBe(false)
    expect(result.problems).toHaveLength(1)
    expect(roleAssignmentsProblems()).toHaveLength(1)
    // The wiring this browser knows about is still there — not wiped by a
    // failed read.
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])
  })

  it('refuses to write over a damaged server value', async () => {
    // Otherwise the next save would replace a recoverable row with this
    // browser's cache, destroying whatever the server still held.
    const server = serverState({
      [ROLE_ASSIGNMENTS_KEY]: {},
      [ROLE_ASSIGNMENTS_PROBLEMS_KEY]: [
        "role_assignments['charles']['shaptic'] is not a known role.",
      ],
    })
    server.stub()
    await hydrateRoleAssignments()
    saveRoleConsumers('charles', 'gate', ['codey'])
    await flushRoleAssignmentsSync()
    expect(server.patches).toHaveLength(0)
  })

  it('reports a hydrate that could not reach the server rather than reporting empty', async () => {
    // "Nothing is wired" and "the read failed" are different states. Collapsing
    // them is the same class of bug as a notice-mode fallback resolving the
    // wrong way.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'boom' }, false)),
    )
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { suggestions: ['codey'] } }),
    )
    const result = await hydrateRoleAssignments()
    expect(result.adopted).toBe(false)
    expect(result.error).toBeTruthy()
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])
  })

  it('keeps local wiring when the preferences payload is not a preferences payload', async () => {
    // An offline / mock / wrong-endpoint response must not read as an empty
    // authoritative bag — the same reasoning as the rail hydrate.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ object: 'list', data: [] })),
    )
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { suggestions: ['codey'] } }),
    )
    const result = await hydrateRoleAssignments()
    expect(result.adopted).toBe(false)
    expect(result.error).toBeTruthy()
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])
  })

  // #1762 — a greenfield install wires nobody. A fresh browser that has never
  // chosen an edge must not read as having wired the whole roster: the durable
  // row is empty, so every synchronous loader answers "nothing wired" and the
  // panel shows "None yet". This is the frontend half of the no-auto-wire pin;
  // the server half reads the Django UserPreference map directly.
  it('adopts an empty server row as no wiring at all', async () => {
    const server = serverState()
    server.stub()
    freshStorageContext()

    const result = await hydrateRoleAssignments()

    expect(result.adopted).toBe(true)
    expect(result.problems).toEqual([])
    expect(providersWithConsumers()).toEqual([])
    expect(loadAllRoleConsumerEdges()).toEqual([])
    for (const role of ['support', 'primary', 'suggestions', 'skeptic']) {
      expect(loadRoleConsumers('charles', role)).toEqual([])
    }
  })

  // The other half of the same claim: a stored edge for a RETIRED role is
  // still readable and still clearable, because the durable write refuses only a
  // NEW assignment of that role to a seat. Refusing it here instead would break
  // the legacy localStorage import below and be destructive cleanup of edges an
  // operator never asked to lose.
  it('keeps a stored retired-role edge readable and clearable', async () => {
    const server = serverState({
      role_assignments: { legacy_support_seat: { support: ['codey'] } },
    })
    server.stub()
    freshStorageContext()

    const result = await hydrateRoleAssignments()

    expect(result.adopted).toBe(true)
    expect(result.problems).toEqual([])
    expect(loadRoleConsumers('legacy_support_seat', 'support')).toEqual(['codey'])
    expect(providersWithConsumers()).toEqual(['legacy_support_seat'])
    // …and unwiring it leaves nothing a later hydrate could resurrect.
    expect(saveRoleConsumers('legacy_support_seat', 'support', [])).toEqual([])
    await flushRoleAssignmentsSync()
    expect(loadRoleConsumers('legacy_support_seat', 'support')).toEqual([])
  })
})
