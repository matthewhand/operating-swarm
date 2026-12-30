/**
 * #1916 — the floating badge's text rows must not clip a letter descender.
 *
 * ## The condition, and why an earlier probe missed it
 *
 * The badge's name is a `<button class="os-identity-btn">` inside
 * `.os-navbar-identity-label`. The button is `overflow: visible`; the clip belongs
 * to its parent `h1`, which is `overflow: hidden`. So a probe that samples
 * thirteen badge/pill/`kbd` surfaces and reports "all `overflow-y: visible`, worst
 * case 1.28px of bottom slack" measured a real property of the wrong box.
 *
 * The second half is subtler. `overflow: hidden` clips at the PADDING box, and
 * the label's line box was one em tall (`line-height: 1`), so the clip amount
 * depends only on the LINE BOX and never on the string. "Ana" leaves 2px of
 * genuine slack; "Operating" loses 2px, in the same box. A sample of easy names
 * reads clean.
 *
 * Measured in real Chromium against the built stylesheet: 2 of the `g`'s 4px of
 * tail cut at the badge's own 1rem label, 1px at 0.875rem, 3px at 1.5rem, in both
 * schemes. That is `scripts/measure-agent-pill-glyphs-1916.mjs`, which is the
 * half of the claim jsdom cannot reach — it has no font metrics and no layout.
 *
 * ## What this file adds
 *
 * The DOM half of the fix, and the stylesheet reads that say why a rem value
 * could not have been the answer. jsdom cannot measure a glyph, so these are the
 * properties the measurement depends on: the label clips its own overflow, it is
 * painted in the operator's runtime font rather than a pinned one, and #1715's
 * centring pair is intact so the taller line box stays centred.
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
    Settings: Stub,
  }
})

/** The reported label: a `g` in "Operating" and a `p` in the parenthesised half. */
const REPORTED_NAME = 'Operating Swarm (release)'

/** The two badge rows that clip their own overflow. */
const CLIPPING_ROWS = [
  { selector: '.os-navbar-identity-label', row: 'the name' },
  { selector: '.os-navbar-identity-subtitle', row: 'the bottom label' },
]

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
    selectedAgentName: REPORTED_NAME,
    selectedAgent: { id: 'codey', name: REPORTED_NAME, kind: 'api' },
    agentKind: 'api',
    showHeaderRole: false,
    allPaletteAgents: [{ id: 'codey', label: REPORTED_NAME, kind: 'api', provider: 'api' }],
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

function renderBadge(over: Record<string, unknown> = {}) {
  return render(
    <ChatHeader {...(baseProps(over) as React.ComponentProps<typeof ChatHeader>)} />,
  )
}

/* ── 1. the fix ───────────────────────────────────────────────────────── */

describe('#1916 a clipping badge row does not shrink its line box below the font', () => {
  it.each(CLIPPING_ROWS)('$row takes the font’s own line box', ({ selector }) => {
    // `overflow: hidden` clips at the PADDING box, so this element's own box is a
    // clip box. A line box shorter than the font's ascent+descent shaves the
    // descenders off the bottom of it — measured, 2px of the `g`'s 4px tail at
    // 1rem. `normal` is the only value that is right for a font the operator
    // chooses at runtime.
    const css = readCssSource()
    expect(declaration(css, selector, 'line-height')).toBe('normal')
  })

  it.each(CLIPPING_ROWS)('$row keeps its clip — the fix is a line box, not a removed clip', ({ selector }) => {
    // Removing the clip would silence the defect and take the horizontal
    // truncation with it: the #678 fade mask paints inside it, and the identity
    // observer decides whether to fade by comparing `scrollWidth` with
    // `clientWidth`, which is a scroll-port measurement and means nothing once
    // the element stops being a scroll container.
    const css = readCssSource()
    expect(declaration(css, selector, 'overflow')).toBe('hidden')
  })

  it('no row pins a font family, so no row can know how tall its own line is', () => {
    // This is why the fix is `normal` and not a rem value. `--os-font-family` is
    // the operator's runtime choice (six presets, or a stack they type), so the
    // room a descender needs belongs to the font. If a row ever declared a family
    // of its own, a numeric line-height could be correct for it and this
    // reasoning would stop applying — which is when it should be revisited.
    const css = readCssSource()
    const stack = declaration(css, ':root', '--os-font-family')
    expect(stack).toBeTruthy()
    // A STACK, not one family: the resolved face is host-dependent, which is the
    // whole reason no rem value can be right for it.
    expect(stack).toContain(',')
    for (const { selector } of CLIPPING_ROWS) {
      expect(declaration(css, selector, 'font-family')).toBeUndefined()
    }
  })
})

/* ── 2. #1715's centring survives ─────────────────────────────────────── */

describe('#1916 the taller line box stays centred in the badge', () => {
  it('the label is content-sized in a centred, stretched column', () => {
    // #1715's fix was these two properties, not the line box. A line box at the
    // font's own height is centred by the column, and a content-sized label
    // cannot be the stretched box #1715 was about.
    const css = readCssSource()
    const inCard = (prop: string) =>
      declaration(css, '.os-navbar-identity-card .os-navbar-identity-label', prop)
    expect(inCard('flex')).toBe('0 1 auto')
    expect(inCard('width')).toBe('100%')
    expect(declaration(css, '.os-navbar-identity-text', 'display')).toBe('flex')
    expect(declaration(css, '.os-navbar-identity-text', 'flex-direction')).toBe('column')
    expect(declaration(css, '.os-navbar-identity-text', 'justify-content')).toBe('center')
    expect(declaration(css, '.os-navbar-identity-text', 'align-self')).toBe('stretch')
  })

  it('the badge is still avatar-driven, so a taller line box costs no height', () => {
    // The badge's height is its 2.5rem avatar button plus 0.25rem padding-block
    // plus 1px borders = 50px, and every state of the two-row matrix measured
    // the same 50px before and after. That is a property of the badge being
    // content-sized, so it is asserted.
    const css = readCssSource()
    for (const prop of ['height', 'min-height', 'max-height']) {
      expect(declaration(css, '.os-agent-pill', prop)).toBeUndefined()
    }
  })
})

/* ── 3. the DOM half ──────────────────────────────────────────────────── */

describe('#1916 the badge still renders the whole name', () => {
  it('renders the label with the reported name as one unbroken text node', () => {
    // A glyph cut is a PAINTING decision: the text itself must be whole, or the
    // fix would have been to shorten the name, which is not a fix. The label is
    // the `h1`, which is the element the measurement calls the clip box.
    renderBadge()
    const label = screen.getByRole('heading', { level: 1 })
    expect(label.className.split(/\s+/)).toContain('os-navbar-identity-label')
    const name = screen.getByTestId('os-identity-name')
    expect(name.textContent).toBe(REPORTED_NAME)
    expect(name.childNodes).toHaveLength(1)
    expect(name.querySelector('br, wbr')).toBeNull()
    // And it is reachable as text, not only as ink. The control's own accessible
    // name is the "Rename …" affordance, so the whole seat name is asserted to be
    // IN it rather than equal to it.
    expect(name).toHaveAccessibleName(expect.stringContaining(REPORTED_NAME) as unknown as string)
    expect(label.textContent).toBe(REPORTED_NAME)
  })

  it('keeps the name reachable for a name that also overflows the pill', () => {
    // The horizontal cut and the vertical clip are the same box. If the name is
    // clipped horizontally it must still be readable somewhere — the pill's own
    // accessible name is that somewhere, and a descender cut must not have cost
    // it.
    renderBadge()
    const pill = screen.getByTestId('selected-agent-header')
    expect(pill.getAttribute('aria-label') || '').toContain(REPORTED_NAME)
  })

  it('retains the one-line contract without putting paths in the pill', () => {
    // The two rows were clipped by the same mechanism and are fixed by the same
    // declaration; keeping them on one rule is what stops the second from
    // drifting back to a numeric line-height. A bound working folder is what
    // mounts the second row.
    renderBadge({
      workspaceSubtitle: '/srv/operating-swarm — branch: main',
      workspaceSubtitleDisplay: '/srv/operating-swarm — branch: main',
    })
    expect(screen.queryByTestId('os-navbar-workspace-subtitle')).toBeNull()
    const css = readCssSource()
    expect(declaration(css, '.os-navbar-identity-subtitle', 'line-height')).toBe('normal')
    expect(declaration(css, '.os-navbar-identity-label', 'line-height')).toBe(
      declaration(css, '.os-navbar-identity-subtitle', 'line-height'),
    )
  })
})
