/**
 * The edge tint token is still a theme-derived gradient bounded by the
 * top-right button cluster's MEASURED extent — and the band no longer paints it,
 * because the band no longer paints anything. What is asserted here is therefore
 * split: the token and the measurement it reads are unchanged, and every
 * assertion about where the tint is APPLIED is read off the icon cluster's box,
 * which is where the band's fill went.
 *
 * WHAT EXISTS ALREADY, so this file does not re-litigate it
 * ---------------------------------------------------------
 * The `--os-navbar-glass-*` tokens that used to feed the icon cluster's
 * translucent box are GONE, and `ChatHeaderGlass1701.test.tsx` is what keeps them
 * gone. This file asserts the layering against the opaque box that replaced them.
 *
 * THE REQUIREMENT THIS FILE EXISTS TO HOLD
 * ----------------------------------------
 * "The deepened region is bounded by the cluster's measured extent, not a
 * hardcoded gradient stop."
 *
 * Every assertion about the token below is about what the gradient MEANS, parsed
 * out of the rules that own it:
 *
 *   - the ramp's two interior stop positions are the two measured cluster
 *     properties, so they cannot be retyped as a percentage
 *   - NO interior stop is a bare percentage, which is the exact failure the
 *     issue names ("a stop guessed at 82%")
 *   - the properties the gradient names are the properties the header actually
 *     publishes, so renaming one side without the other collapses the ramp to
 *     nothing and goes red here instead of silently rendering no tint
 *
 * No assertion in this file reads a class name as proof of a style, and none
 * needles the sheet. `index.css` is past 8,000 lines and `expect(css).toContain`
 * over it is the rotted shape this repo has been removing: it cannot tell the
 * band's rule from a neighbour's, which is how `rail-search-inset` measured the
 * wrong rule while passing.
 *
 * jsdom never applies `index.css`, so nothing here can see a painted pixel —
 * the compositing and contrast halves are the real-renderer harness's job
 * (`scripts/measure-top-chrome.mjs`), and the parsed-stylesheet half is the
 * pytest's (`tests/unit/test_navbar_edge_tint_2004.py`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import {
  customProperty,
  declarationIn,
  declarations,
  rule,
  ruleBodies,
  unconditionalRule,
} from '../../../lib/__tests__/helpers/cssRules'
import { STACKING_CONTEXT_TRIGGERS } from '../../../lib/__tests__/helpers/effectiveStacking'
import {
  NAVBAR_CLUSTER_END_VAR,
  NAVBAR_CLUSTER_INSET_VAR,
  measureNavbarClusterExtent,
  publishNavbarClusterExtent,
} from '../../../lib/navbarClusterExtent'

const css = require('node:fs').readFileSync(
  require('node:path').join(process.cwd(), 'src/index.css'),
  'utf8',
) as string

/** The #1701 guard: `backdrop-filter` needs a translucent colour to blur. */
const SUPPORTS_GUARD =
  '@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))'

/* ------------------------------------------------------------------ *
 * Gradient parsing
 * ------------------------------------------------------------------ */

interface GradientStop {
  colour: string
  position: string | null
}

/** Split on commas at paren depth zero — `var(--x, 100%)` has an inner comma. */
function splitTopLevel(inner: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const char of inner) {
    if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    if (char === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

/** Does this token read as a gradient stop POSITION rather than part of a colour? */
function isPosition(token: string): boolean {
  return (
    // A unitless `0` is a valid position; nothing else is unitless here.
    token === '0' ||
    /^[\d.]+(%|px|rem|em|ch|vh|vw)$/.test(token) ||
    /^(var|calc|min|max|clamp)\(/.test(token)
  )
}

/**
 * A stop is `<colour> <position?>`. The colour can contain spaces (a `color-mix`,
 * a `var()` with a comma fallback), so the split is at the LAST top-level space
 * and only when the tail reads as a position — never on whitespace alone.
 */
function parseStop(part: string): GradientStop {
  for (let i = part.length - 1; i >= 0; i -= 1) {
    if (part[i] !== ' ') continue
    const tail = part.slice(i + 1).trim()
    if (isPosition(tail)) return { colour: part.slice(0, i).trim(), position: tail }
  }
  return { colour: part.trim(), position: null }
}

/** The stops of a `linear-gradient(...)`, with the gradient line dropped. */
function gradientStops(value: string): GradientStop[] {
  const open = value.indexOf('(')
  expect(open, `"${value}" is a gradient`).toBeGreaterThan(-1)
  const parts = splitTopLevel(value.slice(open + 1, value.lastIndexOf(')')))
  const isGradientLine =
    parts.length > 1 && /^(to\s|left\b|right\b|top\b|bottom\b|[\d.]+(deg|turn|rad|grad))/.test(parts[0])
  return (isGradientLine ? parts.slice(1) : parts).map(parseStop)
}

/** The band's own declarations — the shared rule, not a nested media one. */
function bandDeclarations() {
  const body = rule(css, '.os-chat-header')
  expect(body, '.os-chat-header has no rule').not.toBe('')
  return declarations(body)
}

/**
 * The icon cluster's box, which is where the band's fill went.
 *
 * The band paints nothing now — message history reads through it — so every
 * assertion about a tint, a wash or a blur ON THE BAND is read here instead. The
 * UNCONDITIONAL rule, because this selector is also declared inside
 * `prefers-reduced-motion` and inside the `@supports not (backdrop-filter)`
 * fallback that overwrites the tint it is a fallback for.
 */
function toolsDeclarations() {
  const body = unconditionalRule(css, '.os-chat-header__tools')
  expect(body, '.os-chat-header__tools has no unconditional rule').not.toBe('')
  return declarations(body)
}

/* ------------------------------------------------------------------ *
 * 1. The ramp is bounded by the cluster's MEASURED extent
 * ------------------------------------------------------------------ */

describe('#2004 the edge tint deepens across the cluster, not across the bar', () => {
  it('is a left-to-right ramp, so the deep end is the far edge the cluster sits on', () => {
    const wash = customProperty(css, '--os-navbar-edge-wash') ?? ''
    expect(wash).toMatch(/^linear-gradient\(/)
    expect(wash).toMatch(/to right/)
  })

  it('bounds the falloff by BOTH measured cluster edges, in px from the band edge', () => {
    const wash = customProperty(css, '--os-navbar-edge-wash') ?? ''
    const stops = gradientStops(wash)

    // Four stops: clear at the band's left edge, clear at the cluster's left
    // edge, deep at the cluster's right edge, deep to the band's right edge.
    // Fewer would mean the tint arrives or leaves abruptly; more would mean the
    // bar carries a band the ticket did not ask for.
    expect(stops, `the ramp is ${stops.length} stops`).toHaveLength(4)

    expect(stops[0].colour, 'nothing is reinforced where transcript text passes under').toBe(
      'transparent',
    )
    expect(stops[0].position).toBe('0')

    // The two interior positions ARE the measurement. This is the acceptance
    // criterion, asserted as meaning rather than as a number: a retyped stop
    // cannot satisfy it, because it has to name the published property.
    expect(stops[1].position, 'the ramp starts at the cluster\'s measured LEFT edge').toContain(
      `var(${NAVBAR_CLUSTER_INSET_VAR}`,
    )
    expect(stops[2].position, 'the ramp completes at the cluster\'s measured RIGHT edge').toContain(
      `var(${NAVBAR_CLUSTER_END_VAR}`,
    )

    // …and the deepest colour is reached by the second stop, so the cluster's
    // whole extent sits at or past the deep value rather than only its far
    // pixel. Reversing these two is the difference between reinforcing the
    // cluster and reinforcing the padding past it.
    expect(stops[2].colour).toBe('var(--os-navbar-edge-tint)')
    expect(stops[3].colour).toBe('var(--os-navbar-edge-tint)')
    expect(stops[3].position, 'the deep value holds to the band\'s right edge').toBe('100%')
  })

  it('has NO interior stop that is a hand-picked percentage', () => {
    const wash = customProperty(css, '--os-navbar-edge-wash') ?? ''
    const interior = gradientStops(wash).slice(1, -1)
    expect(interior.length, 'the ramp has interior stops to police').toBeGreaterThan(0)

    for (const stop of interior) {
      expect(stop.position, 'an interior stop is positioned by measurement').toBeTruthy()
      expect(
        stop.position,
        `"${stop.position}" is a guessed stop: the cluster's width changes with its ` +
          `pickers, its labels and the text scale, so a percentage cannot bound it`,
      ).toMatch(/var\(\s*--os-navbar-cluster-/)
      expect(stop.position, 'and specifically not a percentage').not.toMatch(/^[\d.]+%$/)
    }
  })

  it('reads only the properties the header actually publishes', () => {
    // The failure this closes: a gradient naming a property nothing writes
    // resolves that `var()` to its fallback, the ramp collapses, and the band
    // renders with no edge tint at all — a silent no-op, not an error. Naming
    // both sides here is what turns that into a red test.
    const wash = customProperty(css, '--os-navbar-edge-wash') ?? ''
    const referenced = [...wash.matchAll(/var\(\s*(--os-navbar-cluster-[a-z-]+)/g)].map((m) => m[1])
    expect(referenced.length, 'the ramp names the measurement').toBeGreaterThan(0)
    expect([...new Set(referenced)].sort()).toEqual(
      [NAVBAR_CLUSTER_END_VAR, NAVBAR_CLUSTER_INSET_VAR].sort(),
    )
  })

  it('falls back to NO edge tint when unmeasured, not to a wrong one', () => {
    // Both measured properties default to `100%`, which collapses the ramp to a
    // single point. An unmeasured band must then show the plain #1701 tint — the
    // legible floor — rather than reinforcing an arbitrary strip.
    const wash = customProperty(css, '--os-navbar-edge-wash') ?? ''
    for (const name of [NAVBAR_CLUSTER_INSET_VAR, NAVBAR_CLUSTER_END_VAR]) {
      expect(wash, `${name} has a fallback`).toContain(`${name}, 100%)`)
    }
  })
})

/* ------------------------------------------------------------------ *
 * 2. It layers on the #1701 glass rather than replacing it
 * ------------------------------------------------------------------ */

describe('#2004 the wash is a layer over the band\'s own fade, not a replacement', () => {
  it('the band paints a FADE and no colour, so the transcript reads through the bottom of it', () => {
    // What replaced the layered arrangement: the band has no `background` colour,
    // only a `background-image` ramp that CLEARS toward its bottom edge. Asserted
    // as absence of the colour and presence of the ramp, so a fill quietly
    // restored to the band is red here.
    const band = bandDeclarations()
    expect(band['background'], 'no colour on the band').toBeUndefined()
    expect(band['background-color']).toBeUndefined()
    expect(band['background-image'], 'the fade it does paint').toMatch(/^linear-gradient\(/)
  })

  it('the icon cluster box carries an OPAQUE theme fill, and no blur', () => {
    const tools = toolsDeclarations()
    // The glass that used to live here is gone with its tokens: a translucent box
    // behind a band that now fades would sample two different backdrops at once.
    expect(tools['background']).toBe('var(--color-base-100)')
    expect(tools['backdrop-filter'], 'an opaque fill has nothing to blur').toBeUndefined()
    expect(tools['-webkit-backdrop-filter']).toBeUndefined()
  })

  it('adds no stacking-context trigger, so #1719/#1800 keep their resolution', () => {
    // The trap, restated: a stacking trigger on the band traps every
    // descendant's `z-index` inside it. The band carried one for as long as it
    // carried a `backdrop-filter`; it paints nothing now, so it must carry none
    // — its own `position: relative` + `z-index` is what decides the order, and
    // that is asserted next.
    expect(STACKING_CONTEXT_TRIGGERS).toContain('backdrop-filter')
    expect(
      STACKING_CONTEXT_TRIGGERS.filter((prop) => bandDeclarations()[prop]),
      'the band creates its stacking context from its level alone',
    ).toEqual([])
  })

  it('still gives the band its own stacking level, at the value #1719 resolved', () => {
    const band = bandDeclarations()
    expect(band['position']).toBe('relative')
    const level = Number(band['z-index'])
    expect(Number.isFinite(level), 'the band declares no z-index').toBe(true)
    expect(level).toBe(30)
  })

  it('has no @supports rule to hold, because nothing in the header is translucent', () => {
    // The `background` SHORTHAND used to appear inside
    // `@supports not (backdrop-filter: …)`, restoring an opaque BOX under the
    // blur-less branch. That branch is gone: the box is opaque unconditionally and
    // the band is a gradient of the theme's own colour, so a browser without
    // `backdrop-filter` renders this navbar identically. Asserted as ABSENCE so a
    // guard left behind — a declaration nothing reads — is red here.
    expect(
      ruleBodies(css, SUPPORTS_GUARD).length,
      'a no-blur fallback for an opaque box has nothing to fall back from',
    ).toBe(0)
    expect(declarationIn(css, '.os-chat-header__tools', 'background', SUPPORTS_GUARD)).toBeUndefined()
  })

  it('keeps the reduced-motion answer the fill owns', () => {
    const reduced = ruleBodies(css, '.os-chat-header__tools').find((body) =>
      /transition:\s*none/.test(body),
    )
    expect(reduced, 'a prefers-reduced-motion block cancels the transition').toBeTruthy()
  })
})

/* ------------------------------------------------------------------ *
 * 3. Theme tokens, and the minifier class of bug
 * ------------------------------------------------------------------ */

describe('#2004 the edge tint is a theme token, spelled the way the minifier survives', () => {
  it('derives its colour from the theme base rather than pinning a literal', () => {
    const tint = customProperty(css, '--os-navbar-edge-tint') ?? ''
    expect(tint).toMatch(/^color-mix\(/)
    expect(tint).toContain('var(--color-base-100)')
    expect(tint, 'it has to be translucent to still read as glass at the deep end').toContain(
      'transparent',
    )
  })

  it('avoids the `var(--token/NN)` alpha shorthand lightningcss cannot minify', () => {
    // Six declarations in that shorthand sat broken on main with only the
    // production build able to see it, so the spelling is asserted here where
    // the rest of the suite runs. Scoped to what this ticket adds: a sheet-wide
    // scan would pass on some unrelated rule's copy of the mistake.
    for (const value of [customProperty(css, '--os-navbar-edge-tint') ?? '']) {
      expect(value).not.toMatch(/var\(\s*--[\w-]+\s*\//)
    }
    const tools = toolsDeclarations()
    for (const [prop, value] of Object.entries(tools)) {
      expect(value, `${prop} must not use the alpha shorthand`).not.toMatch(/var\(\s*--[\w-]+\s*\//)
    }
  })

  it('writes no raw hex in the declarations this ticket adds', () => {
    const added = [
      customProperty(css, '--os-navbar-edge-tint') ?? '',
      customProperty(css, '--os-navbar-edge-wash') ?? '',
      bandDeclarations()['background-image'] ?? '',
      toolsDeclarations()['background'] ?? '',
    ]
    for (const value of added) {
      expect(value, 'raw hex belongs to the theme, not to a component rule').not.toMatch(/#[0-9a-f]{3,8}\b/i)
    }
  })
})

/* ------------------------------------------------------------------ *
 * 3b. Accessibility the tint must not have cost anything
 * ------------------------------------------------------------------ */

describe('#2004 the tint adds a background layer and costs nothing with it', () => {
  it('keeps the hit-target floor and the focus-ring rule', () => {
    // Scoped to the cluster's own rules: `min-height: 44px` appears in several
    // bands, and a sheet-wide needle cannot tell the cluster's from a neighbour's.
    //
    // What this does NOT claim: that the ring is VISIBLE at desktop widths. Its
    // rule lives inside `@media (max-width: 639px)`, so it never applies there and
    // daisyUI's `.btn-ghost` leaves `outline-style: none` — measured in Chromium
    // against `origin/main` with this change reverted, in both schemes. That is a
    // real defect in the cluster's own chrome; it is not this ticket's, and
    // asserting it here would only make this suite a promise the product does not
    // keep.
    const targets = ruleBodies(css, '.os-chat-header__controls :is(button, a)')
      .map(declarations)
      .filter((decls) => 'min-width' in decls)
    expect(targets.length, 'the cluster declares a hit-target floor').toBeGreaterThan(0)
    for (const target of targets) {
      for (const axis of ['min-width', 'min-height'] as const) {
        expect(
          Number.parseFloat(target[axis]),
          `${axis} = ${target[axis]}, under the 24px floor`,
        ).toBeGreaterThanOrEqual(24)
      }
    }

    const ring = declarations(rule(css, '.os-chat-header__controls :is(button, a):focus-visible'))
    expect(ring['outline'], 'the focus-ring rule is still declared').toBeTruthy()
    expect(
      ring['outline-offset'],
      'and still carries an offset, since an outline without one can be clipped by the band',
    ).toBeDefined()
  })

  it('adds no animation, so there is nothing for reduced motion to govern', () => {
    // The tint is static. If a future change animates it, this fails and the
    // reduced-motion question has to be answered then rather than inherited.
    const band = bandDeclarations()
    expect(band['animation']).toBeUndefined()
    expect((customProperty(css, '--os-navbar-edge-wash') ?? '')).not.toMatch(/steps\(|animation/)
  })
})

/* ------------------------------------------------------------------ *
 * 4. The measurement refuses to guess
 * ------------------------------------------------------------------ */

function box(left: number, width: number) {
  return {
    x: left,
    left,
    right: left + width,
    width,
    top: 0,
    bottom: 0,
    y: 0,
    height: 0,
    toJSON: () => ({}),
  } as DOMRect
}

function measured(bandWidth: number, clusterLeft: number, clusterWidth: number) {
  return measureNavbarClusterExtent(
    { getBoundingClientRect: () => box(0, bandWidth) } as unknown as Element,
    { getBoundingClientRect: () => box(clusterLeft, clusterWidth) } as unknown as Element,
  )
}

describe('#2004 the extent is measured, and an unmeasurable one is refused', () => {
  it('reads both edges from the same pair of boxes, relative to the band', () => {
    const extent = measured(1200, 940, 260)
    expect(extent).toEqual({ insetPx: 940, endPx: 1200 })
  })

  it('follows the cluster when it grows, rather than holding a typed width', () => {
    // One button more, or a label three words longer: the cluster's RIGHT edge
    // is pinned by the band, so what moves is its LEFT edge — and with it the
    // start of the ramp. A hardcoded stop cannot express this, which is the
    // point; the same band width with a wider cluster must read differently.
    const narrow = measured(1200, 940, 260)
    const wide = measured(1200, 880, 320)
    expect(wide?.insetPx).toBeLessThan(narrow!.insetPx)
    expect(wide?.endPx).toBe(narrow!.endPx)
    // And the span between the two published edges is the cluster's own width,
    // which is what "bounded by the cluster's measured extent" means.
    for (const extent of [narrow, wide]) {
      expect(extent!.endPx - extent!.insetPx).toBe(
        extent === narrow ? 260 : 320,
      )
    }
  })

  it('does not express the extent as a fraction of the band, so it tracks px', () => {
    // The same cluster in a wider pane keeps its px edges. A percentage-anchored
    // stop would drift instead, which is the failure the issue describes.
    expect(measured(1200, 940, 260)).toEqual(measured(1600, 940, 260))
  })

  it('refuses rather than inventing a strip it cannot measure', () => {
    expect(measured(1200, 940, 0), 'a collapsed cluster has no extent').toBeNull()
    expect(measured(0, 0, 100), 'an unlaid-out band has no coordinate space').toBeNull()
    expect(
      measureNavbarClusterExtent(null, { getBoundingClientRect: () => box(0, 10) } as never),
      'no band to measure against',
    ).toBeNull()
    expect(
      measureNavbarClusterExtent(
        { getBoundingClientRect: () => box(0, 1200) } as unknown as Element,
        // A cluster measured against a different box would put the deep end
        // outside the gradient it is supposed to terminate.
        { getBoundingClientRect: () => box(-40, 260) } as unknown as Element,
      ),
    ).toBeNull()
  })

  it('publishes px properties and removes both on teardown', () => {
    const root = document.documentElement
    const band = { getBoundingClientRect: () => box(0, 1200) } as unknown as Element
    const cluster = { getBoundingClientRect: () => box(940, 260) } as unknown as Element

    const teardown = publishNavbarClusterExtent(band, cluster)
    expect(root.style.getPropertyValue(NAVBAR_CLUSTER_INSET_VAR)).toBe('940px')
    expect(root.style.getPropertyValue(NAVBAR_CLUSTER_END_VAR)).toBe('1200px')

    teardown()
    // Removed, not zeroed: a zero would park the deep end at the band's left
    // edge, which is the one value guaranteed to reinforce nothing.
    expect(root.style.getPropertyValue(NAVBAR_CLUSTER_INSET_VAR)).toBe('')
    expect(root.style.getPropertyValue(NAVBAR_CLUSTER_END_VAR)).toBe('')
  })
})

/* ------------------------------------------------------------------ *
 * 5. The header publishes what the ramp reads
 * ------------------------------------------------------------------ */

const resizeObservers: ResizeObserverCallback[] = []
class MockResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    resizeObservers.push(cb)
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

/** Layout boxes for the two elements the measurement reads, and zeros elsewhere. */
function mockBandAndClusterLayout(bandWidth: number, clusterLeft: number, clusterWidth: number) {
  const original = HTMLElement.prototype.getBoundingClientRect
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList?.contains('os-chat-header')) return box(0, bandWidth)
    if (this.classList?.contains('os-chat-header__controls')) return box(clusterLeft, clusterWidth)
    return box(0, 0)
  }
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original
  }
}

function headerProps(): Record<string, unknown> {
  return {
    AgentAvatar: () => <span />,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span />,
    Pencil: () => <span />,
    Folder: () => <span />,
    PanelLeft: () => <span />,
    ThemeToggle: () => <span />,
    roleCssClass: () => '',
    activeChatAgentId: 'codey',
    selectedBlueprint: 'codey',
    selectedAgentName: 'Codey',
    selectedAgent: { id: 'codey', name: 'Codey', kind: 'api' },
    headerFaceAgentId: 'codey',
    agentKind: 'api',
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
    hideUnsupportedAgentPicker: true,
  }
}

afterEach(() => {
  document.documentElement.style.removeProperty(NAVBAR_CLUSTER_INSET_VAR)
  document.documentElement.style.removeProperty(NAVBAR_CLUSTER_END_VAR)
  vi.unstubAllGlobals()
  resizeObservers.length = 0
})

describe('#2004 the rendered header publishes the extent the ramp consumes', () => {
  it('measures the band and the cluster the stylesheet targets, and publishes both edges', () => {
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    const restore = mockBandAndClusterLayout(1200, 940, 260)
    try {
      const { container } = render(
        <ChatHeader {...(headerProps() as unknown as React.ComponentProps<typeof ChatHeader>)} />,
      )
      const root = document.documentElement

      // Both boxes exist and are the ones the CSS reads, which is the join
      // between the gradient and the measurement. Asserting only the class name
      // would pass on a div with no styles; asserting the PUBLISHED value ties
      // the rendered boxes to the gradient's inputs.
      expect(container.querySelector('header.os-chat-header')).toBeTruthy()
      expect(container.querySelector('.os-chat-header__controls')).toBeTruthy()
      expect(root.style.getPropertyValue(NAVBAR_CLUSTER_INSET_VAR)).toBe('940px')
      expect(root.style.getPropertyValue(NAVBAR_CLUSTER_END_VAR)).toBe('1200px')
    } finally {
      restore()
    }
  })

  it('stops publishing on unmount, so a page that navigates away leaves no stale extent', () => {
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    const restore = mockBandAndClusterLayout(1200, 940, 260)
    try {
      const view = render(
        <ChatHeader {...(headerProps() as unknown as React.ComponentProps<typeof ChatHeader>)} />,
      )
      expect(document.documentElement.style.getPropertyValue(NAVBAR_CLUSTER_END_VAR)).toBe('1200px')

      view.unmount()
      expect(document.documentElement.style.getPropertyValue(NAVBAR_CLUSTER_INSET_VAR)).toBe('')
      expect(document.documentElement.style.getPropertyValue(NAVBAR_CLUSTER_END_VAR)).toBe('')
    } finally {
      restore()
    }
  })
})
