/**
 * The agent-rename control's hit target, measured rather than assumed.
 *
 * ## What was measured, and where
 *
 * `[data-testid="os-identity-name"]` is the badge's click-to-edit rename action —
 * the one editing affordance the pill carries. In a real browser, driving the
 * running app at five viewports and reading `getBoundingClientRect()`, it
 * measured **60x22** at EVERY one of them:
 *
 *     320x568   60x22   at 145,37
 *     375x667   60x22   at 173,37
 *     768x1024  60x22   at 353,37
 *     1024x768  60x22   at 537,37
 *     1440x900  60x22   at 745,37
 *
 * 22px is under the 24px minimum. It is not a box with something larger behind
 * it: a 1px-per-row `document.elementFromPoint` scan confirmed the browser
 * handed the button all 22 of its own rows, and walking to the nearest
 * interactive ancestor found none — the button IS the target. Meanwhile the pill
 * around it measures 47.2px tall, so the affordance is visibly larger than the
 * region you have to hit, which is the shape of the mistake rather than a
 * rounding detail.
 *
 * It is a phone finding that happens to also be true on a desktop, which is
 * part of why it survived: 1440px is not where anyone checks a touch target.
 *
 * ## WHAT THIS FILE CAN AND CANNOT SEE
 *
 * jsdom has no layout engine, so nothing here measures 22px, and no assertion
 * below pretends to. What it does pin is the set of facts that make the browser's
 * number come out at or above the minimum, and that a later edit cannot quietly
 * undo:
 *
 *   1. the control carries a `min-height` at or above 24px — read off the PARSED
 *      declaration, never off the raw sheet, so neither a comment nor a
 *      class-name mention can satisfy it;
 *   2. that height is on the BUTTON and not on the `h1` label, because the label
 *      clips its own overflow at the padding box and a taller line box there
 *      shaves descenders off the text — the #1916 defect, whose gate
 *      (`measure-agent-pill-glyphs-1916.mjs`) reads the same two selectors and
 *      would report a clipped `g` rather than a bigger button;
 *   3. the button is its own flex box, centred on its cross axis, so the extra
 *      room is target and not painted offset — without this the glyph could sit
 *      at the top of a taller box, and the target would grow while the text
 *      appeared not to;
 *   4. the label's own `line-height` is still `normal` and its `overflow` still
 *      `hidden`, i.e. this row did not undo #1916 on its way to a bigger target.
 *
 * The paint-time half — that the painted text does not move, that the badge stays
 * avatar-driven at 50px, and above all that the browser really hands the control
 * 24 rows of hit test — is in `scripts/measure-agent-pill-glyphs-1916.mjs`, which
 * runs the same DOM in Chromium. That harness is the only thing in the tree that
 * can fail if all four facts above hold and the layout is still wrong, and it is
 * the half that asserts on HIT ROWS rather than on a declared height: a
 * `min-height` a later rule cancels still reads 24px while the target stays 22.
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChatHeader } from '../ChatHeader'
import { declaration, readCssSource } from '../../../lib/__tests__/helpers/cssRules'

vi.mock('lucide-react', async () => {
  const actual = await vi.importActual<typeof import('lucide-react')>('lucide-react')
  const Stub = (props: Record<string, unknown>) => <svg data-stub {...props} />
  return {
    ...actual,
    Folder: (p: Record<string, unknown>) => (
      <Stub data-testid="folder-glyph" className="h-4 w-4" {...p} />
    ),
    Pencil: (p: Record<string, unknown>) => (
      <Stub data-testid="pencil-glyph" className="h-4 w-4" {...p} />
    ),
    PanelLeft: Stub,
    Settings: (p: Record<string, unknown>) => <svg {...p} />,
  }
})

const NAME = 'Operating Swarm (release)'

/** The control, and the label whose overflow clips it. */
const CONTROL = '.os-identity-btn'
const CLIP_LABEL = '.os-navbar-identity-label'

/** The minimum target, in CSS px. 24 is the figure the measurement is against. */
const MIN_TARGET_PX = 24

/**
 * A length in px, at the 16px root this stylesheet is authored for.
 *
 * Local rather than imported: the only other resolver in the tree is
 * file-scoped inside the #1947 toast suite, and a shared helper for one call
 * site would be a second thing to keep in step. `expect` inside the resolver is
 * deliberate — a value it cannot read must fail the test loudly rather than
 * return `NaN` and compare false against everything, which is how a broken
 * assertion reads as a passing one.
 */
function px(value: string): number {
  const trimmed = value.trim()
  const rem = /^([\d.]+)rem$/.exec(trimmed)
  if (rem) return Number(rem[1]) * 16
  const absolute = /^([\d.]+)px$/.exec(trimmed)
  expect(
    absolute,
    `"${trimmed}" is neither a rem nor a px length, so its size is unknown here — a percentage, a viewport unit or a calc() would make this comparison meaningless`,
  ).not.toBeNull()
  return Number(absolute![1])
}

function baseProps(over: Record<string, unknown> = {}) {
  return {
    AgentAvatar: (p: Record<string, unknown>) => <div data-testid="avatar" {...p} />,
    GroupAvatar: () => null,
    AuxActivityIndicator: () => null,
    ComputerControlStub: () => null,
    ThemeToggle: () => null,
    Settings: (p: Record<string, unknown>) => <svg {...p} />,
    Pencil: (p: Record<string, unknown>) => (
      <svg data-testid="pencil-glyph" className="h-4 w-4" {...p} />
    ),
    Folder: (p: Record<string, unknown>) => (
      <svg data-testid="folder-glyph" className="h-4 w-4" {...p} />
    ),
    PanelLeft: (p: Record<string, unknown>) => <svg {...p} />,
    OPEN_SETTINGS_EVENT: 'os:open-settings',
    roleCssClass: () => '',
    activeChatAgentId: 'codey',
    headerFaceAgentId: 'codey',
    selectedBlueprint: 'codey',
    selectedAgentName: NAME,
    selectedAgent: { id: 'codey', name: NAME, kind: 'api' },
    agentKind: 'api',
    showHeaderRole: false,
    allPaletteAgents: [{ id: 'codey', label: NAME, kind: 'api', provider: 'api' }],
    navbarCapabilities: {
      agents: { enabled: true, reason: '' },
      sessions: { enabled: false, reason: 'test' },
    },
    hideUnsupportedSessionPicker: true,
    auxTasks: [],
    requestAuxCancel: () => undefined,
    wsRef: { current: null },
    setSearchParams: () => undefined,
    setGenerationsOpen: () => undefined,
    openAgentEditor: () => undefined,
    navigateToPaletteAgent: () => undefined,
    workspaceFolderEditable: true,
    workspaceSubtitle: '',
    ...over,
  }
}

/** The measured control: the rename affordance in its resting, not editing, state. */
function renderBadge(over: Record<string, unknown> = {}) {
  return render(<ChatHeader {...(baseProps(over) as React.ComponentProps<typeof ChatHeader>)} />)
}

describe('the agent-rename control has a target at or above 24px', () => {
  it('renders the control the measurement was taken on', () => {
    // Every assertion below is about this element. If the fixture stops mounting
    // it — the pill went read-only, the name moved, the testid changed — the rest
    // of this file would pass while measuring nothing.
    renderBadge()
    const control = screen.getByTestId('os-identity-name')
    expect(control.tagName.toLowerCase()).toBe('button')
    expect(control).toHaveAccessibleName(`Rename ${NAME}`)
    // It lives inside the clipping label, which is where the height must NOT be
    // declared — see the next case.
    expect(control.closest(CLIP_LABEL)).not.toBeNull()
  })

  it('declares a min-height at or above 24px on the control itself', () => {
    // Read off the PARSED declaration. A substring needle over index.css would
    // pass on the comment documenting this change, and this file's whole subject
    // is a number the browser derived rather than a string in a stylesheet.
    const css = readCssSource()
    const minHeight = declaration(css, CONTROL, 'min-height')
    expect(
      minHeight,
      `the rename control declares no min-height; it measured 60x22 in a real browser at every viewport from 320 to 1440, and 22px is under the ${MIN_TARGET_PX}px minimum`,
    ).toBeTruthy()
    const resolved = px(minHeight as string)
    expect(
      resolved,
      `the rename control's min-height is ${resolved}px, under the ${MIN_TARGET_PX}px minimum the browser measured against`,
    ).toBeGreaterThanOrEqual(MIN_TARGET_PX)
  })

  it('keeps that height off the clipping label, so #1916 is not undone on the way', () => {
    // The label is `overflow: hidden`, and `overflow` clips at the PADDING box. A
    // taller line box there is precisely how the pre-#1916 badge shaved 2px off
    // the `g`'s tail — so growing the LABEL would trade a 22px target for a
    // clipped glyph, and the gate for that reads this same selector pair and
    // would report the clip rather than the target.
    const css = readCssSource()
    for (const prop of ['min-height', 'height']) {
      expect(
        declaration(css, CLIP_LABEL, prop),
        `.${CLIP_LABEL.slice(1)} declares ${prop}, so the extra target room would come out of the clip box that #1916 exists to protect`,
      ).toBeUndefined()
    }
    // And #1916's own two properties are untouched by this file's fix.
    expect(declaration(css, CLIP_LABEL, 'line-height')).toBe('normal')
    expect(declaration(css, CLIP_LABEL, 'overflow')).toBe('hidden')
  })

  it('makes the control its own flex box, so the extra room is target and not painted offset', () => {
    // Without this the glyph keeps its old position inside a taller box: the
    // target grows by 2px while the text visibly does not move with it, which
    // reads as a control that grew for no reason. `align-items: center` is what
    // keeps the painted text on the centre of the new box, and it is the reason
    // the change can be made without re-opening #1715's centring claim.
    const css = readCssSource()
    expect(declaration(css, CONTROL, 'display')).toBe('inline-flex')
    expect(declaration(css, CONTROL, 'align-items')).toBe('center')
  })

  it('does not shrink the badge to pay for the target', () => {
    // The badge's height is its 2.5rem avatar plus 0.25rem padding-block plus
    // 1px borders = 50px, and all four #1706 states measured that before the
    // fix. A `height` on the pill would make that a constant, which is the shape
    // #1916's gate fails on ("the badge is no longer avatar-driven").
    const css = readCssSource()
    for (const prop of ['height', 'max-height']) {
      expect(declaration(css, '.os-agent-pill', prop)).toBeUndefined()
    }
  })
})