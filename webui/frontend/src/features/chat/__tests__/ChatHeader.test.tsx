/**
 * #856 slice J — the chat header is an independently testable module
 * (`features/chat/ChatHeader.tsx`), moved verbatim out of ChatPage.tsx.
 *
 * Pinned contract (pure move — behavior unchanged):
 *
 * 1. ChatHeader renders the `os-chat-header` bar: agent identity, session
 *    switchers (API/CLI/remote), aux-task indicator, and the tools toolbar
 *    (computer-control stub, seat-editor dials, theme toggle, and the settings
 *    gear that only appears when the rail cannot carry it).
 * 2. ChatPage consumes the module and no longer declares the header JSX
 *    inline.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, act, waitFor, within } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import { revealNavbarTools } from '../../../lib/__tests__/helpers/navbarTools'
import AgentAvatar from '../../../components/AgentAvatar'
import { saveAvatarTheme } from '../../../lib/avatarTheme'
import { OPEN_GENERATIONS_EVENT } from '../../../components/settings/generationsEntry'
import { recordTurnFrame, resetTurnRegistry } from '../../../lib/agentTurns'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => <span data-testid="avatar">{agentId}</span>,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    ConsumerPills: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: ({ className }: { className?: string }) => (
      <span data-testid="panel-left-glyph" className={className} />
    ),
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => <span data-testid="theme-toggle" />,
    activeChatAgentId: 'a1',
    selectedAgentName: 'Charles',
    selectedAgent: { id: 'a1', name: 'Charles' },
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
    ...overrides,
  }
}

describe('#1244 — header avatar animates from the shared turn registry', () => {
  beforeEach(() => resetTurnRegistry())
  afterEach(() => resetTurnRegistry())

  function renderWithRealAvatar(agentId: string) {
    return render(
      <ChatHeader
        {...(baseProps({
          AgentAvatar,
          headerFaceAgentId: agentId,
          activeChatAgentId: agentId,
          selectedAgent: { id: agentId, name: agentId },
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
  }

  it('marks the header face active while its agent owns a live turn', () => {
    renderWithRealAvatar('codey')
    const avatar = screen.getByTestId('header-avatar-generations')
    expect(avatar.querySelector('[data-avatar-active="true"]')).toBeNull()

    act(() => {
      recordTurnFrame({ kind: 'turn_started', turnId: 't1', agentId: 'codey' })
    })
    expect(avatar.querySelector('[data-avatar-active="true"]')).not.toBeNull()

    act(() => {
      recordTurnFrame({ kind: 'turn_finished', turnId: 't1', agentId: 'codey' })
    })
    expect(avatar.querySelector('[data-avatar-active="true"]')).toBeNull()
  })

  it('keeps animating after switching away and back (remount)', () => {
    const first = renderWithRealAvatar('codey')
    act(() => {
      recordTurnFrame({ kind: 'turn_started', turnId: 't2', agentId: 'codey' })
    })
    expect(
      first.getByTestId('header-avatar-generations').querySelector('[data-avatar-active="true"]'),
    ).not.toBeNull()
    first.unmount()

    const back = renderWithRealAvatar('codey')
    expect(
      back.getByTestId('header-avatar-generations').querySelector('[data-avatar-active="true"]'),
    ).not.toBeNull()
    back.unmount()
  })
})

describe('#1236 — avatar right-click opens agent config', () => {
  function renderHeader(overrides: Record<string, unknown> = {}) {
    const openAgentEditor = vi.fn()
    render(<ChatHeader {...baseProps({ openAgentEditor, ...overrides }) as React.ComponentProps<typeof ChatHeader>} />)
    return { openAgentEditor }
  }

  it('opens the concrete CLI seat settings from the shared chat route', () => {
    const { openAgentEditor } = renderHeader({
      activeChatAgentId: 'omp_agent',
      headerFaceAgentId: 'omp_agent',
      selectedBlueprint: 'cli_agent',
      selectedAgentName: 'OMP',
      selectedAgent: { id: 'cli_agent', name: 'OpenCode', avatar_path: '/open-code-avatar.svg' },
      AgentAvatar: ({ src }: { src?: string }) => <span data-testid="omp-face" data-avatar-src={src} />,
    })
    expect(screen.getByTestId('omp-face')).not.toHaveAttribute('data-avatar-src')
    fireEvent.contextMenu(screen.getByTestId('header-avatar-generations'))
    expect(openAgentEditor).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'omp_agent', agentName: 'OMP' }),
    )
  })

  it('right-click on the header avatar opens the agent editor', () => {
    const { openAgentEditor } = renderHeader({ selectedBlueprint: 'general-assistant' })
    const avatar = screen.getByTestId('header-avatar-generations')
    fireEvent.contextMenu(avatar)
    expect(openAgentEditor).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'general-assistant' }),
    )
  })

  it('right-click prevents the native menu and does not open the config sidepane', () => {
    const setGenerationsOpen = vi.fn()
    const { openAgentEditor } = renderHeader({ selectedBlueprint: 'a1', setGenerationsOpen })
    const avatar = screen.getByTestId('header-avatar-generations')
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    avatar.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(setGenerationsOpen).not.toHaveBeenCalled()
    expect(openAgentEditor).toHaveBeenCalledTimes(1)
  })

  it('left-click opens the agent config sidepane, not generations', () => {
    const setGenerationsOpen = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ profiles: [], data: [] }),
      }),
    )
    renderHeader({ selectedBlueprint: 'a1', setGenerationsOpen })
    fireEvent.click(screen.getByTestId('header-avatar-generations'))
    expect(screen.getByTestId('agent-config-sidepane')).toBeInTheDocument()
    expect(setGenerationsOpen).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('header-pill avatar tap opens config and does not start a poke', () => {
    saveAvatarTheme('animated')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ profiles: [], data: [] }),
      }),
    )
    render(
      <ChatHeader
        {...(baseProps({
          AgentAvatar,
          headerFaceAgentId: 'codey',
          selectedBlueprint: 'codey',
          selectedAgentName: 'Codey',
          selectedAgent: { id: 'codey', name: 'Codey' },
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    const trigger = screen.getByTestId('header-avatar-generations')
    const host = trigger.querySelector('[data-animated-avatar-host]')
    expect(host).toHaveAttribute('data-avatar-poke', 'off')
    fireEvent.click(host!)
    expect(screen.getByTestId('agent-config-sidepane')).toBeInTheDocument()
    expect(host?.getAttribute('data-poke')).toBeNull()
    expect(host?.querySelector('[data-poke]')).toBeNull()
    vi.unstubAllGlobals()
  })

  it('#1354: the generations affordance left the navbar for Settings', () => {
    const setGenerationsOpen = vi.fn()
    renderHeader({ setGenerationsOpen })
    // The prime navbar no longer hosts the diagnostics button.
    expect(screen.queryByTestId('header-generations-debug')).toBeNull()
    // The Settings entry dispatches this event; the mounted header opens it.
    window.dispatchEvent(new CustomEvent(OPEN_GENERATIONS_EVENT))
    expect(setGenerationsOpen).toHaveBeenCalledWith(true)
  })
})

describe('#1233 — inline agent name edit in the navbar', () => {
  function renderName(overrides: Record<string, unknown> = {}) {
    render(
      <ChatHeader
        {...(baseProps({
          selectedBlueprint: 'a1',
          selectedAgentName: 'Charles',
          ...overrides,
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
  }

  it('saves on Enter through the agent edit path', async () => {
    const saveAgentEdit = vi.fn().mockResolvedValue(undefined)
    renderName({ saveAgentEdit })
    fireEvent.click(screen.getByTestId('os-identity-name'))
    const input = screen.getByTestId('os-identity-name-input')
    fireEvent.change(input, { target: { value: 'Charlie' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(saveAgentEdit).toHaveBeenCalledWith('a1', { name: 'Charlie' })
    await waitFor(() => {
      expect(screen.getByTestId('os-identity-name')).toHaveTextContent('Charlie')
    })
  })

  it('cancels on Escape without saving', () => {
    const saveAgentEdit = vi.fn()
    renderName({ saveAgentEdit })
    fireEvent.click(screen.getByTestId('os-identity-name'))
    fireEvent.change(screen.getByTestId('os-identity-name-input'), {
      target: { value: 'Charlie' },
    })
    fireEvent.keyDown(screen.getByTestId('os-identity-name-input'), { key: 'Escape' })
    expect(saveAgentEdit).not.toHaveBeenCalled()
    expect(screen.getByTestId('os-identity-name')).toHaveTextContent('Charles')
  })

  it('reverts the optimistic rename when the save fails', async () => {
    const saveAgentEdit = vi.fn().mockRejectedValue(new Error('offline'))
    renderName({ saveAgentEdit })
    fireEvent.click(screen.getByTestId('os-identity-name'))
    fireEvent.change(screen.getByTestId('os-identity-name-input'), {
      target: { value: 'Charlie' },
    })
    fireEvent.keyDown(screen.getByTestId('os-identity-name-input'), { key: 'Enter' })
    expect(saveAgentEdit).toHaveBeenCalledWith('a1', { name: 'Charlie' })
    await waitFor(() => {
      expect(screen.getByTestId('os-identity-name')).toHaveTextContent('Charles')
    })
  })
})

describe('#856 slice J — ChatHeader', () => {
  it('renders the header bar with the tools toolbar', () => {
    render(<ChatHeader {...(baseProps() as React.ComponentProps<typeof ChatHeader>)} />)
    expect(document.querySelector('header.os-chat-header')).toBeTruthy()
    revealNavbarTools()
    expect(screen.getByRole('toolbar', { name: 'Chat tools' })).toBeTruthy()
    expect(screen.queryByTestId('theme-toggle')).toBeNull()
  })

  it('never mounts a settings gear in the navbar, including a closed drawer', () => {
    const closed = render(
      <ChatHeader
        {...(baseProps({ narrow: true, railOpen: false }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(screen.queryByLabelText('Open settings')).toBeNull()
    expect(screen.queryByTestId('os-navbar-settings-btn')).toBeNull()
    closed.unmount()

    const wide = render(<ChatHeader {...(baseProps() as React.ComponentProps<typeof ChatHeader>)} />)
    expect(screen.queryByLabelText('Open settings')).toBeNull()
    wide.unmount()

    render(
      <ChatHeader
        {...(baseProps({ narrow: true, railOpen: true }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(screen.queryByLabelText('Open settings')).toBeNull()
  })

  it('never puts provider setup in the header', () => {
    const first = render(
      <ChatHeader {...(baseProps({ showEmptyRemoteChrome: true }) as React.ComponentProps<typeof ChatHeader>)} />,
    )
    expect(screen.queryByText('Add remote')).toBeNull()
    first.unmount()
    render(<ChatHeader {...(baseProps() as React.ComponentProps<typeof ChatHeader>)} />)
    expect(screen.queryByText('Add remote')).toBeNull()
  })

  it('ChatPage consumes the module (no inline header JSX)', () => {
    const fs = require('node:fs')
    const path = require('node:path')
    // eslint-disable-next-line testing-library/no-node-access -- raw source introspection, not DOM probing
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'pages', 'ChatPage.tsx'),
      'utf8',
    )
    expect(src).toContain('<ChatHeader {...allChatScope} />')
    expect(src).not.toContain('os-chat-header')
  })

  it('renders with os-chat-header--hidden when mobileHeaderHidden is true', () => {
    const { unmount } = render(
      <ChatHeader {...(baseProps({ mobileHeaderHidden: true }) as React.ComponentProps<typeof ChatHeader>)} />,
    )
    const header = document.querySelector('header.os-chat-header')
    expect(header).toHaveClass('os-chat-header--hidden')
    expect(header).toHaveAttribute('data-mobile-hidden', 'true')
    unmount()

    render(
      <ChatHeader {...(baseProps({ mobileHeaderHidden: false }) as React.ComponentProps<typeof ChatHeader>)} />,
    )
    const visibleHeader = document.querySelector('header.os-chat-header')
    expect(visibleHeader).not.toHaveClass('os-chat-header--hidden')
    expect(visibleHeader).toHaveAttribute('data-mobile-hidden', 'false')
  })

  it('passes headerFaceAgentId and headerFaceAvatarSrc to AgentAvatar', () => {
    render(
      <ChatHeader
        {...(baseProps({
          headerFaceAgentId: 'trueforge',
          headerFaceAvatarSrc: '/custom/avatar.png',
          AgentAvatar: ({ agentId, src }: { agentId: string; src?: string }) => (
            <span data-testid="avatar" data-src={src}>
              {agentId}
            </span>
          ),
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    // #1676 added a second face: the centered pill renders the same seat's
    // avatar from the same props. Scope to the left identity card, which is
    // the surface this assertion is about.
    const identity = within(screen.getByTestId('selected-agent-header'))
    const avatar = identity.getByTestId('avatar')
    expect(avatar).toHaveTextContent('trueforge')
    expect(avatar).toHaveAttribute('data-src', '/custom/avatar.png')
  })
})

describe('#1257 — folder subtitle leading-ellipsis + click-to-change', () => {
  const full = '/home/dev/very/long/path/to/open-swarm-private — branch: main'
  const display = '.../long/path/to/open-swarm-private — branch: main'

  it('does not expose a bound path in the identity', () => {
    render(
      <ChatHeader
        {...(baseProps({
          workspaceSubtitle: full,
          workspaceSubtitleDisplay: display,
          workspaceSubtitleAccessible: display,
          workspaceFolderEditable: true,
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(screen.queryByTestId('os-navbar-workspace-subtitle')).toBeNull()
    expect(screen.queryByText(display)).toBeNull()
    expect(screen.getByTestId('selected-agent-header')).not.toHaveAccessibleName(/long\/path/)
  })

  it('never offers the folder affordance when the seat cannot bind a folder', () => {
    render(
      <ChatHeader
        {...(baseProps({
          workspaceSubtitle: '',
          workspaceFolderEditable: false,
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(screen.queryByTestId('os-navbar-workspace-subtitle')).toBeNull()
    expect(screen.queryByTestId('os-navbar-workspace-subtitle-unset')).toBeNull()
  })
})

describe('#1202 follow-up — mobile navbar fits, role badge under the name, agent picker', () => {
  function setViewportWidth(width: number) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  }

  afterEach(() => {
    setViewportWidth(1024)
  })

  it('drops the rail toggle when the window is on the mobile tier', () => {
    setViewportWidth(390)
    render(<ChatHeader {...(baseProps({ narrow: true, openRail: vi.fn() }) as React.ComponentProps<typeof ChatHeader>)} />)
    expect(screen.queryByRole('button', { name: 'Open agent list' })).not.toBeInTheDocument()
  })

  it('keeps the rail toggle on the tablet tier', () => {
    setViewportWidth(768)
    render(<ChatHeader {...(baseProps({ narrow: true, openRail: vi.fn() }) as React.ComponentProps<typeof ChatHeader>)} />)
    expect(screen.getByRole('button', { name: 'Open agent list' })).toBeInTheDocument()
  })

  it('puts the rail toggle in the leading slot for a left-docked rail', () => {
    setViewportWidth(768)
    render(
      <ChatHeader
        {...(baseProps({
          narrow: true,
          railOpen: false,
          railSide: 'left',
          openRail: vi.fn(),
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    const toggle = screen.getByRole('button', { name: 'Open agent list' })
    expect(screen.getByTestId('chat-header-lead')).toContainElement(toggle)
    expect(toggle).toHaveAttribute('data-rail-side', 'left')
    expect(screen.getByTestId('panel-left-glyph')).not.toHaveClass('scale-x-[-1]')
  })

  it('moves the rail toggle to the trailing slot for a right-docked rail', () => {
    setViewportWidth(768)
    render(
      <ChatHeader
        {...(baseProps({
          narrow: true,
          railOpen: false,
          railSide: 'right',
          openRail: vi.fn(),
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    revealNavbarTools()
    const toggle = screen.getByRole('button', { name: 'Open agent list' })
    // The toggle belongs to the rail's own edge: with the rail docked right it
    // leaves the header's leading slot for the trailing one, next to the
    // settings gear the other controls share.
    expect(screen.getByTestId('chat-header-lead')).not.toContainElement(toggle)
    expect(toggle).toHaveAttribute('data-rail-side', 'right')
    const tools = screen.getByRole('toolbar', { name: 'Chat tools' })
    expect(tools).toContainElement(toggle)
    // The glyph mirrors with the dock, so the panel edge it depicts is the edge
    // the drawer actually opens from.
    expect(screen.getByTestId('panel-left-glyph')).toHaveClass('scale-x-[-1]')
  })

  it('renders the role badge under the name as a slim pill', () => {
    render(
      <ChatHeader
        {...(baseProps({
          narrow: false,
          showHeaderRole: true,
          headerRole: 'support',
          headerRoleLabel: 'Support',
          selectedAgentName: 'Support',
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    const textColumn = document.querySelector('.os-navbar-identity-text')
    const badge = screen.getByTestId('os-header-role-badge')
    expect(textColumn).toContainElement(badge)
    expect(badge).toHaveClass('os-agent-role-badge')
    expect(badge).toHaveClass('os-agent-role-badge--slim')
    // The badge follows the name in the stacked identity column.
    const name = document.querySelector('.os-navbar-identity-label') as HTMLElement
    expect(name).toBeTruthy()
    expect(name.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('omits the provider bot control on the API seat', () => {
    render(<ChatHeader {...(baseProps({ isApiAgent: true }) as React.ComponentProps<typeof ChatHeader>)} />)
    expect(screen.queryByTestId('os-navbar-agent-picker')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Find a bot' })).not.toBeInTheDocument()
  })
})

describe('#1445 header seat identity', () => {
  it('stamps data-seat from the URL and hides the AnythingLLM switcher on a team', () => {
    render(
      <ChatHeader
        {...(baseProps({
          teamFromUrl: 'demo-team',
          selectedTeam: { id: 'demo-team', name: 'Demo Team', members: [] },
          selectedAgentName: 'Demo Team',
          showRemotesControl: true,
          activeRemoteId: 'anythingllm',
          RemoteSessionSwitcher: () => (
            <button type="button" data-testid="os-remote-session-switcher">
              Select AnythingLLM session
            </button>
          ),
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(screen.getByTestId('selected-agent-header')).toHaveAttribute(
      'data-seat',
      'team:demo-team',
    )
    expect(screen.queryByTestId('os-remote-session-switcher')).not.toBeInTheDocument()
  })

  it('keeps the AnythingLLM switcher on a remote seat', () => {
    render(
      <ChatHeader
        {...(baseProps({
          remoteFromUrl: 'anythingllm',
          selectedRemote: {
            id: 'anythingllm',
            kind: 'anythingllm',
            title: 'AnythingLLM',
            capabilities: { sessions: true },
          },
          configuredRemoteRows: [
            {
              id: 'anythingllm',
              title: 'AnythingLLM',
              capabilities: { sessions: true },
            },
          ],
          selectedAgentName: 'AnythingLLM',
          showRemotesControl: true,
          activeRemoteId: 'anythingllm',
          RemoteSessionSwitcher: () => (
            <button type="button" data-testid="os-remote-session-switcher">
              Select AnythingLLM session
            </button>
          ),
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(screen.getByTestId('selected-agent-header')).toHaveAttribute(
      'data-seat',
      'remote:anythingllm',
    )
    expect(screen.getByTestId('os-remote-session-switcher')).toBeInTheDocument()
  })
})
