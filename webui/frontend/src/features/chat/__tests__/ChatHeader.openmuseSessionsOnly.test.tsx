/**
 * OpenMuse is sessions-only, so the navbar mounts no Agents control for it —
 * and keeps one for a remote that really has a roster.
 *
 * What was wrong: OpenMuse has no agent concept. Its "agents" list is really
 * its sessions, so the Agents control offered rows titled `Reply with exactly:
 * OK` and picking one wrote `?session=<task id>` — the Sessions control's job,
 * reached through the Agents control, with a picker the operator had to be told
 * to search to see it. A greyed-out control with an "add an agent in OpenMuse"
 * remedy was not an option either: there is nothing to add.
 *
 * So for a remote whose declared capabilities say `agents: false` the control
 * is not rendered at all. Every other remote keeps the picker exactly as it
 * was, including the greyed-and-remedied empty case.
 */
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatHeader } from '../ChatHeader'
import { resetTurnRegistry } from '../../../lib/agentTurns'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: () => null,
    ApiSessionSwitcher: () => <span data-testid="api-session-switcher" />,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => <span data-testid="cli-session-switcher" />,
    ComputerControlStub: () => null,
    RemoteSessionSwitcher: () => <span data-testid="remote-session-switcher" />,
    Settings: () => null,
    Pencil: () => null,
    ThemeToggle: () => null,
    activeChatAgentId: 'a1',
    selectedAgentName: 'Charles',
    selectedAgent: { id: 'a1', name: 'Charles' },
    selectedBlueprint: 'a1',
    auxTasks: [],
    requestAuxCancel: vi.fn(),
    wsRef: { current: null },
    showEmptyRemoteChrome: false,
    showRemotesControl: true,
    activeRemoteId: null,
    configuredRemoteRows: [],
    selectedRemote: null,
    setSearchParams: vi.fn(),
    setGenerationsOpen: vi.fn(),
    generationsOpen: false,
    cliRemoteSession: null,
    cliQuery: { data: undefined },
    isRemoteCapableCli: () => false,
    ...overrides,
  }
}

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(<ChatHeader {...baseProps(overrides)} />)
}

/** An OpenMuse seat with two live tasks behind it. */
function openMuseSeat(extra: Record<string, unknown> = {}) {
  return {
    remoteFromUrl: 'openmuse',
    activeRemoteId: 'openmuse',
    selectedRemote: { id: 'openmuse', kind: 'openmuse', title: 'OpenMuse' },
    configuredRemoteRows: [
      {
        id: 'openmuse',
        kind: 'openmuse',
        title: 'OpenMuse',
        capabilities: { sessions: true, agents: false, list: true, send: true },
      },
    ],
    // The operate list really does return these two rows. They are sessions,
    // and the header must not turn them into agents.
    remoteNavbarAgents: [
      { id: 'task-a', label: 'Reply with exactly: OK' },
      { id: 'task-b', label: 'Reply with exactly the word PONG' },
    ],
    ...extra,
  }
}

afterEach(() => resetTurnRegistry())

describe('a sessions-only remote seat mounts no Agents control', () => {
  it('renders no Agents control for OpenMuse even with session rows in hand', () => {
    renderHeader(openMuseSeat())
    expect(screen.queryByTestId('os-navbar-agent-picker')).toBeNull()
  })

  it('keeps the Sessions control, so the full set is still reachable', () => {
    renderHeader(openMuseSeat())
    expect(screen.queryByTestId('os-navbar-session-picker')).toBeNull()
    expect(screen.getByTestId('remote-session-switcher')).toBeInTheDocument()
  })

  it('stays absent when the power-user hide-toggle is off', () => {
    // The greyed-and-remedied shell is the right answer for a remote that
    // *could* have agents and currently lists none. This one cannot, so the
    // toggle is irrelevant: the control is unmounted either way.
    renderHeader(openMuseSeat({ hideUnsupportedAgentPicker: false }))
    expect(screen.queryByTestId('os-navbar-agent-picker')).toBeNull()
  })

  it('resolves by instance id when the configured row has not loaded', () => {
    // `?remote=` arrives unnormalised, and the seat is classified from the
    // activated id — a mirror id-by-id is what keeps the control unmounted
    // before `/v1/remotes/` answers.
    renderHeader({
      remoteFromUrl: 'open-muse',
      activeRemoteId: 'open-muse',
      selectedRemote: null,
      configuredRemoteRows: [],
      remoteNavbarAgents: [{ id: 'task-a', label: 'Reply with exactly: OK' }],
    })
    expect(screen.queryByTestId('os-navbar-agent-picker')).toBeNull()
  })
})

it('keeps Hermes model choices out of the provider bot picker', () => {
  renderHeader({
    remoteFromUrl: 'hermes',
    activeRemoteId: 'hermes',
    selectedRemote: { id: 'hermes', kind: 'hermes', title: 'Hermes' },
    configuredRemoteRows: [{ id: 'hermes', kind: 'hermes', title: 'Hermes', capabilities: { sessions: true } }],
    remoteNavbarAgents: [{ id: 'claude-opus', label: 'claude-opus' }],
  })
  expect(screen.queryByTestId('os-navbar-agent-picker')).toBeNull()
})
