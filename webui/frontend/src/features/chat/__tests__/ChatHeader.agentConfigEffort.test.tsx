/**
 * Effort reaches the operator through agent config, because the composer
 * control is provider-only (REQ-866).
 *
 * The header is the only caller that opens that pane, so it is where the
 * forwarding is pinned: the options come from the owner (resolved off the seat's
 * own model ids), and a pick leaves through the routing callback rather than
 * being stored by the header — a header that kept its own effort copy would be
 * a second source of truth the routing chip could disagree with.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => <span data-testid="avatar">{agentId}</span>,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => null,
    Pencil: () => null,
    Folder: () => null,
    PanelLeft: () => null,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => null,
    activeChatAgentId: 'grok',
    agentKind: 'cli',
    selectedBlueprint: 'grok',
    selectedAgentName: 'grok',
    selectedAgent: { id: 'grok', name: 'grok', kind: 'cli' },
    headerFaceAgentId: 'grok',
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

function openAgentConfig() {
  fireEvent.click(screen.getByTestId('selected-agent-header'))
  return screen.getByTestId('agent-config-sidepane')
}

const BINDING = {
  modelBase: 'gemini-3.8-flash',
  effort: 'medium',
  variants: ['low', 'medium', 'high'],
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [], data: [] }) }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('agent config effort forwarding (REQ-866)', () => {
  it('shows the Effort control the owner resolved for this seat', () => {
    const setSeatEffort = vi.fn()
    openConfigPaneViaPill({ seatEffortBinding: BINDING, setSeatEffort })

    const control = screen.getByLabelText('Effort') as HTMLSelectElement
    expect(control).toHaveValue('medium')
    const offered = within(control)
      .getAllByRole('option')
      .map((option) => (option as HTMLOptionElement).value)
    expect(offered).toEqual(['low', 'medium', 'high'])
  })

  it('hands the pick to the routing callback, not to local state', () => {
    const setSeatEffort = vi.fn()
    openConfigPaneViaPill({ seatEffortBinding: BINDING, setSeatEffort })

    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } })
    expect(setSeatEffort).toHaveBeenCalledTimes(1)
    expect(setSeatEffort).toHaveBeenCalledWith('high')
  })

  it('offers no Effort control for a seat with no effort dimension', () => {
    openConfigPaneViaPill({ seatEffortBinding: null, setSeatEffort: vi.fn() })
    expect(screen.queryByTestId('agent-identity-effort')).toBeNull()
  })

  function openConfigPaneViaPill(overrides: Record<string, unknown>) {
    renderHeader(overrides)
    return openAgentConfig()
  }
})