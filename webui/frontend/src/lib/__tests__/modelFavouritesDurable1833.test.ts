/**
 * #1833 — the pin list is per operator and durable, not browser-local.
 *
 * The defect, precisely: `lib/modelFavourites.ts` stored pins in `localStorage`
 * and justified it in its own module docstring with "there is nowhere on the
 * server to put it: the wire types carry no user identity for the browser to key
 * on". That was true of `/v1/llm-profiles/` and false of the product —
 * `GET /v1/preferences/` resolves the request identity server-side and publishes
 * `principal`. So "recency and favourites must be per user, not global" was
 * unmet, and the cost was concrete: a pin did not follow the operator to another
 * browser.
 *
 * These tests hold the three cases that make a store per-user rather than
 * per-machine, and they are asserted through `fetchUserPrefs` / `saveUserPrefs`
 * — the **existing** preference owner — so there is no new endpoint, no new
 * identity field, and no second preference store to drift:
 *
 * 1. the server's list wins, so another browser is authoritative;
 * 2. a browser that has pins and a server that has none imports **once**, so an
 *    upgrade does not read as "the feature deleted my pins";
 * 3. a failed read keeps the cache, because a 429 must not be mistaken for "the
 *    server says you have none" — the exact rule `fetchUserPrefs` states for
 *    every other key.
 *
 * And two negative properties, because the easy way to make a pin durable is to
 * let it become a routing input: a write goes to `values.model_favourites` and to
 * nothing else, and a second client's broadcast is adopted without a poll.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const prefsState: { get: Mock; patch: Mock } = {
  get: vi.fn() as unknown as Mock,
  patch: vi.fn() as unknown as Mock,
}

vi.mock('../userPrefs', async () => {
  const actual = await vi.importActual<typeof import('../userPrefs')>('../userPrefs')
  return {
    ...actual,
    fetchUserPrefs: (...args: unknown[]) => prefsState.get(...args),
    saveUserPrefs: (...args: unknown[]) => prefsState.patch(...args),
  }
})

const {
  MODEL_FAVOURITES_PREF_KEY,
  adoptServerFavourites,
  hydrateModelFavourites,
  readModelFavourites,
  toggledFavourites,
  writeModelFavourites,
} = await import('../modelFavourites')

function serverBag(ids: unknown) {
  return {
    object: 'user_preferences',
    principal: 'user:alice',
    guest: false,
    empty: ids === undefined,
    model_favourites: ids ?? [],
    values: {},
  }
}

beforeEach(() => {
  window.localStorage.clear()
  prefsState.get.mockReset()
  prefsState.patch.mockReset()
  prefsState.patch.mockResolvedValue(null)
})

afterEach(() => {
  window.localStorage.clear()
})

describe('a pin is written to the server, not only to this browser', () => {
  it('PATCHes values.model_favourites and nothing else', async () => {
    await writeModelFavourites({ ids: ['gpt-4o'] })
    expect(prefsState.patch).toHaveBeenCalledTimes(1)
    const [patch] = prefsState.patch.mock.calls[0]
    expect(patch).toEqual({ values: { [MODEL_FAVOURITES_PREF_KEY]: ['gpt-4o'] } })
    expect(Object.keys(patch.values)).toEqual([MODEL_FAVOURITES_PREF_KEY])
  })

  it('keeps the local copy even when the server rejects the write', async () => {
    prefsState.patch.mockRejectedValue(new Error('offline'))
    await expect(writeModelFavourites({ ids: ['gpt-4o'] })).resolves.toBeDefined()
    expect(readModelFavourites().ids).toEqual(['gpt-4o'])
  })
})

describe('the server wins when it has an opinion', () => {
  it('adopts the other browser list and rewrites the cache to match', async () => {
    prefsState.get.mockResolvedValue(serverBag(['claude-sonnet-5', 'gpt-4o']))
    window.localStorage.setItem(
      'swarm_model_favourites_v1',
      JSON.stringify({ ids: ['stale-local-pin'] }),
    )
    const next = await hydrateModelFavourites()
    expect(next.ids).toEqual(['claude-sonnet-5', 'gpt-4o'])
    // The cache followed the server, so the next read cannot disagree with it.
    expect(readModelFavourites().ids).toEqual(['claude-sonnet-5', 'gpt-4o'])
  })

  it('imports this browser list once when the server has none', async () => {
    prefsState.get.mockResolvedValue(serverBag([]))
    const local = toggledFavourites({ ids: [] }, 'gpt-4o')
    window.localStorage.setItem('swarm_model_favourites_v1', JSON.stringify(local))
    const next = await hydrateModelFavourites()
    expect(next.ids).toEqual(['gpt-4o'])
    // The import is a real write, not a local illusion.
    expect(prefsState.patch).toHaveBeenCalledWith({
      values: { [MODEL_FAVOURITES_PREF_KEY]: ['gpt-4o'] },
    })
  })

  it('keeps the cache when the read failed', async () => {
    // `null` is `fetchUserPrefs`'s answer for "did not work" and `undefined` is
    // the throw path. Both must leave the operator's pins alone: reading them as
    // "the server says you have none" would wipe them on a 429.
    window.localStorage.setItem('swarm_model_favourites_v1', JSON.stringify({ ids: ['gpt-4o'] }))
    prefsState.get.mockResolvedValueOnce(null)
    expect((await hydrateModelFavourites()).ids).toEqual(['gpt-4o'])
    prefsState.get.mockResolvedValueOnce(serverBag([]))
    prefsState.get.mockRejectedValueOnce(new Error('offline'))
    expect((await hydrateModelFavourites()).ids).toEqual(['gpt-4o'])
  })

  it('does not import an empty local bag over an empty server', async () => {
    prefsState.get.mockResolvedValue(serverBag([]))
    expect((await hydrateModelFavourites()).ids).toEqual([])
    expect(prefsState.patch).not.toHaveBeenCalled()
  })

  it('reads the list out of the values bag when it is not published at top level', async () => {
    // An older/newer server may carry a registered key in either place; the client
    // must not depend on which.
    prefsState.get.mockResolvedValue({
      ...serverBag([]),
      values: { [MODEL_FAVOURITES_PREF_KEY]: ['gpt-4o'] },
    })
    expect((await hydrateModelFavourites()).ids).toEqual(['gpt-4o'])
  })
})

describe('a second client needs no poll', () => {
  it('adopts the broadcast payload when it differs', () => {
    window.localStorage.setItem('swarm_model_favourites_v1', JSON.stringify({ ids: ['old'] }))
    adoptServerFavourites({ principal: 'user:alice', model_favourites: ['new-pin'] })
    expect(readModelFavourites().ids).toEqual(['new-pin'])
  })

  it('ignores a broadcast that says nothing', () => {
    window.localStorage.setItem('swarm_model_favourites_v1', JSON.stringify({ ids: ['mine'] }))
    // A different key changed, or the payload carried no pins at all. Neither is
    // evidence that the operator unpinned everything.
    adoptServerFavourites({ principal: 'user:alice', model_favourites: [] })
    adoptServerFavourites(null)
    adoptServerFavourites('nope')
    expect(readModelFavourites().ids).toEqual(['mine'])
  })

  it('does not churn the cache when the broadcast agrees with it', () => {
    window.localStorage.setItem('swarm_model_favourites_v1', JSON.stringify({ ids: ['same'] }))
    let events = 0
    window.addEventListener('swarm:model-favourites', () => {
      events += 1
    })
    adoptServerFavourites({ model_favourites: ['same'] })
    window.removeEventListener('swarm:model-favourites', () => {})
    expect(events).toBe(0)
  })
})
