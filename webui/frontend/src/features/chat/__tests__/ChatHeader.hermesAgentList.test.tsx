import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import {
  NAVBAR_AGENT_PICKER_MENU_TESTID,
  NAVBAR_AGENT_PICKER_TESTID,
} from '../../../components/NavbarAgentPicker'

/** The painted label of every row in the opened agent menu, best first. */
function menuLabels(): string[] {
  const menu = screen.getByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)
  return within(menu)
    .queryAllByRole('option')
    .map((row) => row.textContent ?? '')
}

function openMenu() {
  const control = screen.getByTestId(NAVBAR_AGENT_PICKER_TESTID)
  expect(control).toBeEnabled()
  fireEvent.click(control)
  return screen.getByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)
}

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: () => null,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    PanelLeft: () => null,
    Pencil: () => null,
    Folder: () => null,
    RemoteSessionSwitcher: () => null,
    Settings: () => null,
    ThemeToggle: () => null,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    activeChatAgentId: 'desk-west',
    activeRemoteId: 'desk-west',
    configuredRemoteRows: [{ id: 'desk-west', title: 'Desk West' }],
    selectedRemote: { id: 'desk-west', title: 'Desk West' },
    remoteFromUrl: 'desk-west',
    showEmptyRemoteChrome: true,
    showRemotesControl: true,
    setSearchParams: vi.fn(),
    setGenerationsOpen: vi.fn(),
    openSettingsSheet: vi.fn(),
    auxTasks: [],
    requestAuxCancel: vi.fn(),
    wsRef: { current: null },
    ...overrides,
  }
}

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(
    <ChatHeader {...(baseProps(overrides) as React.ComponentProps<typeof ChatHeader>)} />,
  )
}

describe('scope and labels of the native bot picker', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [] }) }))
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('keeps local bot labels and excludes a global workspace item from browsing and search', () => {
    renderHeader({
      nativeBotCatalogue: { remoteId: 'desk-west', state: 'ready', options: [
        { id: 'nightly', label: 'Nightly' },
        { id: 'planner', label: 'Desk Planner' },
      ] },
      allPaletteAgents: [{ id: 'claude', label: 'Claude', kind: 'cli' }],
    })
    openMenu()
    expect(menuLabels()).toEqual(['Nightly', 'Desk Planner'])
    fireEvent.change(screen.getByTestId('os-navbar-agent-picker-search'), {
      target: { value: 'claude' },
    })
    expect(screen.getByText('No matching agents')).toBeInTheDocument()
  })
})
