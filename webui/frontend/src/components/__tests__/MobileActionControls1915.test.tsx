/**
 * #1915 — the action controls, in the DOM: icon-only on a phone, named always.
 *
 * The stylesheet test proves there is a band that raises the tap target and
 * hides the visible label. It cannot see the thing that makes the change safe:
 * an icon-only button with no accessible name is a picture. So the half of the
 * contract that lives in the DOM is asserted here, against the real rendered
 * control rather than a fixture.
 *
 * On "icon-only", and what counts as a label
 * -----------------------------------------
 * A label counts as VISIBLE if it occupies box area. A label that is
 * `display: none` occupies none, which is what makes the button icon-only below
 * the breakpoint without renaming it. A test that treated any text node as a
 * label would forbid the correct implementation while passing a wrong one.
 *
 * On `display: none` and not `sr-only`
 * -----------------------------------
 * `sr-only` leaves the text IN the accessibility tree, clipped to a pixel. Inside
 * a button that already carries `aria-label`, that is the control being described
 * twice. `display: none` leaves exactly one name, and the name is the same string
 * at both tiers. So the label is display-none and the button owns the name — and
 * both halves are asserted, because swapping one for the other is the kind of
 * "simplification" that is invisible until someone turns on a screen reader.
 *
 * jsdom reports zero for every box, so the WIDTH of the hidden label cannot be
 * measured here. That half is in the real-renderer harness, which is the only
 * place it can be answered.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, within } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../../features/chat/ChatHeader'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => <span data-testid="avatar">{agentId}</span>,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    ConsumerPills: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: ({ className }: { className?: string }) => (
      <svg aria-hidden="true" data-testid="panel-left-glyph" className={className} />
    ),
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => <span data-testid="theme-toggle" />,
    activeChatAgentId: 'a1',
    headerFaceAgentId: 'a1',
    selectedBlueprint: 'a1',
    selectedAgentName: 'Charles',
    selectedAgent: { id: 'a1', name: 'Charles' },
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
    generationsOpen: false,
    cliRemoteSession: null,
    railOpen: false,
    railSide: 'left',
    narrow: false,
    isWorking: false,
    mobileHeaderHidden: false,
    openRail: vi.fn(),
    openSettingsSheet: vi.fn(),
    openAgentEditor: vi.fn(),
    navigateToPaletteAgent: vi.fn(),
    ...overrides,
  }
}

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(<ChatHeader {...(baseProps(overrides) as React.ComponentProps<typeof ChatHeader>)} />)
}

/**
 * The action controls, collected the way the measurement harness collects them:
 * the header's two clusters. The count is asserted in the first test so a
 * selector that matches nothing cannot make the rest vacuously true.
 */
function actionControls(container: HTMLElement): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>(
      '.os-chat-header__controls button, .os-chat-header__identity button',
    ),
  ]
}

describe('#1915 the chat header action controls', () => {
  it('mounts the controls the treatment is about, and says which', () => {
    const { container } = renderHeader({ narrow: true, railOpen: false })
    const controls = actionControls(container)
    expect(
      controls.length,
    ).toBeGreaterThan(0)
    const names = controls.map((c) => c.getAttribute('aria-label') ?? c.getAttribute('title'))
    expect(names, 'the settings gear is rail chrome, not a navbar control').not.toContain(
      'Open settings',
    )
    expect(names).toContain('Open agent list')
  })

  it('gives every icon-only control an accessible name', () => {
    const { container } = renderHeader({ narrow: true, railOpen: false })
    for (const control of actionControls(container)) {
      const name = control.getAttribute('aria-label') ?? control.getAttribute('title')
      expect(
        name && name.length > 1,
        `a control with no usable accessible name is a picture to a screen reader: ${control.outerHTML.slice(0, 140)}`,
      ).toBeTruthy()
    }
  })

  it('keeps the two Settings routes on DIFFERENT names', () => {
    // Settings itself left the navbar. The remaining header control that
    // reaches a settings-shaped destination is the seat editor, and it must
    // keep its own name so it cannot collide with the rail footer gear.
    const { container } = renderHeader({ narrow: true, railOpen: false })
    const names = actionControls(container)
      .map((c) => c.getAttribute('aria-label'))
      .filter((n): n is string => Boolean(n))
    expect(new Set(names).size, `two controls share a name: ${names.join(' | ')}`).toBe(names.length)
  })

  it('keeps remote configuration out of the mobile header', () => {
    const { container } = renderHeader({ showEmptyRemoteChrome: true })
    expect(within(container).queryByText('Add remote')).toBeNull()
    expect(within(container).queryByRole('combobox',{name:'Remote provider'})).toBeNull()
  })

  it('mounts every control the band enlarges inside a cluster the band targets', () => {
    // The stylesheet band raises `min-width`/`min-height` on
    // `.os-chat-header__controls`. A control that has to be enlarged but is
    // mounted outside that cluster would not be reached by it — and every CSS
    // assertion would still pass, because they assert the rule, not its reach.
    const { container } = renderHeader({ narrow: true, railOpen: false })
    expect(
      container.querySelectorAll('.os-chat-header__controls').length,
      'the header has no action cluster for the band to target',
    ).toBeGreaterThan(0)
    for (const control of actionControls(container)) {
      expect(
        control.closest('.os-chat-header__controls, .os-chat-header__identity'),
        `a control is mounted outside both header clusters: ${control.outerHTML.slice(0, 140)}`,
      ).not.toBeNull()
    }
  })

  it('keeps the phone-only glyph decorative, so it is never announced instead of the label', () => {
    const { container } = renderHeader({ narrow:true, railOpen:false })
    const button = within(container).getByRole('button',{name:'Open agent list'})
    const glyph = button.querySelector('svg')
    expect(glyph, 'the phone-only glyph did not render').not.toBeNull()
    expect(glyph!.getAttribute('aria-hidden')).toBe('true')
    expect(glyph!.getAttribute('aria-label')).toBeNull()
    expect(button.getAttribute('aria-label')).toBe('Open agent list')
  })
})
