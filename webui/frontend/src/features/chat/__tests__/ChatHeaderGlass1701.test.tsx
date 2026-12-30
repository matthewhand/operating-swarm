/**
 * The top navbar's chrome is OPAQUE, on the theme's own background token, and the
 * BAND is not where it lives: an opaque fill on the box around the top-right icon
 * cluster, with a fade on the band itself so message text scrolling out of the
 * window disappears into that same background instead of being cut by a hard edge.
 *
 * This file used to assert the opposite arrangement — a TRANSLUCENT tint plus a
 * `backdrop-filter` on the box, and a band painting nothing at all. That was a
 * coherent decision at the time, and it has been superseded: a translucent box
 * over a band that now fades is sampling two different backdrops at once, so the
 * glyphs' contrast became a function of which part of the ramp they happened to
 * sit over. The three `--os-navbar-glass-*` tokens that fed it are gone with it,
 * and this suite is what keeps them gone: a token nothing reads is the dead knob
 * this repo's own doctrine warns about.
 *
 * The pair of facts asserted together here is the one that matters and that could
 * quietly break: the band's fade ends at the theme background AND the box is that
 * same token. If the two diverged, the box would read as a chip sitting on a
 * slightly different surface, which is visible and which neither assertion alone
 * would catch.
 *
 * jsdom has no layout or compositing engine, so the geometry/compositing half
 * of this cannot be measured here (`scripts/measure-navbar-fade.mjs` drives
 * Chromium against the BUILT stylesheet for that). What IS assertable without a
 * layout engine is read here: the parsed stylesheet, plus the fact that the
 * element carrying those declarations is the navbar the app actually renders.
 */
import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type React from 'react'
import { ChatHeader } from '../../../features/chat/ChatHeader'
import { declarations, ruleBodies, unconditionalRule } from '../../../lib/__tests__/helpers/cssRules'

const css = readFileSync(join(process.cwd(), 'src/index.css'), 'utf8')

/** The three tokens the superseded translucent box used. */
const DEAD_GLASS_TOKENS = [
  '--os-navbar-glass-tint',
  '--os-navbar-glass-blur',
  '--os-navbar-glass-bg',
]

/**
 * Custom properties, read from a BRACE-MATCHED rule body.
 *
 * `declarations()` deliberately rejects `--*` names (its property pattern is
 * for standard properties), and a whole-file regex would be exactly the
 * substring assertion this suite is removing — so the tokens are read out of
 * the one rule that declares them, like any other declaration.
 */
function customProps(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  // Whitespace is normalised first, so a multi-line `color-mix(` value reads as
  // one declaration and a reformat is not a failure.
  const flat = body.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ')
  for (const chunk of flat.split(';')) {
    const match = /^\s*(--[a-z0-9-]+)\s*:\s*(.+?)\s*$/i.exec(chunk)
    if (match) out[match[1]] = match[2].trim()
  }
  return out
}

/** The FIRST `.os-chat-header` rule is the band itself, not a nested media one. */
function headerDeclarations() {
  const body = ruleBodies(css, '.os-chat-header')[0] ?? ''
  expect(body).not.toBe('')
  return declarations(body)
}

/**
 * The icon cluster's box — the element that paints the fill now.
 *
 * The band's paint is a fade, and the tint moved to `.os-chat-header__tools` (the
 * `Chat tools` toolbar) as an OPAQUE surface, so that is the rule these assertions
 * read.
 *
 * The UNCONDITIONAL rule, not the first and not the merge: this selector is also
 * declared inside `prefers-reduced-motion` (which only cancels the transition).
 */
function toolsDeclarations() {
  const body = unconditionalRule(css, '.os-chat-header__tools')
  expect(body, '.os-chat-header__tools has no unconditional rule').not.toBe('')
  return declarations(body)
}

function rootCustomProps() {
  return customProps(ruleBodies(css, ':root')[0] ?? '')
}

function lightThemeCustomProps() {
  const merged: Record<string, string> = {}
  for (const body of ruleBodies(css, '[data-theme="light"]')) {
    Object.assign(merged, customProps(body))
  }
  return merged
}

describe('the navbar chrome is opaque and theme-derived', () => {
  it('the fill is the theme background token, and no longer a translucent mix', () => {
    const tools = toolsDeclarations()
    expect(tools['background']).toBe('var(--color-base-100)')
    // The regression the old arrangement invited: a `color-mix` with `transparent`
    // under a blur. With the band fading behind it, a translucent box samples two
    // different backdrops at once, so the glyphs' contrast becomes a function of
    // which strip of ramp they land on.
    expect(tools['background']).not.toMatch(/color-mix|transparent/)
    expect(tools['background'], 'and never a literal').not.toMatch(/#[0-9a-f]{3,8}\b/i)
  })

  it('the band FADES to that same token, at its top edge', () => {
    const header = headerDeclarations()
    expect(header['background'], 'the band paints no colour').toBeUndefined()
    const fade = header['background-image'] ?? ''
    expect(fade, 'the band paints a ramp').toMatch(/^linear-gradient\(/)
    expect(fade, 'running down the band').toMatch(/to bottom/)
    // THE pair this suite exists for: the fade's opaque end and the box's fill are
    // the same token, so the box cannot read as a chip on a slightly different
    // surface from the bar it sits in.
    expect(fade).toContain('var(--color-base-100)')
    expect(toolsDeclarations()['background']).toContain('var(--color-base-100)')
    // …and the clear end is a `color-mix` of the SAME token, not bare
    // `transparent`. Bare transparent is transparent BLACK: on the light scheme
    // the ramp would run toward black and grey out in the middle.
    expect(fade).toMatch(/color-mix\(in srgb, var\(--color-base-100\) \d+%, transparent\)/)
    expect(header['backdrop-filter'], 'and no blur, which a ramp does not need').toBeUndefined()
    expect(header['-webkit-backdrop-filter']).toBeUndefined()
  })

  it('the band keeps the shared chrome geometry it already had', () => {
    const header = headerDeclarations()
    expect(header['height']).toBe('var(--os-top-chrome-h)')
    expect(header['align-items']).toBe('center')
    // The 1px `border-bottom` this used to assert is GONE, by operator decision:
    // it was a separator between the band and the transcript, and the hard line
    // was the one thing in that chrome no token owned. Asserting its ABSENCE is
    // deliberate rather than a deletion — a rule reintroduced here would put the
    // separator back without anyone deciding to.
    //
    // What replaced it as a check on geometry is the measured one: with the border
    // removed the band still occupies exactly `--os-top-chrome-h`, the transcript's
    // first row stayed at 68px and the floating badge's clearance was unchanged at
    // 5.85px / 6.45px — asserted in `scripts/measure-chat-chrome.mjs` against a real
    // build, because a stylesheet cannot answer where the next box lands.
    expect(header['border-bottom']).toBeFalsy()
  })

  it('the tokens the translucent box used are gone, from BOTH schemes', () => {
    // A token nothing reads is a dead knob: `os.navbarGlassTint` at 78% and 92%
    // still sitting in the sheet after the mix stopped being consulted is a
    // second, wrong answer to a question the product no longer asks. Asserted per
    // scheme, because the light half was a separate declaration.
    const dark = rootCustomProps()
    const light = lightThemeCustomProps()
    for (const token of DEAD_GLASS_TOKENS) {
      expect(dark[token], `${token} in :root`).toBeUndefined()
      expect(light[token], `${token} in the light theme`).toBeUndefined()
    }
  })
})

describe('the fill needs no progressive-enhancement guard', () => {
  it('there is no @supports rule left to guard', () => {
    // Asserted as ABSENCE. The box is opaque and the band is a gradient of the
    // theme's own colour, so a browser without `backdrop-filter` renders this
    // navbar the same as one with it — there is no degraded branch, and a guard
    // left behind would be a declaration nothing reads.
    expect(
      ruleBodies(
        css,
        '@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))',
      ).length,
      'a no-blur fallback for an opaque box has nothing to fall back from',
    ).toBe(0)
  })

  it('the only motion is the fill transition, and reduced motion removes it', () => {
    // The transition follows the fill: it is declared on the box that paints it,
    // not on the band, whose paint is a gradient that only re-derives when the
    // scheme does.
    const tools = toolsDeclarations()
    // `background`, not `background-color`: the value the box holds is derived
    // from a token, and naming only the colour property would leave the theme
    // switch instant while the declaration claims a fade that cannot happen.
    expect(tools['transition']).toMatch(/background/)
    // No transform/animation/filter animation to gate — a blur is not motion,
    // but the transition is, so it has to answer prefers-reduced-motion.
    expect(tools['animation']).toBeUndefined()
    const reduced = ruleBodies(css, '.os-chat-header__tools')
    expect(
      reduced.find((body) => /transition:\s*none/.test(body)),
      'a prefers-reduced-motion block cancels the transition',
    ).toBeTruthy()
  })
})

describe('the declarations belong to the navbar the app renders', () => {
  it('ChatHeader mounts the element those selectors target', () => {
    // Pass-through props, same shape the sibling ChatHeader suites use.
    const props = {
      AgentAvatar: () => <span />,
      ApiSessionSwitcher: () => null,
      AuxActivityIndicator: () => null,
      CliSessionSwitcher: () => null,
      ComputerControlStub: () => null,
      RemoteSessionSwitcher: () => null,
      Settings: () => <span />,
      Pencil: () => <span />,
      Folder: () => <span />,
      PanelLeft: () => <span />,
      ThemeToggle: () => <span />,
      GroupAvatar: () => <span />,
      roleCssClass: () => '',
      activeChatAgentId: 'a1',
      selectedAgent: { id: 'a1', name: 'Charles' },
      selectedAgentName: 'Charles',
      selectedBlueprint: 'a1',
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
    }
    const { container } = render(
      <ChatHeader {...(props as unknown as React.ComponentProps<typeof ChatHeader>)} />,
    )
    const header = container.querySelector('.os-chat-header')
    expect(header).toBeTruthy()
    expect(header?.tagName).toBe('HEADER')
    // The band is the one the glass rule styles — the same class, one element,
    // so the stylesheet cannot be describing a surface the app never mounts.
    expect(container.querySelectorAll('.os-chat-header')).toHaveLength(1)
  })
})
