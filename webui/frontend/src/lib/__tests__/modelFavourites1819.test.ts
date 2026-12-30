import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MODEL_FAVOURITES_EVENT,
  MODEL_FAVOURITES_MAX,
  isFavourite,
  parseFavourites,
  readModelFavourites,
  toggledFavourites,
  writeModelFavourites,
} from '../modelFavourites'

/**
 * Replace `window.localStorage` for the duration of one assertion block.
 *
 * `modelFavourites` reads and writes `window.localStorage` at call time, so this
 * is the one seam every storage shape agrees on: a real jsdom `Storage`, and the
 * plain-object shim `setupTests` installs when `globalThis.localStorage` is
 * absent (Node 26 + jsdom 29). Replacing the property is also what works where
 * `window.localStorage` is a getter-only accessor, which is why this is not a
 * `vi.spyOn` on the instance and not a `Storage.prototype` spy.
 *
 * The prior descriptor is restored whether or not there was one — a case that ran
 * before any storage existed deletes the property again rather than leaving a
 * store behind for the cases that follow.
 */
function withLocalStorage<T>(store: unknown, body: () => T): T {
  const targets: object[] = typeof window === 'undefined' ? [] : [window]
  if (!targets.includes(globalThis)) targets.push(globalThis)
  const saved = targets.map(
    (target) => [target, Object.getOwnPropertyDescriptor(target, 'localStorage')] as const,
  )
  for (const target of targets) {
    Object.defineProperty(target, 'localStorage', {
      value: store,
      configurable: true,
      writable: true,
      enumerable: true,
    })
  }
  try {
    return body()
  } finally {
    for (const [target, descriptor] of saved) {
      if (descriptor) Object.defineProperty(target, 'localStorage', descriptor)
      else Reflect.deleteProperty(target, 'localStorage')
    }
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  window.localStorage.clear()
})

describe('favourites', () => {
  it('round-trips through storage', () => {
    const next = toggledFavourites({ ids: [] }, 'gpt-4o')
    writeModelFavourites(next)
    expect(readModelFavourites().ids).toEqual(['gpt-4o'])
  })

  it('un-favouriting is the only way out, and it is the same call', () => {
    const starred = toggledFavourites({ ids: ['a', 'b'] }, 'a')
    // Already pinned ⇒ the toggle unpins. There is no second verb, so the
    // affordance and the storage operation cannot disagree about what a star does.
    expect(starred.ids).toEqual(['b'])
    expect(isFavourite(starred, 'a')).toBe(false)
    // Pinning it again puts it back at the top, ahead of the one pinned earlier.
    expect(toggledFavourites(starred, 'a').ids).toEqual(['a', 'b'])
  })

  it('a newly pinned model goes to the top, and the list stays bounded', () => {
    // Most-recent-first is what makes the pin list a pin list; the cap is what
    // stops a year of clicking becoming an unscrollable preference.
    expect(toggledFavourites({ ids: ['a'] }, 'b').ids).toEqual(['b', 'a'])
    let bag = { ids: ['x'] }
    for (let i = 0; i < MODEL_FAVOURITES_MAX + 10; i += 1) bag = toggledFavourites(bag, `m${i}`)
    expect(bag.ids).toHaveLength(MODEL_FAVOURITES_MAX)
    expect(bag.ids[0]).toBe(`m${MODEL_FAVOURITES_MAX + 9}`)
  })

  it('an empty id changes nothing', () => {
    const before = { ids: ['a'] }
    expect(toggledFavourites(before, '   ').ids).toEqual(['a'])
    expect(toggledFavourites(before, '').ids).toEqual(['a'])
  })

  it('drops every kind of junk and reads as no favourites', () => {
    // A corrupt preference degrades to "nothing is pinned". It never throws,
    // because the alternative is an editor that will not open.
    for (const raw of [null, '', 'not json', '[]', '"a"', 'null', '{"ids":3}', '{}', '{"ids":[1,null,"","a","  a  "]}']) {
      const parsed = parseFavourites(raw)
      expect(Array.isArray(parsed.ids), String(raw)).toBe(true)
    }
    expect(parseFavourites('{"ids":[1,null,"","a","  a  "]}').ids).toEqual(['a'])
    expect(parseFavourites('{"ids":[3]}').ids).toEqual([])
  })

  it('de-duplicates on read, because two tabs can race a write', () => {
    expect(parseFavourites('{"ids":["a","a","b"]}').ids).toEqual(['a', 'b'])
  })

  it('announces its own writes so a second tab agrees', () => {
    let heard = 0
    const onWrite = () => {
      heard += 1
    }
    window.addEventListener(MODEL_FAVOURITES_EVENT, onWrite)
    try {
      writeModelFavourites({ ids: ['a'] })
    } finally {
      window.removeEventListener(MODEL_FAVOURITES_EVENT, onWrite)
    }
    expect(heard).toBe(1)
  })

  it('a storage failure is swallowed, because a preference is not worth a crash', () => {
    // FIXTURE SEAM, not the assertion. The obvious way to make storage fail is
    // `vi.spyOn(Storage.prototype, 'getItem')`, and it only works where jsdom
    // exposes a real `Storage`. `setupTests` installs a PLAIN OBJECT with own
    // `getItem`/`setItem` whenever `globalThis.localStorage` is absent (Node/jsdom
    // pairs that do not surface it), and a prototype spy cannot reach an own
    // method — so on those runs the spy was installed, the production calls went
    // straight past it into a working store, and the test asserted nothing.
    //
    // `modelFavourites` reads and writes `window.localStorage` at call time, so
    // replacing that one property is the seam both shapes agree on, and it is the
    // same mechanism `setupTests` itself uses. The counters are the point: they
    // make "the failure actually reached the code under test" an assertion, so a
    // refactor that stopped writing through `window.localStorage` fails here
    // instead of quietly passing.
    let setCalls = 0
    let getCalls = 0
    const unavailable = {
      getItem() {
        getCalls += 1
        throw new Error('SecurityError')
      },
      setItem() {
        setCalls += 1
        throw new Error('QuotaExceededError')
      },
      removeItem() {
        /* not reached by the favourites path */
      },
      clear() {
        /* not reached by the favourites path */
      },
      key: () => null,
      length: 0,
    }
    withLocalStorage(unavailable, () => {
      // Both failure directions are still asserted, not just the write.
      expect(() => writeModelFavourites({ ids: ['a'] })).not.toThrow()
      expect(setCalls).toBe(1)
      expect(readModelFavourites().ids).toEqual([])
      expect(getCalls).toBe(1)
    })
    expect(window.localStorage).not.toBe(unavailable)
  })

  it('swallows the same two failures when the environment hands over a shim, not a real Storage', () => {
    // The regression this pair exists for. `setupTests` may substitute an
    // in-memory plain object for `localStorage`, and that object's `getItem`/
    // `setItem` are OWN properties, so `vi.spyOn(Storage.prototype, …)` installs
    // a spy the production calls never touch: the write lands in a working store
    // and the read returns it, and `expect(...).not.toThrow()` passes for the
    // wrong reason. Measured, not assumed: with a shim-shaped store a
    // `Storage.prototype.setItem` spy is called 0 times, while an own-method
    // store is reached every time.
    //
    // So the property is asserted against BOTH shapes, and this case is the one
    // that would have failed before: the store here is deliberately a shim.
    let setCalls = 0
    let getCalls = 0
    const shim = {
      getItem() {
        getCalls += 1
        throw new Error('SecurityError')
      },
      setItem() {
        setCalls += 1
        throw new Error('QuotaExceededError')
      },
      removeItem() {},
      clear() {},
      key: () => null,
      length: 0,
    }
    // What makes this a shim rather than a Storage: the methods are OWN
    // properties, so no prototype spy can intercept them. Asserted by shape, NOT
    // as `shim instanceof Storage` — the hosts that install this shim are exactly
    // the ones that may not expose a `Storage` constructor at all (Node 26 +
    // jsdom 29), and there a bare `instanceof Storage` is a ReferenceError rather
    // than `false`.
    expect(Object.prototype.hasOwnProperty.call(shim, 'getItem')).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(shim, 'setItem')).toBe(true)
    const StorageCtor = (globalThis as { Storage?: new () => unknown }).Storage
    const isRealStorage = typeof StorageCtor === 'function' ? shim instanceof StorageCtor : false
    expect(isRealStorage).toBe(false)

    withLocalStorage(shim, () => {
      expect(() => writeModelFavourites({ ids: ['a'] })).not.toThrow()
      expect(setCalls).toBe(1)
      expect(readModelFavourites().ids).toEqual([])
      expect(getCalls).toBe(1)
    })
    // And the storage that was there before this test is back, so the cases that
    // follow are reading the real thing again.
    expect(window.localStorage).not.toBe(shim)
  })
})
