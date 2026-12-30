/*
 * A-132's storage clause: the hop reading preference is **per person**, not per browser.
 *
 * What changed and why it is a store and not a fork
 * -------------------------------------------------
 * `sessionHopPrefs.ts` used to write `localStorage` and nothing else. The registry files
 * this preference `every-user` — Q3: it changes what *this person's* session reads and
 * what *their* chats cost, and it cannot break the product for a colleague — so a value
 * that does not follow the person to their other machine is not the same preference.
 * The decision named the shared Django `UserPreference` behind `lib/userPrefs.ts` as
 * already decided and not a fork, so the value goes into that row's **generic `values`
 * bag** under the same key: the extension point `chat_width` and `settings_surface`
 * already use. `merge_values` merges rather than replaces, `extras_bag` returns
 * unregistered keys, and `parseUserPrefs` keeps `values` verbatim — so this needs no new
 * table, no new field, and **no edit to `userPrefs.ts`**. It is a caller of the store.
 *
 * The mock below is the store's whole contract for this module: a `values` bag that
 * survives a round trip, a `fetchUserPrefs` that can fail, and a `saveUserPrefs` that can
 * fail. Everything asserted here is against that seam, so the tests would catch a move
 * that only works against a real backend too — the point of a mock is to make the failure
 * modes reachable, not to avoid them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fetchUserPrefs = vi.fn()
const saveUserPrefs = vi.fn()

vi.mock('../userPrefs', () => ({
  fetchUserPrefs: (...args: unknown[]) => fetchUserPrefs(...args),
  saveUserPrefs: (...args: unknown[]) => saveUserPrefs(...args),
  USER_PREFS_CHANGED_EVENT: 'swarm:user-prefs-changed',
}))

import {
  HOP_PREFS_CHANGED_EVENT,
  HOP_PREFS_KEY,
  __resetHopPrefsSyncForTests,
  hopPrefsSyncState,
  hydrateHopPrefs,
  loadHopPrefs,
  saveHopPrefs,
  subscribeHopPrefs,
  type SessionHopPrefs,
} from '../sessionHopPrefs'

/** A row as `fetchUserPrefs` returns it: `values` is the generic bag. */
function row(values?: Record<string, unknown>) {
  return values === undefined ? null : { values }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  localStorage.clear()
  fetchUserPrefs.mockReset()
  saveUserPrefs.mockReset()
  saveUserPrefs.mockResolvedValue({})
  __resetHopPrefsSyncForTests()
})

afterEach(() => {
  __resetHopPrefsSyncForTests()
  vi.restoreAllMocks()
})

describe('the shared row is the record; the browser is a cache', () => {
  it("adopts the row's value and refreshes this browser's mirror", async () => {
    fetchUserPrefs.mockResolvedValue(row({ [HOP_PREFS_KEY]: { mode: 'full', tokenBudget: 9000 } }))
    localStorage.setItem(HOP_PREFS_KEY, JSON.stringify({ mode: 'summary', tokenBudget: 4000 }))

    const result = await hydrateHopPrefs()

    expect(result.source).toBe('server')
    expect(result.prefs).toEqual({ mode: 'full', tokenBudget: 9000 })
    // The point of the whole change: the *synchronous* reader now sees the person's
    // value, not this browser's stale copy.
    expect(loadHopPrefs()).toEqual({ mode: 'full', tokenBudget: 9000 })
  })

  it('imports this browser value once when the row has none, then the row wins', async () => {
    fetchUserPrefs.mockResolvedValue(row({}))
    localStorage.setItem(HOP_PREFS_KEY, JSON.stringify({ mode: 'full', tokenBudget: 12000 }))

    const result = await hydrateHopPrefs()

    expect(result.source).toBe('import')
    expect(saveUserPrefs).toHaveBeenCalledTimes(1)
    expect(saveUserPrefs).toHaveBeenCalledWith({
      values: { [HOP_PREFS_KEY]: { mode: 'full', tokenBudget: 12000 } },
    })
  })

  it('writes nothing on a first read — a read must not create a preference', async () => {
    fetchUserPrefs.mockResolvedValue(row({}))

    const result = await hydrateHopPrefs()

    expect(result.source).toBe('local')
    expect(result.prefs).toEqual({ mode: 'summary', tokenBudget: 4000 })
    expect(saveUserPrefs).not.toHaveBeenCalled()
    expect(localStorage.getItem(HOP_PREFS_KEY)).toBeNull()
  })

  it('keeps the local bag when the row cannot be read, rather than resetting the person', async () => {
    fetchUserPrefs.mockRejectedValue(new Error('offline'))
    localStorage.setItem(HOP_PREFS_KEY, JSON.stringify({ mode: 'full', tokenBudget: 4000 }))

    const result = await hydrateHopPrefs()

    // The dangerous direction is the quiet one: a failed read that fell back to
    // *defaults* would tell a person their `full` hop preference had been forgotten.
    expect(result.source).toBe('local')
    expect(result.prefs.mode).toBe('full')
  })
})

describe('a write goes to the row, and says so when it cannot', () => {
  it('persists under the same key, in the generic bag', async () => {
    // Seeded through a hydration, not through a mock the module never asked for: the
    // local mirror is the *cache*, so the write below has to start from the value the
    // row gave us. Writing a test that seeds `fetchUserPrefs` and then asserts on the
    // mirror would pass for a module that ignored the server entirely.
    fetchUserPrefs.mockResolvedValue(row({ [HOP_PREFS_KEY]: { mode: 'full', tokenBudget: 16000 } }))
    await hydrateHopPrefs()

    const saved = saveHopPrefs({ mode: 'summary' })
    await flush()

    expect(saved).toEqual({ mode: 'summary', tokenBudget: 16000 })
    expect(saveUserPrefs).toHaveBeenCalledWith({
      values: { [HOP_PREFS_KEY]: { mode: 'summary', tokenBudget: 16000 } },
    })
    // One key, both shapes: a second key would be a second preference, and the one
    // nobody writes is a silent default.
    expect(localStorage.getItem(HOP_PREFS_KEY)).toBe(
      JSON.stringify({ mode: 'summary', tokenBudget: 16000 }),
    )
  })

  it('coalesces a burst of number-input changes into one ordered write', async () => {
    // Three keystrokes of a real budget ("4" → "40" → "400" would all be clamped; the
    // point is a burst, and every value here is inside the 64..128000 range the parser
    // accepts, so the ordering is what is under test and not the clamp).
    const order: number[] = []
    // A no-op default rather than `null`: the real assignment happens inside the mock's
    // promise executor, and `let x: (() => void) | null = null` narrows to `null` at the
    // call site, so `release?.()` does not typecheck for a reason that has nothing to do
    // with the behaviour under test.
    let release: () => void = () => {}
    let first = true
    saveUserPrefs.mockImplementation(async (patch: { values: Record<string, { tokenBudget: number }> }) => {
      order.push(patch.values[HOP_PREFS_KEY].tokenBudget)
      if (first) {
        first = false
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
      return {}
    })

    saveHopPrefs({ tokenBudget: 400 })
    // The first write leaves at once — a radio must not wait on a timer — so it is
    // already in flight here. The two that follow are queued behind it.
    expect(saveUserPrefs).toHaveBeenCalledTimes(1)
    saveHopPrefs({ tokenBudget: 4000 })
    saveHopPrefs({ tokenBudget: 40000 })
    expect(saveUserPrefs).toHaveBeenCalledTimes(1)
    release()
    await flush()

    // The middle value never reaches the row, and the last one does: a person who typed
    // 40000 gets 40000 on their other machine, not 4000.
    expect(order).toEqual([400, 40000])
  })

  it('clamps an out-of-range budget rather than storing it', async () => {
    // The number input's `min`/`max` are not the parser. A typed 4 is below the floor,
    // and the stored value has to be the clamped one or the row carries something the
    // hop will not honour.
    expect(saveHopPrefs({ tokenBudget: 4 }).tokenBudget).toBe(4000)
    expect(saveHopPrefs({ tokenBudget: 999_999 }).tokenBudget).toBe(4000)
  })

  it('reports a failed write instead of letting a browser-local value read as saved', async () => {
    saveUserPrefs.mockRejectedValue(new Error('PATCH /v1/preferences/ 429'))

    saveHopPrefs({ mode: 'full' })
    await flush()

    expect(hopPrefsSyncState()).toBe('failed')
    // The value itself is still here — losing the person's choice would be worse than
    // reporting that it did not travel.
    expect(loadHopPrefs().mode).toBe('full')
  })

  it('returns to idle after a successful write', async () => {
    saveUserPrefs.mockResolvedValue({})
    saveHopPrefs({ mode: 'full' })
    await flush()
    expect(hopPrefsSyncState()).toBe('idle')
  })
})

describe('two clients in one browser converge, and one change does not clobber', () => {
  it('adopts a value another client wrote, and tells a mounted control', async () => {
    await hydrateHopPrefs() // registers the listener
    const seen: SessionHopPrefs[] = []
    const unsubscribe = subscribeHopPrefs((prefs) => seen.push(prefs))

    window.dispatchEvent(
      new CustomEvent('swarm:user-prefs-changed', {
        detail: { values: { [HOP_PREFS_KEY]: { mode: 'full', tokenBudget: 8000 } } },
      }),
    )

    expect(loadHopPrefs()).toEqual({ mode: 'full', tokenBudget: 8000 })
    expect(seen).toEqual([{ mode: 'full', tokenBudget: 8000 }])
    unsubscribe()
  })

  it('ignores a preferences change that carries no hop key', async () => {
    await hydrateHopPrefs()
    localStorage.setItem(HOP_PREFS_KEY, JSON.stringify({ mode: 'full', tokenBudget: 8000 }))

    window.dispatchEvent(
      new CustomEvent('swarm:user-prefs-changed', {
        detail: { values: { chat_width: { cap: false } } },
      }),
    )

    // "The bag changed" is not "your hop preference changed". Treating it as one resets
    // the control on every unrelated save — a theme toggle would clear the hop mode.
    expect(loadHopPrefs().mode).toBe('full')
  })

  it('stops notifying after unsubscribe, which is what an unmounted pane needs', async () => {
    await hydrateHopPrefs()
    const seen: SessionHopPrefs[] = []
    const unsubscribe = subscribeHopPrefs((prefs) => seen.push(prefs))
    unsubscribe()

    window.dispatchEvent(
      new CustomEvent('swarm:user-prefs-changed', {
        detail: { values: { [HOP_PREFS_KEY]: { mode: 'full', tokenBudget: 8000 } } },
      }),
    )

    expect(seen).toEqual([])
  })

  it('does not re-announce a value that already matches', async () => {
    await hydrateHopPrefs()
    const seen: SessionHopPrefs[] = []
    subscribeHopPrefs((prefs) => seen.push(prefs))

    for (let i = 0; i < 3; i += 1) {
      window.dispatchEvent(
        new CustomEvent('swarm:user-prefs-changed', {
          detail: { values: { [HOP_PREFS_KEY]: { mode: 'summary', tokenBudget: 4000 } } },
        }),
      )
    }

    // Defaults are what the row says too, so this is a no-op three times rather than
    // three repaints of an unchanged control.
    expect(seen).toEqual([])
  })
})

describe('the announcement is the one a pane can subscribe to', () => {
  it('is dispatched on adoption, so a mounted pane repaints from the row', async () => {
    const seen: SessionHopPrefs[] = []
    const unsubscribe = subscribeHopPrefs((prefs) => seen.push(prefs))
    fetchUserPrefs.mockResolvedValue(row({ [HOP_PREFS_KEY]: { mode: 'full', tokenBudget: 4000 } }))

    await hydrateHopPrefs()

    expect(seen).toEqual([{ mode: 'full', tokenBudget: 4000 }])
    expect(HOP_PREFS_CHANGED_EVENT).toBe('swarm:hop-prefs-changed')
    unsubscribe()
  })
})
