/**
 * #1947 — a toast covered the composer's send button on a 320px phone.
 *
 * MEASURED, on a real 320px viewport
 * ----------------------------------
 *   toast     `.fixed.bottom-4.right-4.z-50`   occupied  0…304 x 391…521
 *   composer                                    occupied 16…260 x 472…520
 *   `document.elementFromPoint` across the mic/send band → the ALERT, not the button
 *
 * and at 150% text the same toast was 358px wide at x −62…296 — 62px off the
 * LEFT edge of a 320px viewport, because its `max-width` was a fixed 24rem and
 * the box sized itself to its content.
 *
 * The toast that exposed it reads "Chat websocket unreachable — ASGI is not
 * serving /ws/ or Origin…". So the chain was: backend hiccup → toast appears →
 * the operator can no longer send anything. The warning that was supposed to
 * announce the outage delivered its worst consequence. That is why the fix is a
 * stylesheet rule about overlays and primary controls rather than a nudge:
 *
 *     NO OVERLAY MAY COVER A PRIMARY CONTROL.
 *
 * WHAT THIS FILE CAN AND CANNOT SEE — read before trusting it
 * -----------------------------------------------------------
 * jsdom has no layout engine and no compositor. `getBoundingClientRect()`
 * returns zeros, `getComputedStyle` applies neither `@media` blocks nor the
 * Tailwind layer, and `document.elementFromPoint` needs a compositor. NOTHING
 * here observes a painted pixel, and a green run is NOT a screenshot.
 *
 * What a green run DOES mean: the inputs the browser would use no longer permit
 * the wrong box into the composer's band. Concretely, this file resolves each
 * box's own declarations at a NAMED viewport — media queries and the responsive
 * utility variants included, via `lib/__tests__/helpers/effectiveStacking` — and
 * asserts the two structural facts that the overlap required:
 *
 *   1. the toast's width ceiling is bounded AGAINST THE VIEWPORT, and
 *   2. at the mobile tier no box inside the toast region holds a viewport edge
 *      of its own, so none of them can reach the bottom band the composer owns, and
 *   3. at the desktop tier a bottom-anchored stack's `bottom` is bound to the dock's
 *      MEASURED band rather than to a constant, so it cannot be sitting on the
 *      composer.
 *
 * WHAT THE DESKTOP HALF IS ABOUT, since the phone fix did not touch it
 * -------------------------------------------------------------------
 * The mobile fix left `bottom-right` alone on desktop, and on a 1440px viewport
 * that anchor lands squarely on the composer. Measured, before it was gated:
 * 28032px² of the dock covered, 1296px² of it the send button, 45 of 45 hit tests
 * across the button's band landing on the toast, and `page.click` timing out. The
 * desktop fix anchors that stack above the dock's measured band and height-bounds
 * the column so it cannot reach the header instead.
 *
 * A NOTE ON A BLIND SPOT THIS FILE WORKS AROUND, because it is a trap
 * -------------------------------------------------------------------
 * `effectiveStacking.ownDeclarations` reads a box's declarations by matching the
 * selector `.${classToken}` — a bare single compound. The desktop rule is
 * `.os-toast-stack[data-toast-anchor^='bottom']`, so `ownDeclarations` does not
 * see it AT ALL. A test that asked `ownDeclarations(stack, 'desktop', css)['bottom']`
 * would still read `1rem` from the `bottom-4` utility and report green while the
 * browser lays the stack out somewhere else entirely. The desktop half below
 * therefore reads that rule through `ruleBlocks` + `innermostBlock` + `widthRange`,
 * which is the only path here that sees an attribute-qualified selector.
 *
 * The paint-time proof — does the browser's own hit test land on the send button,
 * and does the toast's box stay inside the viewport — is NOT here because it
 * cannot be. It lives in `scripts/measure-toast-composer-1947.mjs`, which mounts
 * the live `ToastContainer` in Chromium and reads `document.elementFromPoint`. That
 * harness is the only thing in the tree that can fail if these structural facts are
 * all satisfied and the toast still lands on the composer; run
 * `npm run measure:toast-composer` rather than assuming this file is enough.
 *
 * WHY NO SUBSTRING NEEDLES
 * ------------------------
 * `expect(css).toContain('max-width')` passes on a comment and cannot tell a
 * viewport-bound box from a fixed rem guess. Every stylesheet read here goes
 * through the parsed helpers in `lib/__tests__/helpers/cssRules` and
 * `components/__tests__/cssRules`, and every declaration comes out of the
 * RENDERED class list by way of `effectiveStacking.ownDeclarations`.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider, TOAST_KIND_WS_DISCONNECT, useToast } from '../Toast'
import {
  atRuleBlocks,
  declarations,
  innermostBlock,
  ruleBlocks,
  ruleBodies,
  widthRange,
} from '../../../lib/__tests__/helpers/cssRules'
import { ownDeclarations, type Viewport } from '../../../lib/__tests__/helpers/effectiveStacking'
import { parseComponentRules } from '../../__tests__/cssRules'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

const CSS_PATH = join(__dirname, '..', '..', '..', 'index.css')
const css = readFileSync(CSS_PATH, 'utf8')

/**
 * The viewport the defect was measured on, plus the two phone widths a
 * `max-width` guess in rem most often fails at. 320 is not a hypothetical: it is
 * where `max-w-sm` (24rem = 384px) puts the box's right edge 64px off-screen.
 */
const PHONE_WIDTHS = [320, 360, 390]

/**
 * The composer dock's band, MEASURED in a real browser rather than remembered.
 *
 * Read off `getBoundingClientRect()` on `.os-chat-bottom-dock` at a 320px
 * viewport with the app's own sticky ws-disconnect alert raised (the toast that
 * exposed the original defect), in the deployed app:
 *
 *   100% text (16px root) — 9.56rem
 *   150% text (24px root) — 10.58rem
 *
 * The band grows FASTER than the text scale, which is the fact that makes a
 * constant reserve untenable: the dock carries the suggestion chips, the
 * connection-status banner and the composer row, and at 150% those WRAP rather
 * than merely enlarge. The 5.6rem this file used to carry was measured on a
 * different, shorter dock and was never re-measured when the dock grew.
 *
 * The clearances the dock actually publishes for these two scales, also measured:
 * 165px and 272px. Both readings are used below, so the constants in the sheet
 * and the geometry in the browser are checked against the same two numbers.
 */
/**
 * The dock's band at 150% text, in px — 10.58rem on a 24px root.
 *
 * This is the floor the no-dock FALLBACK has to clear. Read it as the measurement
 * it is rather than as a round number to be chosen: an intermediate `12rem`
 * fallback was also short of it (192px against 253.92px), and picking the figure
 * from the browser instead of from a habit is the whole lesson of this rule.
 */
const DOCK_BAND_PX_AT_150 = 253.92
/** The two clearances `publishDockClearance` reported, at each text scale. */
const MEASURED_DOCK_CLEARANCES: Array<[string, number]> = [
  ['100% text', 165],
  ['150% text', 272],
]

/**
 * The desktop rule that anchors a bottom-anchored stack above the composer.
 *
 * Named once so the CSS, the tests and the failure messages cannot drift onto
 * different spellings of the same selector.
 */
const BOTTOM_ANCHOR_SELECTOR = ".os-toast-stack[data-toast-anchor^='bottom']"

/* ------------------------------------------------------------------ *
 * Length resolution
 * ------------------------------------------------------------------ *
 * A declaration is only evidence if it can be turned back into pixels. This
 * evaluates the value grammar `index.css` actually uses for these boxes — `min()`,
 * `calc()`, `var()`, `rem`, `vw`, `vh`, `px` — and returns `null` for anything it
 * meets that it cannot evaluate, so a caller fails loudly on a value it did not
 * read instead of passing on one it could not check.
 *
 * Stated limits, so a future value does not get silently mis-evaluated: signs are
 * folded as `+`/`-` at the top level (there are no negative lengths here), and
 * there is no `%` support because no toast box is percentage-sized.
 */

const ROOT_VARS = new Map<string, string>()

/**
 * The `:root` custom properties this sheet resolves lengths through.
 *
 * Read out of the sheet rather than hardcoded, because a test that guesses
 * `--os-top-chrome-h` is testing its own guess — and a wrong guess here moves the
 * bound it is checking.
 *
 * EVERY `:root` body is searched, not just the first: the sheet has several, and
 * `--os-viewport-h` is not in the first one, so `declaration(css, ':root', ...)`
 * reads `undefined` for it. Where a property is declared more than once, the first
 * wins — for `--os-viewport-h` that is `100svh`, the SMALLEST of the viewport
 * units, so the bound this check evaluates against is the tightest one. That is
 * the safe direction for an assertion about how much room has to remain.
 */
function rootCustomProperty(name: string): string | undefined {
  for (const body of ruleBodies(css, ':root')) {
    const value = declarations(body)[name]
    if (value !== undefined) return value
  }
  return undefined
}

function loadRootVars() {
  if (ROOT_VARS.size > 0) return ROOT_VARS
  for (const name of ['--os-top-chrome-h', '--os-viewport-h']) {
    const value = rootCustomProperty(name)
    if (value !== undefined) ROOT_VARS.set(name, value)
  }
  return ROOT_VARS
}

/** Split on `separators` found at paren depth 0. */
function splitTopLevel(text: string, separators: string[]): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const char of text) {
    if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    if (depth === 0 && separators.includes(char) && current.trim() !== '') {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim() !== '') parts.push(current)
  return parts
}

/**
 * `calc()`'s terms as `[sign, term]` pairs, split on the top-level `+` / `-`.
 *
 * The sign has to survive the split: `calc(100vw - 1.5rem)` evaluated as
 * `100vw + 1.5rem` returns a number, so a resolver that loses it does not fail
 * loudly — it reports a box 48px wider than the one the browser lays out, which
 * is exactly the class of error that lets an off-screen box pass.
 */
function splitSigned(text: string): Array<[1 | -1, string]> {
  const out: Array<[1 | -1, string]> = []
  let depth = 0
  let current = ''
  let sign: 1 | -1 = 1
  for (const char of text) {
    if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    if (depth === 0 && (char === '+' || char === '-')) {
      if (current.trim() !== '') out.push([sign, current])
      current = ''
      sign = char === '-' ? -1 : 1
      continue
    }
    current += char
  }
  if (current.trim() !== '') out.push([sign, current])
  return out
}

function evalTerms(expression: string, widthPx: number, heightPx: number, depth: number): number | null {
  if (depth > 6) return null
  const terms = splitSigned(expression)
  if (terms.length === 0) return null
  let total = 0
  for (const [sign, raw] of terms) {
    const resolved = evalLength(raw, widthPx, heightPx, depth + 1)
    if (resolved === null) return null
    total += sign * resolved
  }
  return total
}

function evalLength(value: string, widthPx: number, heightPx: number, depth = 0): number | null {
  if (depth > 6) return null
  const source = value.trim().toLowerCase()
  if (source === '' || source === 'auto' || source === 'none' || source === 'initial') return null

  const call = /^(min|max|calc)\(([\s\S]*)\)$/.exec(source)
  if (call) {
    const inner = call[2]
    if (call[1] === 'calc') return evalTerms(inner, widthPx, heightPx, depth)
    const parts = splitTopLevel(inner, [',']).map(part => evalLength(part, widthPx, heightPx, depth + 1))
    if (parts.some(part => part === null)) return null
    return call[1] === 'min' ? Math.min(...(parts as number[])) : Math.max(...(parts as number[]))
  }

  // `var(--name)` and `var(--name, <fallback>)`. The fallback form is not a
  // different grammar so much as the same one made honest: a property published
  // at runtime — `--os-chat-dock-clearance` is written on the document root by
  // `publishDockClearance`, and is deliberately NOT a `:root` declaration — reads
  // as `undefined` in this map, and the fallback is the value the browser uses
  // when nothing has been published. Evaluating the fallback is therefore the
  // correct no-dock reading, and it is the reading the geometry cases below want
  // anyway. A resolver that cannot parse it returns `null`, which fails loudly
  // rather than passing on a value it did not read.
  const custom = /^var\(--([\w-]+)(?:\s*,\s*([\s\S]+))?\)$/.exec(source)
  if (custom) {
    // The capture is the name WITHOUT the `--`, and the map is keyed with it.
    const declared = loadRootVars().get(`--${custom[1]}`)
    if (declared !== undefined) return evalLength(declared, widthPx, heightPx, depth + 1)
    if (custom[2] === undefined) return null
    return evalLength(custom[2], widthPx, heightPx, depth + 1)
  }

  // The small/large/dynamic viewport units are all viewport-relative and are
  // treated as `vh` here; the caller picks which tier's height to pass in.
  const length = /^(\d*\.?\d+)(rem|vw|[sdil]?vh|px)$/.exec(source)
  if (!length) return null
  const n = Number(length[1])
  if (length[2] === 'rem') return n * 16
  if (length[2] === 'vw') return (n / 100) * widthPx
  if (length[2] === 'px') return n
  return (n / 100) * heightPx
}

/* ------------------------------------------------------------------ *
 * The toast tree, rendered the way the app renders it
 * ------------------------------------------------------------------ *
 * Two toasts on purpose, and the pair is load-bearing:
 *
 *   * the STICKY `bottom-right` ws-disconnect toast — the one that was measured
 *     on top of the composer, and the one whose message carries a `Reconnect`
 *     control, so it is also the proof that a re-placed alert stays usable; and
 *   * a default `top-right` info toast — so "one column" is a claim about a tree
 *     with two anchors in it rather than about a single lonely stack.
 */

function FireToasts() {
  const { addToast } = useToast()
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          addToast({
            kind: TOAST_KIND_WS_DISCONNECT,
            type: 'error',
            title: 'Chat websocket unreachable',
            message: (
              <span>
                ASGI is not serving /ws/ or Origin does not match ALLOWED_HOSTS.{' '}
                <button type="button" className="link" onClick={() => undefined}>
                  Reconnect
                </button>
              </span>
            ),
            position: 'bottom-right',
            sticky: true,
          })
        }
      >
        fire-unreachable
      </button>
      <button
        type="button"
        onClick={() =>
          addToast({
            type: 'info',
            title: 'Copied',
            message: 'Message copied.',
            position: 'top-right',
          })
        }
      >
        fire-copy
      </button>
    </div>
  )
}

function renderToastTree() {
  render(
    <ToastProvider autoExpire={false}>
      <FireToasts />
    </ToastProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'fire-unreachable' }))
  fireEvent.click(screen.getByRole('button', { name: 'fire-copy' }))
}

/**
 * The alert announcing `title`, and the stack that holds it.
 *
 * Selected BY CONTENT and by the `role="status"` the toast already carried
 * before this fix, rather than by `data-toast-anchor` or `.os-toast`. Both of
 * those are things the fix introduces, so a selector built from them makes every
 * assertion below fail with `no toast stack anchored to bottom-right` — which
 * says the code moved, not what was wrong with it. Selected this way, the same
 * assertions fail with the measurement: `max-width "24rem" is 384px, which is
 * wider than a 320px viewport`, and `bottom: "1rem"` on a box that is still
 * `position: fixed`.
 */
const alertWithTitle = (title: string): HTMLElement => {
  const alert = screen.getByText(title).closest('[role="status"]')
  if (!alert) throw new Error(`nothing announces "${title}" as a status region`)
  return alert as HTMLElement
}

const stackWithTitle = (title: string): HTMLElement => {
  const stack = alertWithTitle(title).parentElement
  if (!stack) throw new Error(`the alert announcing "${title}" has no stack around it`)
  return stack as HTMLElement
}

/** The one positioned box in the toast tree — the fix's own structure. */
const region = (): HTMLElement => {
  const found = document.querySelector<HTMLElement>('[data-toast-region]')
  if (!found) throw new Error('the toast region is not rendered')
  return found
}

const alertOf = (anchor: 'bottom-right' | 'top-right'): HTMLElement =>
  alertWithTitle(anchor === 'bottom-right' ? 'Chat websocket unreachable' : 'Copied')

const stackFor = (anchor: 'bottom-right' | 'top-right'): HTMLElement =>
  stackWithTitle(anchor === 'bottom-right' ? 'Chat websocket unreachable' : 'Copied')

/** Every `.os-toast*` box in the tree, deepest last. */
const toastBoxes = (): HTMLElement[] =>
  Array.from(region().querySelectorAll<HTMLElement>('.os-toast-region, .os-toast-stack, .os-toast'))

describe('#1947 — no overlay may cover a primary control', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers()
    renderToastTree()
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
  })

  /* ---------------------------------------------------------------- *
   * 1. Width is bounded against the viewport, not against a rem guess.
   * ---------------------------------------------------------------- *
   * The measurement that started this: 358px of toast at x −62 on a 320px
   * viewport. `max-w-sm` is 24rem = 384px, so at 320px it is not a ceiling at
   * all — it is a permission. The ceiling has to be expressed against whatever
   * viewport there is.
   */
  describe('the toast width ceiling follows the viewport', () => {
    it('never exceeds the viewport it is rendered in', () => {
      for (const viewport of ['mobile', 'tablet', 'desktop'] as Viewport[]) {
        // Resolve at the tier so `@media` and the responsive utility variants
        // are already applied, then EVALUATE the result at each phone width.
        // A tier resolution is not a width: 390px is the tier's representative
        // width, and `max-w-sm` fits inside 390 while blowing past 320 and 360.
        const declared = ownDeclarations(alertOf('bottom-right'), viewport, css)['max-width']
        expect(declared, `the alert declares no max-width at the ${viewport} tier`).toBeTruthy()
        for (const width of PHONE_WIDTHS) {
          const resolved = evalLength(declared as string, width, 844)
          expect(resolved, `max-width "${declared}" did not resolve at ${width}px`).not.toBeNull()
          expect(
            resolved as number,
            `at the ${viewport} tier the alert's max-width "${declared}" is ${
              resolved as number
            }px, which is wider than a ${width}px viewport`,
          ).toBeLessThanOrEqual(width)
        }
      }
    })

    it('keeps the toast out of the horizontal gutter rather than flush to the edge', () => {
      const declared = ownDeclarations(alertOf('bottom-right'), 'mobile', css)['max-width']
      for (const width of PHONE_WIDTHS) {
        const resolved = evalLength(declared as string, width, 844) as number
        expect(
          resolved,
          `at ${width}px the toast may span the whole viewport, so it can touch an edge`,
        ).toBeLessThan(width)
      }
    })

    it('lets a long unbroken token wrap instead of pushing the box off-screen', () => {
      const decls = ownDeclarations(alertOf('bottom-right'), 'mobile', css)
      // A flex item's `min-width: auto` is its min-content width, so without
      // this the max-width above is advisory and one long URL re-breaks it.
      expect(decls['min-width']).toBe('0')
      expect(decls['overflow-wrap']).toBe('anywhere')
    })
  })

  /* ---------------------------------------------------------------- *
   * 2. Placement: nothing in the toast tree holds a viewport edge at the
   *    mobile tier, because the bottom edge belongs to the composer.
   * ---------------------------------------------------------------- */
  describe('the mobile tier does not dock a toast to the bottom edge', () => {
    it('leaves the bottom-anchored stack with no positioned box of its own', () => {
      const decls = ownDeclarations(stackFor('bottom-right'), 'mobile', css)
      // `position: fixed` + `bottom: 1rem` is the defect, verbatim. On the
      // mobile tier the composer OWNS the bottom edge, so a stack that holds
      // that edge is a stack that can land on the send button.
      expect(
        decls['position'],
        'the bottom-anchored stack is still its own positioned box on the mobile tier',
      ).toBe('static')
      expect(decls['bottom'], 'the bottom-anchored stack still claims the viewport bottom').toBe('auto')
      expect(decls['top'], 'the bottom-anchored stack claims a top edge it no longer needs').toBe('auto')
      expect(decls['right']).toBe('auto')
      expect(decls['left']).toBe('auto')
    })

    it('holds no viewport edge anywhere in the toast tree at the mobile tier', () => {
      // The general property, not this instance: the ONE positioned box in the
      // toast tree is the region, anchored to the top. A toast added tomorrow
      // that reaches for `position: fixed` in here fails this line.
      const offenders = toastBoxes()
        .filter(box => box !== region())
        .filter(box => {
          const decls = ownDeclarations(box, 'mobile', css)
          const positioned = ['fixed', 'absolute', 'sticky', 'relative'].includes(
            (decls['position'] ?? '').trim(),
          )
          // `auto` is the edge RELEASED, which is the whole point: a stack whose
          // edges are all `auto` claims no band of the viewport at all.
          const claimsEdge = ['top', 'bottom', 'left', 'right'].some(edge => {
            const value = decls[edge]
            return value !== undefined && value.trim() !== 'auto'
          })
          return positioned || claimsEdge
        })
      expect(
        offenders.map(box => box.className),
        'these toast boxes claim viewport edges at the mobile tier, so one of them can reach the composer',
      ).toEqual([])
    })

    it('anchors the single positioned box below the sticky header, not over it', () => {
      const decls = ownDeclarations(region(), 'mobile', css)
      expect(decls['position']).toBe('fixed')
      // The header is `position: sticky` at `--os-top-chrome-h`, so a toast
      // column starting at zero hides under it — and a toast you cannot see is
      // worse than the overlap was.
      const headerHeight = evalLength(
        rootCustomProperty('--os-top-chrome-h') as string,
        PHONE_WIDTHS[0],
        844,
      )
      const top = evalLength(decls['top'], PHONE_WIDTHS[0], 844)
      expect(headerHeight, 'the sheet no longer declares --os-top-chrome-h').not.toBeNull()
      expect(top, `the region's top "${decls['top']}" did not resolve`).not.toBeNull()
      expect(top as number).toBeGreaterThan(0)
      expect(top as number).toBeGreaterThanOrEqual(headerHeight as number)
    })

    it('bounds the column so however many toasts queue it stops short of the composer', () => {
      const decls = ownDeclarations(region(), 'mobile', css)
      // Height-bounded rather than content-bounded: an unbounded column anchored
      // at the top reaches the composer's row as soon as enough toasts stack up,
      // which is the same defect by a different route.
      expect(decls['max-height'], 'the region is not height-bounded at the mobile tier').toBeTruthy()

      // The bound is `100vh - top chrome - <reserve>`, so what has to hold is that
      // the reserve covers the composer's band.
      //
      // How big the band is was MEASURED, and the measurement contradicts the
      // 5.6rem this comment used to carry — see the block comment above
      // `MEASURED_DOCK_CLEARANCES` for the two readings and how they were taken.
      // A constant reserve therefore has to be re-guessed every time the dock
      // changes height, and this one was: the old `9rem` is under the band at BOTH
      // scales, which is how 56px of a sticky alert ended up painting into the
      // composer at 150% text on a 320x568 phone.
      //
      // Two readings, and they are not the same reading.
      //
      // (a) NO DOCK PUBLISHED — the fallback path. There is no band to clear on a
      // page with no composer, so the fallback owes nothing to the dock's height;
      // what it must be is a real bound, larger than the largest band measured,
      // so a dock that appears without publishing still gets cleared.
      //
      // (b) DOCK PUBLISHED — the path the defect was on. Here the reserve IS the
      // dock's measured band, so the clearance is an identity rather than a
      // number to guess, and the assertion is that the algebra spends it: the
      // column must end at least the declared gap above the dock's top edge, for
      // every clearance the dock could publish. Substituting the two MEASURED
      // clearances is what makes that checkable without a layout engine — they
      // are the px figures the browser reported, not a figure invented here.
      //
      // (b) FIRST, and deliberately so: this is the numeric claim the defect turns on,
      // so it is the one that must be the reported failure when the rule is
      // reverted. Checked (a) first, a reverted rule stops at a message about a
      // missing `var()` and the overlap arithmetic below — the part that actually
      // quantifies the bug — never runs.
      for (const [label, clearancePx] of MEASURED_DOCK_CLEARANCES) {
        // Re-evaluate the same declaration with the published value in place.
        const bound = evalLength(
          (decls['max-height'] ?? '').replace(
            /var\(\s*--os-chat-dock-clearance\s*,[^)]+\)/,
            `${clearancePx}px`,
          ),
          PHONE_WIDTHS[0],
          844,
        )
        expect(bound, `max-height "${decls['max-height']}" did not resolve`).not.toBeNull()
        expect(bound as number).toBeGreaterThan(0)
        // The dock's top edge, from the same measurement the property carries.
        const dockTop = 844 - clearancePx
        const columnBottom = (evalLength(decls['top'], PHONE_WIDTHS[0], 844) as number) + (bound as number)
        expect(
          dockTop - columnBottom,
          `at ${label} on a ${PHONE_WIDTHS[0]}x844 viewport with a dock clearing ${clearancePx}px, the column ends ${columnBottom}px and the dock starts ${dockTop}px — it overlaps by ${(columnBottom - dockTop).toFixed(0)}px`,
        ).toBeGreaterThan(0)
      }

      // (a) second, on the fallback the evaluator reads when nothing is
      // published. On the reverted rule the regex above matched nothing and the
      // overlap case reported; here it must not be the thing that reports, or the
      // arithmetic is dead code on a regression.
      const fallback = /var\(\s*--os-chat-dock-clearance\s*,\s*([^)]+)\)/.exec(decls['max-height'] ?? '')
      expect(fallback, `max-height "${decls['max-height']}" carries no clearance fallback`).not.toBeNull()
      const fallbackPx = evalLength(fallback![1], PHONE_WIDTHS[0], 844)
      expect(fallbackPx, `fallback "${fallback![1]}" did not resolve`).not.toBeNull()
      expect(
        fallbackPx as number,
        `the no-dock fallback "${fallback![1]}" is ${fallbackPx}px, under the ${DOCK_BAND_PX_AT_150}px the dock measured at 150% text — a dock that appears without publishing would be reached`,
      ).toBeGreaterThanOrEqual(DOCK_BAND_PX_AT_150)
    })

    it('reserves the dock\'s MEASURED clearance, not a constant that has to be re-guessed', () => {
      // The structural half of the fix. The numeric case above passes for a
      // `9rem` reserve on a page with no dock published, because the fallback is
      // what gets evaluated there — which is correct, and also means the numeric
      // case alone cannot tell a measured reserve from a lucky constant. This
      // one can: it requires the bound to NAME the property the dock publishes.
      const decls = ownDeclarations(region(), 'mobile', css)
      const maxHeight = decls['max-height'] ?? ''
      // Read off the parsed declaration, never off the raw sheet: a substring
      // needle over the file passes on the comment that documents this very
      // change, and comments are not declarations.
      expect(
        /var\(\s*--os-chat-dock-clearance\s*,/.test(maxHeight),
        `max-height "${maxHeight}" does not reserve the dock's measured clearance; a constant reserve has to be re-guessed every time the dock changes height`,
      ).toBe(true)

      // And the fallback is still a real bound for a page with no dock, where
      // there is no band to clear — the desktop rule keeps its own `0px` fallback
      // for the same reason. It must still exceed the largest band measured, so
      // that a dock which appears without publishing gets cleared rather than
      // relied upon: the old `9rem` was 144px against a 152.96px band, which is
      // short even for the case it was supposedly covering.
      const fallback = /var\(\s*--os-chat-dock-clearance\s*,\s*([^)]+)\)/.exec(maxHeight)
      expect(fallback, 'the clearance reference carries no fallback').not.toBeNull()
      const fallbackPx = evalLength(fallback![1], PHONE_WIDTHS[0], 844)
      expect(fallbackPx, `fallback "${fallback![1]}" did not resolve`).not.toBeNull()
      expect(
        fallbackPx as number,
        `the no-dock fallback "${fallback![1]}" is ${fallbackPx}px, under the ${DOCK_BAND_PX_AT_150}px the dock measured at 150% text — a dock that appeared without publishing would be reached`,
      ).toBeGreaterThanOrEqual(DOCK_BAND_PX_AT_150)
    })

    it('floats every anchor into one column so no toast can land on another', () => {
      const stacks = Array.from(region().querySelectorAll<HTMLElement>('.os-toast-stack'))
      expect(stacks.length, 'the fixture is supposed to carry two anchors').toBe(2)
      // Two separate positioned stacks are two boxes racing for the same band.
      // As items in one column they are ordered by document order instead.
      const positioned = stacks.filter(stack =>
        ['fixed', 'absolute', 'sticky'].includes(
          (ownDeclarations(stack, 'mobile', css)['position'] ?? '').trim(),
        ),
      )
      expect(positioned.map(stack => stack.getAttribute('data-toast-anchor'))).toEqual([])
      const parents = new Set(stacks.map(stack => stack.parentElement))
      expect(parents.size, 'the stacks do not share one positioned parent').toBe(1)
    })
  })

  /* ---------------------------------------------------------------- *
   * 3. Interactivity and announcement survive the re-placement.
   * ---------------------------------------------------------------- */
  describe('the re-placed toast is still announced and still usable', () => {
    it('keeps the alert semantics on a live region after re-placement', () => {
      const alert = alertOf('bottom-right')
      // The toast is an alert, so it must stay announced. Re-placing it must
      // not quietly demote it to an unannounced box.
      expect(alert.getAttribute('role')).toBe('status')
      expect(alert.getAttribute('aria-live')).toBe('assertive')
      expect(alert.getAttribute('aria-atomic')).toBe('true')
      expect(alert.closest('[data-toast-region]')).not.toBeNull()
      const copy = alertOf('top-right')
      expect(copy.getAttribute('aria-live')).toBe('polite')
    })

    it('makes the region click-through without making the alert unclickable', () => {
      // The asymmetry is the point. An alert carries a dismiss button and may
      // carry inline links in its message, so `pointer-events: none` ON THE
      // ALERT would turn the fix into an undismissable toast.
      expect(ownDeclarations(region(), 'mobile', css)['pointer-events']).toBe('none')
      expect(ownDeclarations(alertOf('bottom-right'), 'mobile', css)['pointer-events']).toBe('auto')
    })

    it('still dismisses the re-placed alert from its own control', () => {
      expect(screen.getByText('Chat websocket unreachable')).toBeInTheDocument()
      fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss notification' })[0])
      expect(screen.queryByText('Chat websocket unreachable')).not.toBeInTheDocument()
      // The other toast is untouched: dismissal is per-toast.
      expect(screen.getByText('Copied')).toBeInTheDocument()
    })

    it('still runs the action inside the re-placed alert message', () => {
      const onClick = vi.fn()
      const reconnect = screen.getByRole('button', { name: 'Reconnect' })
      reconnect.addEventListener('click', onClick)
      fireEvent.click(reconnect)
      expect(onClick, 'the inline control in the alert message stopped taking clicks').toHaveBeenCalled()
    })
  })

  /* ---------------------------------------------------------------- *
   * 4. Desktop.
   *
   *    The TOP anchors are the no-regression guard: re-placing the bottom of the
   *    column must not disturb the top, because the sticky chat header measures
   *    its clearance and `measure-chat-chrome.mjs` owns that gate.
   *
   *    The BOTTOM anchors are no longer "unchanged", and the previous assertion
   *    here — `expect(bottom['bottom']).toBe('1rem')` — was asserting the DEFECT.
   *    One rem above the viewport bottom is precisely the offset that put the toast
   *    on the composer. It was written to guard a mobile fix from leaking into
   *    desktop, and it did that job; what it could not do is notice that the value
   *    it pinned was the bug. It is replaced, below, by the property that actually
   *    holds: the offset is derived from a measurement of the dock.
   * ---------------------------------------------------------------- */
  describe('desktop placement', () => {
    it('leaves the top anchors exactly where the component puts them', () => {
      const top = ownDeclarations(stackFor('top-right'), 'desktop', css)
      expect(top['position']).toBe('fixed')
      expect(top['top']).toBe('5rem')
      expect(top['right']).toBe('1rem')
      expect(top['bottom']).toBeUndefined()

      const bottomStack = ownDeclarations(stackFor('bottom-right'), 'desktop', css)
      // The corner is still bottom-right, still fixed. Only the vertical offset moved.
      expect(bottomStack['position']).toBe('fixed')
      expect(bottomStack['right']).toBe('1rem')
    })

    it('gives the desktop region no box at all, so it cannot intercept anything', () => {
      // `display: contents` establishes no box and no containing block, so the
      // per-corner `position: fixed` stacks keep resolving against the viewport.
      const decls = ownDeclarations(region(), 'desktop', css)
      expect(decls['display']).toBe('contents')
      expect(decls['position']).toBeUndefined()
      expect(decls['pointer-events']).toBeUndefined()
    })

    it('renders, announces and dismisses desktop toasts', () => {
      expect(screen.getByText('Chat websocket unreachable')).toBeInTheDocument()
      expect(screen.getByText('Copied')).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'Dismiss notification' })).toHaveLength(2)
      fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss notification' })[1])
      expect(screen.queryByText('Copied')).not.toBeInTheDocument()
      expect(screen.getByText('Chat websocket unreachable')).toBeInTheDocument()
    })
  })

  /* ---------------------------------------------------------------- *
   * 4b. The desktop bottom anchor is bound to the dock's MEASURED band.
   *
   *     Read through `ruleBlocks` / `innermostBlock` / `widthRange` rather than
   *     `ownDeclarations`, which cannot match an attribute-qualified selector and
   *     would report the stale `bottom-4` value as if it were the live one.
   * ---------------------------------------------------------------- */
  describe('the desktop bottom anchor clears the composer by measurement', () => {
    /** The rule, and the at-rule that gates it. */
    const bottomAnchorRule = () => {
      const blocks = ruleBlocks(css, BOTTOM_ANCHOR_SELECTOR)
      expect(
        blocks.length,
        `index.css declares no ${BOTTOM_ANCHOR_SELECTOR}, so a bottom-anchored toast is still positioned from a constant`,
      ).toBeGreaterThan(0)
      const band = innermostBlock(atRuleBlocks(css, '@media'), blocks[0].start)
      expect(
        band,
        `${BOTTOM_ANCHOR_SELECTOR} is not inside an @media, so it applies to phones as well as desktops`,
      ).toBeDefined()
      return { decls: declarations(blocks[0].body), band: band as { prelude: string } }
    }

    it('binds the vertical offset to the published dock clearance', () => {
      const { decls } = bottomAnchorRule()
      const bottom = decls['bottom'] ?? ''
      // The reference, not the value: the clearance is a runtime measurement, so
      // there is no px number to assert here. What must be true is that the offset
      // is DERIVED from it.
      expect(
        bottom,
        `the desktop bottom anchor is \`${bottom}\`, which does not consult the dock's measured band`,
      ).toContain('--os-chat-dock-clearance')
      // And it must NOT be a bare length. That is the defect, restated as a rule:
      // a constant offset cannot track a composer that grows with attachments.
      expect(
        /^[\d.]+(px|rem)$/.test(bottom.trim()),
        `the desktop bottom anchor is the constant \`${bottom}\` — the composer is not a fixed height, so this lies as soon as a file is attached`,
      ).toBe(false)
    })

    it('falls back to the old gutter when no dock has been published', () => {
      const { decls } = bottomAnchorRule()
      // A page with no composer has no band to clear, and there the toast must keep
      // its original 1rem gutter. Without the `0px` fallback the var would be
      // invalid-at-computed-value-time and `bottom` would become `auto`.
      expect(decls['bottom']).toMatch(/--os-chat-dock-clearance,\s*0px\)/)
    })

    it('bounds the column against the sticky header, not just the composer', () => {
      const { decls } = bottomAnchorRule()
      const maxHeight = decls['max-height'] ?? ''
      // The stack grows UPWARD from this `bottom`. Without a ceiling a queue of
      // toasts walks up the screen and covers the header instead — the same rule,
      // broken through the other edge.
      expect(
        maxHeight,
        `the desktop bottom anchor has no max-height (\`${maxHeight}\`), so enough toasts reach the sticky header`,
      ).toBeTruthy()
      expect(maxHeight).toContain('--os-chat-dock-clearance')
      expect(maxHeight).toContain('--os-top-chrome-h')
      expect(decls['overflow-y']).toBe('auto')
    })

    it('applies at desktop and at no width a phone uses', () => {
      const { band } = bottomAnchorRule()
      const range = widthRange(band.prelude)
      // Exactly the complement of the mobile tier's own `max-width: 767px`. Left
      // unscoped, the attribute selector's (0,2,0) would beat that tier's bare
      // `.os-toast-stack` at (0,1,0) and hand a phone a desktop ceiling.
      expect(range.min, `${band.prelude} does not declare a desktop floor`).toBe(768)
      expect(range.max, `${band.prelude} would also apply below the desktop tier`).toBeUndefined()
    })

    it('never publishes the clearance as a stylesheet constant', () => {
      // The clearance is measured at runtime and written to the root element's
      // inline style. A `:root` declaration for it would be the tempting "fix" that
      // reintroduces the lie this whole path exists to avoid, and it would win over
      // the runtime value for any consumer that inherits rather than reads inline.
      expect(
        rootCustomProperty('--os-chat-dock-clearance'),
        'index.css declares --os-chat-dock-clearance in :root, so the anchor is a constant and not a measurement',
      ).toBeUndefined()
    })

    it('marks every stack with the anchor the stylesheet keys off', () => {
      // The rule above selects on `[data-toast-anchor^='bottom']`. If the component
      // stopped emitting that attribute the rule would silently match nothing and
      // the toast would return to the composer's band with a green suite.
      for (const anchor of ['bottom-right', 'top-right'] as const) {
        const stack = stackFor(anchor)
        expect(
          stack.getAttribute('data-toast-anchor'),
          `the ${anchor} stack carries no data-toast-anchor, so the desktop rule cannot select it`,
        ).toBe(anchor)
      }
      // The prefix, not an exact value: `bottom-left` is the other bottom corner and is
      // in direct conflict with the composer in exactly the same way.
      const bottomLeft = document.createElement('div')
      bottomLeft.className = 'os-toast-stack'
      bottomLeft.setAttribute('data-toast-anchor', 'bottom-left')
      expect(bottomLeft.matches(BOTTOM_ANCHOR_SELECTOR)).toBe(true)
      const topLeft = document.createElement('div')
      topLeft.className = 'os-toast-stack'
      topLeft.setAttribute('data-toast-anchor', 'top-left')
      expect(
        topLeft.matches(BOTTOM_ANCHOR_SELECTOR),
        'the rule reaches the top anchors too, so desktop toast placement leaks into the header',
      ).toBe(false)
    })
  })

  /* ---------------------------------------------------------------- *
   * 5. Motion and colour.
   * ---------------------------------------------------------------- */
  describe('the toast motion and colour are bounded', () => {
    it('takes the enter animation away under prefers-reduced-motion', () => {
      const { bySelector, insideMedia } = parseComponentRules(CSS_PATH, [
        'os-toast',
        'os-toast-stack',
        'os-toast-region',
      ])
      const declared = [...bySelector.values()]
        .flat()
        .filter(d => d.prop === 'animation')
        .map(d => d.value)
      expect(declared.length, 'the toast no longer declares any motion to take away').toBeGreaterThan(0)
      const reduced = insideMedia('prefers-reduced-motion')
      const neutralised = [...reduced.values()]
        .flat()
        .filter(d => d.prop === 'animation' && /^(none|0s)/.test(d.value.trim()))
      expect(
        neutralised.length,
        'the toast animates but nothing under prefers-reduced-motion: reduce takes it away',
      ).toBeGreaterThan(0)
    })

    it('paints from theme tokens and never from a raw hex', () => {
      const { bySelector } = parseComponentRules(CSS_PATH, ['os-toast'])
      const decls = [...bySelector.values()].flat()
      expect(decls.length, 'the toast has no parsed rules to check').toBeGreaterThan(0)
      const raw = decls.filter(
        d =>
          /#[0-9a-f]{3,8}\b/i.test(d.value) ||
          /\brgba?\(/.test(d.value) ||
          /\bhsla?\(/.test(d.value),
      )
      expect(raw.map(d => `${d.prop}: ${d.value}`)).toEqual([])
    })
  })
})