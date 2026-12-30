/** The header opens workspace search or the selected remote provider roster. */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import {
  NAVBAR_AGENT_PICKER_MENU_TESTID,
  NAVBAR_AGENT_PICKER_TESTID,
} from '../../../components/NavbarAgentPicker'

function openMenu() {
  const control = screen.getByTestId(NAVBAR_AGENT_PICKER_TESTID)
  expect(control).toBeEnabled()
  fireEvent.click(control)
  return screen.getByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)
}

function listedIds(menu: HTMLElement): string[] {
  return within(menu)
    .queryAllByRole('option')
    .map((row) => (row.getAttribute('data-testid') ?? '').replace('os-navbar-agent-option-', ''))
}

const STAMPED_PALETTE = [
  { id: 'gpt-5', label: 'GPT-5', kind: 'api', provider: 'api:api' },
  { id: 'opencode-a', label: 'Opencode A', kind: 'cli', provider: 'cli:opencode' },
  { id: 'codex-a', label: 'Codex A', kind: 'cli', provider: 'cli:codex' },
  { id: 'hermes', label: 'Hermes', kind: 'remote', provider: 'remote:hermes' },
]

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
    activeChatAgentId: 'a1',
    selectedAgentName: 'Charles',
    selectedAgent: { id: 'a1', name: 'Charles' },
    setSearchParams: vi.fn(),
    setGenerationsOpen: vi.fn(),
    generationsOpen: false,
    openSettingsSheet: vi.fn(),
    auxTasks: [],
    requestAuxCancel: vi.fn(),
    wsRef: { current: null },
    cliQuery: { data: undefined },
    cliRemoteSession: null,
    isRemoteCapableCli: () => false,
    allPaletteAgents: STAMPED_PALETTE,
    navbarCapabilities: { agents: { enabled: true, reason: '' }, sessions: { enabled: true, reason: '' } },
    ...overrides,
  }
}

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(
    <ChatHeader {...(baseProps(overrides) as React.ComponentProps<typeof ChatHeader>)} />,
  )
}

describe('the navbar Agent picker honours the seat scope it is given', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [], data: [] }) }),
    )
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('lists only the active instance’s native catalogue', () => {
    renderHeader({
      isCliAgent: false,
      remoteFromUrl: 'desk-west',
      activeRemoteId: 'desk-west',
      nativeBotCatalogue: { remoteId: 'desk-west', state: 'ready', options: [
        { id: 'desk-1', label: 'West Desk' },
        { id: 'desk-2', label: 'West Desk 2' },
      ] },
      remoteNavbarAgents: [{ id: 'bad', label: 'Foreign row' }],
    })
    expect(listedIds(openMenu())).toEqual(['desk-1', 'desk-2'])
    expect(screen.queryByText('Foreign row')).not.toBeInTheDocument()
  })

  it('holds a previously selected instance’s list when the URL changes', () => {
    renderHeader({
      isCliAgent: false,
      remoteFromUrl: 'desk-east',
      activeRemoteId: 'desk-west',
      nativeBotCatalogue: { remoteId: 'desk-west', state: 'ready', options: [
        { id: 'desk-1', label: 'West Desk' },
        { id: 'desk-2', label: 'West Desk 2' },
      ] },
    })
    expect(screen.queryByTestId(NAVBAR_AGENT_PICKER_TESTID)).not.toBeInTheDocument()
  })

})