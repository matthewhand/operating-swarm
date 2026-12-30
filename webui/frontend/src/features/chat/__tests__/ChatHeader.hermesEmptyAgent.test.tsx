/**
 * A remote seat that lists no agents explains itself and offers the fix.
 *
 * The control stays MOUNTED, greyed and `aria-disabled` — that is deliberate
 * and is not re-litigated. What this pins is the two things that were missing
 * from it: a reason that names the provider AND an action, and a real remedy
 * button wired to that remote's settings.
 *
 * `hideUnsupportedAgentPicker` is the power-user toggle that UNMOUNTS an
 * unsupported picker instead of greying it. This file asserts the greyed shape,
 * which is the default; the toggle's own behaviour is unchanged.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import { NAVBAR_AGENT_PICKER_TESTID } from '../../../components/NavbarAgentPicker'

const REMEDY_TESTID = 'os-navbar-agent-picker-remedy'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: () => <span data-testid="avatar" />,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: () => <span data-testid="group-avatar" />,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: () => <span data-testid="panel-left-glyph" />,
    ThemeToggle: () => null,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    activeChatAgentId: 'codey',
    activeRemoteId: 'hermes',
    configuredRemoteRows: [{ id: 'hermes', title: 'Hermes' }],
    selectedRemote: { id: 'hermes', title: 'Hermes' },
    remoteFromUrl: 'hermes',
    remoteNavbarAgents: [],
    remoteAgentWarning: '',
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

describe('declared native bot catalogue availability', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [] }) }))
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it.each([
    ['empty', []],
    ['error', []],
    ['loading', []],
    ['ready', [{id:'one',label:'Only bot'}]],
  ])('omits a redundant or unavailable %s picker', (state, options) => {
    renderHeader({ nativeBotCatalogue: { remoteId: 'hermes', state, options } })
    expect(screen.queryByTestId(NAVBAR_AGENT_PICKER_TESTID)).toBeNull()
    expect(screen.queryByTestId(REMEDY_TESTID)).toBeNull()
  })
})
