/**
 * AGY-HERDR-0913 — Pinned tile active CLI selection, precedence, aria-current,
 * and accessible portal tooltip outside clipping scroll containers.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import { RailSections } from '../sidebar/RailSections'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { activeCliRailAgentId, activeRailId, railSelectionFromParams } from '../../lib/railActive'
import { DEFAULT_RAIL_PINNED_PLACEMENT } from '../../lib/responsivePrefs'

function jsonOk(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  } as Response
}

const LONG_NAME = 'OpenMuse Remote Orchestration Assistant Extra Long Label'

const PINS = [
  { id: 'agy_agent', name: 'AGY' },
  { id: 'cli_agent', name: 'CLI Agent' },
  { id: 'remote:openmuse', name: LONG_NAME },
  { id: 'team:alpha', name: 'Alpha Team' },
]

function mockSidebarFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/v1/preferences')) {
      return jsonOk({
        object: 'user_preferences',
        principal: 'session:test',
        guest: true,
        empty: false,
        favourites: PINS,
        hidden_agents: [],
      })
    }
    if (url.includes('team-rosters') || url.includes('team_rosters')) {
      return jsonOk({
        object: 'list',
        data: [{ id: 'alpha', name: 'Alpha Team', members: [] }],
      })
    }
    if (url.includes('/v1/remotes') || url.includes('remotes')) {
      return jsonOk({
        object: 'list',
        data: [{ id: 'openmuse', name: LONG_NAME, kind: 'remote', enabled: true }],
      })
    }
    if (url.includes('cli-agents') || url.includes('cli_agents')) {
      return jsonOk({
        object: 'list',
        data: [
          { id: 'cli_agent', object: 'cli.agent', name: 'cli_agent', cli: 'agy', kind: 'cli', installed: true },
        ],
        discovered: ['agy'],
        configured: ['agy'],
      })
    }
    if (url.includes('/v1/blueprints')) {
      return jsonOk({
        object: 'list',
        data: [
          {
            id: 'support',
            object: 'blueprint',
            name: 'Support',
            installed: true,
            compiled: true,
            rail: true,
            role: 'support',
          },
        ],
      })
    }
    if (url.includes('/v1/sessions') || url.includes('/v1/conversations')) {
      return jsonOk({ object: 'list', data: [] })
    }
    return jsonOk({ object: 'list', data: [] })
  })
}

function makeRailSectionProps(search: string, overrides: Record<string, unknown> = {}) {
  const params = new URLSearchParams(search.replace(/^\?/, ''))
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => <span data-testid={`av-${agentId}`} />,
    Link: ({ to, children, ...rest }: any) => (
      <a href={typeof to === 'string' ? to : '#'} {...rest}>
        {children}
      </a>
    ),
    NEEDS_APPROVAL_LABEL: 'Needs approval',
    RailSectionEmpty: () => null,
    RailSectionHeader: ({ name }: { name: string }) => <div>{name}</div>,
    UNASSIGNED_SECTION_ID: 'unassigned',
    activeRail: activeRailId(railSelectionFromParams(params)),
    activeCliRail: activeCliRailAgentId(params),
    agentChatHref: (id: string) =>
      id === 'agy_agent'
        ? '/chat?blueprint=cli_agent&cli=agy'
        : id.startsWith('remote:')
          ? `/chat?remote=${encodeURIComponent(id.slice(7))}`
          : id.startsWith('team:')
            ? `/chat?team=${encodeURIComponent(id.slice(5))}`
            : `/chat?blueprint=${encodeURIComponent(id)}`,
    agentLabel: (a: any) => a.name || a.id,
    agentRole: () => 'default',
    agentTurns: {},
    agents: [
      { id: 'agy_agent', name: 'AGY', kind: 'cli' },
      { id: 'cli_agent', name: 'CLI Agent', kind: 'cli' },
    ],
    allowListUnfavourite: vi.fn(),
    allowRowDrop: vi.fn(),
    allowSectionDrop: vi.fn(),
    approvalWaitIds: new Set<string>(),
    beginRowDrag: vi.fn(),
    canScroll: false,
    canScrollDown: false,
    canScrollUp: false,
    cancelSectionRename: vi.fn(),
    cliRunningIds: new Set<string>(),
    commitSectionRename: vi.fn(),
    defaultSessionForTeam: () => undefined,
    draggingId: null,
    dropActive: false,
    dropOnSection: vi.fn(),
    dropPin: vi.fn(),
    dropPinReorder: vi.fn(),
    dropTargetId: null,
    dropUnfavourite: vi.fn(),
    editingSectionId: null,
    editingSectionName: '',
    finishDrag: vi.fn(),
    isAvatarOnly: false,
    isHerdrAgent: () => false,
    isPinnedId: (id: string) => PINS.some((p) => p.id === id),
    isRemoteOffline: () => false,
    isUnassignedSection: (id: string) => id === 'unassigned',
    listDropActive: false,
    loadFailed: false,
    loadingList: false,
    markStackWorking: (faces: any[]) => ({ faces, anyWorking: false }),
    navScrollRef: { current: null },
    navigate: vi.fn(),
    openDefinition: vi.fn(),
    openPaneMenuAt: vi.fn(),
    openSectionMenuAt: vi.fn(),
    orderedRows: [],
    peekApprovalWait: () => false,
    peekCliRunning: () => false,
    pickOrClose: vi.fn(),
    railPinKeyboardReorder: () => false,
    renderAgentRow: () => null,
    renderRemoteRow: () => null,
    renderTeamRow: () => null,
    resolveMenuKind: () => 'agent',
    resolvedHiddenIds: [],
    roleBadgeLabel: () => '',
    roleCssClass: () => '',
    rowMenuHandlers: () => ({}),
    sectionBlocks: [],
    sectionDropId: null,
    setDropActive: vi.fn(),
    setEditingSectionName: vi.fn(),
    setListDropActive: vi.fn(),
    setSectionState: vi.fn(),
    setSubagentsCollapsed: vi.fn(),
    setCliCollapsed: vi.fn(),
    setRemoteCollapsed: vi.fn(),
    setApiCollapsed: vi.fn(),
    setOsCollapsed: vi.fn(),
    stackFacesForTeam: () => [],
    teamChatFaceStack: () => ({ face: null }),
    teamHideId: (id: string) => `team:${id}`,
    teamSidepaneStack: (faces: any[]) => ({ faces }),
    teams: [{ id: 'alpha', name: 'Alpha Team', members: [] }],
    toggleSectionCollapsed: vi.fn(),
    toggleSectionInternalOnly: vi.fn(),
    unreadIds: [],
    updateCanScroll: vi.fn(),
    visibleCount: 0,
    visiblePins: PINS,
    ...overrides,
  }
}

describe('AGY-HERDR-0913 — Pinned tile active state & accessible tooltip', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify(PINS))
    vi.stubGlobal('fetch', mockSidebarFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('activates agy_agent on restored ?blueprint=cli_agent&cli=agy without highlighting cli_agent and keeps active on mouse leave', () => {
    const props = makeRailSectionProps('?blueprint=cli_agent&cli=agy')
    render(<RailSections {...(props as any)} />)

    const grid = screen.getByTestId('agent-fav-grid')
    const agy = grid.querySelector('[data-agent-id="agy_agent"]') as HTMLElement
    const genericCli = grid.querySelector('[data-agent-id="cli_agent"]') as HTMLElement
    const remote = grid.querySelector('[data-agent-id="remote:openmuse"]') as HTMLElement

    expect(agy).toHaveClass('os-fav-tile--active')
    expect(agy).toHaveAttribute('aria-current', 'page')
    expect(genericCli).not.toHaveClass('os-fav-tile--active')
    expect(genericCli).not.toHaveAttribute('aria-current')
    expect(remote).not.toHaveClass('os-fav-tile--active')

    fireEvent.mouseEnter(agy)
    fireEvent.mouseLeave(agy)
    expect(agy).toHaveClass('os-fav-tile--active')
    expect(agy).toHaveAttribute('aria-current', 'page')
  })

  it('wires activeCliRail from AgentSidebar to pinned grid on initial load and updates on click to remote', async () => {
    function LocationProbe() {
      const loc = useLocation()
      return <div data-testid="loc-probe">{loc.search}</div>
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/chat?blueprint=cli_agent&cli=agy']}>
          <AgentSidebar onClose={() => {}} />
          <LocationProbe />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    const grid = await screen.findByTestId('agent-fav-grid')
    const agy = grid.querySelector('[data-agent-id="agy_agent"]') as HTMLElement
    const genericCli = grid.querySelector('[data-agent-id="cli_agent"]') as HTMLElement
    expect(agy).toHaveClass('os-fav-tile--active')
    expect(agy).toHaveAttribute('aria-current', 'page')
    expect(genericCli).not.toHaveClass('os-fav-tile--active')

    const remote = grid.querySelector('[data-agent-id="remote:openmuse"]') as HTMLElement
    fireEvent.click(remote)
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('remote=openmuse')
    expect(remote).toHaveClass('os-fav-tile--active')
    expect(remote).toHaveAttribute('aria-current', 'page')
    expect(agy).not.toHaveClass('os-fav-tile--active')
    expect(agy).not.toHaveAttribute('aria-current')
  })

  it('keeps team and remote precedence even when stale ?blueprint=cli_agent&cli=agy query is present', () => {
    const teamProps = makeRailSectionProps('?team=alpha&blueprint=cli_agent&cli=agy')
    const { rerender } = render(<RailSections {...(teamProps as any)} />)

    const grid = screen.getByTestId('agent-fav-grid')
    expect(grid.querySelector('[data-agent-id="team:alpha"]')).toHaveClass('os-fav-tile--active')
    expect(grid.querySelector('[data-agent-id="team:alpha"]')).toHaveAttribute('aria-current', 'page')
    expect(grid.querySelector('[data-agent-id="agy_agent"]')).not.toHaveClass('os-fav-tile--active')
    expect(grid.querySelector('[data-agent-id="cli_agent"]')).not.toHaveClass('os-fav-tile--active')

    // Even if a caller mistakenly passes a non-empty activeCliRail alongside team:/remote:
    const defensiveProps = makeRailSectionProps('?remote=openmuse&blueprint=cli_agent&cli=agy', {
      activeCliRail: 'agy_agent',
    })
    rerender(<RailSections {...(defensiveProps as any)} />)
    expect(grid.querySelector('[data-agent-id="remote:openmuse"]')).toHaveClass('os-fav-tile--active')
    expect(grid.querySelector('[data-agent-id="remote:openmuse"]')).toHaveAttribute('aria-current', 'page')
    expect(grid.querySelector('[data-agent-id="agy_agent"]')).not.toHaveClass('os-fav-tile--active')
    expect(grid.querySelector('[data-agent-id="cli_agent"]')).not.toHaveClass('os-fav-tile--active')
  })

  it('retains native title, aria-label, and single-line ellipsis name, and portals tooltip outside clipping scroller', () => {
    const props = makeRailSectionProps('?remote=openmuse')
    render(<RailSections {...(props as any)} />)

    const grid = screen.getByTestId('agent-fav-grid')
    const scroller = screen.getByTestId('rail-agent-scroller')
    const remote = grid.querySelector('[data-agent-id="remote:openmuse"]') as HTMLElement
    const nameEl = remote.querySelector('.os-fav-tile__name') as HTMLElement

    expect(remote).toHaveAttribute('title', LONG_NAME)
    expect(remote).toHaveAttribute('aria-label', LONG_NAME)
    expect(nameEl).toHaveAttribute('title', LONG_NAME)
    expect(nameEl).toHaveTextContent(LONG_NAME)

    // Hover opens portal tooltip in document.body
    fireEvent.mouseEnter(remote)
    const tip = screen.getByTestId('pin-tile-tooltip')
    expect(tip).toHaveAttribute('role', 'tooltip')
    expect(tip).toHaveTextContent(LONG_NAME)
    expect(tip.parentElement).toBe(document.body)
    expect(scroller.contains(tip)).toBe(false)
    expect(grid.contains(tip)).toBe(false)
    expect(remote.getAttribute('aria-describedby')).toBe(tip.id)

    // Mouse leave dismisses tooltip while preserving selected state
    fireEvent.mouseLeave(remote)
    expect(screen.queryByTestId('pin-tile-tooltip')).toBeNull()
    expect(remote).not.toHaveAttribute('aria-describedby')
    expect(remote).toHaveClass('os-fav-tile--active')
    expect(remote).toHaveAttribute('aria-current', 'page')
  })

  it('shows tooltip on keyboard focus and dismisses on Escape, blur, and dragStart', () => {
    const props = makeRailSectionProps('?blueprint=cli_agent&cli=agy')
    render(<RailSections {...(props as any)} />)
    const remote = screen.getByTestId('agent-fav-grid').querySelector('[data-agent-id="remote:openmuse"]') as HTMLElement

    // Focus -> Escape
    fireEvent.focus(remote)
    expect(screen.getByTestId('pin-tile-tooltip')).toHaveTextContent(LONG_NAME)
    fireEvent.keyDown(remote, { key: 'Escape' })
    expect(screen.queryByTestId('pin-tile-tooltip')).toBeNull()

    // Focus -> Blur
    fireEvent.focus(remote)
    expect(screen.getByTestId('pin-tile-tooltip')).toBeInTheDocument()
    fireEvent.blur(remote)
    expect(screen.queryByTestId('pin-tile-tooltip')).toBeNull()

    // Focus -> DragStart
    fireEvent.focus(remote)
    expect(screen.getByTestId('pin-tile-tooltip')).toBeInTheDocument()
    fireEvent.dragStart(remote)
    expect(screen.queryByTestId('pin-tile-tooltip')).toBeNull()
  })

  it('portals tooltip outside scroller even when mobile pinsInScroller is active', () => {
    window.localStorage.setItem(
      DEFAULT_RAIL_PINNED_PLACEMENT ? 'os_rail_pinned_placement' : 'unused',
      'scroller',
    )
    const props = makeRailSectionProps('?blueprint=cli_agent&cli=agy')
    render(<RailSections {...(props as any)} />)
    const scroller = screen.getByTestId('rail-agent-scroller')
    const remote = screen.getByTestId('agent-fav-grid').querySelector('[data-agent-id="remote:openmuse"]') as HTMLElement

    fireEvent.focus(remote)
    const tip = screen.getByTestId('pin-tile-tooltip')
    expect(tip.parentElement).toBe(document.body)
    expect(scroller.contains(tip)).toBe(false)
  })
})
