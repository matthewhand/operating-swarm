/**
 * #1879 — the floating agent badge floats ABOVE the navbar, and everything that
 * made it work while it was INSIDE the navbar has to keep working.
 *
 * The CSS half of this change is in `FloatingPillAboveNavbar1879.test.ts` (the
 * levels, the geometry, the clipping, the theme and motion guards). This file
 * is the half jsdom can answer and the stylesheet cannot: where the badge sits
 * in the DOM relative to the navbar band, what still answers a click, whether
 * it still names the right seat, and whether the keyboard can still get to it.
 *
 * The structural claim is the load-bearing one. `.os-chat-header` is
 * `position: relative; z-index: 30` over a `backdrop-filter`, so it is a
 * stacking context, and a descendant's `z-index` never leaves one — which is
 * exactly why a badge inside it could hang below the navbar and never float
 * over it. No value in `index.css` can fix that; the badge has to be a sibling.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => <span data-testid="avatar">{agentId}</span>,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: ({ members }: { members: Array<{ id: string }> }) => (
      <span data-testid="group-avatar">{members.map((member) => member.id).join(',')}</span>
    ),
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
    ...overrides,
  }
}

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(
    <ChatHeader {...(baseProps(overrides) as React.ComponentProps<typeof ChatHeader>)} />,
  )
}

function stubProfileFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ profiles: [], data: [] }),
    }),
  )
}

/** Every element in the header layer that a keyboard can reach, in DOM order. */
function focusablesIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button, input:not([type="hidden"]), select, textarea, [tabindex]',
    ),
  ).filter((el) => el.getAttribute('tabindex') !== '-1' && !el.hasAttribute('disabled'))
}

beforeEach(() => stubProfileFetch())
afterEach(() => vi.unstubAllGlobals())

describe('#1879 the badge is a peer of the navbar band, not inside it', () => {
  it('sits beside the band inside a shared layer, and outside the band itself', () => {
    const { container } = renderHeader()
    const band = container.querySelector('header.os-chat-header')!
    const layer = container.querySelector('.os-chat-header__layer')!
    const badge = screen.getByTestId('selected-agent-header')

    expect(layer).toBeTruthy()
    expect(badge.parentElement).toBe(layer)
    expect(layer.contains(band)).toBe(true)
    expect(layer.contains(badge)).toBe(true)
    // The one assertion the whole change exists for. While the badge was inside
    // the band it was in the band's stacking context and could not paint over it
    // at any z-index.
    expect(band.contains(badge), 'the badge must not be inside the navbar band').toBe(false)
  })

  it('leaves the band exactly one landmark with the children it had', () => {
    const { container } = renderHeader()
    // One `banner`, not two: the badge's sibling must not become a landmark of
    // its own, and the band's own children must not have moved.
    expect(screen.getAllByRole('banner')).toHaveLength(1)
    const band = container.querySelector('header.os-chat-header')!
    expect(band.querySelector('.os-chat-header__identity')).toBeTruthy()
    expect(band.querySelector('.os-chat-header__controls')).toBeTruthy()
    expect(band.querySelector('[role="toolbar"]')).toBeTruthy()
  })

  it('retracts the badge with the band, on the same signal', () => {
    const { container, rerender } = renderHeader({ mobileHeaderHidden: true })
    const band = container.querySelector('header.os-chat-header')!
    const badge = screen.getByTestId('selected-agent-header')
    // The band's own retraction is #1676-era behaviour and must not change.
    expect(band).toHaveClass('os-chat-header--hidden')
    expect(band).toHaveAttribute('data-mobile-hidden', 'true')
    // The badge's is new. Without it the navbar would slide away on a phone
    // scroll and leave the badge floating over the transcript with nothing
    // under it — which is the state this issue is about.
    expect(badge).toHaveClass('os-agent-pill--retracted')
    // Retracted, not re-homed: it still names the seat it was showing.
    expect(badge).toHaveAttribute('data-seat', 'api:codey')

    rerender(
      <ChatHeader
        {...(baseProps({ mobileHeaderHidden: false }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(screen.getByTestId('selected-agent-header')).not.toHaveClass(
      'os-agent-pill--retracted',
    )
    expect(container.querySelector('header.os-chat-header')).not.toHaveClass(
      'os-chat-header--hidden',
    )
  })
})

describe('#1879 every handler the badge had still fires, on the same target', () => {
  it('opens the one config pane from the badge surface, for the seat it names', () => {
    renderHeader({ selectedBlueprint: 'codey', selectedAgentName: 'Codey' })
    fireEvent.click(screen.getByTestId('selected-agent-header'))
    expect(screen.getAllByTestId('agent-config-sidepane')).toHaveLength(1)
    expect(screen.getByTestId('agent-config-name-input')).toHaveValue('Codey')
  })

  it('routes the avatar right-click to the agent editor for the right seat', () => {
    // The context-menu handler is the one that carries an argument, so it is the
    // one that shows whether the event still lands on the control it belonged
    // to after the badge left the band.
    const openAgentEditor = vi.fn()
    renderHeader({
      selectedBlueprint: 'general-assistant',
      selectedAgentName: 'Charles',
      openAgentEditor,
    })
    const avatar = screen.getByTestId('header-avatar-generations')
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    avatar.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(openAgentEditor).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'general-assistant', agentName: 'Charles' }),
    )
    // And it is the editor, not the config pane — the two routes must not blur.
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
  })

  it('keeps a left-click on the avatar opening the pane and nothing else', () => {
    const openAgentEditor = vi.fn()
    renderHeader({ selectedBlueprint: 'codey', openAgentEditor })
    fireEvent.click(screen.getByTestId('header-avatar-generations'))
    // stopPropagation still holds with the badge outside the band: the badge's
    // own handler must not also run, or the sheet would remount and drop focus.
    expect(screen.getAllByTestId('agent-config-sidepane')).toHaveLength(1)
    expect(openAgentEditor).not.toHaveBeenCalled()
  })

  it('pencil opens the editor without a folder shortcut', () => {
    const openAgentEditor = vi.fn()
    const openWorkspacePicker = vi.fn()
    renderHeader({
      selectedBlueprint: 'codey',
      openAgentEditor,
      openWorkspacePicker,
      // The folder affordance is offered only for a seat that HAS a working
      // folder to pick, so the prop is what turns the control on.
      workspaceFolderPickerSeat: true,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Edit agent' }))
    expect(openAgentEditor).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: 'codey' }),
    )
    expect(screen.queryByTestId('agent-config-sidepane'), 'the pencil is not the pane').toBeNull()

    expect(openAgentEditor).toHaveBeenCalledTimes(1)
    expect(openWorkspacePicker).not.toHaveBeenCalled()
    expect(screen.queryByTestId('os-navbar-workspace-subtitle-unset')).toBeNull()
  })

  it('keeps click-to-rename on the name, inside the badge', () => {
    renderHeader({ selectedBlueprint: 'codey' })
    fireEvent.click(screen.getByTestId('os-identity-name'))
    expect(screen.getByTestId('os-identity-name-input')).toBeInTheDocument()
    // The inline field is not a route to the config sheet.
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
  })

  it('routes a team seat to the team editor from the channel name', () => {
    const openTeamEditor = vi.fn()
    renderHeader({
      teamFromUrl: 'demo-team',
      selectedBlueprint: '',
      selectedAgentName: 'Demo Team',
      selectedTeam: { id: 'demo-team', name: 'Demo Team', members: [] },
      openTeamEditor,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Demo Team' }))
    expect(openTeamEditor).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: 'demo-team', teamName: 'Demo Team' }),
    )
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
  })

  it('keeps the no-seat badge an inert placeholder, still in the layer', () => {
    const { container } = renderHeader({
      selectedBlueprint: '',
      headerFaceAgentId: '',
      selectedAgent: null,
      selectedAgentName: '',
    })
    const badge = screen.getByTestId('selected-agent-header')
    expect(badge).toHaveAttribute('data-empty', 'true')
    expect(badge).toHaveAttribute('aria-disabled', 'true')
    expect(badge).toHaveAttribute('data-pill-action', 'none')
    expect(screen.getByTestId('os-agent-pill-placeholder')).toBeInTheDocument()
    fireEvent.click(badge)
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
    // It floats in the same place as a live badge — the layer did not grow a
    // second box for the empty case.
    expect(container.querySelectorAll('.os-agent-pill')).toHaveLength(1)
  })
})

describe('#1879 the floating badge does not swallow the navbar', () => {
  it('keeps every navbar control inside the band and outside the badge', () => {
    const { container } = renderHeader()
    const band = container.querySelector('header.os-chat-header')!
    const badge = screen.getByTestId('selected-agent-header')
    const controls = band.querySelector('.os-chat-header__controls')!
    expect(badge.contains(controls)).toBe(false)
    // Nothing inside the controls cluster is inside the badge, and nothing in
    // the badge is inside the controls cluster: a badge that now overlaps the
    // band must not have swallowed any of it into its own hit area.
    for (const control of focusablesIn(controls)) {
      expect(badge.contains(control)).toBe(false)
    }
    expect(screen.queryByTestId('theme-toggle')).toBeNull()
    // The seat editor moved into the band's toolbar as an always-visible dials
    // control (the pill's pencil is the hover-reveal twin of the same editor).
    // Settings left the navbar entirely for the rail footer.
    const toolsToggle = screen.queryByRole('button', { name: 'Navbar buttons' })
    if (toolsToggle) fireEvent.click(toolsToggle)
    expect(screen.getByTestId('os-agent-pill-edit')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open settings' })).toBeNull()
  })

  it('leaves a click on a navbar control with the navbar, not the badge', () => {
    const openSettingsSheet = vi.fn()
    const openRail = vi.fn()
    const { container } = renderHeader({ openSettingsSheet, openRail, narrow: true })

    // The dials control is in the band's toolbar. With the badge no longer its
    // ancestor, the click cannot bubble up into the badge's editor handler —
    // which is the whole risk of moving a badge on top of the navbar.
    const toolsToggle = screen.queryByRole('button', { name: 'Navbar buttons' })
    if (toolsToggle) fireEvent.click(toolsToggle)
    fireEvent.click(screen.getByTestId('os-agent-pill-edit'))
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()

    // …and the band's left lead slot still opens the rail.
    const lead = container.querySelector('.os-chat-header__identity')!
    expect(lead.contains(screen.getByRole('button', { name: 'Open agent list' }))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Open agent list' }))
    expect(openRail).toHaveBeenCalled()
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
  })
})

describe('#1879 the floating badge still names the seat it belongs to', () => {
  it('carries one badge, and it re-reads the foreground seat on every change', () => {
    const { container, rerender } = renderHeader({
      selectedBlueprint: 'codey',
      selectedAgentName: 'Codey',
      headerFaceAgentId: 'codey',
    })
    const badge = () => screen.getByTestId('selected-agent-header')
    const layer = () => container.querySelector('.os-chat-header__layer')!

    expect(badge()).toHaveTextContent('Codey')
    expect(badge()).toHaveAttribute('data-seat', 'api:codey')
    expect(screen.getByTestId('avatar')).toHaveTextContent('codey')
    // One badge in one layer. A badge that floats above the navbar and drifts
    // onto a neighbouring seat would show up here first: two badges, or one
    // outside the pane's own header layer.
    expect(layer().querySelectorAll('.os-agent-pill')).toHaveLength(1)

    rerender(
      <ChatHeader
        {...(baseProps({
          selectedBlueprint: 'scout',
          selectedAgentName: 'Scout',
          headerFaceAgentId: 'scout',
          selectedAgent: { id: 'scout', name: 'Scout' },
          activeChatAgentId: 'scout',
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(badge()).toHaveTextContent('Scout')
    expect(badge()).toHaveAttribute('data-seat', 'api:scout')
    expect(screen.getByTestId('avatar')).toHaveTextContent('scout')
    expect(badge()).not.toHaveTextContent('Codey')
    expect(layer().querySelectorAll('.os-agent-pill')).toHaveLength(1)
    // …and it is still the same element, re-pointed, not a replacement that
    // left the previous seat's badge behind.
    expect(badge().parentElement).toBe(layer())
  })

  it('keeps the badge inside the chat pane, where a viewport-fixed badge could not', () => {
    // The badge is a plain descendant of the pane's own header layer. That is
    // what keeps it aligned with the pane when the rail is resized or collapsed
    // and what stops a fixed badge ending up centred on the viewport — over the
    // rail, or over the wrong seat.
    const { container } = renderHeader()
    const badge = screen.getByTestId('selected-agent-header')
    expect(container.contains(badge)).toBe(true)
    expect(badge.closest('.os-chat-header__layer')).toBeTruthy()
    expect(document.body.lastElementChild, 'the badge is not portalled out').not.toBe(badge)
  })
})

describe('#1879 the floating badge is still reachable by keyboard', () => {
  it('puts the badge before the navbar controls in the tab order', () => {
    // Mounted before the band in the DOM, so its controls keep the early
    // position they had while it was the band's second child — the badge is the
    // pane's primary identity, and it is the thing a keyboard user reaches
    // first when the chrome loads.
    const { container } = renderHeader({ narrow: true })
    const layer = container.querySelector('.os-chat-header__layer')!
    const badge = screen.getByTestId('selected-agent-header')
    const band = container.querySelector('header.os-chat-header')!

    const order = focusablesIn(layer)
    expect(order.length).toBeGreaterThan(3)
    const badgeControls = focusablesIn(badge)
    const bandControls = focusablesIn(band)
    expect(badgeControls.length).toBeGreaterThan(0)
    expect(bandControls.length).toBeGreaterThan(0)

    const lastBadgeIndex = Math.max(...badgeControls.map((el) => order.indexOf(el)))
    const firstBandIndex = Math.min(...bandControls.map((el) => order.indexOf(el)))
    expect(lastBadgeIndex, 'every badge control precedes every navbar control').toBeLessThan(
      firstBandIndex,
    )
    // No badge control was made unreachable to get there.
    expect(order).toContain(badgeControls[0])
    expect(screen.getByTestId('header-avatar-generations')).not.toHaveAttribute('tabindex')
  })

  it('focuses a badge control, so the ring it draws has somewhere to go', () => {
    renderHeader()
    const avatar = screen.getByTestId('header-avatar-generations')
    // The ring itself is a box-shadow painted outside the button's border box,
    // so whether it survives depends on nothing clipping the layer between the
    // button and the pane — asserted from the stylesheet in the sibling file.
    // What jsdom can answer is that focus lands on the control at all.
    avatar.focus()
    expect(document.activeElement).toBe(avatar)
    expect(avatar.closest('.os-chat-header__layer')).toBeTruthy()
    // `:focus-within` is what the sheet hangs the badge's own border on, and it
    // needs a focused DESCENDANT — which is only true while the badge is an
    // ancestor of its controls.
    expect(avatar.closest('.os-agent-pill')).toBeTruthy()
  })
})