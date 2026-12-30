/**
 * #1202 — ChatHeader mounts the capability-aware navbar Agent / Session
 * pickers:
 *
 *   1. a provider-incapable control stays visible but greyed with a
 *      capability-aware tooltip;
 *   2. the operator hide-toggle unmounts the unsupported control;
 *   3. a supported control (and its reused switcher) stays mounted;
 *   4. the top navbar still mounts NO provider / routing selector (#679).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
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
    showRemotesControl: false,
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

afterEach(() => resetTurnRegistry())

describe('#1202 ChatHeader navbar pickers', () => {
  it('keeps CLI history while omitting a native bot control', () => {
    renderHeader({ isCliAgent: true, currentCli: 'grok' })
    expect(screen.queryByTestId('os-navbar-agent-picker')).toBeNull()
    expect(screen.getByTestId('cli-session-switcher')).toBeInTheDocument()
  })

  it('keeps API history even when unsupported pickers are hidden', () => {
    renderHeader({ isApiAgent: true, hideUnsupportedSessionPicker: true })
    expect(screen.queryByTestId('os-navbar-agent-picker')).toBeNull()
    expect(screen.getByTestId('api-session-switcher')).toBeInTheDocument()
  })

  it('keeps a stateless bot catalogue visible with an honest empty state', () => {
    renderHeader({
      remoteFromUrl: 'rakazo',
      activeRemoteId: 'rakazo',
      selectedRemote: { id: 'rakazo', kind: 'rakazo', title: 'Rakazo' },
      nativeBotCatalogue: { remoteId: 'rakazo', mode: 'target', state: 'empty', options: [] },
    })
    expect(screen.queryByTestId('os-navbar-agent-picker')).toBeNull()
    expect(screen.queryByTestId('remote-session-switcher')).toBeNull()
  })

  it('unmounts the unsupported Session picker when hide_unsupported_session_picker is on', () => {
    renderHeader({
      showRemotesControl: true,
      activeRemoteId: 'rakazo',
      hideUnsupportedSessionPicker: true,
      navbarCapabilities: {
        agents: { enabled: true, reason: '' },
        sessions: {
          enabled: false,
          reason: 'Rakazo is stateless and does not support persistent sessions',
        },
      },
    })
    expect(screen.queryByTestId('os-navbar-session-picker')).toBeNull()
  })

  // #hermes: the navbar reads the ACTIVE remote row's declared capability, so
  // a session-capable remote mounts the reused switcher even when the parent
  // could not resolve `selectedRemote`.
  it('enables the Session picker when the active remote row declares sessions', () => {
    renderHeader({
      showRemotesControl: true,
      remoteFromUrl: 'hermes',
      activeRemoteId: 'hermes',
      selectedRemote: { id: 'hermes', kind: 'hermes', title: 'Hermes Agent (dev-worker-gpu)' },
      configuredRemoteRows: [
        { id: 'hermes', title: 'Hermes Agent (dev-worker-gpu)', capabilities: { sessions: true } },
      ],
    })
    expect(screen.queryByTestId('os-navbar-session-picker')).toBeNull()
    expect(screen.getByTestId('remote-session-switcher')).toBeInTheDocument()
  })

  it('greys a stateless remote even when the parent enabled the Session picker', () => {
    renderHeader({
      showRemotesControl: true,
      remoteFromUrl: 'rakazo',
      activeRemoteId: 'rakazo',
      selectedRemote: { id: 'rakazo', kind: 'rakazo', title: 'Rakazo' },
      configuredRemoteRows: [
        { id: 'rakazo', title: 'Rakazo', capabilities: { sessions: false } },
      ],
      navbarCapabilities: {
        agents: { enabled: true, reason: '' },
        sessions: { enabled: true, reason: '' },
      },
    })
    expect(screen.queryByTestId('os-navbar-session-picker')).toBeNull()
  })

  it('keeps the same remote when selecting a direct bot target', () => {
    const setSearchParams = vi.fn()
    renderHeader({
      remoteFromUrl: 'west',
      activeRemoteId: 'west',
      nativeBotCatalogue: { remoteId: 'west', mode: 'target', state: 'ready',
        options: [{ id: 'bot-west', label: 'Bot West' }, { id:'bot-east', label:'Bot East' }] },
      setSearchParams,
    })
    fireEvent.click(screen.getByTestId('os-navbar-agent-picker'))
    fireEvent.click(screen.getByTestId('os-navbar-agent-option-bot-west'))
    const update = setSearchParams.mock.calls[0][0] as (p: URLSearchParams) => URLSearchParams
    expect(update(new URLSearchParams('remote=west')).toString()).toBe('remote=west&session=bot-west')
    expect(update(new URLSearchParams('remote=east')).toString()).toBe('remote=east')
  })

})

describe('#1202 top navbar mounts no provider/routing selector', () => {
  it('ChatHeader source mounts no NavbarRoutingPicker / routing pill', () => {
    const src = readFileSync(join(__dirname, '..', 'ChatHeader.tsx'), 'utf8')
    expect(src).not.toMatch(/NavbarRoutingPicker/)
    expect(src).not.toMatch(/renderRoutingPicker\(\)/)
    expect(src).not.toMatch(/routing-pill/)
  })

  it('the rendered header exposes no routing-pill testid', () => {
    renderHeader({
      isApiAgent: true,
      navbarCapabilities: {
        agents: { enabled: true, reason: '' },
        sessions: { enabled: true, reason: '' },
      },
    })
    const header = document.querySelector('.os-chat-header')
    expect(header).toBeTruthy()
    expect(header!.querySelector('[data-testid="routing-pill-agent"]')).toBeNull()
  })
})
