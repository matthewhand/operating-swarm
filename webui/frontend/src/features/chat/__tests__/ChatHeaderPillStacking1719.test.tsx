/**
 * #1719 — the floating agent pill painted BEHIND the chat transcript.
 * #1888 — and the guard for it compared two `z-index` numbers that never met.
 *
 * THE DEFECT IN THIS FILE, which is why #1888 exists
 * --------------------------------------------------
 * This file asserted the rail's resize handle stays above the chat band as
 * `bandLevel < resizer`, i.e. `30 < 50`. That assertion passed, and always did. It
 * could not fail.
 *
 * `z-index` competes inside the nearest ancestor STACKING CONTEXT, not globally.
 * The rail is one — `container-type: inline-size` applies `contain: layout`, which
 * establishes a stacking context, and on desktop `position: relative` plus a level
 * establishes another. So the level that reaches the root is the RAIL's:
 *
 *   mobile  (<1024)  .os-agent-sidebar  position: fixed          z-index: 40
 *   tablet  (640+)   .os-agent-sidebar  position: static         (still live: a flex
 *                                                                  item's z-index
 *                                                                  applies, and
 *                                                                  `container-type`
 *                                                                  makes it a context)
 *   desktop (>=1024) .os-agent-sidebar  position: relative       z-index: 40
 *
 * and the handle's own `z-index: 50` never left the rail. It orders the handle
 * against its siblings inside the rail and reaches nothing outside. What actually
 * competes with the band is the rail's level.
 *
 * Before the rail was lifted, desktop TIED the band's own 30. A tie goes to
 * whichever box is later in the layout row — the band, since `App.tsx` renders the
 * rail and then the chat column — and for the band's full 3.5rem its background
 * covered the 8px of handle that deliberately overhangs the chat pane (#1147). 18px
 * of drag highlight below the band, 10px across it.
 *
 * Three things kept that invisible: both numbers were present and plausible, so the
 * assertion read as a real comparison; the consequence was only the 8px overhang,
 * small enough to wave through; and this file's own list of stacking-context
 * TRIGGERS omitted `container-type`, so auditing the inputs would not have found it
 * either. `container-type` is in the shared list now.
 *
 * The assertion `50 > 30` STAYS in this file. What changed is that the number
 * compared is the one that reaches the root, so `30 < 50` became `30 < 40` and
 * started being able to fail. The pill's number is resolved on the same principle,
 * and the two cases now point in opposite directions on purpose:
 *
 *   * The HANDLE's `50` is inert outside the rail, so the comparison that matters is
 *     the rail's 40 against the band's 30 — and `aVia` says the rail is what supplies
 *     the number.
 *   * The PILL's `31` is live, because #1879 moved it out of the band to be a peer in
 *     `.os-chat-header__layer` — a box that is `position: relative` with NO z-index,
 *     and so not a stacking context. Both numbers are read in the pane's context and
 *     both compete. Give that layer a level and the pill is trapped again, which is
 *     why the layer's non-contextness is asserted here rather than assumed.
 *
 * WHAT THIS FILE CAN AND CANNOT SEE — read before trusting it
 * -----------------------------------------------------------
 * jsdom has no layout engine and no compositor. `getBoundingClientRect()` returns
 * zeros, `getComputedStyle` applies neither `@media` blocks nor the Tailwind layer,
 * and `document.elementFromPoint` needs a compositor. So NOTHING here observes a
 * painted pixel, and a green run is NOT a screenshot. What a green run means: the
 * stacking inputs the browser would use no longer permit the wrong paint order. The
 * paint-time proof belongs in `e2e/rail-geometry.spec.ts` and in
 * `scripts/measure-chat-chrome.mjs`, which mounts the real chrome in Chromium and
 * reads the browser's own hit test.
 *
 * WHY NO SUBSTRING NEEDLES: a needle for `z-index` in a 6,400-line stylesheet
 * matches dozens of unrelated declarations and cannot tell an inert one from a live
 * one. Every stylesheet read below goes through the parsed helpers in
 * `lib/__tests__/helpers/cssRules`, and every stacking number comes out of the
 * RENDERED class list by way of `lib/__tests__/helpers/effectiveStacking`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type React from 'react'
import AgentSidebar from '../../../components/AgentSidebar'
import { ChatHeader } from '../ChatHeader'
import { declaration, declarations, rule } from '../../../lib/__tests__/helpers/cssRules'
import {
  STACKING_CONTEXT_TRIGGERS,
  compareStacking,
  createsStackingContext,
  descendantStackingDeclarations,
  labelOf,
  levelWithinContext,
  laterInDocumentOrder,
  ownDeclarations,
  resolveStacking,
  stackingDeclarationsHiddenAtRules,
  type Viewport,
  zIndexApplies,
} from '../../../lib/__tests__/helpers/effectiveStacking'

const css = readFileSync(join(__dirname, '..', '..', '..', 'index.css'), 'utf8')

const band = declarations(rule(css, '.os-chat-header'))

const VIEWPORTS: Viewport[] = ['mobile', 'tablet', 'desktop']

/**
 * Every selector the resolver reads for the boxes under test.
 *
 * `stackingDeclarationsHiddenAtRules` and `descendantStackingDeclarations` both
 * take this list, and both must come back empty. Together they are the resolver's
 * coverage statement: nothing that could change a paint order for these boxes is
 * hiding behind an at-rule the resolver cannot decide, or behind a descendant
 * selector it deliberately does not read.
 */
const RESOLVED_SELECTORS = [
  '.os-chat-header',
  '.os-chat-transcript',
  '.os-agent-pill',
  '.os-agent-sidebar',
  '.os-rail-resizer',
  '.os-rail-search-row',
  '.os-rail-hostname-row',
]

/* ------------------------------------------------------------------ *
 * The shell, rendered the way App.tsx renders it.
 * ------------------------------------------------------------------ */

/**
 * The real rail and the real band, in one DOM, inside the row `App.tsx` builds.
 *
 * Two things about this fixture are load-bearing:
 *
 *   * ONE DOM, so the band and the handle share a root stacking context and a
 *     document order. Painting is a relation between boxes, and a comparison drawn
 *     across two separately-rendered trees has no document order to break a tie
 *     with — which is how a tie hides.
 *   * The rail sits in a `flex` row. `z-index` applies to flex items even at
 *     `position: static`, which is the whole reason the tablet pin's level is
 *     live; rendering the rail into a bare div would quietly make it inert and the
 *     resolver would report a level the browser does not use.
 */
function renderShell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <div className="flex min-h-0 flex-1" data-testid="shell-row">
          <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
          <div className="flex min-w-0 flex-1 flex-col" data-testid="chat-column">
            <ChatHeader {...(headerProps() as React.ComponentProps<typeof ChatHeader>)} />
            <div className="os-chat-transcript relative" data-testid="transcript" />
          </div>
        </div>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/**
 * The minimum `ChatHeader` renders with. Every prop here is a stub except the seat
 * identity, because this file is about the band's own box and its stacking context,
 * not about what the band contains.
 */
function headerProps(): Record<string, unknown> {
  return {
    AgentAvatar: () => <span data-testid="avatar" />,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: () => <span data-testid="panel-left-glyph" />,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => <span data-testid="theme-toggle" />,
    activeChatAgentId: 'codey',
    selectedBlueprint: 'codey',
    selectedAgentName: 'Codey',
    selectedAgent: { id: 'codey', name: 'Codey' },
    headerFaceAgentId: 'codey',
    auxTasks: [],
    requestAuxCancel: vi.fn(),
    wsRef: { current: null },
    showEmptyRemoteChrome: false,
    showRemotesControl: false,
    activeRemoteId: null,
    configuredRemoteRows: [],
    selectedRemote: null,
    setSearchParams: vi.fn(),
    setGenerationsOpen: vi.fn(),
    cliRemoteSession: null,
    openAgentEditor: vi.fn(),
    openRail: vi.fn(),
    openSettingsSheet: vi.fn(),
    openTeamEditor: vi.fn(),
  }
}

function shellBoxes() {
  const handle = screen.getByTestId('rail-resize-handle')
  const rail = handle.parentElement as HTMLElement
  const bandEl = document.querySelector('header.os-chat-header') as HTMLElement
  const pill = document.querySelector('.os-agent-pill') as HTMLElement | null
  const transcript = screen.getByTestId('transcript')
  return { handle, rail, band: bandEl, pill, transcript }
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [], data: [] }) }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/* ------------------------------------------------------------------ *
 * 1. The band's own box. Unchanged from the original #1719 guard.
 * ------------------------------------------------------------------ */

describe('#1719 — the band stacks above the transcript it floats over', () => {
  it('gives the band a stacking level of its own', () => {
    // The band is `position: relative`, so a z-index here is honoured; without
    // one it is `auto` and its context loses to a later positioned sibling.
    expect(band.position).toBe('relative')

    const z = band['z-index']
    expect(z, '.os-chat-header declares no z-index, so the pill is trapped').toBeDefined()
    expect(z).not.toBe('auto')

    const level = Number(z)
    expect(Number.isFinite(level)).toBe(true)
    expect(level).toBeGreaterThan(0)
  })

  it('states the level on the ONE shared band rule, exactly once', () => {
    // #1719's acceptance: the band is shared chrome, so the fix belongs in its
    // single rule. A bespoke `.os-chat-header .os-agent-pill { z-index: … }`
    // would leave the band's own context at 0 and change nothing — the exact
    // trap the issue describes. So the band carries exactly one z-index, and no
    // descendant rule adds a second lever into the same context.
    const bandZ = Object.entries(declarations(rule(css, '.os-chat-header'))).filter(
      ([prop]) => prop === 'z-index',
    )
    expect(bandZ).toHaveLength(1)

    const descendants = [
      '.os-chat-header .os-agent-pill',
      '.os-chat-header__identity',
      '.os-chat-header__controls',
      '.os-chat-header__meter',
    ]
    for (const selector of descendants) {
      expect(
        declaration(css, selector, 'z-index'),
        `${selector} must not try to fix #1719 by index — it is trapped in the band's context`,
      ).toBeUndefined()
    }
  })

  it('creates the stacking context from its own level, with no trigger on it', () => {
    // The band used to be a stacking context because it carried a
    // `backdrop-filter`. It paints nothing now — the tint moved to the icon
    // cluster's box — so the context it needs for the badge's level to be
    // decided in the pane comes from `position: relative` + `z-index` alone.
    // That is strictly better for this defect: a trigger here would trap every
    // descendant in the band again, so the two facts are asserted together.
    expect(band['position']).toBe('relative')
    expect(Number(band['z-index'])).toBe(30)
  })

  it('does not add a stacking-context trigger the fix then has to undo', () => {
    // Every trigger in this list traps descendants exactly like a blur does, and
    // the band now carries none of them.
    //
    // `STACKING_CONTEXT_TRIGGERS` is the shared list, not a copy of it, so this
    // cannot drift from the resolver. It has to name `container-type`: that is the
    // property whose absence from the original list of this file made the rail look
    // transparent and hid the defect this ticket is about.
    expect(STACKING_CONTEXT_TRIGGERS).toContain('container-type')
    expect(STACKING_CONTEXT_TRIGGERS).toContain('backdrop-filter')
    const triggers = STACKING_CONTEXT_TRIGGERS.filter((p) => band[p])
    expect(triggers).toEqual([])
  })
})

/* ------------------------------------------------------------------ *
 * 2. THE FIX: the comparison the browser makes, not the one that read well.
 * ------------------------------------------------------------------ */

describe('#1888 — the band/handle comparison is resolved through the ancestor chain', () => {
  it('keeps the handle strictly above the band, at every viewport, by EFFECTIVE level', () => {
    const { view, handle, band: bandEl } = (() => {
      const rendered = renderShell()
      const boxes = shellBoxes()
      return { view: rendered, ...boxes }
    })()
    try {
      const bandLevel = Number(band['z-index'])
      expect(Number.isFinite(bandLevel)).toBe(true)

      for (const viewport of VIEWPORTS) {
        const comparison = compareStacking(handle, bandEl, viewport, css)

        // The falsifier, and the shape of the old assertion. Two boxes in
        // DIFFERENT stacking contexts do not compete on their own numbers, so the
        // compared value is each one's level at the shared context: the rail's for
        // the handle, the band's own for itself.
        expect(
          comparison.sharedContext,
          `${viewport}: the handle and the band are in sibling contexts, so they meet only at the root — ${comparison.reason}`,
        ).toBeNull()

        // …and the handle's EFFECTIVE level is the rail's, which is why the old
        // `30 < 50` could not fail. If this ever reads 50 the resolution has
        // short-circuited to the element's own declaration, which is the bug.
        expect(
          comparison.aOwnLevel,
          `${viewport}: the handle's own declared z-index`,
        ).toBe(50)
        expect(
          comparison.aPlacesItself,
          `${viewport}: the handle does NOT place itself — the rail carries the level`,
        ).toBe(false)
        expect(
          labelOf(comparison.aVia),
          `${viewport}: the handle's effective level must come from the rail, not from itself`,
        ).toBe(labelOf(handle.parentElement!))
        expect(comparison.bPlacesItself, `${viewport}: the band is its own context root`).toBe(
          true,
        )

        // Strictly greater, never greater-or-equal. A tie at the root hands the
        // paint to whichever box is later in the layout row, and `App.tsx` renders
        // the band after the rail — so a tie IS the defect, not a near miss.
        expect(
          comparison.aLevel,
          `${viewport}: the handle reaches the root at ${comparison.aLevel} via ${labelOf(
            comparison.aVia,
          )} and the band at ${comparison.bLevel}: ${comparison.reason}`,
        ).toBeGreaterThan(comparison.bLevel)
        expect(comparison.tie, `${viewport}: a tie would hand the paint to the band`).toBe(false)
        expect(comparison.aOverB, `${viewport}: ${comparison.reason}`).toBe(true)

        // The old assertion's numbers, still stated — now as the rail's level, and
        // named as the rail's. `50` is gone from this comparison on purpose: it
        // never took part in it.
        expect(comparison.aLevel, `${viewport}: the rail carries the level`).toBe(40)
        expect(comparison.bLevel, `${viewport}: the band is its own context root`).toBe(bandLevel)
      }
    } finally {
      view.unmount()
    }
  })

  it('reports the handle as INERT outside the rail, which is why 50 never applied', () => {
    const { view, handle } = (() => {
      const rendered = renderShell()
      return { view: rendered, ...shellBoxes() }
    })()
    try {
      for (const viewport of VIEWPORTS) {
        const own = ownDeclarations(handle, viewport, css)
        expect(own['position'], `${viewport}: the handle is absolutely positioned`).toBe('absolute')
        expect(Number(own['z-index']), `${viewport}: the handle's own declaration`).toBe(50)

        // Its nearest stacking context is the rail, so 50 orders it against its
        // siblings inside the rail and stops there.
        const resolution = resolveStacking(handle, viewport, css)
        expect(labelOf(resolution.context!), `${viewport}: ${labelOf(handle)}'s nearest context`).toBe(
          labelOf(handle.parentElement!),
        )
        expect(createsStackingContext(resolution.context!, viewport, css)).toBe(true)
        expect(resolution.level, `${viewport}: the handle's own level in the rail`).toBe(50)
        expect(
          resolution.rootLevel,
          `${viewport}: what the handle contributes to the root is the RAIL's level`,
        ).not.toBe(50)
      }
    } finally {
      view.unmount()
    }
  })

  it('resolves the band against the transcript in ONE shared context, so 30 beats 0 for real', () => {
    // The counterpart, and the reason the file was not entirely decorative: the
    // band and the transcript have no stacking context between them and the root, so
    // their own numbers DO compete. This is the claim #1719 actually fixed, and it
    // is now asserted as a comparison the browser makes rather than as two reads.
    const { view, band: bandEl, transcript } = (() => {
      const rendered = renderShell()
      return { view: rendered, ...shellBoxes() }
    })()
    try {
      for (const viewport of VIEWPORTS) {
        const comparison = compareStacking(bandEl, transcript, viewport, css)
        expect(
          comparison.sharedContext,
          `${viewport}: the band and the transcript must share a context for their numbers to mean anything — ${comparison.reason}`,
        ).toBeNull()
        expect(
          comparison.aPlacesItself && comparison.bPlacesItself,
          `${viewport}: neither box is carried by an ancestor context, so their own levels are the ones that compete`,
        ).toBe(true)
        expect(comparison.aLevel, `${viewport}: ${comparison.reason}`).toBeGreaterThan(
          comparison.bLevel,
        )
        expect(comparison.aOverB, `${viewport}: ${comparison.reason}`).toBe(true)
      }
    } finally {
      view.unmount()
    }
  })

  it('resolves the rail\'s own controls against the handle, which is where 50 IS live', () => {
    // The other half of the story: 50 is not inert, it is inert only OUTSIDE. Inside
    // the rail the search row at 51 and the footer row at 51 are siblings of the
    // handle, they share the rail's context, and their own numbers decide. Those
    // comparisons were always sound — asserting one here is what keeps this file from
    // reading as "z-index comparisons are meaningless".
    const { view, handle, rail } = (() => {
      const rendered = renderShell()
      return { view: rendered, ...shellBoxes() }
    })()
    try {
      const rows = [
        rail.querySelector('.os-rail-search-row'),
        rail.querySelector('.os-rail-hostname-row'),
      ].filter((el): el is Element => el !== null)
      expect(rows.length, 'the rail renders the rows that must beat the handle').toBeGreaterThan(0)

      for (const viewport of VIEWPORTS) {
        for (const row of rows) {
          const comparison = compareStacking(row, handle, viewport, css)
          expect(
            comparison.sharedContext,
            `${viewport}: ${labelOf(row)} and the handle are both members of the rail`,
          ).toBe(rail)
          expect(
            comparison.aPlacesItself && comparison.bPlacesItself,
            `${viewport}: both boxes are direct members of the rail, so their OWN levels are what compete — ${comparison.reason}`,
          ).toBe(true)
          expect(comparison.aLevel, `${viewport}: ${comparison.reason}`).toBeGreaterThan(
            comparison.bLevel,
          )
          expect(comparison.bLevel, `${viewport}: the handle's own level in the rail`).toBe(50)
        }
      }
    } finally {
      view.unmount()
    }
  })

  it(`reads the pill in the pane's context BESIDE the band, not underneath it`, () => {
    // The mirror image of the handle, and the same lesson.
    //
    // A box's own `z-index` only means anything in a context it is a MEMBER of. While
    // the pill hung inside `.os-chat-header` it was a member of the BAND's context — a
    // descendant cannot leave — so `30 > 20` read as an ordering while deciding
    // nothing, and no value it carried could have lifted it over the navbar however
    // high it went. #1879 moved it out to be a peer one level above the band, and
    // that only works because nothing between the two re-closes the trap: the layer
    // that positions it, `.os-chat-header__layer`, is `position: relative` with NO
    // z-index, so it is not a stacking context.
    //
    // So the structural facts are the assertions, and every one of them can fail: the
    // pill is not inside the band, the layer is not a context, and the two levels
    // therefore compete in the pane's context as the boxes' OWN numbers.
    const { view, band: bandEl, pill, handle } = (() => {
      const rendered = renderShell()
      return { view: rendered, ...shellBoxes() }
    })()
    try {
      expect(pill, 'the header renders the floating pill').not.toBeNull()
      const badge = pill as HTMLElement
      const layer = badge.parentElement as HTMLElement
      expect(layer, 'the pill hangs from its own layer').not.toBe(bandEl)
      expect(badge.contains(bandEl), 'the band is not inside the pill').toBe(false)

      for (const viewport of VIEWPORTS) {
        const pillOwn = levelWithinContext(badge, viewport, css)
        const bandOwn = levelWithinContext(bandEl, viewport, css)

        // The layer must stay a plain box. This is the assertion that would catch a
        // well-meaning z-index added to it, which is the exact regression #1879 left.
        expect(
          createsStackingContext(layer, viewport, css),
          `${labelOf(layer)} must not become a stacking context: it would re-trap the pill — ${JSON.stringify(ownDeclarations(layer, viewport, css))}`,
        ).toBe(false)

        // So the pill places itself, and its own level competes with the band's.
        const resolution = resolveStacking(badge, viewport, css)
        expect(resolution.context, `${viewport}: the pill is untrapped`).toBeNull()
        expect(resolution.rootLevelOwner, `${viewport}: the pill carries its own level`).toBe(badge)

        const comparison = compareStacking(badge, bandEl, viewport, css)
        expect(comparison.sharedContext, `${viewport}: ${comparison.reason}`).toBeNull()
        expect(
          comparison.aPlacesItself && comparison.bPlacesItself,
          `${viewport}: both levels are the boxes' own — ${comparison.reason}`,
        ).toBe(true)
        expect(comparison.aLevel, `${viewport}: ${comparison.reason}`).toBeGreaterThan(
          comparison.bLevel,
        )
        expect(comparison.aOverB, `${viewport}: ${comparison.reason}`).toBe(true)
        expect(comparison.tie, `${viewport}: ${comparison.reason}`).toBe(false)

        // …and against the rail's handle, which the pill must still lose to. The handle
        // is the rail's business, so what meets here is the rail's level again.
        const outward = compareStacking(handle, badge, viewport, css)
        expect(labelOf(outward.aVia), `${viewport}: ${outward.reason}`).toBe(
          labelOf(handle.parentElement!),
        )
        expect(outward.aOverB, `${viewport}: ${outward.reason}`).toBe(true)

        // …and the arithmetic, which is now a real one: the pill sits exactly one above
        // the band, the smallest offset that paints it over the glass.
        expect(pillOwn, `${viewport}: the pill's own level`).toBe(bandOwn + 1)
        expect(
          pillOwn,
          `${viewport}: ${pillOwn} must clear the band's ${bandOwn}`,
        ).toBeGreaterThan(bandOwn)
      }
    } finally {
      view.unmount()
    }
  })
  it('keeps the rail a stacking context at the tablet pin, on `container-type` alone', () => {
    // The one viewport where `container-type` is load-bearing rather than
    // redundant, and the reason it has to be on the trigger list.
    //
    // A pinned tablet rail renders as in-flow chrome: `.os-agent-sidebar--tablet-docked`
    // sets `position: static`, and `z-index` does not apply to a static box — except
    // a flex or grid item, where it does. `App.tsx` renders the rail as a flex item,
    // so in the real shell its level stays live at 40. Take the flex row away and
    // the SAME declaration becomes inert, which is exactly the ambiguity that let the
    // original file treat the rail as transparent: a reader of the stylesheet alone
    // sees `position: static` beside `z-index: 40` and cannot tell which it is.
    //
    // `container-type: inline-size` settles it from the other side and does not care
    // about the parent at all: it applies `contain: layout`, and `contain: layout`
    // establishes a stacking context whatever the position says. So with the flex row
    // removed the rail is STILL a context — on this property alone, which is what
    // this asserts. Drop `container-type` from the trigger list and it stops being
    // one, the handle's level stops being carried by the rail, and the comparison in
    // the test above reads a different number.
    const { view, rail } = (() => {
      const rendered = renderShell()
      return { view: rendered, ...shellBoxes() }
    })()
    try {
      rail.classList.add('os-agent-sidebar--tablet-docked')
      const decls = ownDeclarations(rail, 'tablet', css)
      expect(decls['position'], 'the tablet pin is in-flow chrome').toBe('static')
      expect(decls['container-type'], 'the rail is a query container at every width').toBe(
        'inline-size',
      )
      expect(Number(decls['z-index']), 'and its level is declared').toBe(40)

      // Drop the flex row, so the one clause that rescues a static box's `z-index`
      // stops applying and `container-type` is the only thing left.
      const row = screen.getByTestId('shell-row')
      expect(row.className, 'the real shell puts the rail in a flex row').toContain('flex')
      row.classList.remove('flex')

      expect(
        zIndexApplies(rail, 'tablet', css),
        'a static box that is not a flex or grid item does not honour z-index',
      ).toBe(false)
      expect(
        createsStackingContext(rail, 'tablet', css),
        '…and `container-type: inline-size` still establishes the stacking context that traps the handle',
      ).toBe(true)
      expect(levelWithinContext(rail, 'tablet', css), 'and the rail still carries 40').toBe(40)

      // …so the handle the rail contains is still placed by the rail, not by itself.
      const handle = screen.getByTestId('rail-resize-handle')
      const resolution = resolveStacking(handle, 'tablet', css)
      expect(labelOf(resolution.context!), resolution.chain.map(labelOf).join(' > ')).toBe(
        labelOf(rail),
      )
      expect(resolution.rootLevel).toBe(40)
    } finally {
      view.unmount()
    }
  })
})

/* ------------------------------------------------------------------ *
 * 3. The detector itself. A green guard is worth nothing if the thing it
 *    uses cannot fail, so these fixtures are the ones the old file lacked.
 * ------------------------------------------------------------------ */

describe('#1888 — the resolver detects a cross-context equal, and calls it a tie', () => {
  it('treats two equal `z-index` values in DIFFERENT contexts as a tie-break, not as fine', () => {
    // The exact shape that reads as harmless: one number, twice, on two boxes. A
    // raw `50 > 30` style check never noticed; a naive "compare the resolved
    // numbers" check would say 7 == 7 and shrug. Neither is right — the boxes are in
    // different contexts, they meet at the root, and the winner is decided by
    // document order.
    const fixture = document.createElement('div')
    fixture.innerHTML = `
      <div data-testid="left-context" class="os-fixture-left">
        <div data-testid="left-box" class="os-fixture-box">L</div>
      </div>
      <div data-testid="right-context" class="os-fixture-right">
        <div data-testid="right-box" class="os-fixture-box">R</div>
      </div>
    `
    document.body.appendChild(fixture)
    try {
      const leftContext = fixture.querySelector('[data-testid="left-context"]')!
      const rightContext = fixture.querySelector('[data-testid="right-context"]')!
      const leftBox = fixture.querySelector('[data-testid="left-box"]')!
      const rightBox = fixture.querySelector('[data-testid="right-box"]')!

      // Two sibling contexts. `container-type` is what makes each one a context with
      // no `position` and no `z-index` of its own — the property this ticket exists
      // to put on the list.
      for (const el of [leftContext, rightContext]) {
        el.classList.add('os-fixture-scope')
      }
      const scope = readCssFixture()

      expect(createsStackingContext(leftContext, 'desktop', scope)).toBe(true)
      expect(createsStackingContext(rightContext, 'desktop', scope)).toBe(true)

      // Same number on both boxes, in different contexts.
      const forward = compareStacking(leftBox, rightBox, 'desktop', scope)
      const reverse = compareStacking(rightBox, leftBox, 'desktop', scope)

      expect(
        forward.aPlacesItself && forward.bPlacesItself,
        'neither box places itself at the root — each context carries it',
      ).toBe(false)
      expect(
        forward.sharedContext,
        'the two boxes are in different contexts, so their own numbers do not meet',
      ).toBeNull()
      expect(
        forward.aLevel,
        'the level that reaches the root is the CONTEXT\'s, not the box\'s own 7',
      ).toBe(7)
      expect(forward.bLevel).toBe(7)

      // THE case the ticket asks for: equal, in different contexts, and therefore a
      // TIE — never "equal and fine".
      expect(forward.tie, `equal levels in different contexts are a tie: ${forward.reason}`).toBe(true)
      expect(reverse.tie, reverse.reason).toBe(true)

      // …and a tie is resolved by document order, which means swapping the boxes
      // swaps the winner. If this ever held still, the tie would be being reported
      // as "fine".
      expect(forward.aOverB, forward.reason).toBe(false)
      expect(reverse.aOverB, reverse.reason).toBe(true)
      expect(forward.aOverB).toBe(laterInDocumentOrder(leftBox, rightBox))
      expect(forward.aOverB).not.toBe(reverse.aOverB)

      // The numbers really are equal, which is what makes this a tie rather than a
      // wrong reading of two different levels.
      expect(forward.aOwnLevel, 'both boxes declare the same z-index').toBe(
        forward.bOwnLevel,
      )
    } finally {
      fixture.remove()
    }
  })

  it('reports a real same-context tie as a tie, and only document order breaks it', () => {
    // The other half: same context, equal levels. Here document order IS the rule,
    // so the order is the assertion — and putting the earlier box second must flip
    // the result.
    const fixture = document.createElement('div')
    fixture.innerHTML = `
      <div data-testid="scope" class="os-fixture-scope">
        <div data-testid="first" class="os-fixture-box">1</div>
        <div data-testid="second" class="os-fixture-box">2</div>
      </div>
    `
    document.body.appendChild(fixture)
    try {
      const scopeEl = fixture.querySelector('[data-testid="scope"]')!
      const first = fixture.querySelector('[data-testid="first"]')!
      const second = fixture.querySelector('[data-testid="second"]')!
      const scope = readCssFixture()

      const comparison = compareStacking(first, second, 'desktop', scope)
      expect(comparison.sharedContext, comparison.reason).toBe(scopeEl)
      expect(comparison.aLevel).toBe(7)
      expect(comparison.bLevel).toBe(7)
      expect(comparison.tie, comparison.reason).toBe(true)
      expect(comparison.aOverB, comparison.reason).toBe(false)

      // Swap the boxes in the DOM: the winner must swap with them.
      scopeEl.insertBefore(second, first)
      const swapped = compareStacking(first, second, 'desktop', scope)
      expect(swapped.tie, swapped.reason).toBe(true)
      expect(swapped.aOverB, 'document order, not the numbers, is what broke the tie').toBe(true)
    } finally {
      fixture.remove()
    }
  })

  it('resolves a level declared OUTSIDE the rail as contributing nothing to the root', () => {
    // The negative control for the whole ticket: the resolver must not simply report
    // the largest number it can see. A box at 900 inside a context at 5 reaches the
    // root at 5, and would lose to a box at 40 in a sibling context.
    const fixture = document.createElement('div')
    fixture.innerHTML = `
      <div data-testid="low" class="os-fixture-low">
        <div data-testid="low-box" class="os-fixture-huge">low context, huge box</div>
      </div>
      <div data-testid="high" class="os-fixture-high">
        <div data-testid="high-box" class="os-fixture-box">high context, plain box</div>
      </div>
    `
    document.body.appendChild(fixture)
    try {
      const lowBox = fixture.querySelector('[data-testid="low-box"]')!
      const highBox = fixture.querySelector('[data-testid="high-box"]')!
      const scope = readCssFixture()

      const resolution = resolveStacking(lowBox, 'desktop', scope)
      expect(resolution.level, "the box's own declaration").toBe(900)
      expect(resolution.rootLevel, "what reaches the root is its context's").toBe(5)
      expect(labelOf(resolution.context!), resolution.chain.map(labelOf).join(' > ')).toBe(
        labelOf(fixture.querySelector('[data-testid="low"]')!),
      )

      // 900 > 40 would be the reading that never fired. The truth is 5 < 40.
      const comparison = compareStacking(lowBox, highBox, 'desktop', scope)
      expect(comparison.aOwnLevel).toBe(900)
      expect(comparison.bOwnLevel).toBe(7)
      expect(comparison.aLevel, comparison.reason).toBe(5)
      expect(comparison.bLevel, comparison.reason).toBe(40)
      expect(comparison.aOverB, comparison.reason).toBe(false)
    } finally {
      fixture.remove()
    }
  })
})

/* ------------------------------------------------------------------ *
 * 4. The resolver's own limits, asserted rather than assumed.
 * ------------------------------------------------------------------ */

describe('#1888 — the resolver misses nothing that could change a paint order', () => {
  it('reads no stacking declaration from behind an at-rule it cannot decide', () => {
    // `@container` needs a container's inline size, a layout result jsdom never
    // computes; `prefers-*` and `hover` need a UA. If one of those ever wraps a
    // `z-index` for a box under test, this names it instead of letting the
    // resolution quietly lose it.
    expect(stackingDeclarationsHiddenAtRules(css, RESOLVED_SELECTORS)).toEqual([])
  })

  it('reads no stacking declaration from a descendant rule it deliberately skips', () => {
    // `.os-agent-sidebar--collapsed .os-rail-resizer` narrows the handle to 10px.
    // Reading it as the handle's own box would corrupt its geometry, so descendant
    // rules are not read — and this asserts none of them declares anything that
    // could move a paint order.
    expect(descendantStackingDeclarations(css, RESOLVED_SELECTORS)).toEqual([])
  })

  it('resolves the rail to one level per viewport, and the desktop one is the point', () => {
    // A restatement of the defect as a fact about the sheet: the rail is the level
    // that competes, and it is 40 in every tier. If a future change drops it back to
    // 30 this fails, and it fails for the reason the ticket gives — a tie with the
    // band hands the paint to the band.
    const { view, rail } = (() => {
      const rendered = renderShell()
      return { view: rendered, ...shellBoxes() }
    })()
    try {
      for (const viewport of VIEWPORTS) {
        const decls = ownDeclarations(rail, viewport, css)
        expect(
          createsStackingContext(rail, viewport, css),
          `${viewport}: the rail is a stacking context at every width — ${JSON.stringify(decls)}`,
        ).toBe(true)
        expect(levelWithinContext(rail, viewport, css), `${viewport}: ${JSON.stringify(decls)}`).toBe(40)
      }
    } finally {
      view.unmount()
    }
  })
})

/**
 * A stylesheet for the fixtures above.
 *
 * A fixture that reused `index.css` would have to invent classes the app does not
 * use, and a class the app DOES use would drag the rail's and the band's real
 * declarations in with it. A three-rule sheet keeps the detector under test
 * independent of the chrome under test.
 */
function readCssFixture(): string {
  return `
.os-fixture-scope { container-type: inline-size; }
.os-fixture-left { position: relative; z-index: 7; }
.os-fixture-right { position: relative; z-index: 7; }
.os-fixture-low { position: relative; z-index: 5; }
.os-fixture-high { position: relative; z-index: 40; }
.os-fixture-box { position: relative; z-index: 7; }
.os-fixture-huge { position: relative; z-index: 900; }
`
}
