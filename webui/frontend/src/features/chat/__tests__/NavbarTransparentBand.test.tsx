/**
 * The chat band FADES to the theme background, and the top-right icon cluster
 * carries an OPAQUE fill inside a curved box.
 *
 * Why this file is separate from the two suites that own the tint token
 * ---------------------------------------------------------------------
 * Those answer "is the edge wash a theme-derived translucent mix?" and "is it
 * bounded by a measurement?". Neither can tell a rule that PAINTS a surface from
 * a rule that does not, because both read tokens. This file reads the two
 * elements the product renders and the declarations that apply to them, so the
 * claim "the navbar fades and the icons are solid" is a claim about the app
 * rather than about a stylesheet fragment.
 *
 * What each assertion is for, because the four are one decision
 * -----------------------------------------------------------
 * 1. The BAND's paint is a `background-image` GRADIENT and nothing else. Not a
 *    `background` shorthand (a `background-color` here is the opaque slab this
 *    never wants back) and not a blur — the fade is the only thing the band
 *    carries, and a `backdrop-filter` would buy nothing for it while costing a
 *    compositing layer.
 * 2. The ramp runs TOP-OF-BAND to BOTTOM-OF-BAND and ENDS opaque. That
 *    direction is the whole ticket: message text scrolling out of the window has
 *    to disappear into the background at the top edge, which is the opposite of a
 *    ramp that is opaque at the bottom.
 * 3. The ICON BOX is OPAQUE and on `--color-base-100`, the theme's own
 *    background in both schemes — never a hardcoded colour, and never the
 *    translucent mix that used to sit here.
 * 4. Nothing else in the navbar is inside that box. The controls wrapper is the
 *    trap here: it holds the seat pickers as well as the icons, and a background
 *    put there would put a slab over the transcript one element to the left of
 *    where it belongs.
 *
 * jsdom never applies `index.css`, so nothing here can see a painted pixel. The
 * compositing and contrast halves belong to the real-renderer harness
 * (`scripts/measure-navbar-fade.mjs`); what is read here is the parsed
 * stylesheet plus the rendered element that carries it, which is the half a DOM
 * assertion can honestly make.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import {
  customProperty,
  declarations,
  unconditionalRule,
} from '../../../lib/__tests__/helpers/cssRules'

const css = readFileSync(join(process.cwd(), 'src/index.css'), 'utf8')

const BAND = '.os-chat-header'
const TOOLS = '.os-chat-header__tools'

/**
 * The declarations that apply UNCONDITIONALLY for a selector.
 *
 * Not the first rule and not the merge of all of them: see `unconditionalRule`
 * for why both of those read wrong for this selector.
 */
function unconditional(selector: string): Record<string, string> {
  const body = unconditionalRule(css, selector)
  expect(body, `${selector} declares no unconditional rule`).not.toBe('')
  return declarations(body)
}

/** The 16px root font the rest of this repo already assumes for `rem`. */
const ROOT_FONT_PX = 16

/**
 * A declaration's length in px, resolving `var(--token, fallback)` against what
 * the sheet declares and otherwise falling back to the value the declaration
 * itself carries.
 *
 * `--radius-box` is declared by daisyUI's theme plugin, not in `index.css`, so a
 * source read can only see the fallback — which is also the value a browser
 * without daisyUI would resolve, and the one this asserts on. `rem` resolves
 * against the 16px root the app already assumes.
 */
function lengthPx(value: string | undefined): number | null {
  const raw = (value ?? '').trim()
  if (!raw) return null
  const named = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^()]+?)\s*)?\)$/.exec(raw)
  const resolved = named ? (customProperty(css, named[1]) ?? named[2] ?? '').trim() : raw
  const match = /^([\d.]+)(rem|px)?$/.exec(resolved)
  if (!match) return null
  const amount = Number.parseFloat(match[1])
  return match[2] === 'rem' ? amount * ROOT_FONT_PX : amount
}

function headerProps(): Record<string, unknown> {
  return {
    AgentAvatar: () => <span />,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => <button type="button" aria-label="Computer control" />,
    GroupAvatar: () => <span />,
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
    showEmptyRemoteChrome: true,
    showRemotesControl: false,
    activeRemoteId: null,
    configuredRemoteRows: [],
    selectedRemote: null,
    setSearchParams: vi.fn(),
    setGenerationsOpen: vi.fn(),
    openAgentEditor: vi.fn(),
    openSettingsSheet: vi.fn(),
    hideUnsupportedAgentPicker: true,
    hideUnsupportedSessionPicker: true,
  }
}

function renderHeader() {
  return render(
    <ChatHeader {...(headerProps() as unknown as React.ComponentProps<typeof ChatHeader>)} />,
  )
}

describe('the navbar band fades to the theme background, and only the icon cluster is solid', () => {
  it("the band's only paint is a background-image gradient, and never a colour", () => {
    const band = unconditional(BAND)
    // The `background` SHORTHAND, not `background-image`: the shorthand is how an
    // opaque `background-color` sneaks back onto the band, and that slab is what
    // the fade exists instead of.
    expect(band['background'], 'a colour on the band is the slab this removes').toBeUndefined()
    expect(band['background-color'], 'nor a bare colour property').toBeUndefined()
    expect(
      band['backdrop-filter'],
      'nor a blur, which is what a translucent fill costs to composite and buys a fade nothing',
    ).toBeUndefined()
    expect(band['-webkit-backdrop-filter']).toBeUndefined()
    expect(band['background-image'], 'the fade itself').toMatch(/^linear-gradient\(/)
  })

  it('the fade reaches the OPAQUE theme background at the TOP edge and clears at the bottom', () => {
    const band = unconditional(BAND)
    const fade = band['background-image'] ?? ''
    // Direction is read, not assumed. `to bottom` plus an opaque FIRST stop IS
    // the behaviour; the same ramp written the other way would be opaque exactly
    // where the transcript begins, which is the hard edge this replaces.
    expect(fade, 'the ramp runs down the band').toMatch(/linear-gradient\(\s*to bottom/)
    const stops = fade.match(/var\(--color-base-100\)\s*\d+%/g) ?? []
    expect(stops.length, 'both ends are named percentages').toBeGreaterThanOrEqual(2)
    expect(stops[0], 'the TOP stop is the opaque one').toBe('var(--color-base-100) 0%')
    // The clear end is a `color-mix` of the SAME token, not the bare keyword.
    // Bare `transparent` is transparent BLACK, so the ramp would run toward black
    // and grey out mid-fade on the light scheme.
    expect(fade).toMatch(/color-mix\(in srgb, var\(--color-base-100\) 0%, transparent\)/)
    expect(
      // The nested `var(...)` has to be matched too, so a one-level class is not
      // enough: a regex that stops at the first `)` would leave `0%, transparent)`
      // behind and this assertion would read its own leftovers.
      fade.replace(/color-mix\((?:[^()]|\([^()]*\))*\)/g, 'MIX'),
      'no bare `transparent` stop anywhere in the ramp',
    ).not.toMatch(/,\s*transparent/)
  })

  it("the icon box is opaque on the theme's own background", () => {
    const tools = unconditional(TOOLS)
    // `--color-base-100` IS the background in both schemes (the two
    // `@plugin "daisyui/theme"` blocks), so one declaration covers light and dark.
    // A literal here is the failure this forbids: black in the light scheme,
    // indistinguishable from the band in the dark one.
    expect(tools['background']).toBe('var(--color-base-100)')
    expect(tools['background'], 'a hardcoded colour is the black box this forbids').not.toMatch(
      /#[0-9a-f]{3,8}\b/i,
    )
    // A solid fill blurs nothing, so the filter that needed the translucent
    // colour goes with the colour.
    expect(tools['backdrop-filter'], 'an opaque box has nothing to blur').toBeUndefined()
    expect(tools['-webkit-backdrop-filter']).toBeUndefined()
  })

it('the icon box has a curved corner, and the padding that keeps glyphs off it', () => {
    const tools = unconditional(TOOLS)
    // Resolved as a length, not matched as text: `0`, `0px`, `none` and a missing
    // declaration are all a square edge, and all four fail here.
    const radius = lengthPx(tools['border-radius'])
    expect(
      radius,
      `border-radius: ${tools['border-radius'] ?? '(unset)'} does not resolve to a length`,
    ).not.toBeNull()
    expect(radius!, 'the box must be curved').toBeGreaterThan(0)
    expect(radius!, 'a 1px rounding on a 32px box reads as a mistake, not as a curve').toBeGreaterThanOrEqual(4)
    const inset = lengthPx(tools['padding-inline'])
    expect(
      inset !== null && inset > 0,
      'glyphs flush to the curve are the thing the padding exists to prevent',
    ).toBe(true)
    // …and the row pays none of it: the padding is cancelled by the margin, so
    // the nowrap controls row keeps the exact width it had before the box.
    expect(tools['margin-inline']).toBe(`-${tools['padding-inline']}`)
  })

  it('no header rule needs a no-blur fallback, because nothing here is translucent', () => {
    // The `@supports not (backdrop-filter)` rule that used to sit below the box
    // is gone, and its ABSENCE is the claim: the box is opaque and the band is a
    // gradient of the theme's own colour, so a browser without `backdrop-filter`
    // renders this navbar the same as one with it. A guard left behind would be a
    // declaration nothing reads.
    expect(
      css.includes('@supports not ((backdrop-filter'),
      'a no-blur fallback for an opaque box is a rule with nothing to fall back from',
    ).toBe(false)
  })

  it('the rendered header puts the box on the Chat tools toolbar and nothing else', () => {
    const { container } = renderHeader()
    const band = container.querySelector('header.os-chat-header')
    expect(band, 'the band the stylesheet targets is the one the app mounts').toBeTruthy()

    // The element that carries the class, and the one that does not. A class name
    // alone would pass on a div with no styles; the pairing with the toolbar's
    // accessible name is what ties the paint to the icon cluster.
    const tools = band!.querySelector('.os-chat-header__tools')
    expect(tools, 'the Chat tools toolbar carries the box class').toBeTruthy()
    expect(tools!.getAttribute('role')).toBe('toolbar')
    expect(tools!.getAttribute('aria-label')).toBe('Chat tools')

    // The trap: the controls WRAPPER holds the seat pickers too, so it must not
    // be the thing that carries the paint.
    const controls = band!.querySelector('.os-chat-header__controls')!
    expect(controls, 'the controls wrapper is the element the box must NOT be on').toBeTruthy()
    expect(
      controls.classList.contains('os-chat-header__tools'),
      'a box on the wrapper would cover the seat controls as well as the icons',
    ).toBe(false)
    // And the icons really are inside the box, not merely beside it.
    expect(
      tools!.querySelector('[data-testid="os-navbar-tools-panel"]'),
      'the session toolbar sits inside the painted box',
    ).toBeTruthy()
    expect(within(tools! as HTMLElement).queryByLabelText('Add remote')).toBeNull()
  })

  it('the title slot and the floating agent pill are outside the box', () => {
    const { container } = renderHeader()
    const tools = container.querySelector('.os-chat-header__tools')!
    // The identity/lead slot is the band's other child.
    const identity = container.querySelector('.os-chat-header__identity')!
    expect(identity).toBeTruthy()
    expect(tools.contains(identity)).toBe(false)
    // The pill is the band's SIBLING, not a descendant of it at all.
    const pill = container.querySelector('.os-agent-pill')
    expect(pill, 'the floating agent pill is rendered').toBeTruthy()
    expect(tools.contains(pill!)).toBe(false)
    expect(pill!.closest('.os-chat-header')).toBeNull()
  })
})
