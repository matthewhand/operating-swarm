/**
 * #856 slice I — the rail's pinned grid + section list are an independently
 * testable module (`sidebar/RailSections.tsx`), moved verbatim out of
 * AgentSidebar.tsx.
 *
 * Pinned contract (pure move — behavior unchanged):
 *
 * 1. RailSections renders the pinned-agents grid (`agent-fav-grid`) and the
 *    section list (`agent-list-drop` → `os-rail-sections`).
 * 2. An emptied Unassigned section renders nothing while idle (#688) — no
 *    permanent empty block.
 * 3. Section blocks carry their collapsed/custom/internal-only state as
 *    data-attributes for the tests and hotkey logic that key off them.
 * 4. AgentSidebar consumes the module and no longer declares the fav-grid /
 *    section JSX inline.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type React from 'react'
import RailSectionHeader from '../RailSectionHeader'
import { RailSections } from '../sidebar/RailSections'
import { markStackWorking, teamSidepaneStack, teamChatFaceStack } from '../../lib/avatarStack'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => <span data-testid="avatar">{agentId}</span>,
    RailSectionHeader: ({ name }: { name: string }) => <div data-testid="section-header">{name}</div>,
    RailSectionEmpty: () => null,
    Link: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    visiblePins: [],
    sectionBlocks: [
      {
        id: 'unassigned',
        name: 'Unassigned',
        rows: [],
        collapsed: false,
        custom: false,
        internalOnly: false,
      },
      {
        id: 'team-alpha',
        name: 'Alpha',
        rows: [{ id: 'r1', agent: { id: 'a1', name: 'Charles' } }],
        collapsed: false,
        custom: true,
        internalOnly: false,
      },
    ],
    draggingId: null,
    dropActive: false,
    listDropActive: false,
    sectionDropId: null,
    hiddenCount: 0,
    isAvatarOnly: false,
    isPinnedId: () => false,
    isUnassignedSection: (id: string) => id === 'unassigned',
    editingSectionId: null,
    editingSectionName: '',
    loadingList: false,
    loadFailed: false,
    visibleCount: 2,
    allowSectionDrop: vi.fn(),
    dropOnSection: vi.fn(),
    setDropActive: vi.fn(),
    setListDropActive: vi.fn(),
    allowListUnfavourite: vi.fn(),
    dropUnfavourite: vi.fn(),
    openPaneMenuAt: vi.fn(),
    openSectionMenuAt: vi.fn(),
    setSubagentsCollapsed: vi.fn(),
    setSectionState: vi.fn(),
    toggleSectionCollapsed: vi.fn(),
    toggleSectionInternalOnly: vi.fn(),
    startSectionRename: vi.fn(),
    cancelSectionRename: vi.fn(),
    navScrollRef: { current: null },
    updateCanScroll: vi.fn(),
    canScroll: false,
    orderedRows: [
      { id: 'r1', agent: { id: 'a1', name: 'Charles' } },
    ],
    renderAgentRow: (agent: { id: string; name: string }) => (
      <span data-testid="agent-row" data-agent-id={agent.id}>{agent.name}</span>
    ),
    renderRemoteRow: () => null,
    renderTeamRow: () => null,
    spillSlot: undefined,
    ...overrides,
  }
}

describe('#856 slice I — RailSections', () => {
  it('renders the pinned grid and the section list', () => {
    render(<RailSections {...baseProps() as React.ComponentProps<typeof RailSections>} />)
    expect(screen.getByTestId('agent-fav-grid')).toBeTruthy()
    expect(screen.getByTestId('agent-list-drop')).toBeTruthy()
    // sectionBlocks has 2 entries, but the emptied Unassigned block hides
    // while idle (#688) — exactly one <li data-testid=rail-section> renders.
    expect(screen.getAllByTestId('rail-section').length).toBe(1)
  })

  it('an emptied Unassigned section renders nothing while idle (#688)', () => {
    render(<RailSections {...baseProps() as React.ComponentProps<typeof RailSections>} />)
    const sections = screen.getAllByTestId('rail-section')
    expect(sections.some((s) => s.getAttribute('data-section-id') === 'unassigned')).toBe(false)
  })

  it('section blocks carry collapsed/custom/internal-only data-attributes', () => {
    render(<RailSections {...baseProps() as React.ComponentProps<typeof RailSections>} />)
    const alpha = screen
      .getAllByTestId('rail-section')
      .find((s) => s.getAttribute('data-section-id') === 'team-alpha')
    expect(alpha?.getAttribute('data-section-custom')).toBe('true')
    expect(alpha?.getAttribute('data-collapsed')).toBe('false')
  })

  it('rows render through the passed-in row renderers', () => {
    render(<RailSections {...baseProps() as React.ComponentProps<typeof RailSections>} />)
    expect(screen.getByTestId('agent-row')).toHaveTextContent('Charles')
  })

  function seat(id: string, name: string) {
    return { id, agent: { id, name } }
  }

  function block(
    id: string,
    name: string,
    rows: ReturnType<typeof seat>[],
    collapsed: boolean,
    custom = false,
    folder?: string,
  ) {
    return { id, name, rows, collapsed, custom, internalOnly: false, folder }
  }

  function renderRows(props: Record<string, unknown>) {
    return render(
      <RailSections
        {...baseProps({
          RailSectionHeader,
          renderAgentRow: (agent: { id: string; name: string }) => (
            <span data-testid="agent-row" data-agent-id={agent.id}>
              {agent.name}
            </span>
          ),
          ...props,
        }) as React.ComponentProps<typeof RailSections>}
      />,
    )
  }

  function sectionIds() {
    return screen.queryAllByTestId('rail-section').map((node) => node.getAttribute('data-section-id'))
  }

  it('avatar-only omits collapsed sections, including Unassigned and automatic blocks', () => {
    const collapsed = [
      block('unassigned', 'Unassigned', [seat('u1', 'Una')], true),
      block('os', 'OS', [seat('os1', 'Oscar')], true),
      block('remote', 'Remote', [seat('re1', 'Remy')], true),
      block('cli', 'CLI', [seat('cl1', 'Cleo')], true),
      block('api', 'API', [seat('ap1', 'Avery')], true),
      block('subagents', 'Subagents', [seat('su1', 'Sub')], true),
    ]
    renderRows({
      isAvatarOnly: true,
      visibleCount: 7,
      sectionBlocks: [...collapsed, block('team-alpha', 'Alpha', [seat('p1', 'Pat')], false, true)],
    })
    expect(sectionIds()).toEqual(['team-alpha'])
    const list = screen.getByTestId('agent-list-drop').querySelector('ul.os-rail-sections')
    expect(Array.from(list?.children ?? []).filter((node) => node.nodeName === 'LI')).toHaveLength(1)
    for (const name of ['Una', 'Oscar', 'Remy', 'Cleo', 'Avery', 'Sub']) {
      expect(screen.queryByText(name)).not.toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: /Unassigned|\bOS\b|Remote|\bCLI\b|\bAPI\b|Subagents/ })).not.toBeInTheDocument()
    const alpha = screen.getByTestId('rail-section')
    expect(alpha).toHaveAttribute('data-collapsed', 'false')
    expect(within(alpha).queryByTestId('rail-section-header')).not.toBeInTheDocument()
    expect(within(alpha).getByTestId('agent-row')).toHaveAttribute('data-agent-id', 'p1')
    expect(within(alpha).getByTestId('agent-row')).toHaveTextContent('Pat')
  })

  it('avatar-only expanded section renders its members', () => {
    renderRows({
      isAvatarOnly: true,
      sectionBlocks: [block('team-alpha', 'Alpha', [seat('p1', 'Pat'), seat('p2', 'Quinn')], false, true)],
      visibleCount: 2,
    })
    const alpha = screen.getByTestId('rail-section')
    expect(alpha).toHaveAttribute('data-section-id', 'team-alpha')
    expect(within(alpha).queryByTestId('rail-section-header')).not.toBeInTheDocument()
    expect(within(alpha).getAllByTestId('agent-row').map((node) => node.getAttribute('data-agent-id'))).toEqual([
      'p1',
      'p2',
    ])
  })

  it('wider width keeps a collapsed header clickable and hides its members', () => {
    const setSectionState = vi.fn()
    const setOsCollapsed = vi.fn()
    const setRemoteCollapsed = vi.fn()
    const setCliCollapsed = vi.fn()
    const setApiCollapsed = vi.fn()
    const setSubagentsCollapsed = vi.fn()
    renderRows({
      isAvatarOnly: false,
      setSectionState,
      setOsCollapsed,
      setRemoteCollapsed,
      setCliCollapsed,
      setApiCollapsed,
      setSubagentsCollapsed,
      visibleCount: 6,
      sectionBlocks: [
        block('unassigned', 'Unassigned', [seat('u1', 'Una')], true),
        block('os', 'OS', [seat('os1', 'Oscar')], true),
        block('remote', 'Remote', [seat('re1', 'Remy')], true),
        block('cli', 'CLI', [seat('cl1', 'Cleo')], true),
        block('api', 'API', [seat('ap1', 'Avery')], true),
        block('subagents', 'Subagents', [seat('su1', 'Sub')], true),
      ],
    })
    expect(sectionIds()).toEqual(['unassigned', 'os', 'remote', 'cli', 'api', 'subagents'])
    expect(screen.queryByTestId('agent-row')).not.toBeInTheDocument()
    for (const node of screen.getAllByTestId('rail-section')) {
      expect(node).toHaveAttribute('data-collapsed', 'true')
      expect(within(node).getByTestId('rail-section-header')).toBeInTheDocument()
    }
    fireEvent.click(screen.getByRole('button', { name: 'Expand Unassigned (1)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Expand OS (1)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Expand Remote (1)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Expand CLI (1)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Expand API (1)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Expand Subagents (1)' }))
    expect(setSectionState).toHaveBeenCalledTimes(1)
    expect(setOsCollapsed).toHaveBeenCalledTimes(1)
    expect(setRemoteCollapsed).toHaveBeenCalledTimes(1)
    expect(setCliCollapsed).toHaveBeenCalledTimes(1)
    expect(setApiCollapsed).toHaveBeenCalledTimes(1)
    expect(setSubagentsCollapsed).toHaveBeenCalledTimes(1)
  })

  it('AgentSidebar consumes the module (no inline section JSX)', () => {
    const fs = require('node:fs')
    const path = require('node:path')
    // eslint-disable-next-line testing-library/no-node-access -- raw source introspection, not DOM probing
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'components', 'AgentSidebar.tsx'),
      'utf8',
    )
    expect(src).toContain('RailSections {...railSectionsProps}')
    expect(src).not.toContain('os-fav-grid')
  })

  it('#2369: pinned team tile avatar reflects active worker (claude_cli) rather than first member (grok_cli)', () => {
    const team = {
      id: 't1',
      name: 'Alpha Team',
      members: [
        { id: 'grok_cli', name: 'Grok', startedAt: 200 },
        { id: 'claude_cli', name: 'Claude', startedAt: 100 },
        { id: 'member3', name: 'Third', startedAt: 50 },
        { id: 'member4', name: 'Fourth', startedAt: 25 },
      ],
    }
    const props = baseProps({
      visiblePins: [{ id: 'team:t1', name: 'Alpha Team' }],
      teams: [team],
      agents: [],
      teamHideId: (id: string) => `team:${id}`,
      defaultSessionForTeam: () => ({ memberId: 'grok_cli' }),
      stackFacesForTeam: () => [
        { id: 'grok_cli', name: 'Grok', startedAt: 200 },
        { id: 'claude_cli', name: 'Claude', startedAt: 100 },
        { id: 'member3', name: 'Third', startedAt: 50 },
        { id: 'member4', name: 'Fourth', startedAt: 25 },
      ],
      teamSidepaneStack,
      teamChatFaceStack,
      markStackWorking,
      cliRunningIds: new Set(['claude_cli']),
      peekCliRunning: () => false,
      approvalWaitIds: new Set(),
      peekApprovalWait: () => false,
      unreadIds: [],
      resolvedHiddenIds: [],
      resolveMenuKind: () => 'team',
      rowMenuHandlers: () => ({}),
      isHerdrAgent: () => false,
      agentChatHref: (id: string) => `/chat?id=${id}`,
      roleBadgeLabel: () => null,
      agentLabel: (a: any) => a?.name || a?.id || '',
      agentRole: () => 'default',
      AgentAvatar: ({ agentId, status, active }: any) => (
        <span data-testid="pin-avatar" data-agent-id={agentId} data-status={status} data-active={String(active)} />
      ),
    })

    const { container, rerender } = render(<RailSections {...props as any} />)
    const pinFace = container.querySelector('[data-testid="pin-team-face"]')
    expect(pinFace).not.toBeNull()
    // Must identify the active worker claude_cli, NOT grok_cli
    expect(pinFace).toHaveAttribute('data-active-worker-id', 'claude_cli')

    const avatar = pinFace?.querySelector('[data-testid="os-group-avatar"]')
    expect(avatar).toHaveAttribute('data-count', '3')
    expect(avatar).toHaveAttribute('data-member-count', '4')
    expect(avatar).toHaveAttribute('data-remainder', '1')
    expect(avatar?.querySelector('[data-testid="os-group-avatar-face"]')).toHaveAttribute('data-agent-id', 'claude_cli')
    expect(avatar?.querySelector('[data-testid="os-group-avatar-face"]')).toHaveAttribute('data-working', 'true')
    expect(pinFace?.querySelector('.os-team-face__channel-hash')).toHaveTextContent('#')
    expect(pinFace?.querySelector('[data-testid="pin-avatar"]')).toBeNull()

    // Turn completes (idle): roster order returns, and pin remains a channel.
    const idleProps = { ...props, cliRunningIds: new Set() }
    rerender(<RailSections {...idleProps as any} />)
    const idleAvatar = container.querySelector('[data-testid="os-group-avatar-face"]')
    expect(idleAvatar).toHaveAttribute('data-agent-id', 'grok_cli')
    expect(idleAvatar).toHaveAttribute('data-working', 'false')
  })

  it('Issue #2364: renders folder icon only by exception when folder is assigned to a section', () => {
    // 1. Unassigned section and custom section without folder: no folder affordance
    const { rerender } = renderRows({
      visibleCount: 2,
      sectionBlocks: [
        block('team-alpha', 'Alpha', [seat('p1', 'Pat')], false, true),
        block('unassigned', 'Unassigned', [seat('u1', 'Una')], false, false),
      ],
    })
    expect(screen.queryByTestId('rail-section-folder')).not.toBeInTheDocument()

    // 2. Assign folder to section: folder affordance appears with path
    rerender(
      <RailSections
        {...baseProps({
          RailSectionHeader,
          visibleCount: 2,
          sectionBlocks: [
            block('team-alpha', 'Alpha', [seat('p1', 'Pat')], false, true, '/workspace/alpha'),
            block('unassigned', 'Unassigned', [seat('u1', 'Una')], false, false),
          ],
        }) as any}
      />,
    )
    const folderIcon = screen.getByTestId('rail-section-folder')
    expect(folderIcon).toBeInTheDocument()
    expect(screen.getAllByTestId('rail-section-folder')).toHaveLength(1)
    expect(folderIcon).toHaveAttribute('data-folder', '/workspace/alpha')
    expect(folderIcon).toHaveAttribute('title', 'Working folder: /workspace/alpha')
    expect(folderIcon).toHaveAttribute('aria-label', 'Working folder /workspace/alpha')

    // 3. Clear folder: folder affordance disappears again
    rerender(
      <RailSections
        {...baseProps({
          RailSectionHeader,
          visibleCount: 2,
          sectionBlocks: [
            block('team-alpha', 'Alpha', [seat('p1', 'Pat')], false, true),
            block('unassigned', 'Unassigned', [seat('u1', 'Una')], false, false),
          ],
        }) as any}
      />,
    )
    expect(screen.queryByTestId('rail-section-folder')).not.toBeInTheDocument()

    // 4. Whitespace folder is treated as unset
    rerender(
      <RailSections
        {...baseProps({
          RailSectionHeader,
          visibleCount: 2,
          sectionBlocks: [
            block('team-alpha', 'Alpha', [seat('p1', 'Pat')], false, true, '   '),
            block('unassigned', 'Unassigned', [seat('u1', 'Una')], false, false),
          ],
        }) as any}
      />,
    )
    expect(screen.queryByTestId('rail-section-folder')).not.toBeInTheDocument()
  })
})
