/**
 * Navbar declutter: the chrome must stop repeating what the identity pill
 * already says, and the controls that survive must each have one home.
 *
 * Three claims are pinned here.
 *
 * 1. No duplicate `Configure <seat>` title. The pill already names the seat, so
 *    a second copy of the same words beside it is noise that also implies a
 *    dedicated configure page exists. A misconfiguration cue may survive as a
 *    compact icon whose full explanation lives on its tooltip — never as a
 *    visible title string.
 * 2. The top-right navbar carries a dials control that opens the SAME editor the
 *    identity pill's pencil opens. Two glyphs, one destination: a second
 *    "config" that opens something else is the competing-config trap.
 * 3. Settings is rail chrome only. The navbar never carries a gear — not on
 *    phone, tablet or desktop, and not when the rail is a closed drawer. The
 *    side pane keeps the entry on every tier.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import { revealNavbarTools } from '../../../lib/__tests__/helpers/navbarTools'
import { NAVBAR_AGENT_PICKER_TESTID } from '../../../components/NavbarAgentPicker'

const REMEDY_TESTID = 'os-navbar-agent-picker-remedy'
const DIALS_TESTID = 'os-navbar-edit-seat-btn'

/** Every place a visible or announced string could still say "Configure …". */
function configureMentions(root: ParentNode): string[] {
  const found: string[] = []
  for (const el of Array.from(root.querySelectorAll('*'))) {
    for (const attr of ['aria-label', 'title', 'data-tip', 'data-label']) {
      const value = (el.getAttribute(attr) ?? '').trim()
      if (/^configure\b/i.test(value)) found.push(`${el.tagName.toLowerCase()}[${attr}]="${value}"`)
    }
  }
  return found
}

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => (
      <span data-testid="avatar">{agentId}</span>
    ),
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => <button type="button" aria-label="Computer control" />,
    GroupAvatar: () => <span data-testid="group-avatar" />,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: () => <span data-testid="panel-left-glyph" />,
    ThemeToggle: () => <span data-testid="theme-toggle" />,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    activeChatAgentId: 'codey',
    selectedBlueprint: 'codey',
    selectedAgentName: 'Codey',
    selectedAgent: { id: 'codey', name: 'Codey' },
    headerFaceAgentId: 'codey',
    activeRemoteId: null,
    configuredRemoteRows: [],
    selectedRemote: null,
    remoteNavbarAgents: [],
    remoteAgentWarning: '',
    showEmptyRemoteChrome: false,
    showRemotesControl: false,
    setSearchParams: vi.fn(),
    setGenerationsOpen: vi.fn(),
    openAgentEditor: vi.fn(),
    openTeamEditor: vi.fn(),
    openSettingsSheet: vi.fn(),
    auxTasks: [],
    requestAuxCancel: vi.fn(),
    wsRef: { current: null },
    // A seat with no session history must stay free of placeholder controls.
    navbarCapabilities: {
      agents: { enabled: true, reason: '' },
      sessions: { enabled: false, reason: 'This seat keeps no session history' },
    },
    ...overrides,
  }
}

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(
    <ChatHeader {...(baseProps(overrides) as React.ComponentProps<typeof ChatHeader>)} />,
  )
}

function navbarBand(): HTMLElement {
  const band = document.querySelector('header.os-chat-header')
  if (!band) throw new Error('navbar band missing')
  return band as HTMLElement
}

describe('the navbar does not repeat the identity pill', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('renders no Configure <seat> title anywhere in the chrome', () => {
    const { container } = renderHeader()
    expect(configureMentions(container)).toEqual([])
    expect(container.textContent ?? '').not.toMatch(/\bConfigure\b/)
  })

  it('omits agent controls and duplicated titles when Hermes has no native bot catalogue', () => {
    const { container } = renderHeader({
      activeRemoteId: 'hermes',
      configuredRemoteRows: [{ id: 'hermes', title: 'Hermes' }],
      selectedRemote: { id: 'hermes', title: 'Hermes' },
      remoteFromUrl: 'hermes',
      showRemotesControl: true,
    })
    expect(screen.queryByTestId(NAVBAR_AGENT_PICKER_TESTID)).toBeNull()
    expect(screen.queryByTestId(REMEDY_TESTID)).toBeNull()
    expect(configureMentions(container)).toEqual([])
  })
})

describe('the top-right navbar owns a dials control for the seat editor', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    localStorage.clear()
  })
  it('keeps the avatar accessible with one editor destination', () => {
    const openAgentSettings = vi.fn()
    renderHeader({openAgentSettings})
    const avatar = screen.getByTestId('header-avatar-generations')
    avatar.focus()
    expect(avatar).toHaveFocus()
    fireEvent.click(avatar)
    expect(openAgentSettings).toHaveBeenCalledTimes(1)
  })

  it('opens selected settings from the pencil without launching the global editor', () => {
    const openAgentSettings = vi.fn()
    const openAgentEditor = vi.fn()
    renderHeader({openAgentSettings,openAgentEditor})
    fireEvent.click(screen.getByTestId('os-agent-pill-edit'))
    expect(openAgentSettings).toHaveBeenCalledOnce()
    expect(openAgentEditor).not.toHaveBeenCalled()
  })

  it('offers nothing to edit on a seat with no agent behind it', () => {
    renderHeader({ selectedBlueprint: '', headerFaceAgentId: '' })
    expect(
      within(navbarBand()).queryByRole('button', { name: 'Edit agent settings' }),
    ).toBeNull()
    expect(screen.queryByTestId(DIALS_TESTID)).toBeNull()
  })

  it('keeps session history in the header and moves computer and theme into Preferences', () => {
    renderHeader({
      isApiAgent: true,
      ApiSessionSwitcher: () => <button type="button" aria-label="Session history" />,
      navbarCapabilities: { sessions: { enabled: true, reason: '' } },
    })
    revealNavbarTools()
    const band = navbarBand()
    expect(within(band).getByRole('button', { name: 'Session history' })).toBeEnabled()
    expect(within(band).queryByRole('button', {name:'Computer control'})).toBeNull()
    expect(within(band).queryByTestId('theme-toggle')).toBeNull()
  })
})

describe('Settings is rail chrome on every viewport and rail state', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    localStorage.clear()
  })

  it.each([
    [360, true, false],
    [360, true, true],
    [390, true, false],
    [390, true, true],
    [768, true, false],
    [768, true, true],
    [1280, false, true],
    [1280, false, false],
    [1920, false, true],
    [1920, false, false],
  ] as const)(
    'at %ipx with narrow=%s railOpen=%s the navbar has no settings cog',
    (width, narrow, railOpen) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      renderHeader({ narrow, railOpen })
      revealNavbarTools()
      expect(screen.queryByTestId('os-navbar-settings-btn')).toBeNull()
      expect(
        within(navbarBand()).queryByRole('button', { name: 'Open settings' }),
      ).not.toBeInTheDocument()
    },
  )

  it('keeps the tablet and desktop expanded toolbars on the same names', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 768 })
    const tablet = renderHeader({ narrow: true, railOpen: false })
    const tabletNames = within(navbarBand())
      .getByRole('toolbar', { name: 'Chat tools' })
      .querySelectorAll('button, [role="button"]')
    const tabletSet = Array.from(tabletNames).map(
      (el) => el.getAttribute('aria-label') || el.getAttribute('data-testid') || '',
    )
    tablet.unmount()

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    renderHeader({ narrow: false, railOpen: true })
    const desktopNames = within(navbarBand())
      .getByRole('toolbar', { name: 'Chat tools' })
      .querySelectorAll('button, [role="button"]')
    const desktopSet = Array.from(desktopNames).map(
      (el) => el.getAttribute('aria-label') || el.getAttribute('data-testid') || '',
    )
    expect(tabletSet).toEqual(desktopSet)
    expect(tabletSet).not.toContain('Open settings')
    expect(desktopSet).not.toContain('Open settings')
  })
})
