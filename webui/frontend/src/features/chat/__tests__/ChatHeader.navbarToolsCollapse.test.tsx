import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import {
  NAVBAR_TOOLS_LAYOUT_ATTRIBUTE,
  NAVBAR_TOOLS_LAYOUT_STORAGE_KEY,
  applyNavbarToolsLayoutAttribute,
} from '../../../lib/navbarToolsLayoutPrefs'
import { HEADER_IDENTITY_ATTRIBUTE } from '../../../lib/headerIdentityPrefs'
import {
  declaration,
  readCssSource,
  ruleBodies,
} from '../../../lib/__tests__/helpers/cssRules'
import { viewportTierFromWidth } from '../../../lib/responsivePrefs'

const TOGGLE_TESTID = 'os-navbar-tools-toggle'
const PANEL_TESTID = 'os-navbar-tools-panel'

function setViewportWidth(width: number) {
  act(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: width,
    })
    document.documentElement.setAttribute('data-viewport', viewportTierFromWidth(width))
    window.dispatchEvent(new Event('resize'))
  })
}

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId?: string }) => (
      <span data-testid="avatar">{agentId || ''}</span>
    ),
    ApiSessionSwitcher: () => <button type="button" aria-label="History">History</button>,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => (
      <button type="button" aria-label="Computer control">
        Computer
      </button>
    ),
    GroupAvatar: () => <span data-testid="group-avatar" />,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: () => <span data-testid="panel-left-glyph" />,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => (
      <button type="button" aria-label="Toggle theme" data-testid="theme-toggle-btn">
        Theme
      </button>
    ),
    activeChatAgentId: 'support',
    selectedBlueprint: 'support',
    isApiAgent: true,
    selectedAgentName: 'OS Bot',
    selectedAgent: { id: 'support', name: 'OS Bot' },
    headerFaceAgentId: 'support',
    showHeaderRole: true,
    headerRole: 'primary',
    headerRoleLabel: 'Primary',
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
    cliRemoteSession: { hasChoice: false, boxes: [], defaultLabel: '', defaultTarget: '' },
    openAgentEditor: vi.fn(),
    openRail: vi.fn(),
    openSettingsSheet: vi.fn(),
    openTeamEditor: vi.fn(),
    narrow: true,
    railOpen: false,
    allPaletteAgents: [
      { id: 'support', label: 'OS Bot' },
      { id: 'codey', label: 'Codey' },
    ],
    navbarCapabilities: {
      agents: { enabled: true, reason: '' },
      sessions: { enabled: true, reason: '' },
    },
    ...overrides,
  }
}

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(
    <ChatHeader {...(baseProps(overrides) as React.ComponentProps<typeof ChatHeader>)} />,
  )
}

function panel(): HTMLElement {
  return screen.getByTestId(PANEL_TESTID)
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [], data: [] }) }),
  )
  setViewportWidth(360)
  applyNavbarToolsLayoutAttribute()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  document.documentElement.removeAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE)
  document.documentElement.removeAttribute(HEADER_IDENTITY_ATTRIBUTE)
  document.documentElement.removeAttribute('data-viewport')
  setViewportWidth(1024)
})

describe('Direct header actions', () => {
  const css = readCssSource()
  it.each([320, 360, 390, 768, 1280, 1920])('keeps history visible at %s despite an old collapsed setting', width => {
    localStorage.setItem(NAVBAR_TOOLS_LAYOUT_STORAGE_KEY, JSON.stringify({mobile:'collapsed',tablet:'collapsed',desktop:'collapsed'}))
    setViewportWidth(width)
    renderHeader()
    expect(screen.queryByTestId(TOGGLE_TESTID)).toBeNull()
    expect(panel()).toBeVisible()
    const history = screen.getByRole('button', { name: 'History' })
    history.focus()
    fireEvent.keyDown(history, { key: 'Escape' })
    expect(history).toBeVisible()
    expect(history).toHaveFocus()
    setViewportWidth(800)
    expect(screen.getByRole('button', { name:'History' })).toBe(history)
  })

  it('keeps the seat name and Primary badge in the identity column when collapsed', () => {
    renderHeader()

    const pill = screen.getByTestId('selected-agent-header')
    const column = pill.querySelector('.os-navbar-identity-text')
    const badge = screen.getByTestId('os-header-role-badge')
    expect(column).not.toBeNull()
    expect(column).toHaveTextContent('OS Bot')
    expect(column).toContainElement(badge)
    expect(badge).toHaveTextContent('Primary')
    expect(document.documentElement.getAttribute(NAVBAR_TOOLS_LAYOUT_ATTRIBUTE)).toBe(
      'collapsed',
    )
  })

  it('leaves identity paint to the measured free-middle room, not a pill container query', () => {
    expect(
      declaration(
        css,
        "html[data-os-navbar-tools='collapsed']:not([data-os-header-identity='avatar']) .os-agent-pill .os-navbar-identity-text",
        'display',
      ),
    ).toBeUndefined()
    expect(
      declaration(
        css,
        "html[data-os-header-identity='auto'] [data-os-pill-room='avatar'] .os-navbar-identity-text",
        'display',
      ),
    ).toBe('none')
    expect(
      declaration(
        css,
        "html[data-os-header-identity='auto'] [data-os-pill-room='tight'] .os-navbar-identity-text .os-agent-role-badge",
        'display',
      ),
    ).toBe('none')

    const autoContain = ruleBodies(css, "html[data-os-header-identity='auto'] .os-agent-pill")
    expect(autoContain.join(' ')).not.toMatch(/container-type/)
  })
})
