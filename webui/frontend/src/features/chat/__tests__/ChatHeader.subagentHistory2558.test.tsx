import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { ChatHeader } from '../ChatHeader'
import { revealNavbarTools } from '../../../lib/__tests__/helpers/navbarTools'
import { viewportTierFromWidth } from '../../../lib/responsivePrefs'

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  })
  document.documentElement.setAttribute('data-viewport', viewportTierFromWidth(width))
  window.dispatchEvent(new Event('resize'))
}

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: () => <span data-testid="avatar" />,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: () => <span data-testid="panel-left-glyph" />,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => <span data-testid="theme-toggle" />,
    activeChatAgentId: 'a1',
    selectedAgentName: 'Charles',
    selectedAgent: { id: 'a1', name: 'Charles' },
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
    generationsOpen: false,
    cliRemoteSession: null,
    openAgentEditor: vi.fn(),
    openRail: vi.fn(),
    openSettingsSheet: vi.fn(),
    openTeamEditor: vi.fn(),
    ...overrides,
  }
}

function toolbarButtons() {
  const tools = screen.getByRole('toolbar', { name: 'Chat tools' })
  return within(tools).queryAllByRole('button')
}

describe('ChatHeader has no Subagents navbar control (#2558)', () => {
  afterEach(() => {
    setViewportWidth(1280)
  })

  it('keeps workspace bot search out of the desktop toolbar', () => {
    setViewportWidth(1280)
    render(<ChatHeader {...(baseProps() as React.ComponentProps<typeof ChatHeader>)} />)
    expect(screen.queryByTestId('os-navbar-subagents-btn')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Subagents' })).toBeNull()
    expect(toolbarButtons()).toHaveLength(0)
    expect(screen.queryByTestId('os-navbar-edit-seat-btn')).toBeNull()
  })

  it('keeps phone controls visible without a hamburger', () => {
    setViewportWidth(390)
    render(<ChatHeader {...(baseProps() as React.ComponentProps<typeof ChatHeader>)} />)
    expect(screen.queryByTestId('os-navbar-tools-toggle')).toBeNull()
    expect(screen.getByTestId('os-navbar-tools-panel')).toBeVisible()
    revealNavbarTools()
    expect(screen.queryByTestId('os-navbar-subagents-btn')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Subagents' })).toBeNull()
    expect(toolbarButtons()).toHaveLength(0)
  })

  it('keeps the avatar accessible without expanding mobile tools', () => {
    setViewportWidth(320)
    render(<ChatHeader {...(baseProps() as React.ComponentProps<typeof ChatHeader>)} />)
    expect(screen.getByTestId('os-navbar-tools-panel')).toBeVisible()
    expect(screen.getByTestId('header-avatar-generations')).toBeVisible()
  })
})
