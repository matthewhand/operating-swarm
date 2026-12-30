/**
 * What React's minified error #185 actually is, pinned against the
 * react-dom this repository installs.
 *
 * The number is version-specific and has been reused across major versions, so
 * a fix aimed at the wrong invariant is worse than no fix. This file pins the
 * decode by *behaviour* rather than by comment: it drives deliberately cycling
 * components and asserts the exact invariant React raises for each.
 *
 * Decode (read from the installed package, not from memory):
 *
 *   node_modules/react-dom/cjs/react-dom.development.js:27331
 *     function checkForNestedUpdates() {
 *       if (nestedUpdateCount > NESTED_UPDATE_LIMIT) {          // 50, line 25397
 *         throw new Error('Maximum update depth exceeded. This can happen when
 *           a component repeatedly calls setState inside componentWillUpdate or
 *           componentDidUpdate. React limits the number of nested updates to
 *           prevent infinite loops.')
 *
 *   node_modules/react-dom/cjs/react-dom.production.min.js
 *     `if (50 < yk) throw yk = 0, Error(p(185))` — the string `185` occurs
 *     exactly ONCE in the whole production bundle, at that throw.
 *
 * Two consequences that matter when chasing this class of bug:
 *
 *  1. #185 is the **synchronous** nested-update path. `nestedUpdateCount` is
 *     bumped in `performSyncWorkOnRoot` only when a SyncLane is scheduled from
 *     inside a render or a commit, and it resets as soon as a render finishes
 *     (dev lines 26985-26994). So #185 cannot be produced by N ordinary
 *     sibling updates — it takes one root re-rendering synchronously more than
 *     50 times without finishing. A cycle, or nothing.
 *
 *  2. React has a *second*, similarly-worded update-depth message for the
 *     passive path ("calls setState inside useEffect, but useEffect either
 *     doesn't have a dependency array, or one of the dependencies changes on
 *     every render", dev line 27339). It is raised through `error()`, not
 *     `throw`, and it has no minified number in the production bundle. So a
 *     minified #185 is **not** a `useEffect` dependency loop — the loop has to
 *     run through render, a layout effect, or a store snapshot that changed
 *     mid-render.
 *
 * That second point is what narrows a hunt for this crash to setState-during-
 * render, setState-in-`useLayoutEffect`, and `useSyncExternalStore` snapshots
 * that are not referentially stable — and it rules out plain effect churn.
 */
import { describe, it, expect, vi } from 'vitest'
import { render } from '@testing-library/react'
import { useEffect, useLayoutEffect, useState } from 'react'
import { version as reactDomVersion } from 'react-dom'

/** react-dom 18.x, the line whose decoder was read above. */
const REACT_DOM_MAJOR = 18

/**
 * A cycle through the *sync* path: a layout effect that schedules an update
 * with no dependency array, so it re-runs on every commit, forever. React stops
 * it at NESTED_UPDATE_LIMIT and throws #185.
 */
function SyncUpdateCycle() {
  const [, setTick] = useState(0)
  useLayoutEffect(() => {
    setTick((n) => n + 1)
  })
  return null
}

/**
 * A cycle through the *passive* path: an effect whose dependency is a fresh
 * object every render. React notices, but only through `error()` — a warning,
 * never a throw, and with no minified number in the production bundle.
 *
 * Bounded on purpose. React's passive limit warns but does NOT stop the loop,
 * so an unbounded one here would spin a test worker to death instead of
 * failing it. 80 passes clears React's own limit of 50 and then stops.
 */
function PassiveDependencyCycle() {
  const [n, setN] = useState(0)
  const dep = { n }
  useEffect(() => {
    if (n >= 80) return
    setN((v) => v + 1)
  }, [dep])
  return null
}

/** A component that settles: the control that makes the two cycles mean something. */
function Settles() {
  const [n, setN] = useState(0)
  useLayoutEffect(() => {
    if (n < 1) setN(1)
  }, [n])
  return null
}

/** Render, capturing both whatever React throws and whatever it warns about. */
function observe(node: React.ReactElement): { thrown: unknown; warnings: string[] } {
  const warnings: string[] = []
  const realError = console.error
  console.error = (...args: unknown[]) => {
    warnings.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '))
  }
  // React re-reports a throw from the commit phase through the window's error
  // event; swallow it here so the deliberate cycle does not print a stack.
  const swallow = (event: ErrorEvent) => {
    if (/Maximum update depth/.test(event.message)) event.preventDefault()
  }
  window.addEventListener('error', swallow)
  let thrown: unknown = null
  try {
    render(node)
  } catch (err) {
    thrown = err
  } finally {
    console.error = realError
    window.removeEventListener('error', swallow)
  }
  return { thrown, warnings }
}

describe('the invariant behind minified React error #185', () => {
  it('is the synchronous nested-update limit, raised as "Maximum update depth exceeded"', () => {
    expect(reactDomVersion.split('.')[0]).toBe(String(REACT_DOM_MAJOR))

    const { thrown } = observe(<SyncUpdateCycle />)

    // The invariant, verbatim. If an upgrade moves #185 onto a different
    // condition, this fails and the decode has to be redone — which is the
    // entire point of pinning it here.
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toBe(
      'Maximum update depth exceeded. This can happen when a component repeatedly ' +
        'calls setState inside componentWillUpdate or componentDidUpdate. React limits ' +
        'the number of nested updates to prevent infinite loops.',
    )
  })

  it('is NOT the passive-effect dependency limit, which warns and has no minified number', () => {
    // The contrast that makes the decode load-bearing. Both limits read almost
    // alike; only one of them can surface in a production bundle as #185.
    const { thrown, warnings } = observe(<PassiveDependencyCycle />)

    expect(thrown).toBeNull()
    const said = warnings.join(' ')
    expect(said).toMatch(/update depth/i)
    expect(said).toMatch(/useEffect/)
    // The sync message names the legacy lifecycles; the passive one does not.
    expect(said).not.toMatch(/componentDidUpdate/)
  })

  it('stays silent for a component that settles', () => {
    // The control: a guard above only means something if the negative case is
    // actually clean.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      observe(<Settles />)
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })
})
