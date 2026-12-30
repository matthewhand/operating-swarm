/**
 * The panes must show the members the runtime is actually running.
 *
 * Both team messaging modes reach the rail and the chat header through the
 * same live working registry, so the drawing rule is identical for a live
 * roster and a declared (openai-agents) one:
 *
 * - a fan-out runs several members at once, so several faces animate;
 * - a single-active team answers with one member, so exactly one face does.
 *
 * The declared path used to rebuild its faces from the static persona parse
 * at the draw site, which dropped the working state entirely and left a
 * single-active team with nothing lit in either pane.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentSidebar from '../AgentSidebar'
import GroupAvatar from '../GroupAvatar'
import { ChatHeader } from '../../features/chat/ChatHeader'
import { isConversationTurnActive, resetTurnRegistry, recordTurnFrame } from '../../lib/agentTurns'
import { RAIL_WIDTH_STORAGE_KEY } from '../../lib/railResize'

const TEAM_ID = 'demo-sdlc-pipeline'

const blueprints = [
  {
    id: 'sdlc_handoff',
    object: 'blueprint' as const,
    name: 'SDLC Handoff',
    description: 'Single-active handoff graph',
    abbreviation: null,
    required_mcp_servers: [],
    tags: ['openai-agents'],
    installed: true,
    compiled: true,
    rail: true,
    persona_count: 3,
    personas: [{ name: 'BA' }, { name: 'Engineer' }, { name: 'Tester' }],
  },
]

/** The roster exactly as `/v1/team-rosters/` returns it. */
const teamRow = {
  id: TEAM_ID,
  name: 'Demo SDLC Pipeline',
  description: 'Single-active team',
  blueprint_id: 'sdlc_handoff',
  members: [
    { id: 'cos', name: 'Chief of Staff', kind: 'api', role: 'chief_of_staff' },
    { id: 'ba', name: 'BA', kind: 'api', role: 'default' },
    { id: 'engineer', name: 'Engineer', kind: 'api', role: 'default' },
    { id: 'tester', name: 'Tester', kind: 'api', role: 'default' },
  ],
}

/** What the roster parser hands `ChatPage` (`blueprint_id` → `blueprintId`). */
const team = { ...teamRow, blueprintId: 'sdlc_handoff', blueprint: 'sdlc_handoff' }

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('/v1/preferences')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'user_preferences',
            empty: true,
            favourites: [],
            hidden_agents: [],
          }),
        } as Response
      }
      if (url.includes('/v1/herdr-agents') || url.includes('/v1/cli-agents')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: [], rail: [] }),
        } as Response
      }
      if (url.includes('/v1/team-rosters') || url.includes('/team_rosters.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: [teamRow] }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: blueprints }),
      } as Response
    }),
  )
}

/**
 * A team member's turn is keyed by the `<seat>#<member>` lock key, so the
 * panes can only light that member if they resolve the key the same way the
 * registry does.
 */
function startMemberTurn(...members: string[]) {
  members.forEach((member, index) => {
    recordTurnFrame({
      kind: 'turn_started',
      turnId: `t${index}`,
      agentId: `team:${TEAM_ID}#${member}`,
    }, `team-${TEAM_ID}`)
  })
}

const WORKING_FACE_CLASS = 'os-group-avatar__face--working'

/** The group-avatar faces the panes are currently marking as working. */
function workingFaces(query: HTMLElement[]): string[] {
  return query
    .filter((face) => face.classList.contains(WORKING_FACE_CLASS))
    .map((face) => face.dataset.faceId ?? '')
}

const headerPills = () => screen.getAllByTestId('header-team-member-pill')
const workingPills = () => headerPills()
  .filter(pill => within(pill).getByTestId('member-avatar').dataset.working === 'true')
  .map(pill => pill.dataset.memberId)

async function findTeamRow(): Promise<HTMLElement> {
  const list = await screen.findByRole('navigation', { name: 'Agent list' })
  return within(list).findByRole('link', { name: /Demo SDLC Pipeline/ })
}

function renderRail() {
  localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, '280')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>
        <AgentSidebar open onClose={() => undefined} />
        <Routes>
          <Route path="/" element={<p>Home</p>} />
          <Route path="/chat" element={<p>Chat</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function headerGroupMembers() {
  return team.members.map(({ id, name }) => ({
    id, name, agentId: id, working: isConversationTurnActive(`team-${TEAM_ID}`, id),
  }))
}

function renderHeader() {
  return render(
    <ChatHeader
      GroupAvatar={GroupAvatar}
      AgentAvatar={({ active }: { active: boolean }) => <span data-testid="member-avatar" data-working={String(active)} />}
      ApiSessionSwitcher={() => null}
      AuxActivityIndicator={() => null}
      CliSessionSwitcher={() => null}
      ComputerControlStub={() => null}
      Folder={() => null}
      PanelLeft={() => null}
      Pencil={() => null}
      Settings={() => null}
      ThemeToggle={() => null}
      roleCssClass={() => ''}
      openRail={vi.fn()}
      openSettingsSheet={vi.fn()}
      openTeamEditor={vi.fn()}
      openAgentEditor={vi.fn()}
      requestAuxCancel={vi.fn()}
      setSearchParams={vi.fn()}
      setGenerationsOpen={vi.fn()}
      setSeatEffort={vi.fn()}
      navigateToPaletteAgent={vi.fn()}
      identityTitleRef={{ current: null }}
      wsRef={{ current: null }}
      auxTasks={[]}
      searchParams={new URLSearchParams()}
      teamFromUrl={TEAM_ID}
      teamChatMemberId="ba"
      selectedTeam={team}
      headerGroupMembers={headerGroupMembers()}
      selectedAgentName=""
      activeChatAgentId=""
    />,
  )
}

describe('declared team roster working faces', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('swarm_experimental_group_chats_in_rail', 'on')
    resetTurnRegistry()
    stubFetch()
  })

  afterEach(() => {
    resetTurnRegistry()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('sidepane lights only the answering member of a single-active team', async () => {
    startMemberTurn('ba')
    renderRail()
    const row = await findTeamRow()
    // The group avatar draws the blueprint's declared personas.
    await waitFor(() => {
      expect(within(row).getByTestId('team-chat-face')).toHaveAttribute(
        'data-member-count',
        '3',
      )
    })
    await waitFor(() => {
      expect(workingFaces(within(row).getAllByTestId('os-group-avatar-face'))).toEqual([
        `${TEAM_ID}:ba`,
      ])
    })
  })

  it('sidepane lights every member a fan-out runs at once', async () => {
    startMemberTurn('ba', 'tester')
    renderRail()
    const row = await findTeamRow()
    await waitFor(() => {
      expect(workingFaces(within(row).getAllByTestId('os-group-avatar-face'))).toEqual([
        `${TEAM_ID}:ba`,
        `${TEAM_ID}:tester`,
      ])
    })
  })

  it('sidepane is idle once the member turn finishes', async () => {
    startMemberTurn('ba')
    renderRail()
    const row = await findTeamRow()
    await waitFor(() => {
      expect(workingFaces(within(row).getAllByTestId('os-group-avatar-face'))).toEqual([
        `${TEAM_ID}:ba`,
      ])
    })
    recordTurnFrame({
      kind: 'turn_finished',
      turnId: 't0',
      agentId: `team:${TEAM_ID}#ba`,
    })
    await waitFor(() => {
      expect(workingFaces(within(row).getAllByTestId('os-group-avatar-face'))).toEqual([])
    })
  })

  it('chat header lights only the answering member of a single-active team', () => {
    startMemberTurn('ba')
    renderHeader()
    expect(headerPills()).toHaveLength(4)
    expect(workingPills()).toEqual(['ba'])
  })

  it('chat header lights every member a fan-out runs at once', () => {
    startMemberTurn('ba', 'tester')
    renderHeader()
    expect(workingPills()).toEqual(['ba', 'tester'])
  })

  it('chat header is idle once the member turn finishes', () => {
    startMemberTurn('ba')
    recordTurnFrame({
      kind: 'turn_finished',
      turnId: 't0',
      agentId: `team:${TEAM_ID}#ba`,
    })
    renderHeader()
    expect(headerPills()).toHaveLength(4)
    expect(workingPills()).toEqual([])
  })
})