/**
 * #1883 — the rail's resize highlight changed width where the divider met the
 * top navbar.
 *
 * THE DEFECT, and how it was found
 * -------------------------------
 * The handle's own rules were never the problem, and neither was a second rule
 * for the same state. The handle is a single box:
 *
 *   .os-rail-resizer { position: absolute; top: 0; right: -8px; width: 18px;
 *                      height: 100%; z-index: 50 }
 *
 * — one width, full height, 8px of it deliberately over the chat pane (#1147)
 * so the hit-zone always overlaps whatever control the pane reveals at its
 * edge. Its highlight is that box's own `background-color`, so the highlight is
 * 18px wide for the whole length of the handle, by construction.
 *
 * What the 18px was painted against is the other half of the story. `z-index`
 * does not compete globally — it competes inside the nearest ancestor
 * STACKING CONTEXT. The handle's parent is the rail itself, and the rail is one:
 *
 *   mobile  (<1024)  .os-agent-sidebar  position: fixed          z-index: 40
 *   tablet  (640+)   .os-agent-sidebar  position: static         (none)
 *   desktop (>=1024) .os-agent-sidebar  position: relative       z-index: 30
 *
 * and the chrome band is one too:
 *
 *   .os-chat-header  position: relative  z-index: 30  (+ backdrop-filter,
 *                      which creates a context on its own)
 *
 * so the handle's `z-index: 50` is INERT against the band. It orders the handle
 * against its siblings inside the rail (the search row at 51 wins, by
 * design) and never reaches the root. What actually competes with the band is
 * the RAIL's level — 40 on mobile, 30 on desktop.
 *
 * On desktop the rail and the band therefore TIE at 30. The band is the later
 * box in the layout row (`App.tsx` renders the rail, then the chat column that
 * holds the header), so a tie hands the paint to the band, and for the band's
 * full `--os-top-chrome-h` (3.5rem) the band's background —
 * `color-mix(var(--color-base-100) 78%, transparent)` plus a 12px
 * `backdrop-filter`, and fully opaque under the `@supports not (backdrop-filter
 * …)` fallback — covers the 8px strip of the handle that lies over the chat
 * pane. 18px of highlight below the band, 10px across it.
 *
 * That is why the report reads as "one affordance that changes width partway
 * along itself" rather than as a missing highlight: the handle is one box and
 * is drawn at one width; the band interposes over part of it.
 *
 * THE FIX is one declaration, in the rail's own desktop media block, giving the
 * desktop rail the level every other viewport already has. See
 * `src/index.css`.
 *
 * WHAT THIS FILE CAN AND CANNOT SEE — read before trusting it
 * -----------------------------------------------------------
 * jsdom has no layout engine and no compositor. `getBoundingClientRect()`
 * returns zeros, `getComputedStyle` does not apply `@media` blocks or the
 * Tailwind layer, and `document.elementFromPoint` needs a compositor. So this
 * file CANNOT measure the painted width at the top and the bottom of the
 * handle, and it does not claim to. What it does instead is compute the
 * paint order the browser would compute, from the two real inputs the browser
 * itself uses: the RENDERED DOM (the real `AgentSidebar`, mounted, so the
 * class list and the ancestor chain are the component's own) and the PARSED
 * STYLESHEET. `visibleHighlightWidthAt()` below is that model, stated as code
 * rather than as prose, and the assertions on it are derivation assertions.
 *
 * The paint-time pixel proof needs a real browser: `e2e/rail-geometry.spec.ts`
 * is the file that can take it, and it is where a future run should add the
 * 18px-at-both-ends measurement. Do not read a green run here as "the pixels
 * were measured" — read it as "the stacking inputs the browser would use no
 * longer let the band interpose".
 *
 * WHY NO SUBSTRING NEEDLES: a needle for `width` in a 6,400-line stylesheet
 * matches hundreds of unrelated declarations, and one for `z-index` cannot tell
 * an inert declaration from a live one. Every stylesheet read below goes
 * through the parsed helpers, and the stacking numbers come out of the rendered
 * class list.
 *
 * #1888 moved the stacking model out of this file and into
 * `lib/__tests__/helpers/effectiveStacking`, shared with
 * `ChatHeaderPillStacking1719.test.ts`. It used to be a local copy, and the local
 * copy is part of how this stayed invisible: two files, two lists of what creates
 * a stacking context, and only one of them knew about `container-type`. The
 * resolver's own limits — which media queries it can decide, and the fact that a
 * `@container` query needs a container width jsdom never computes — are documented
 * there and asserted by the file that owns it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import AgentSidebar from '../AgentSidebar'
import {
  declaration,
  declarations,
  rule,
  ruleBodies,
} from '../../lib/__tests__/helpers/cssRules'
import {
  classTokens,
  createsStackingContext,
  labelOf,
  levelWithinContext,
  ownDeclarations,
  resolveStacking,
  type Viewport,
} from '../../lib/__tests__/helpers/effectiveStacking'

const css = readFileSync(join(__dirname, '..', '..', 'index.css'), 'utf8')

/* ------------------------------------------------------------------ *
 * The stylesheet facts, read as parsed declarations.
 * ------------------------------------------------------------------ */

const HANDLE = '.os-rail-resizer'
const SPINE = '.os-rail-resizer::after'
const BAND = '.os-chat-header'
const PILL = '.os-agent-pill'
/** The rail is the handle's nearest ancestor stacking context — the box whose
 *  level, not the handle's, decides who paints over the band. */
const RAIL_CLASS = 'os-agent-sidebar'

/** The band height is one shared token; the rail's search strip uses it too. */
function token(name: string): string {
  const m = new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(css)
  expect(m, `index.css must define ${name}`).toBeTruthy()
  return m![1].trim()
}

/**
 * Every rule in the sheet as `{ selector, body }`, prelude included, read by
 * brace-matching the body so a nested `@media` / `@container` block is read
 * whole and a needle cannot slip through an unrelated selector.
 */
function allRules(): { selector: string; body: string }[] {
  const out: { selector: string; body: string }[] = []
  const re = /([^{}]+)\{/g
  let m: RegExpExecArray | null
  while ((m = re.exec(css)) !== null) {
    const selector = m[1].replace(/\/\*[\s\S]*?\*\//g, ' ').trim()
    if (!selector) continue
    const open = css.indexOf('{', m.index)
    let depth = 0
    let close = -1
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') {
        depth -= 1
        if (depth === 0) {
          close = i
          break
        }
      }
    }
    if (close === -1) continue
    out.push({ selector, body: css.slice(open + 1, close) })
  }
  return out
}

/** Every rule that can style the handle. */
function rulesTouchingHandle(): { selector: string; body: string }[] {
  return allRules().filter((r) => r.selector.includes(HANDLE))
}

/** Bodies of the sheet's fixed, viewport-covering overlays, with a level. */
function rulesWithFixedPosition(): string[] {
  return allRules()
    .filter((r) => declarations(r.body)['position'] === 'fixed')
    .map((r) => r.body)
}

/* ------------------------------------------------------------------ *
 * The handle's geometry, from the sheet.
 * ------------------------------------------------------------------ */

const handleDecls = declarations(rule(css, HANDLE))
const spineDecls = declarations(rule(css, SPINE))
const bandDecls = declarations(rule(css, BAND))

/** Pixels of the handle's width that lie over the chat pane, per dock. */
function chatOverlapPx(dock: 'left' | 'right'): number {
  // Left dock hangs off the pane's right edge, right dock off its left edge
  // (#816), so the offset to read is the one facing the chat pane.
  const d = declarations(rule(css, HANDLE))
  const mirrored = declarations(rule(css, `${HANDLE}--right`))
  const offset = dock === 'left' ? d['right'] : mirrored['left']
  expect(offset, `the ${dock} handle offsets by a negative length into the chat pane`).toBeTruthy()
  const px = Number(/-\s*([\d.]+)px/.exec(offset!)![1])
  return px
}

const HANDLE_PX = Number(/([\d.]+)px/.exec(handleDecls['width'])![1])

/**
 * The paint model: how wide the highlight is at a given distance from the top of
 * the handle, for one dock and one viewport.
 *
 * Occlusion needs BOTH halves. The band only covers the part of the handle that
 * lies over the chat pane — `OVERLAP` of the handle's `WIDTH`, for the band's
 * own height — and it only covers it if it paints after the handle in the root
 * stacking context, which is `band >= handle` once tree order is accounted for
 * (the band is the later box in the layout row, so a tie goes to the band).
 */
function visibleHighlightWidthAt(opts: {
  dock: 'left' | 'right'
  viewport: Viewport
  fromTopPx: number
  handleWidth: number
  handleLevel: number
  bandLevel: number
  bandHeightPx: number
}): number {
  const overlap = chatOverlapPx(opts.dock)
  const inBand = opts.fromTopPx < opts.bandHeightPx
  const bandInterposes = opts.bandLevel >= opts.handleLevel
  return inBand && bandInterposes ? opts.handleWidth - overlap : opts.handleWidth
}

/* ------------------------------------------------------------------ *
 * Mount the real rail.
 * ------------------------------------------------------------------ */

function renderRail() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ object: 'list', data: [] }),
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        {/* The row `App.tsx` builds: the rail is a FLEX ITEM, which is the only
            reason `z-index` applies to it at the tablet pin where
            `.os-agent-sidebar--tablet-docked` sets `position: static`. Rendered into a
            bare div the rail's level would read as inert and the tablet case below
            would be asserting a number the browser does not use. */}
        <div className="flex min-h-0 flex-1">
          <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
        </div>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  const handle = screen.getByTestId('rail-resize-handle')
  return { view, handle }
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/* ------------------------------------------------------------------ *
 * 1. The handle is ONE width for its whole length. (kills causes 1 and 2)
 * ------------------------------------------------------------------ */

describe('#1883 — the highlight is one width down the whole handle', () => {
  it('sizes the handle by the pane, with no band arithmetic anywhere in it', () => {
    // Cause 1 was: a `vh`/percentage highlight with the navbar band subtracted
    // by a different amount than it occupies. The handle spans the pane and
    // nothing about its box mentions the band.
    expect(handleDecls['position'], 'the handle is absolutely positioned in the pane').toBe('absolute')
    expect(handleDecls['top']).toBe('0')
    expect(handleDecls['height'], 'full pane height, not a viewport or band-relative length').toBe('100%')
    expect(handleDecls['height']).not.toMatch(/vh|vw|rem|em|px|calc/)

    for (const { selector, body } of rulesTouchingHandle()) {
      for (const [prop, value] of Object.entries(declarations(body))) {
        expect(
          `${value} ${prop}`,
          `${selector} must not size the handle against the chrome band`,
        ).not.toContain('--os-top-chrome-h')
      }
    }
  })

  it('gives every rule that can style the handle the SAME width, or none at all', () => {
    // Cause 2 was: two rules for one state with different widths. A handle has
    // one box, so exactly one width may ever be declared for it — and the one
    // exception is the fully-collapsed pane, which changes the width for the
    // WHOLE handle and so cannot make the highlight partway different. The
    // spine is a different box and is checked on its own below.
    const widths = rulesTouchingHandle()
      .filter((r) => !r.selector.includes('::'))
      .map(({ selector, body }) => ({ selector, width: declarations(body)['width'] }))
      .filter((r) => r.width !== undefined)

    expect(widths.length, 'the handle must declare a width').toBeGreaterThan(0)
    for (const { selector, width } of widths) {
      if (selector.includes('--collapsed')) continue
      expect(width, `${selector} must not re-declare the handle width`).toBe(HANDLE_PX + 'px')
    }

    // The spine drawn along it is the same story: one width, and it runs the
    // full length of the handle rather than a band-relative slice of it.
    expect(spineDecls['top']).toBe('0')
    expect(spineDecls['bottom']).toBe('0')
    expect(spineDecls['width']).toBe('2px')
    expect(spineDecls['width']).not.toMatch(/%|vh|calc/)
  })

  it('has no second rule for either state — the right dock and the drag state', () => {
    // Both states, both docks, from the sheet: the dock modifier and the spine
    // are declared once each, and the two state groups (colour, and the spine
    // colour variable) set nothing that is sized — so no later, more specific
    // width is waiting to win.
    for (const selector of [`${HANDLE}--right`, SPINE, `${HANDLE}--right::after`]) {
      expect(ruleBodies(css, selector).length, `${selector} must be declared once`).toBe(1)
    }

    // The idle and the dragging state differ in COLOUR only. A state that also
    // moved a size would be a width change nobody asked for. Resolved across
    // EVERY body of the selector, so a second rule for the same state cannot
    // slip a size past this.
    for (const state of [
      '.os-rail-resizer:hover',
      '.os-rail-resizer:focus-visible',
      '.os-rail-resizer--active',
    ]) {
      const bodies = ruleBodies(css, state)
      expect(bodies.length, `${state} must be declared`).toBeGreaterThan(0)
      let sawHighlightColour = false
      for (const body of bodies) {
        const decls = declarations(body)
        if (decls['background-color']) sawHighlightColour = true
        for (const [prop, value] of Object.entries(decls)) {
          expect(
            prop,
            `${state} sets ${prop}: ${value}; a state that changes a size reads as a second highlight`,
          ).not.toMatch(/^(width|height|min-|max-|top|bottom|left|right|inset|padding|border-width)$/)
        }
      }
      expect(sawHighlightColour, `${state} must set the highlight colour`).toBe(true)
    }
  })
})

/* ------------------------------------------------------------------ *
 * 2. The cause: the band interposes over part of the handle. (cause 3)
 * ------------------------------------------------------------------ */

describe('#1883 — the band cannot interpose over part of the handle', () => {
  it('places the handle in the ROOT stacking context strictly above the band', () => {
    const { view, handle } = renderRail()
    try {
      const bandLevel = Number(bandDecls['z-index'])
      expect(Number.isFinite(bandLevel)).toBe(true)

      for (const viewport of ['desktop', 'mobile', 'tablet'] as Viewport[]) {
        const handle_ = resolveStacking(handle, viewport, css)
        // This is the falsifier. The handle's own `z-index: 50` cannot appear
        // here: it is scoped to the rail, so what reaches the root is the
        // RAIL's level. STRICTLY greater, not greater-or-equal — the band is
        // the later box in the layout row, so a tie hands the paint to the
        // band, and requiring a margin keeps the assertion independent of tree
        // order (the band lives in another component and is not in this DOM).
        expect(
          handle_.rootLevel,
          `at ${viewport} the handle reaches the root at ${handle_.rootLevel} (via ${labelOf(
            handle_.rootLevelOwner,
          )}) and the band at ${bandLevel}`,
        ).toBeGreaterThan(bandLevel)
      }
    } finally {
      view.unmount()
    }
  })

  it('keeps the handle inside the rail that owns the level it has to win with', () => {
    // The reason the handle's `z-index: 50` is inert is structural, so pin the
    // structure: the handle's offset parent is the rail, and the rail is a
    // stacking context at every viewport (it is positioned and indexed on
    // mobile and desktop, and `container-type: inline-size` on tablet).
    const { view, handle } = renderRail()
    try {
      const rail = handle.parentElement!
      expect(classTokens(rail)).toContain(RAIL_CLASS)
      expect(createsStackingContext(rail, 'desktop', css)).toBe(true)
      expect(createsStackingContext(rail, 'mobile', css)).toBe(true)
      expect(createsStackingContext(rail, 'tablet', css)).toBe(true)
      // …so a descendant's number can never reach past it. This is the trap the
      // old "50 > 30 therefore the handle wins" reading fell into.
      expect(Number(ownDeclarations(handle, 'desktop', css)['z-index'])).toBe(50)
    } finally {
      view.unmount()
    }
  })

  it('paints the highlight at one width at the top and at the bottom of the handle', () => {
    // The acceptance criterion, as a derivation. jsdom cannot measure it, so
    // this asserts the STACKING INPUTS rather than a pixel: if the band cannot
    // interpose, the highlight is WIDTH at every point on the handle by
    // construction (the handle is one box, one width — asserted above).
    const { view, handle } = renderRail()
    try {
      const bandLevel = Number(bandDecls['z-index'])
      const bandHeightPx = 56 // 3.5rem at the 16px root the token is authored for
      expect(token('--os-top-chrome-h')).toBe('3.5rem')

      for (const viewport of ['desktop', 'mobile', 'tablet'] as Viewport[]) {
        const { rootLevel: level } = resolveStacking(handle, viewport, css)
        for (const dock of ['left', 'right'] as const) {
          const at = (fromTopPx: number) =>
            visibleHighlightWidthAt({
              dock,
              viewport,
              fromTopPx,
              handleWidth: HANDLE_PX,
              handleLevel: level,
              bandLevel,
              bandHeightPx,
            })
          const inBand = at(1)
          const belowBand = at(bandHeightPx + 1)
          expect(
            inBand,
            `${viewport}/${dock}: highlight is ${inBand}px across the chrome band and ${belowBand}px below it`,
          ).toBe(belowBand)
          expect(inBand).toBe(HANDLE_PX)
        }
      }
    } finally {
      view.unmount()
    }
  })
})

/* ------------------------------------------------------------------ *
 * 3. #1719 must not regress.
 * ------------------------------------------------------------------ */

describe('#1719 — the band stays above the transcript, the handle stays above the band', () => {
  it('keeps the levels the pill fix depends on', () => {
    // These three numbers used to be compared to each other, and two of the pairs
    // were never comparisons the browser makes: the handle and the band sit in
    // DIFFERENT stacking contexts, and the band and the pill are one box's
    // descendants. Both read as arithmetic and neither decided anything. They are
    // resolved here, and each assertion says WHICH level it means.
    const bandLevel = Number(bandDecls['z-index'])
    const pillLevel = Number(declarations(rule(css, PILL))['z-index'])
    const handleLevel = Number(handleDecls['z-index'])
    expect(bandLevel).toBeGreaterThan(0)

    const { view, handle } = renderRail()
    try {
      const rail = handle.parentElement!

      // The handle against the band, resolved. The rail and the band are sibling
      // stacking contexts, so what meets at the root is the RAIL's level, not the
      // handle's — 40 against 30 after the fix, and 30 against 30 before it. Reading
      // the handle's own 50 against 30 passes either way, which is why it never fired.
      const resolved = resolveStacking(handle, 'desktop', css)
      expect(
        resolved.rootLevelOwner,
        'the level that reaches the root is the rail\'s, not the handle\'s own',
      ).toBe(rail)
      expect(resolved.rootLevel).toBe(levelWithinContext(rail, 'desktop', css))
      expect(resolved.rootLevel).toBeGreaterThan(bandLevel)

      // …and the handle's own 50 is still declared and still 50. It orders the handle
      // against its siblings inside the rail, which is the only thing it ever did,
      // and it still clears the band as a number.
      expect(handleLevel).toBe(50)
      expect(handleLevel).toBeGreaterThan(bandLevel)

      // The band against the transcript: no stacking context between them and the
      // root, so their own numbers DO compete. This is the claim #1719 actually
      // fixed, and the one comparison in this group that was always sound.
      const transcript = declaration(css, '.os-chat-transcript', 'z-index')
      expect(transcript === undefined || Number(transcript) < bandLevel).toBe(true)

      // The band against the pill. The pill moved OUT of the band in #1879 and up to
      // one level above it, so `30 > 20` has been false since, and the arithmetic that
      // replaced it is 31 > 30: the pill is the band's PEER in the pane's context, one
      // level up, which is the smallest offset that paints it over the glass. The band
      // traps nothing the pill needs, because the pill is no longer inside it.
      expect(pillLevel).toBeGreaterThan(bandLevel)
      expect(pillLevel).toBe(bandLevel + 1)
    } finally {
      view.unmount()
    }
  })

  it('keeps the band a stacking context of its own, above the pill', () => {
    // `position: relative` plus a level is what makes the band a context now. It
    // used to also carry a `backdrop-filter` (the band's glass tint), which is
    // gone: the band paints nothing, and the tint moved to the top-right icon
    // cluster's box. Asserting the pair that creates the context is what keeps a
    // trigger from being reintroduced here — one would trap every descendant
    // behind the transcript again.
    expect(bandDecls['position']).toBe('relative')
    expect(Number(bandDecls['z-index'])).toBe(30)
  })

  it('keeps the rail above the transcript, so the level does not overshoot', () => {
    // A fix that lifted the rail to 100 would drag the whole pane over every
    // fixed overlay. The rail only has to clear the band, so assert the two
    // relationships around it rather than a magic number, and every fixed overlay
    // must keep winning.
    //
    // The gap between the band and the rail used to have to be EMPTY, and it no
    // longer can be: #1879 put the floating pill at the band's level plus one, and
    // that is where it must sit — above the band so it paints over the glass, below
    // the rail so it never covers the resize handle. So the gap is still policed, by
    // naming what is allowed in it rather than banning it. A level nobody claimed
    // would occlude the handle's 8px overhang, which is the bug this file exists for,
    // so an unexplained value here still fails.
    const { view, handle } = renderRail()
    try {
      const bandLevel = Number(bandDecls['z-index'])
      const rail = resolveStacking(handle, 'desktop', css)
      expect(rail.rootLevel).toBeGreaterThan(bandLevel)

      const pillLevel = Number(declarations(rule(css, PILL))['z-index'])
      const levels = [...css.matchAll(/z-index:\s*(\d+)\s*;/g)].map((m) => Number(m[1]))
      const between = [...new Set(levels.filter((z) => z > bandLevel && z < rail.rootLevel))]
      expect(
        between,
        `the only level allowed between the band (${bandLevel}) and the rail (${rail.rootLevel}) is the floating pill's (${pillLevel}); anything else would occlude the handle's overhang`,
      ).toEqual([pillLevel])

      const overlayLevels = rulesWithFixedPosition()
        .map((body) => Number(declarations(body)['z-index']))
        .filter((z) => Number.isFinite(z))
      expect(overlayLevels.length, 'the sheet declares fixed overlays with levels').toBeGreaterThan(0)
      expect(
        Math.min(...overlayLevels),
        'the rail must not be lifted over a fixed overlay',
      ).toBeGreaterThan(rail.rootLevel)
    } finally {
      view.unmount()
    }
  })
})

/* ------------------------------------------------------------------ *
 * 4. The separator keeps reporting the width. Both docks, both states.
 * ------------------------------------------------------------------ */

describe('#1883 — the separator still reports the width it is drawing', () => {
  it('keeps role, orientation and a live aria-valuenow in both docks and states', () => {
    const { view, handle } = renderRail()
    try {
      expect(handle.getAttribute('role')).toBe('separator')
      expect(handle.getAttribute('aria-orientation')).toBe('vertical')

      const now = Number(handle.getAttribute('aria-valuenow'))
      const min = Number(handle.getAttribute('aria-valuemin'))
      const max = Number(handle.getAttribute('aria-valuemax'))
      expect(Number.isFinite(now)).toBe(true)
      expect(now).toBeGreaterThanOrEqual(min)
      expect(now).toBeLessThanOrEqual(max)

      // The reported width is the RAIL's inline width, so it must equal the
      // rail's own rendered size — the handle's highlight changing shape must
      // not change what the separator says, in either state.
      const rail = handle.parentElement as HTMLElement
      for (const active of [false, true]) {
        handle.classList.toggle('os-rail-resizer--active', active)
        expect(Number(handle.getAttribute('aria-valuenow')), `active=${active}`).toBe(now)
        expect(
          Number(handle.getAttribute('aria-valuenow')),
          `active=${active}: aria-valuenow must still be the rail's width`,
        ).toBe(Number(rail.style.width.replace('px', '')))
      }

      for (const side of ['left', 'right'] as const) {
        handle.classList.toggle('os-rail-resizer--right', side === 'right')
        expect(handle.getAttribute('role')).toBe('separator')
        expect(Number(handle.getAttribute('aria-valuenow')), `dock=${side}`).toBe(now)
        // The right dock is the same handle mirrored, not a second one.
        expect(chatOverlapPx(side), `dock=${side} must overlap the chat pane equally`).toBe(8)
      }
    } finally {
      view.unmount()
    }
  })
})
