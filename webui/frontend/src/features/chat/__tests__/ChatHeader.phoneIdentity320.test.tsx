/**
 * Narrow-phone contract for the floating header identity pill.
 *
 * On a 320x537 Galaxy-class viewport the painted name used to collapse to two
 * letters and the Primary role badge painted outside the pill. jsdom has no
 * layout engine, so this file pins the DOM + stylesheet contract those pixels
 * depend on: the full name is on aria-label and title at 320 and 360, the
 * badge cannot refuse to shrink, and the collapse is a Settings-overridable
 * attribute rather than a hardcoded width.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import {
  HEADER_IDENTITY_ATTRIBUTE,
  HEADER_IDENTITY_STORAGE_KEY,
  applyHeaderIdentityAttribute,
} from '../../../lib/headerIdentityPrefs'
import { declaration, readCssSource, ruleBodies } from '../../../lib/__tests__/helpers/cssRules'
import { viewportTierFromWidth } from '../../../lib/responsivePrefs'

const PHONE_WIDTHS = [320, 360] as const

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
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => <span data-testid="theme-toggle" />,
    activeChatAgentId: 'support',
    selectedBlueprint: 'support',
    selectedAgentName: 'support',
    selectedAgent: { id: 'support', name: 'support' },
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

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [], data: [] }) }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  document.documentElement.removeAttribute(HEADER_IDENTITY_ATTRIBUTE)
  document.documentElement.removeAttribute('data-viewport')
  setViewportWidth(1024)
})

describe('header identity at 320 and 360', () => {
  it.each(PHONE_WIDTHS)(
    'keeps the full seat name on aria-label and title at %ipx',
    (width) => {
      setViewportWidth(width)
      applyHeaderIdentityAttribute()
      renderHeader()

      const pill = screen.getByTestId('selected-agent-header')
      expect(pill.getAttribute('aria-label') ?? '').toContain('OS Bot')
      expect(pill.getAttribute('title') ?? '').toContain('OS Bot')
      expect(pill.getAttribute('data-identity-mode')).toBe('auto')
    },
  )

  it.each(PHONE_WIDTHS)('keeps the Primary badge inside the identity column at %ipx', (width) => {
    setViewportWidth(width)
    applyHeaderIdentityAttribute()
    renderHeader()

    const pill = screen.getByTestId('selected-agent-header')
    const column = pill.querySelector('.os-navbar-identity-text')
    const badge = screen.getByTestId('os-header-role-badge')
    expect(column).not.toBeNull()
    expect(column).toContainElement(badge)
    expect(badge).toHaveTextContent('Primary')
    expect(badge).toHaveAttribute('data-role', 'primary')
    expect(badge).not.toHaveClass('shrink-0')
    expect(badge.className).toContain('os-agent-role-badge--slim')
  })

  it('avatar mode hides the painted name but keeps it on the accessible name', () => {
    setViewportWidth(320)
    localStorage.setItem(
      HEADER_IDENTITY_STORAGE_KEY,
      JSON.stringify({ mobile: 'avatar', tablet: 'full', desktop: 'full' }),
    )
    applyHeaderIdentityAttribute()
    renderHeader()

    const pill = screen.getByTestId('selected-agent-header')
    expect(pill.getAttribute('data-identity-mode')).toBe('avatar')
    expect(pill.getAttribute('aria-label') ?? '').toContain('OS Bot')
    expect(pill.getAttribute('title') ?? '').toContain('OS Bot')
    expect(document.documentElement.getAttribute(HEADER_IDENTITY_ATTRIBUTE)).toBe('avatar')
  })
})

describe('header identity stylesheet', () => {
  const css = readCssSource()

  it('contains the role badge so Primary cannot paint outside the column', () => {
    const contained = declaration(css, '.os-navbar-identity-text .os-agent-role-badge', 'max-width')
    expect(contained).toBe('100%')
    expect(declaration(css, '.os-navbar-identity-text .os-agent-role-badge', 'min-width')).toBe('0')
    expect(declaration(css, '.os-navbar-identity-text .os-agent-role-badge', 'overflow')).toBe(
      'hidden',
    )
    const shrink = declaration(css, '.os-navbar-identity-text .os-agent-role-badge', 'flex-shrink')
    expect(shrink).toBe('1')
  })

  it('mobile pill has no min-width floor that can beat the free-middle clamp', () => {
    // A min-width wider than max-width wins, and the pill then paints over the
    // cluster the clamp exists to clear. Auto mode drops the name via the room
    // attribute instead of forcing a 2.25rem face.
    expect(declaration(css, "html[data-viewport='mobile'] .os-agent-pill", 'min-width')).toBe(
      undefined,
    )
  })

  it('auto mode hides from the measured room and does not size-contain the pill', () => {
    const contained = ruleBodies(
      css,
      `html[${HEADER_IDENTITY_ATTRIBUTE}='auto'] .os-agent-pill`,
    )
    expect(
      contained.join(' '),
      'a max-content pill must not be an inline-size container',
    ).not.toMatch(/container-type/)

    expect(
      declaration(
        css,
        `html[${HEADER_IDENTITY_ATTRIBUTE}='auto'] [data-os-pill-room='tight'] .os-navbar-identity-text .os-agent-role-badge`,
        'display',
      ),
    ).toBe('none')
    expect(
      declaration(
        css,
        `html[${HEADER_IDENTITY_ATTRIBUTE}='auto'] [data-os-pill-room='avatar'] .os-navbar-identity-text`,
        'display',
      ),
    ).toBe('none')
    expect(
      declaration(
        css,
        `html[${HEADER_IDENTITY_ATTRIBUTE}='auto'] [data-os-pill-room='tight'] .os-navbar-identity-text`,
        'display',
      ),
      'tight keeps the name',
    ).toBeUndefined()

    const avatarRule = declaration(
      css,
      `html[${HEADER_IDENTITY_ATTRIBUTE}='avatar'] .os-navbar-identity-text`,
      'display',
    )
    expect(avatarRule).toBe('none')
  })
})
