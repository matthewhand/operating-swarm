import { useEffect, useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { rememberVerifiedAgentConversation } from '../lib/agentChat'
import { __resetRailPreviewScopeForTests, getRailPreviewScope } from '../lib/railPreviewScope'
import { render, screen, waitFor, within, fireEvent, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useSearchParams } from 'react-router-dom'
import AgentSidebar from './AgentSidebar'
import { declarations, rule } from '../lib/__tests__/helpers/cssRules'
import {
  animatedBusySelectors,
  busySeatMotion,
  readSeatCss,
  reducedMotionStillMarksBusy,
  unrenderableBusySelectors,
} from './__tests__/seatFaceMotion'
import SearchPalette, { OPEN_SEARCH_EVENT, type SearchPaletteOptions } from './SearchPalette'
import { HIDDEN_AGENTS_STORAGE_KEY, loadHiddenAgentIds, unhideAgentId } from '../lib/hiddenAgents'
import { PINNED_AGENTS_STORAGE_KEY } from '../lib/pinnedAgents'
import { OPEN_PLUGINS_EVENT } from '../lib/chromeOverlay'
import { OPEN_SETTINGS_EVENT } from './settings/kernel'
import { dispatchHostnameChanged } from '../lib/hostname'
import {
  GENERATION_COMPLETE_EVENT,
  RAIL_ORDER_STORAGE_KEY,
} from '../lib/railOrder'
import {
  BUMP_COMPLETED_KEY,
  BUMP_SCOPE_KEY,
} from '../lib/settingsPrefs'
import { RAIL_SECTIONS_STORAGE_KEY } from '../lib/railSections'
import { DELETED_RAIL_IDS_KEY } from '../lib/deletedRailIds'
import {
  AVATAR_ONLY_THRESHOLD,
  MIN_RAIL_WIDTH,
  TWO_COL_RAIL_WIDTH,
  ULTRACOMPACT_RAIL_WIDTH,
  THREE_COL_RAIL_WIDTH,
} from '../lib/railResize'
import { saveAgentSessions, type AgentSession } from '../lib/scaleOutSessions'
import { publishChatConnection, resetChatConnection } from '../lib/chatConnection'
import { publishExpectedSpaVersion, resetExpectedSpaVersion } from '../lib/spaHello'
import { notifyCliRunState, resetCliRunState } from '../lib/cliRunState'
import {
  NEEDS_APPROVAL_LABEL,
  notifyApprovalWait,
  resetAgentAttention,
} from '../lib/agentAttention'
import { isAgentTurnActive, recordTurnFrame, resetTurnRegistry } from '../lib/agentTurns'
import { recordFanOutLegTurn } from '../lib/fanOutLegTurns'

function blueprint(
  id: string,
  name: string,
  description: string,
  role?: string,
  avatar_path?: string,
) {
  const actualRole = role && !role.startsWith('/') ? role : undefined
  const actualAvatar = avatar_path || (role && role.startsWith('/') ? role : undefined)
  return {
    id,
    object: 'blueprint' as const,
    name,
    description,
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    ...(actualRole ? { role: actualRole } : {}),
    ...(actualAvatar ? { avatar_path: actualAvatar } : {}),
    rail: true,
  }
}

const blueprints = [
  blueprint('codey', 'Codey', 'Code assistant', '/avatars/codey_avatar.png'),
  blueprint('stewie', 'Stewie', 'Helpful agent'),
  blueprint('gate', 'Gate', 'Role: gate'),
  blueprint('skeptic', 'Skeptic', 'Role: skeptic'),
  blueprint('cos', 'Pat', 'Talks to any team.', 'chief_of_staff'),
]

const rosters = [
  {
    id: 'office',
    object: 'team_roster' as const,
    name: 'Office',
    members: [
      { id: 'research', kind: 'team', team_id: 'research', role: 'default', source: 'team:research' },
    ],
    wires: { handoff: true, as_tool: true },
  },
  {
    id: 'research',
    object: 'team_roster' as const,
    name: 'Research',
    members: [{ id: 'ada', kind: 'api', role: 'default', source: 'blueprint:ada' }],
    wires: { handoff: true, as_tool: true },
  },
]

function mockDataTransfer() {
  const store = new Map<string, string>()
  return {
    setData: (type: string, value: string) => {
      store.set(type, value)
    },
    getData: (type: string) => store.get(type) || '',
    effectAllowed: 'copyMove' as const,
    dropEffect: 'move' as const,
    types: [] as string[],
  }
}

function dragTo(source: Element, target: Element) {
  const dataTransfer = mockDataTransfer()
  // #761: zero-height jsdom rects resolve to 'above' (insert-before), the
  // historical behavior this suite pins.
  fireEvent.dragStart(source, { dataTransfer })
  fireEvent.dragEnter(target, { dataTransfer })
  fireEvent.dragOver(target, { dataTransfer })
  fireEvent.drop(target, { dataTransfer })
  fireEvent.dragEnd(source, { dataTransfer })
}

/** Hidden drop zone exists only during an actual drag. */
function dragToHidden(source: Element) {
  const dataTransfer=mockDataTransfer()
  fireEvent.dragStart(source,{dataTransfer})
  const target=screen.getByRole('region',{name:'Hidden Agents'})
  fireEvent.dragEnter(target,{dataTransfer})
  fireEvent.dragOver(target,{dataTransfer})
  fireEvent.drop(target,{dataTransfer})
  fireEvent.dragEnd(source,{dataTransfer})
}

function mockFetch(extraBlueprints = blueprints, extraRosters = rosters) {
  return vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    if (url.includes('/v1/preferences')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'user_preferences',
          principal: 'session:test',
          guest: true,
          empty: true,
          favourites: [],
          hidden_agents: [],
        }),
      } as Response
    }
    if (url.includes('team_rosters') || url.includes('team-rosters')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: extraRosters }),
      } as Response
    }
    if (url.includes('/v1/cli-sessions')) {
      if (method === 'POST' || url.includes('/select')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'cli_session_select',
            agent_id: 'cli_agent',
            cli: 'grok',
            conversation_id: 'cli-fresh-1',
            cli_session_id: null,
            messages: [],
            status: 'Started a new grok session.',
            collapsed_prior: false,
            import: 'none',
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'cli_session_list',
          agent_id: 'cli_agent',
          cli: 'grok',
          can_list: false,
          sessions: [],
          recent: [],
          empty_reason: "This CLI can't list sessions",
          activity_sot: 'swarm',
        }),
      } as Response
    }
    if (url.includes('/v1/cli-agents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          clis: ['grok', 'agy', 'opencode', 'pi'],
          native_consensus: {},
          catalog: {},
          rail: [
            { id: 'cli_agent', object: 'cli.agent', name: 'cli_agent', cli: 'grok', kind: 'cli', description: 'Host CLI', installed: true },
            { id: 'api_agent', object: 'cli.agent', name: 'api_agent', cli: '', kind: 'api', description: 'LiteLLM', installed: true },
          ],
        }),
      } as Response
    }
    if (url.includes('/v1/agents/designs')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'list',
          data: [
            {
              agent_id: 'waveshare-opencode',
              name: 'Waveshare OpenCode',
              kind: 'cli',
              cli: 'opencode',
              specialty: 'opencode CLI',
              description: 'Waveshare rover driver',
            },
          ],
        }),
      } as Response
    }
    if (url.includes('api.github.com')) {
      return { ok: false, status: 404, json: async () => ({}) } as Response
    }
    if (url.includes('/sessions')) {
      if (method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'agent_session',
            id: 'sess-new-1',
            conversation_id: 'sess-new-1',
            agent_id: 'codey',
            title: 'New session',
            snippet: '',
            created_at: '2026-09-05T00:00:00Z',
            updated_at: '2026-09-05T00:00:00Z',
            labels: [],
            cli_session_id: null,
            empty: true,
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'agent_session_list',
          agent_id: 'codey',
          sessions: [
            {
              id: 'agt-1-codey',
              conversation_id: 'agt-1-codey',
              agent_id: 'codey',
              title: 'Session 1',
              snippet: 'hello from session one',
              created_at: '2026-09-05T00:00:00Z',
              updated_at: '2026-09-05T00:10:00Z',
              labels: [],
              cli_session_id: null,
              status: 'finished',
            },
            {
              id: 'sess-notes',
              conversation_id: 'sess-notes',
              agent_id: 'codey',
              title: 'Notes',
              snippet: 'later notes',
              created_at: '2026-09-05T00:20:00Z',
              updated_at: '2026-09-05T00:30:00Z',
              labels: [],
              cli_session_id: null,
              status: 'finished',
            },
          ],
        }),
      } as Response
    }
    if (url.includes('/v1/herdr-agents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'list',
          data: [
            {
              id: 1,
              object: 'herdr.agent',
              kind: 'herdr',
              name: 'w3:p1',
              remote: '',
              created_at: '2026-09-03T00:00:00Z',
              updated_at: '2026-09-03T00:00:00Z',
            },
          ],
        }),
      } as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: extraBlueprints }),
    } as Response
  })
}

function SearchProbe() {
  const [params] = useSearchParams()
  return <span data-testid="os-test-search">{params.toString()}</span>
}

/** Hidden Agents opens the Search palette (REQ-190), not an in-rail dialog. */
function HiddenSearchHost() {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<SearchPaletteOptions | undefined>()
  useEffect(() => {
    const onOpen = (event: Event) => {
      setOptions((event as CustomEvent<SearchPaletteOptions>).detail)
      setOpen(true)
    }
    window.addEventListener(OPEN_SEARCH_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_SEARCH_EVENT, onOpen)
  }, [])
  return (
    <SearchPalette
      open={open}
      options={options}
      onClose={() => {
        setOpen(false)
        setOptions(undefined)
      }}
    />
  )
}

/** Empty `[]` is a user preference (no re-seed). Missing key = first load. */
function rememberEmptyFavourites() {
  localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
}

function renderSidebar(
  initialEntry = '/chat',
  onOpenSearch = () => undefined,
  viewportWidth?: number,
  showGroups = true,
) {
  if (showGroups) localStorage.setItem('swarm_experimental_group_chats_in_rail', 'on')
  // #1098: innerWidth is a getter-only accessor here; bare assignment throws
  // 'read only' once any test has redefined it via defineProperty. Always go
  // through defineProperty (configurable so later resets keep working).
  const desired = viewportWidth ?? (window.innerWidth === 1024 ? 1920 : window.innerWidth)
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: desired })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={onOpenSearch} />
        <HiddenSearchHost />
        <SearchProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function storedHidden(): string[] {
  return JSON.parse(localStorage.getItem(HIDDEN_AGENTS_STORAGE_KEY) || '[]')
}

function hiddenBotsButton(count: number) {
  const more=screen.getByTestId('os-rail-footer-more')
  if(more.getAttribute('aria-expanded')!=='true') fireEvent.click(more)
  return screen.getByRole('button', { name: `Hidden Agents ${count} (${count} hidden)` })
}

async function unhideFromSearch(label: string, agentId: string) {
  const dialog = await screen.findByRole('dialog', { name: 'Search' })
  const byName = within(dialog).queryByRole('button', {
    name: new RegExp(`^Unhide ${label}$`, 'i'),
  })
  const btn = byName || within(dialog).queryByTestId(`unhide-${agentId}`)
  if (btn) {
    fireEvent.click(btn)
    return
  }
  // Team roster ids stay hidden in localStorage but are not Search bot rows.
  unhideAgentId(agentId, loadHiddenAgentIds())
  window.dispatchEvent(new Event('storage'))
}

function railRow(id: string): Element | null {
  return document.querySelector(`[data-rail-id="${id}"]`)
}

/**
 * `data-rail-id` sits on the row for team/remote rows and on the wrapping
 * `<li>` for section rows, so the active class may be one level down.
 */
function isRowActive(id: string): boolean {
  const node = railRow(id)
  if (!node) return false
  if (node.classList.contains('os-agent-row--active')) return true
  return Boolean(node.querySelector('.os-agent-row--active'))
}

/**
 * #542: pins are where the active state actually broke. `pinActive` compared
 * against `selectedId`, which team/remote scopes blanked out to `''` — so no
 * pin could ever light up once the pane was on a team or a remote.
 */
function pinTile(id: string): Element | null {
  return document.querySelector(`.os-fav-tile[data-agent-id="${id}"]`)
}

function isPinActive(id: string): boolean {
  return Boolean(pinTile(id)?.classList.contains('os-fav-tile--active'))
}

function storedRailOrder(): string[] {
  return JSON.parse(localStorage.getItem(RAIL_ORDER_STORAGE_KEY) || '[]')
}

function railIds(list: HTMLElement): string[] {
  return [...list.querySelectorAll('[data-rail-id]')].map(
    (node) => node.getAttribute('data-rail-id') || '',
  )
}

/** Rail ids inside one section block, in DOM order. */
function sectionRailIds(list: HTMLElement, sectionId: string): string[] {
  const section = list.querySelector(
    `[data-testid="rail-section"][data-section-id="${sectionId}"]`,
  )
  if (!section) return []
  return [...section.querySelectorAll('[data-rail-id]')].map(
    (node) => node.getAttribute('data-rail-id') || '',
  )
}

function sectionOrder(list: HTMLElement): string[] {
  return [...list.querySelectorAll('[data-testid="rail-section"]')].map(
    (node) => node.getAttribute('data-section-id') || '',
  )
}

describe('AgentSidebar Grok rail', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('lists Primary first in Unassigned and does not filter the catalog from the rail Search field', async () => {
    const onOpenSearch = vi.fn()
    renderSidebar('/chat', onOpenSearch)

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const support = await within(list).findByRole('link', { name: /Primary/ })
    // Kind sections (Remote/CLI/API) lead the rail; Primary heads Unassigned.
    expect(sectionRailIds(list, 'unassigned')[0]).toBe('support')
    expect(support).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Stewie/ })).toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Gate/ })).not.toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Skeptic/ })).not.toBeInTheDocument()

    const search = screen.getByRole('button', { name: 'Search' })
    expect(search).toHaveClass('os-rail-search')
    expect(search).toHaveTextContent('Search')
    // The window listener accepts either chord. The chip's data attribute picks
    // the hide band for whichever label this platform paints.
    expect(search).toHaveAttribute('aria-keyshortcuts', 'Meta+K Control+K')
    const kbd = search.querySelector('.os-rail-search__kbd')
    expect(kbd?.textContent === '⌘K' || kbd?.textContent === 'Ctrl+K').toBe(true)
    expect(kbd).toHaveAttribute('data-search-hint', kbd?.textContent === '⌘K' ? 'meta' : 'ctrl')
    fireEvent.focus(search)
    fireEvent.click(search)
    expect(onOpenSearch).toHaveBeenCalled()
    expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Stewie/ })).toBeInTheDocument()
  })

  it('designed router agents appear in the rail and link to standard chat', async () => {
    renderSidebar('/chat')

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const row = await within(list).findByRole('link', { name: /Waveshare OpenCode/ })
    expect(row).toHaveAttribute('href', '/chat?blueprint=waveshare-opencode&cli=opencode')
    expect(row).not.toHaveAttribute('href', expect.stringContaining('/agents?agent='))
  })

  it('prevents regression of "Focused / 96 hidden agents": clicking designed agent does not route to /agents or hide agents', async () => {
    renderSidebar('/chat')

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const row = await within(list).findByRole('link', { name: /Waveshare OpenCode/ })
    // Must stay on standard chat href
    expect(row).toHaveAttribute('href', '/chat?blueprint=waveshare-opencode&cli=opencode')
    expect(row.getAttribute('href')).not.toMatch(/^\/agents\?/)
  })

  it('REQ-170: catalog recipes without rail stay off the AGENTS rail', async () => {
    const catalogOnly = [
      blueprint('support', 'Support', 'Onboarding', 'support'),
      {
        ...blueprint('poets', 'Poets', 'Poet swarm'),
        rail: false,
      },
      {
        ...blueprint('chucks_angels', "Chuck's Angels", 'Demo'),
        rail: false,
      },
      {
        ...blueprint('django_chat', 'Django Chat', 'Retired webui leftover'),
        rail: false,
      },
      {
        ...blueprint('moa', 'mixture_of_agents', 'MoA'),
        rail: false,
      },
      {
        ...blueprint('cli_fusion', 'cli_fusion', 'CLI fusion'),
        rail: false,
      },
      {
        ...blueprint('codey', 'Codey', 'Code assistant'),
        rail: false,
      },
    ]
    vi.stubGlobal('fetch', mockFetch(catalogOnly))
    renderSidebar('/chat')

    const rail = await screen.findByTestId('os-agent-rail')
    const list = screen.getByRole('navigation', { name: 'Agent list' })
    expect(await within(list).findByRole('link', { name: /Support/ })).toBeInTheDocument()
    expect(await within(list).findByRole('link', { name: /cli_agent/ })).toBeInTheDocument()
    for (const name of ['Poets', "Chuck's Angels", 'Django Chat', 'mixture_of_agents', 'cli_fusion', 'Codey']) {
      expect(within(rail).queryByRole('link', { name: new RegExp(name, 'i') })).not.toBeInTheDocument()
    }
  })

  it('REQ-170: a leftover pin of a catalog-only id does not re-enter the list', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'poets', name: 'Poets' }]),
    )
    const catalogOnly = [
      blueprint('support', 'Support', 'Onboarding', 'support'),
      { ...blueprint('poets', 'Poets', 'Poet swarm'), rail: false },
    ]
    vi.stubGlobal('fetch', mockFetch(catalogOnly))
    renderSidebar('/chat')

    const rail = await screen.findByTestId('os-agent-rail')
    expect(await within(rail).findByRole('link', { name: /Support/ })).toBeInTheDocument()
    await waitFor(() => {
      expect(within(rail).queryByRole('link', { name: /Poets/i })).not.toBeInTheDocument()
    })
    expect(screen.queryByRole('link', { name: 'Poets' })).not.toBeInTheDocument()
  })

  it('paints the same custom face on the Codey rail tile as the header would', async () => {
    renderSidebar('/chat?blueprint=codey')
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    const face = codey.querySelector('[data-agent-avatar]')
    expect(face).toHaveAttribute('data-agent-avatar', 'custom')
    expect(codey.querySelector('img')).toHaveAttribute('src', '/avatars/codey_avatar.png')
    const support = within(list).getByRole('link', { name: /Primary/ })
    expect(support.querySelector('[data-agent-avatar]')).toHaveAttribute(
      'data-agent-avatar',
      'default',
    )
  })

  it('groups cli_agent into the CLI block and api_agent into the API block in Remote/CLI/API order', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /cli_agent/ })
    expect(within(list).getByRole('link', { name: /cli_agent/ })).toHaveAttribute(
      'href',
      '/chat?blueprint=cli_agent&cli=grok',
    )
    expect(within(list).getByRole('link', { name: /api_agent/ })).toHaveAttribute(
      'href',
      '/chat?blueprint=api_agent',
    )
    // Kind membership: CLI holds cli-kind seats, API holds api-kind seats.
    expect(sectionRailIds(list, 'cli')).toContain('cli_agent')
    expect(sectionRailIds(list, 'api')).toEqual(['api_agent'])
    expect(sectionRailIds(list, 'api')).not.toContain('cli_agent')
    // A herdr seat is a remote-impl agent and lands in Remote, not Unassigned.
    expect(sectionRailIds(list, 'remote')).toContain('herdr:w3:p1')
    expect(sectionRailIds(list, 'cli')).not.toContain('herdr:w3:p1')
    // Block order: Remote, CLI, API, then Unassigned last.
    const order = sectionOrder(list)
    expect(order.indexOf('remote')).toBeLessThan(order.indexOf('cli'))
    expect(order.indexOf('cli')).toBeLessThan(order.indexOf('api'))
    expect(order.indexOf('api')).toBeLessThan(order.indexOf('unassigned'))
  })

  it('groups every visible row into exactly one block and drops nothing', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /Stewie/ })

    const railOrder = railIds(list)
    // No duplicate rows across sections.
    expect(new Set(railOrder).size).toBe(railOrder.length)
    // Every rendered [data-rail-id] lives inside a [data-section-id] block.
    const insideBlocks = sectionOrder(list).flatMap((id) => sectionRailIds(list, id))
    expect(insideBlocks.sort()).toEqual([...railOrder].sort())
  })

  it('offers Select session on a CLI rail row and on Codey (Django)', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    fireEvent.contextMenu(await within(list).findByRole('link', { name: /cli_agent/ }))
    expect(await screen.findByRole('menuitem', { name: 'Select session' })).toBeInTheDocument()
    // The action names its destination, so each seat's own name is part of
    // what the operator reads — which is also what tells two seats' menus apart.
    expect(screen.getByRole('menuitem', { name: /^cli_agent chat$/i })).toBeInTheDocument()

    fireEvent.contextMenu(await within(list).findByRole('link', { name: /Codey/ }))
    expect(screen.getByRole('menuitem', { name: 'Select session' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /^Codey chat$/i })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Hide from sidebar/i })).toBeInTheDocument()
  })

  it('opens the CLI session picker overlay from Select session without unmounting chat', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    fireEvent.contextMenu(await within(list).findByRole('link', { name: /cli_agent/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Select session' }))
    const picker = await screen.findByTestId('os-cli-session-picker')
    expect(picker).toBeInTheDocument()
    // The empty-list sentence is now the picker's single `role="status"` row,
    // resolved by `cliSessionListState` from the query's own outcome — so the
    // assertion below names the status KIND as well as the sentence. The old
    // `cli-session-empty` testid identified the row, not the property; the
    // property is "a seat that cannot list says so", and `paste-only` is the
    // catalog's name for that answer.
    const emptyRow = within(picker).getByTestId('os-cli-session-list-status')
    expect(emptyRow).toHaveAttribute('role', 'status')
    expect(emptyRow).toHaveAttribute('data-status', 'paste-only')
    expect(emptyRow).toHaveTextContent("This CLI can't list sessions")
    expect(within(picker).getByTestId('cli-session-start-new')).toBeInTheDocument()
    expect(list).toBeInTheDocument()
  })

  it('the CLI new-chat action posts start_new so the next send uses a fresh id', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    fireEvent.contextMenu(await within(list).findByRole('link', { name: /cli_agent/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /^cli_agent chat$/i }))
    await waitFor(() => {
      expect(screen.getByTestId('os-test-search')).toHaveTextContent('session=cli-fresh-1')
    })
    const posted = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some(
      (call: unknown[]) => {
        const [input, init] = call as [RequestInfo, RequestInit | undefined]
        const url = String(input)
        const body = typeof init?.body === 'string' ? init.body : ''
        return url.includes('/v1/cli-sessions/select') && body.includes('"start_new":true')
      },
    )
    expect(posted).toBe(true)
  })

  // #507: the old force-visible exemption (#321/#621) is gone — Hide and
  // Unhide are inverses for every rail kind, and the Hidden count is truthful.
  it('hides cli_agent and api_agent when their ids are in the hidden store', async () => {
    localStorage.setItem(
      HIDDEN_AGENTS_STORAGE_KEY,
      JSON.stringify(['cli_agent', 'api_agent', 'codey']),
    )
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /Primary/ })
    expect(within(list).queryByRole('link', { name: /cli_agent/ })).not.toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /api_agent/ })).not.toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    expect(hiddenBotsButton(3)).toBeInTheDocument()
  })

  it('seeds Hidden with gate and skeptic on first load; the Primary seat stays visible', async () => {
    renderSidebar()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const support = await within(list).findByRole('link', { name: /Primary/ })
    expect(sectionRailIds(list, 'unassigned')[0]).toBe('support')
    expect(support.className).not.toMatch(/os-agent-row--support/)
    expect(support.className).not.toMatch(/os-agent-role-/)
    expect(support.querySelector('.os-agent-role-badge')).toHaveTextContent('Primary')
    expect(within(list).queryByRole('link', { name: /Gate/ })).not.toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Skeptic/ })).not.toBeInTheDocument()

    await waitFor(() => {
      expect(storedHidden()).toEqual(['gate', 'skeptic'])
    })
    fireEvent.click(hiddenBotsButton(2))
    const dialog = await screen.findByRole('dialog', { name: 'Search' })
    expect(await within(dialog).findByText('Gate')).toBeInTheDocument()
    expect(within(dialog).getByText('Skeptic')).toBeInTheDocument()
    await unhideFromSearch('Gate', 'gate')
    await waitFor(() => {
      expect(storedHidden()).toEqual(['skeptic'])
    })
    expect(within(list).getByRole('link', { name: /Gate/ })).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Primary/ })).toBeInTheDocument()
  })

  it('does not re-seed when the user already customized hidden agents', async () => {
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify(['codey']))
    renderSidebar()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await waitFor(() => {
      expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    })
    expect(within(list).getByRole('link', { name: /Primary/ })).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Gate/ })).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Skeptic/ })).toBeInTheDocument()
    expect(storedHidden()).toEqual(['codey'])
  })

  it('hides from the list via context menu and unhides from the end-of-list popup', async () => {
    renderSidebar()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })

    fireEvent.contextMenu(codey)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Hide from sidebar/i }))

    await waitFor(() => {
      expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    })
    expect(within(list).getByRole('link', { name: /Stewie/ })).toBeInTheDocument()
    expect(storedHidden()).toEqual(['gate', 'skeptic', 'codey'])
    expect(screen.queryByRole('menuitem', { name: /Hide all/i })).not.toBeInTheDocument()

    fireEvent.click(hiddenBotsButton(3))
    await unhideFromSearch('Codey', 'codey')
    await waitFor(() => {
      expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    })
    expect(storedHidden()).toEqual(['gate', 'skeptic'])
    expect(hiddenBotsButton(2)).toBeInTheDocument()
  })

  it('opens the agent-scoped editor from the context menu', async () => {
    const opened: Array<{ agentId?: string }> = []
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent).detail || {})
    }
    window.addEventListener('swarm:open-agent-editor', onOpen)
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    fireEvent.contextMenu(codey)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Edit Profile$/i }))
    expect(opened).toEqual([{ agentId: 'codey', agentName: 'Codey' }])
    window.removeEventListener('swarm:open-agent-editor', onOpen)
  })

  it('REQ-98: context menu lists Notifications Off by default', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    fireEvent.contextMenu(codey)
    expect(await screen.findByRole('menuitem', { name: /Notifications: Off/i })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /Notifications: On/i })).not.toBeInTheDocument()
  })

  it('pins from the context menu onto the unlabeled favourite grid', async () => {
    renderSidebar()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    fireEvent.contextMenu(codey)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))

    const grid = screen.getByLabelText('Pinned agents')
    const tile = within(grid).getByRole('link', { name: 'Codey' })
    expect(tile).toBeInTheDocument()
    expect(tile.querySelector('.os-agent-avatar--lg')).toBeTruthy()
    expect(tile.querySelector('.os-fav-tile__name')).toHaveTextContent('Codey')
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'codey', name: 'Codey' },
    ])
  })

  it('offers Select session and the new-chat action on an API agent, not on a team row', async () => {
    const owner = 'f'.repeat(64)
    const fallback = mockFetch()
    __resetRailPreviewScopeForTests()
    vi.stubGlobal('fetch', async (input: RequestInfo, init?: RequestInit) => {
      if (String(input).includes('/v1/preferences') && init?.cache === 'no-store') {
        return new Response(JSON.stringify({ guest: false, rail_cache_scope: owner }))
      }
      return fallback(input, init)
    })
    renderSidebar('/chat?blueprint=codey')
    await waitFor(() => expect(getRailPreviewScope()).toBe(owner))
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    fireEvent.contextMenu(codey)
    expect(await screen.findByRole('menuitem', { name: /Select session/i })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /^Codey chat$/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: /Select session/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Codey sessions' })
    expect(within(dialog).getByRole('option', { name: /Notes/ })).toBeInTheDocument()
    // The picker's footer action carries the SAME seat name as the rail menu
    // item, because both are built by one `newChatLabel`. Two surfaces with
    // two strings is how "New session" ended up on both in the first place.
    expect(within(dialog).getByRole('button', { name: /^Codey chat$/i })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('option', { name: /Notes/ }))
    expect(screen.getByTestId('os-test-search')).toHaveTextContent('session=sess-notes')
    expect(codey).not.toHaveAttribute('href', expect.stringContaining('session=sess-notes'))
    await act(async () => rememberVerifiedAgentConversation('codey', 'sess-notes', owner))
    await waitFor(() => {
      expect(within(list).getByRole('link', { name: /Codey/ })).toHaveAttribute(
        'href',
        expect.stringContaining('session=sess-notes'),
      )
    })

    fireEvent.contextMenu(await within(list).findByRole('link', { name: /Office \(team\)/ }))
    expect(screen.queryByRole('menuitem', { name: /Select session/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /^Codey chat$/i })).not.toBeInTheDocument()
    __resetRailPreviewScopeForTests()
  })

  it('creates an empty Django session from the new-chat action and keeps chat mounted', async () => {
    renderSidebar('/chat?blueprint=codey')
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    fireEvent.contextMenu(await within(list).findByRole('link', { name: /Codey/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Codey chat$/i }))
    await waitFor(() => {
      expect(screen.getByTestId('os-test-search')).toHaveTextContent('session=sess-new-1')
    })
  })

  it('#182: consolidates Plugins, Routines and Groups out of the rail footer and opens Workspace controls from Settings', async () => {
    const opened: Array<Record<string, unknown>> = []
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent).detail || {})
    }
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen)
    try {
      renderSidebar('/chat')

      await screen.findByRole('navigation', { name: 'Agent list' })
      expect(screen.queryByTestId('os-plugins-button')).toBeNull()
      expect(screen.queryByTestId('os-calendar-button')).toBeNull()
      expect(screen.queryByTestId('os-teams-button')).toBeNull()

      const trigger = screen.getByTestId('os-rail-settings-button')
      fireEvent.click(trigger)
      expect(opened).toEqual([{ section: 'workspace', openNavigation: true, trigger }])
      expect(opened[0]?.trigger).toBe(trigger)
    } finally {
      window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen)
    }
  })

  it.each([1440,805,390])('at %ipx Hidden Agents count is only inside hamburger and preserves real unhide', async width=>{
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify(['gate','skeptic']))
    const view=renderSidebar('/chat',()=>undefined,width)
    const list=await screen.findByRole('navigation',{name:'Agent list'})
    await within(list).findByRole('link',{name:/Primary/})
    expect(screen.queryByRole('button',{name:/Hidden Agents 2/})).toBeNull()
    expect(screen.queryByTestId('hidden-bots-row')).toBeNull()
    const more=screen.getByTestId('os-rail-footer-more')
    fireEvent.click(more)
    const actions=screen.getByRole('group',{name:'Rail actions'})
    const hidden=within(actions).getByRole('button',{name:/Hidden Agents 2/})
    expect(within(actions).getAllByRole('button')[0]).toBe(hidden)
    expect(within(hidden).getByTestId('os-hidden-bots-count')).toHaveTextContent('2')
    fireEvent.keyDown(hidden,{key:'Escape'})
    expect(more).toHaveFocus()
    expect(screen.queryByRole('button',{name:/Hidden Agents 2/})).toBeNull()
    fireEvent.click(more)
    fireEvent.click(within(screen.getByRole('group',{name:'Rail actions'})).getByRole('button',{name:/Hidden Agents 2/}))
    expect(more).toHaveAttribute('aria-expanded','false')
    await unhideFromSearch('Gate','gate')
    await waitFor(()=>expect(storedHidden()).toEqual(['skeptic']))
    view.unmount()
    renderSidebar('/chat',()=>undefined,width)
    await screen.findByRole('navigation',{name:'Agent list'})
    expect(screen.queryByRole('button',{name:/Hidden Agents 1/})).toBeNull()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    await waitFor(()=>expect(within(screen.getByRole('group',{name:'Rail actions'})).getByRole('button',{name:/Hidden Agents 1/})).toBeVisible())
  })

  it('keeps host, Settings and hamburger as primary controls and secondary actions inside one menu', async () => {
    renderSidebar('/chat')
    const footer = await screen.findByTestId('sidebar-footer-container')
    const more = screen.getByTestId('os-rail-footer-more')
    const gear = screen.getByTestId('os-rail-settings-button')
    expect(screen.queryByTestId('os-rail-stats')).toBeNull()
    expect(gear.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(more)
    const group = within(footer).getByRole('group', { name: 'Rail actions' })
    for (const id of ['os-rail-stats', 'os-plugins-button', 'os-calendar-button', 'os-teams-button', 'os-rail-feedback-button']) {
      expect(within(group).getByTestId(id)).toBeInTheDocument()
      expect(screen.getAllByTestId(id)).toHaveLength(1)
    }
    expect(group.contains(gear)).toBe(false)
    expect(group.contains(screen.getByTestId('os-instance-picker'))).toBe(false)
    expect(group.contains(screen.getByTestId('rail-server-icon'))).toBe(false)
    expect(screen.queryByTestId('os-rail-fleet-link')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('rail-server-icon')).toHaveLength(1)
    const opened: Array<Record<string, unknown>> = []
    const listener = (event: Event) => opened.push((event as CustomEvent).detail)
    window.addEventListener(OPEN_SETTINGS_EVENT, listener)
    try {
      fireEvent.click(screen.getByTestId('os-rail-stats'))
      expect(opened).toEqual([expect.objectContaining({ section: 'usage-quotas' })])
      expect(more).toHaveAttribute('aria-expanded', 'false')
    } finally {
      window.removeEventListener(OPEN_SETTINGS_EVENT, listener)
    }
  })

  it('exposes the hostname on the server button and Settings in the footer', async () => {
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    await screen.findByRole('navigation', { name: 'Agent list' })
    expect(screen.getByRole('button', { name: 'Plugins' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Hostname')).not.toBeInTheDocument()
    expect(document.getElementById('os-rail-hostname')).toBeNull()
    expect(screen.getByTestId('rail-server-icon')).toHaveAttribute('aria-label', 'Remote sessions (localhost)')
    expect(screen.getByTestId('os-rail-settings-button')).toBeInTheDocument()
  })

  it('syncs hostname live without reload when HOSTNAME_CHANGED_EVENT is dispatched (REQ-188B-2)', async () => {
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    await screen.findByRole('navigation', { name: 'Agent list' })
    const server = screen.getByTestId('rail-server-icon')
    expect(server).toHaveAttribute('aria-label', 'Remote sessions (localhost)')

    act(() => {
      dispatchHostnameChanged('remote.box.net')
    })
    expect(screen.getByTestId('rail-server-icon')).toHaveAttribute('aria-label', 'Remote sessions (remote.box.net)')
  })

  it('renders a server icon left of hostname and clicking it opens remote sessions popup (REQ-118)', async () => {
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    await screen.findByRole('navigation', { name: 'Agent list' })
    const serverBtn = screen.getByTestId('rail-server-icon')
    expect(serverBtn).toBeInTheDocument()
    expect(serverBtn).toHaveAttribute('aria-label', 'Remote sessions (localhost)')

    expect(screen.queryByTestId('remote-sessions-popup')).toBeNull()
    fireEvent.click(serverBtn)
    expect(screen.getByTestId('remote-sessions-popup')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('remote-sessions-popup')).toBeNull()
  })

  // #1911 SUPERSEDES the idle half of this one. It used to end with
  // `data-kind="idle"` and a single-svg assertion, i.e. it pinned a permanent
  // circled-i sitting right of the system name. That control was the issue
  // tracker's only route from the rail, at a 20x20 hit target below the 24px
  // minimum and unmounted in the avatar-only rail; the requirement has changed to
  // "the tracker is a named Feedback row, and the chrome renders nothing when
  // there is nothing to report" (RailFeedbackItem1911.test.tsx owns the new
  // control). What this test still holds is REQ-78's actual claim — that the
  // chrome occupies the hostname row's right end, in that order — because the
  // two states that remain are about THIS deployment and belong beside the
  // hostname they refer to. Those are now driven through the alarm path, where
  // the chrome exists at all.
  it('reserves the update chrome slot immediately right of the system name (REQ-78)', async () => {
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    await screen.findByRole('navigation', { name: 'Agent list' })
    const server = screen.getByTestId('rail-server-icon')
    const row = server.closest('.os-rail-hostname-row')
    expect(row).toBeTruthy()
    expect(document.getElementById('os-rail-hostname')).toBeNull()
    expect(row?.contains(server)).toBe(true)
    // Idle is not an update, so the rail's chrome state contributes no DOM at
    // all. The compact row has no hostname text field; the server button's
    // accessible name carries it, and the chrome slot is the next sibling.
    expect(row?.querySelectorAll('[data-testid="rail-update-chrome"]')).toHaveLength(0)
    expect(screen.queryAllByTestId('rail-update-chrome')).toHaveLength(0)

    // The alarm path, where the chrome exists at all. The version is published
    // and reset inside the test rather than from the describe's hooks: this file
    // is 3,600 lines shared with five other lanes, and leaking a "the backend is
    // newer" state into whatever runs next would fail something unrelated for a
    // reason no reader could find.
    try {
      act(() => {
        publishExpectedSpaVersion('9.9.9')
      })
      const chrome = await screen.findByTestId('rail-update-chrome')
      expect(row?.contains(chrome)).toBe(true)
      expect(server.compareDocumentPosition(chrome) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(chrome).toHaveAttribute('data-kind', 'local')
      expect(chrome.querySelectorAll('svg')).toHaveLength(1)
    } finally {
      act(() => {
        resetExpectedSpaVersion()
      })
    }
  })

  it('#400 rail hostname is never a loopback IP', async () => {
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    await screen.findByRole('navigation', { name: 'Agent list' })
    const label = screen.getByTestId('rail-server-icon').getAttribute('aria-label') ?? ''
    expect(label).toContain('localhost')
    expect(label).not.toContain('127.0.0.1')
    expect(label).not.toContain('::1')
  })

  it('#401 rail names keep a title with the full label', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const support = await within(list).findByRole('link', { name: /Primary/ })
    const nameEl = within(support).getByTestId('rail-agent-name')
    expect(nameEl).toHaveTextContent('OS Bot')
    expect(nameEl).toHaveAttribute('title', 'OS Bot')
  })

  it('#404 agent list scroller has footer clearance padding (idle: pb-4; #729 expands to pb-16 mid-drag)', async () => {
    renderSidebar()
    await screen.findByRole('navigation', { name: 'Agent list' })
    // #729 supersedes the constant pb-16: the 4rem drag-era clearance is
    // reserved only while a drag is in progress; idle rows reclaim the height.
    expect(screen.getByTestId('rail-agent-scroller').className).toMatch(/pb-4/)
    expect(screen.getByTestId('rail-agent-scroller').className).not.toMatch(/pb-16/)
  })

  it('paints a red dot on rail-server-icon when local WS is disconnected (REQ-195)', async () => {
    resetChatConnection()
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    await screen.findByRole('navigation', { name: 'Agent list' })
    const serverBtn = screen.getByTestId('rail-server-icon')
    expect(serverBtn).toBeInTheDocument()
    expect(screen.queryByTestId('local-server-status-dot')).not.toBeInTheDocument()

    act(() => {
      publishChatConnection('closed')
    })
    expect(screen.getByTestId('local-server-status-dot')).toBeInTheDocument()

    act(() => {
      publishChatConnection('open')
    })
    expect(screen.queryByTestId('local-server-status-dot')).not.toBeInTheDocument()
    resetChatConnection()
  })

  it('keeps zero count in the hamburger and no idle drop zone', async () => {
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY,JSON.stringify([]))
    renderSidebar()
    await screen.findByRole('navigation',{name:'Agent list'})
    expect(screen.queryByRole('region',{name:'Hidden Agents'})).toBeNull()
    expect(screen.queryByRole('button',{name:/Hidden Agents/i})).toBeNull()
    expect(within(hiddenBotsButton(0)).getByTestId('os-hidden-bots-count')).toHaveTextContent('0')
    expect(screen.queryByRole('button',{name:/Hide all/i})).toBeNull()
  })

  it('reveals a temporary hide drop target and removes it on drop', async () => {
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY,JSON.stringify([]))
    renderSidebar()
    const list=await screen.findByRole('navigation',{name:'Agent list'})
    const codey=await within(list).findByRole('link',{name:/Codey/})
    expect(screen.queryByRole('region',{name:'Hidden Agents'})).toBeNull()
    const dataTransfer=mockDataTransfer()
    fireEvent.dragStart(codey,{dataTransfer})
    const zone=screen.getByRole('region',{name:'Hidden Agents'})
    expect(zone).toHaveAttribute('data-empty','true')
    expect(screen.getByText(/drop here to hide/i)).toBeVisible()
    fireEvent.dragOver(zone,{dataTransfer})
    expect(zone).toHaveAttribute('data-drag-over','true')
    expect(zone).toHaveClass('os-hidden-bots--active')
    fireEvent.drop(zone,{dataTransfer})
    fireEvent.dragEnd(codey,{dataTransfer})
    await waitFor(()=>expect(within(list).queryByRole('link',{name:/Codey/})).toBeNull())
    expect(storedHidden()).toEqual(['codey'])
    expect(screen.queryByRole('region',{name:'Hidden Agents'})).toBeNull()
    expect(hiddenBotsButton(1)).toBeInTheDocument()
  })

  it('keeps the count visible when the hamburger row is hovered', async () => {
    renderSidebar()
    await screen.findByRole('navigation',{name:'Agent list'})
    const trigger=hiddenBotsButton(2)
    expect(within(trigger).getByText('Hidden Agents')).toBeInTheDocument()
    fireEvent.mouseEnter(trigger)
    expect(within(trigger).getByTestId('os-hidden-bots-count')).toHaveTextContent('2')
  })

  it('drags the Primary seat onto temporary Hidden and persists the id', async () => {
    renderSidebar()
    const list=await screen.findByRole('navigation',{name:'Agent list'})
    const support=await within(list).findByRole('link',{name:/Primary/})
    const dataTransfer=mockDataTransfer()
    fireEvent.dragStart(support,{dataTransfer})
    expect(support).toHaveClass('os-agent-row--dragging')
    const zone=screen.getByRole('region',{name:'Hidden Agents'})
    fireEvent.dragOver(zone,{dataTransfer})
    expect(zone).toHaveAttribute('data-drag-over','true')
    fireEvent.drop(zone,{dataTransfer});fireEvent.dragEnd(support,{dataTransfer})
    await waitFor(()=>expect(within(list).queryByRole('link',{name:/Support/})).toBeNull())
    expect(storedHidden()).toEqual(['gate','skeptic','support'])
    expect(hiddenBotsButton(3)).toBeInTheDocument()
    expect(screen.queryByRole('button',{name:/Hide all/i})).toBeNull()
  })

  it('drags a default agent onto Hidden; Unhide restores; no Hide-all', async () => {
    renderSidebar()
    const list=await screen.findByRole('navigation',{name:'Agent list'})
    dragToHidden(await within(list).findByRole('link',{name:/Codey/}))
    await waitFor(()=>expect(within(list).queryByRole('link',{name:/Codey/})).toBeNull())
    expect(storedHidden()).toEqual(['gate','skeptic','codey'])
    fireEvent.click(hiddenBotsButton(3))
    await unhideFromSearch('Codey','codey')
    await waitFor(()=>expect(within(list).getByRole('link',{name:/Codey/})).toBeInTheDocument())
    expect(storedHidden()).toEqual(['gate','skeptic'])
    expect(hiddenBotsButton(2)).toBeInTheDocument()
    expect(screen.queryByRole('button',{name:/Hide all/i})).toBeNull()
  })

  it('hides role agents using the temporary drop zone', async () => {
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY,JSON.stringify([]))
    renderSidebar()
    const list=await screen.findByRole('navigation',{name:'Agent list'})
    dragToHidden(await within(list).findByRole('link',{name:/Gate/}))
    dragToHidden(await within(list).findByRole('link',{name:/Skeptic/}))
    await waitFor(()=>{
      expect(within(list).queryByRole('link',{name:/Gate/})).toBeNull()
      expect(within(list).queryByRole('link',{name:/Skeptic/})).toBeNull()
    })
    expect(storedHidden()).toEqual(['gate','skeptic'])
    expect(hiddenBotsButton(2)).toBeInTheDocument()
  })

  it('no-ops when a row is dropped onto itself', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    dragTo(codey, codey)
    expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(storedHidden()).toEqual(['gate', 'skeptic'])
  })

  it('hides a pinned favourite from the grid but keeps the pin for Unhide', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    fireEvent.contextMenu(codey)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))
    const grid = screen.getByLabelText('Pinned agents')
    const tile = within(grid).getByRole('link', { name: 'Codey' })
    expect(tile).toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()

    dragToHidden(tile)

    await waitFor(() => {
      expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    })
    expect(within(grid).queryByRole('link', { name: 'Codey' })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'codey', name: 'Codey' },
    ])
    expect(storedHidden()).toEqual(['gate', 'skeptic', 'codey'])
  })

  it('restores a favourite pin after hide then unhide, including after remount', async () => {
    const first = renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    fireEvent.contextMenu(await within(list).findByRole('link', { name: /Codey/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))
    const grid = screen.getByLabelText('Pinned agents')
    expect(within(grid).getByRole('link', { name: 'Codey' })).toBeInTheDocument()

    fireEvent.contextMenu(within(grid).getByRole('link', { name: 'Codey' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Hide from sidebar/i }))
    await waitFor(() => {
      expect(within(grid).queryByRole('link', { name: 'Codey' })).not.toBeInTheDocument()
    })
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'codey', name: 'Codey' },
    ])

    first.unmount()
    renderSidebar()
    const listAfter = await screen.findByRole('navigation', { name: 'Agent list' })
    const gridAfter = screen.getByLabelText('Pinned agents')
    const unhideTrigger = hiddenBotsButton(3)
    expect(within(gridAfter).queryByRole('link', { name: 'Codey' })).not.toBeInTheDocument()
    expect(within(listAfter).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()

    fireEvent.click(unhideTrigger)
    await unhideFromSearch('Codey', 'codey')
    await waitFor(() => {
      expect(within(gridAfter).getByRole('link', { name: 'Codey' })).toBeInTheDocument()
    })
    expect(within(listAfter).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'codey', name: 'Codey' },
    ])
  })

  it('does not pin on unhide when the agent was never favourited', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    fireEvent.contextMenu(await within(list).findByRole('link', { name: /Codey/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Hide from sidebar/i }))
    fireEvent.click(hiddenBotsButton(3))
    await unhideFromSearch('Codey', 'codey')
    await waitFor(() => {
      expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    })
    expect(within(screen.getByLabelText('Pinned agents')).queryByRole('link', { name: 'Codey' })).not.toBeInTheDocument()
  })

  it('keeps saved Herdr history under the stable provider name', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const herdr = await within(list).findByRole('link', { name: /herdr/i })
    expect(herdr).not.toHaveTextContent('w3:p1')
    expect(herdr).toHaveAttribute('href', '/chat?remote=herdr&session=w3%3Ap1')
    expect(herdr).toHaveTextContent('Saved history')
  })

  it('keeps the rail role badge as non-interactive text inside the row link (#332)', async () => {
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([]))
    const opened: Array<Record<string, unknown>> = []
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent).detail || {})
    }
    window.addEventListener('swarm:open-settings', onOpen)
    renderSidebar()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const gate = await within(list).findByRole('link', { name: /Gate/ })
    const badge = gate.querySelector('.os-agent-role-badge')
    expect(badge).not.toBeNull()
    expect(badge).toHaveAttribute('data-definition-id', 'gate')
    expect(badge).not.toHaveAttribute('role', 'button')
    expect(badge).not.toHaveAttribute('tabindex')
    expect(within(list).queryByRole('button', { name: 'Open gate settings' })).not.toBeInTheDocument()
    fireEvent.click(badge!)
    expect(opened).toEqual([])
    window.removeEventListener('swarm:open-settings', onOpen)
  })

  it('has no hover-edit pencil on role rows; Edit Profile on the context menu opens the agent editor', async () => {
    // REQ-26 first-load seed hides gate/skeptic; show all roles for this check.
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([]))
    const opened: Array<{ agentId?: string }> = []
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent).detail || {})
    }
    window.addEventListener('swarm:open-agent-editor', onOpen)
    renderSidebar()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const support = await within(list).findByRole('link', { name: /Primary/ })
    expect(screen.queryByRole('button', { name: 'Edit Primary' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit Gate' })).not.toBeInTheDocument()
    expect(document.querySelector('.os-agent-edit')).not.toBeInTheDocument()
    expect(within(list).queryByRole('menuitem', { name: /Hide all/i })).not.toBeInTheDocument()

    fireEvent.contextMenu(support)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Edit Profile$/i }))
    expect(opened).toEqual([{ agentId: 'support', agentName: 'OS Bot' }])
    window.removeEventListener('swarm:open-agent-editor', onOpen)
  })

  it('persists a native drag reorder and leaves favourite tiles alone', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const stewie = await within(list).findByRole('link', { name: /Stewie/ })
    const support = await within(list).findByRole('link', { name: /Primary/ })
    const codey = within(list).getByRole('link', { name: /Codey/ })

    fireEvent.contextMenu(codey)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))
    const grid = screen.getByLabelText('Pinned agents')
    expect(within(grid).getByRole('link', { name: 'Codey' })).toBeInTheDocument()

    expect(sectionRailIds(list, 'unassigned')[0]).toBe('support')
    dragTo(stewie, support)

    await waitFor(() => {
      expect(sectionRailIds(list, 'unassigned')[0]).toBe('stewie')
    })
    expect(storedRailOrder()[0]).toBe('stewie')
    expect(within(list).getByRole('link', { name: /Primary/ })).toBeInTheDocument()
    expect(within(grid).getByRole('link', { name: 'Codey' })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'codey', name: 'Codey' },
    ])
    expect(within(grid).getAllByRole('link').map((link) => link.getAttribute('aria-label'))).toEqual([
      'Codey',
    ])
  })

  it('reloads a persisted rail order without scrambling favourite tiles', async () => {
    localStorage.setItem(RAIL_ORDER_STORAGE_KEY, JSON.stringify(['stewie', 'support', 'codey']))
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'codey', name: 'Codey' }]),
    )
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await waitFor(() => {
      expect(sectionRailIds(list, 'unassigned')[0]).toBe('stewie')
    })
    const grid = screen.getByLabelText('Pinned agents')
    expect(within(grid).getByRole('link', { name: 'Codey' })).toBeInTheDocument()
    expect(within(grid).getAllByRole('link')).toHaveLength(1)
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
  })

  it('moves a just-completed fixture to index 0 when bump is on', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /Stewie/ })
    expect(sectionRailIds(list, 'unassigned')[0]).toBe('support')

    fireEvent(window, new CustomEvent(GENERATION_COMPLETE_EVENT, { detail: { agentId: 'stewie' } }))

    await waitFor(() => {
      expect(sectionRailIds(list, 'unassigned')[0]).toBe('stewie')
    })
    expect(storedRailOrder()[0]).toBe('stewie')
  })

  it('#552: a sectioned agent is NOT bumped by default — Only Unassigned', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false }],
        membership: { stewie: 'sec_stuff' },
        unassignedCollapsed: false,
      }),
    )
    localStorage.setItem(BUMP_COMPLETED_KEY, '1')
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /Stewie/ })

    const before = railIds(list)
    fireEvent(window, new CustomEvent(GENERATION_COMPLETE_EVENT, { detail: { agentId: 'stewie' } }))

    // Its own position and its section-mates' positions are unchanged.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(railIds(list)).toEqual(before)
    expect(storedRailOrder()).toEqual([])
  })

  it('#552: All sections restores the old behaviour for sectioned agents', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false }],
        membership: { stewie: 'sec_stuff' },
        unassignedCollapsed: false,
      }),
    )
    localStorage.setItem(BUMP_COMPLETED_KEY, '1')
    localStorage.setItem(BUMP_SCOPE_KEY, 'all')
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /Stewie/ })

    fireEvent(window, new CustomEvent(GENERATION_COMPLETE_EVENT, { detail: { agentId: 'stewie' } }))

    await waitFor(() => {
      expect(storedRailOrder()[0]).toBe('stewie')
    })
  })

  it('#552: the scope is still subordinate to the master toggle', async () => {
    localStorage.setItem(BUMP_COMPLETED_KEY, '0')
    localStorage.setItem(BUMP_SCOPE_KEY, 'all')
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /Stewie/ })

    fireEvent(window, new CustomEvent(GENERATION_COMPLETE_EVENT, { detail: { agentId: 'stewie' } }))

    expect(sectionRailIds(list, 'unassigned')[0]).toBe('support')
    expect(storedRailOrder()).toEqual([])
  })

  it('does not bump a completed fixture when the toggle is off', async () => {
    localStorage.setItem(BUMP_COMPLETED_KEY, '0')
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /Stewie/ })
    expect(sectionRailIds(list, 'unassigned')[0]).toBe('support')

    fireEvent(window, new CustomEvent(GENERATION_COMPLETE_EVENT, { detail: { agentId: 'stewie' } }))

    expect(sectionRailIds(list, 'unassigned')[0]).toBe('support')
    expect(storedRailOrder()).toEqual([])
  })

  it('#564: a pinned agent dropped inside a section is unpinned AND assigned to it', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false }],
        membership: {}, // empty: this is exactly the gap that swallowed the drop
        unassignedCollapsed: false,
      }),
    )
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'stewie', name: 'Stewie' }]),
    )
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    // Wait for the rows before looking for sections — the rail paints its
    // loading state first.
    await within(list).findByRole('link', { name: /Codey/ })

    const tile = within(screen.getByLabelText('Pinned agents')).getByRole('link', {
      name: 'Stewie',
    })
    const section = screen
      .getAllByTestId('rail-section')
      .find((node) => node.getAttribute('data-section-id') === 'sec_stuff')!

    // Drop on the section BLOCK, not its header and not its empty hint — the
    // padding is where a real drag lands and where the container's
    // dropUnfavourite used to take over (unpin only, never assign).
    dragTo(tile, section)

    const stored = JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}')
    expect(stored.membership.stewie).toBe('sec_stuff')
    // And it really did leave the pinned grid.
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([])
    expect(
      within(screen.getAllByTestId('rail-section').find(
        (node) => node.getAttribute('data-section-id') === 'sec_stuff',
      )!).getByRole('link', { name: /Stewie/ }),
    ).toBeInTheDocument()
  })

  it('REQ-128: does not duplicate favourite agents into the list when generation finishes', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'codey', name: 'Codey' }]),
    )
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const grid = screen.getByLabelText('Pinned agents')
    expect(within(grid).getByRole('link', { name: 'Codey' })).toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()

    // Fire generation complete for the pinned favourite agent
    fireEvent(window, new CustomEvent(GENERATION_COMPLETE_EVENT, { detail: { agentId: 'codey' } }))

    // Favourites stay unchanged in the pin grid, not duplicated into the list
    expect(within(grid).getByRole('link', { name: 'Codey' })).toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    expect(storedRailOrder()).not.toContain('codey')
  })

  it('REQ-164 / REQ-109: displays + button beside Search input (not in favourites grid) and routes into the Add agent wizard', async () => {
    renderSidebar()
    const addBtn = await screen.findByRole('button', { name: 'Add agent' })
    expect(addBtn).toBeInTheDocument()
    expect(addBtn).toHaveAttribute('data-testid', 'add-bot-menu-trigger')
    expect(addBtn.closest('.os-rail-search-row')).toBeInTheDocument()

    // Favourites row/grid must not contain the add button
    const favGrid = screen.getByTestId('agent-fav-grid')
    expect(within(favGrid).queryByTestId('add-bot-menu-trigger')).toBeNull()

    // #1674: the + is a menu now, so the wizard is one row deeper — the
    // "Create new agent" action inside the Add-bot dropdown.
    fireEvent.click(addBtn)
    const menu = await screen.findByTestId('os-add-bot-menu')
    expect(within(menu).getByTestId('os-add-bot-menu-create-group')).toBeInTheDocument()
    expect(screen.queryByTestId('add-agent-wizard')).toBeNull()
    fireEvent.click(within(menu).getByTestId('os-add-bot-menu-create-bot'))

    expect(await screen.findByTestId('add-agent-wizard')).toBeInTheDocument()
    expect(screen.getByText('Add Agent')).toBeInTheDocument()
    expect(screen.getByTestId('kind-option-cli')).toBeInTheDocument()
    expect(screen.getByTestId('kind-option-api')).toBeInTheDocument()
    expect(screen.getByTestId('kind-option-remote')).toBeInTheDocument()
  })

  it('keeps a scale-out agent as one stacked row and opens a session picker', async () => {
    const running: AgentSession[] = [1, 2, 3, 4].map((n) => ({
      id: `run-${n}`,
      agentId: 'codey',
      title: `Task ${n}`,
      snippet: `work ${n}`,
      status: 'running',
      startedAt: n * 200,
      updatedAt: n * 200,
    }))
    saveAgentSessions('codey', [
      ...running,
      {
        id: 'fin-1',
        agentId: 'codey',
        title: 'Old job',
        snippet: 'finished fixture',
        status: 'finished',
        startedAt: 50,
        updatedAt: 50,
      },
    ])
    renderSidebar('/chat?blueprint=codey')

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('button', { name: /Codey, 5 sessions/i })
    const rows = list.querySelectorAll('[data-agent-id="codey"]')
    expect(rows).toHaveLength(1)
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    expect(codey).toHaveAttribute('data-scale-out', 'true')

    const faces = within(codey).getAllByTestId('os-stacked-avatar')
    expect(faces).toHaveLength(3)
    expect(within(codey).getByTestId('os-stacked-remainder')).toHaveTextContent('+1')
    const delays = faces.map((face) => face.style.animationDelay)
    expect(new Set(delays).size).toBe(3)
    for (const face of faces) {
      expect(face).toHaveClass('os-stacked-avatar--pulse')
    }

    fireEvent.click(codey)
    const dialog = await screen.findByRole('dialog', { name: 'Codey sessions' })
    const options = within(dialog).getAllByRole('option')
    expect(options).toHaveLength(5)
    expect(within(dialog).getByText('finished fixture', { exact: false })).toBeInTheDocument()

    fireEvent.change(screen.getByRole('combobox', { name: /Filter Codey sessions/i }), {
      target: { value: 'Task 2' },
    })
    expect(within(dialog).getAllByRole('option')).toHaveLength(1)
    fireEvent.click(within(dialog).getByRole('option', { name: /Task 2/i }))
    expect(screen.queryByRole('dialog', { name: 'Codey sessions' })).not.toBeInTheDocument()
    expect(screen.getByTestId('os-test-search').textContent).toContain('session=run-2')
    expect(screen.getByTestId('os-test-search').textContent).toContain('blueprint=codey')
  })

  it('shows a distinct CoS badge and nested team rows with a Team badge', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const cos = await within(list).findByRole('link', { name: /Pat/ })
    expect(cos).not.toHaveClass('os-agent-role-chief_of_staff')
    expect(cos).not.toHaveClass('os-agent-row--cos')
    expect(cos.className).not.toMatch(/os-agent-role-/)
    const cosBadge = within(cos).getByText('CoS')
    expect(cosBadge).toHaveAttribute('data-role', 'chief_of_staff')
    expect(cosBadge).toHaveClass('os-agent-role-badge')
    expect(cosBadge).toHaveClass('os-agent-role-chief_of_staff')

    const office = within(list).getByRole('link', { name: /Office/ })
    expect(office).toHaveAttribute('data-kind', 'team')
    // #525: team membership is not a role, so a team row carries no badge.
    expect(within(office).queryByText('Team')).not.toBeInTheDocument()

    const research = within(list).getByRole('link', { name: /Research/ })
    expect(research).toHaveAttribute('data-kind', 'team')
    expect(research.closest('ul')).toHaveClass('os-agent-team-nest')
  })

  it('REQ-67: role chrome is the badge only — no row fill/border', async () => {
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([]))
    renderSidebar('/chat?blueprint=codey')

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const support = await within(list).findByRole('link', { name: /Primary/ })
    const gate = within(list).getByRole('link', { name: /Gate/ })
    const skeptic = within(list).getByRole('link', { name: /Skeptic/ })
    const cos = within(list).getByRole('link', { name: /Pat/ })
    const codey = within(list).getByRole('link', { name: /Codey/ })

    for (const row of [support, gate, skeptic, cos, codey]) {
      expect(row).toHaveClass('os-agent-row')
      expect(row.className).not.toMatch(/os-agent-row--(support|gate|skeptic|cos|chief_of_staff)/)
      expect(row.className).not.toMatch(/os-agent-role-/)
      const dot = row.querySelector('.os-agent-dot')
      if (dot) expect(dot).not.toHaveAttribute('data-role')
    }

    expect(support.querySelector('.os-agent-role-badge')).toHaveAttribute('data-role', 'primary')
    expect(gate.querySelector('.os-agent-role-badge')).toHaveAttribute('data-role', 'gate')
    expect(skeptic.querySelector('.os-agent-role-badge')).toHaveAttribute('data-role', 'skeptic')
    expect(cos.querySelector('.os-agent-role-badge')).toHaveAttribute('data-role', 'chief_of_staff')
    expect(codey.querySelector('.os-agent-role-badge')).toBeNull()

    expect(codey).toHaveClass('os-agent-row--active')
    expect(support).not.toHaveClass('os-agent-row--active')
    expect(support.closest('.os-agent-row-wrap')?.className).not.toMatch(/os-agent-role-/)
  })

  it('nested team row keeps ?team= and does not clobber with ?blueprint= (REQ-28 / #345)', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const research = await within(list).findByRole('link', { name: /Research \(team\)/ })
    expect(research).toHaveAttribute('href', '/chat?team=research')
    expect(research.getAttribute('href')).not.toMatch(/blueprint=/)
    const office = within(list).getByRole('link', { name: /Office \(team\)/ })
    expect(office).toHaveAttribute('href', '/chat?team=office')
  })

  it('Plugins overlay is a search palette over the rail (#805)', async () => {
    renderSidebar()
    await screen.findByRole('navigation', { name: 'Agent list' })
    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_PLUGINS_EVENT))
    })
    const dialog = await screen.findByRole('dialog', { name: 'Plugins' })
    expect(dialog).toHaveClass('os-search-palette')
    expect(within(dialog).getByRole('combobox', { name: 'Filter tools' })).toBeInTheDocument()
    expect(await within(dialog).findByRole('switch', { name: /Web Search Off/i })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close plugins' }))
    expect(screen.queryByRole('dialog', { name: 'Plugins' })).not.toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Agent list' })).toBeInTheDocument()
  })
})

describe('AgentSidebar special roles', () => {
  const roster = [
    {
      id: 'codey',
      object: 'blueprint' as const,
      name: 'Codey',
      description: 'Code',
      abbreviation: null,
      required_mcp_servers: [],
      tags: [],
      installed: true,
      compiled: true,
      role: null,
      rail: true,
    },
    {
      id: 'skeptic',
      object: 'blueprint' as const,
      name: 'Skeptic',
      description: 'Retry stub',
      abbreviation: null,
      required_mcp_servers: [],
      tags: [],
      installed: true,
      compiled: true,
      role: 'skeptic',
      rail: true,
    },
    {
      id: 'gate',
      object: 'blueprint' as const,
      name: 'Gate',
      description: 'Approve stub',
      abbreviation: null,
      required_mcp_servers: [],
      tags: [],
      installed: true,
      compiled: true,
      role: 'gate',
      rail: true,
    },
    {
      id: 'support',
      object: 'blueprint' as const,
      name: 'Support',
      description: 'Onboarding. First team.',
      abbreviation: null,
      required_mcp_servers: [],
      tags: [],
      installed: true,
      compiled: true,
      role: 'support',
      rail: true,
    },
  ]

  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([]))
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: roster }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('lists a seat still carrying the retired `support` role first, badge intact', async () => {
    // The roster above is a catalog row that still declares `role: 'support'` —
    // an install that has not re-saved the seat since the rename (#2096). Two
    // things have to hold and they are different questions: the seat is still
    // RECOGNISED (so it is listed first rather than dropped or re-labelled as
    // something else), and its badge still READS `Support`, because
    // `roles/registry.py` keeps the retired role registered precisely so a
    // stored assignment is not silently re-labelled.
    renderSidebar('/chat?blueprint=support')
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    // Addressed by the seat's id, not its label: that is the whole claim. A label
    // matcher has to be anchored (`^Support$`) because a `herdr` member in the
    // same roster also answers to `Support`, and an unanchored one fails with
    // "found multiple" for a reason that has nothing to do with the seat.
    await waitFor(() => {
      expect(list.querySelector('[data-agent-id="support"]')).not.toBeNull()
    })
    const seat = list.querySelector('[data-agent-id="support"]')
    expect(sectionRailIds(list, 'unassigned')[0]).toBe('support')
    expect(seat).toHaveTextContent('Support')
    expect(seat?.querySelector('[data-role="support"]')).not.toBeNull()
    // The badge is role chrome only; the row carries no role paint (REQ-67).
    expect(seat?.className).not.toMatch(/os-agent-role-/)
  })
})

describe('AgentSidebar teams', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 'demo-team',
                  object: 'team_roster',
                  name: 'Demo Team',
                  description: 'Example multi-agent roster',
                  members: [
                    { id: 'codey', name: 'Codey', kind: 'agent', role: 'coder' },
                  ],
                },
              ],
            }),
          } as Response
        }
        if (url.includes('/v1/herdr-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: [] }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: blueprints }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('mixes a visually distinct team row with agent rows', async () => {
    renderSidebar()

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Demo Team \(team\)/ })
    expect(team).toHaveAttribute('href', '/chat?team=demo-team')
    expect(team.className).toMatch(/os-team-item/)
    // #525: the 'Team' role-styled pill is gone from sidepane rows.
    expect(within(team).queryByText('Team')).not.toBeInTheDocument()
    expect(within(team).queryByText('Remote')).not.toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Stewie/ })).toBeInTheDocument()
  })

  it('lists Demo Harness Kinds with Mode A names on the rail team row', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 'demo-harness-kinds',
                  object: 'team_roster',
                  name: 'Demo Harness Kinds',
                  members: [
                    { id: 'grok-cli', name: 'Grok CLI', kind: 'cli', role: 'default' },
                    { id: 'litellm-api', name: 'LiteLLM API', kind: 'api', role: 'default' },
                  ],
                },
              ],
            }),
          } as Response
        }
        if (url.includes('/v1/herdr-agents')) {
          return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: blueprints }),
        } as Response
      }),
    )
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Demo Harness Kinds \(team\)/ })
    expect(team).toHaveAttribute('href', '/chat?team=demo-harness-kinds')
    expect(within(team).queryByText('Team')).not.toBeInTheDocument()
  })

  it('shows one declared persona face plus a remainder on a team row (REQ-81, #438)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 'squad',
                  object: 'team_roster',
                  name: 'Squad',
                  blueprint_id: 'software_dev',
                  persona_count: 3,
                  personas: [
                    { name: 'Researcher' },
                    { name: 'Writer' },
                    { name: 'Reviewer' },
                  ],
                  members: [{ id: 'codey', name: 'Codey', kind: 'agent', role: 'coder' }],
                },
              ],
            }),
          } as Response
        }
        if (url.includes('/v1/herdr-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: [] }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            data: [
              ...blueprints,
              {
                id: 'software_dev',
                object: 'blueprint',
                name: 'Software-dev team',
                description: 'CoS / engineer / skeptic',
                abbreviation: null,
                required_mcp_servers: [],
                tags: [],
                installed: true,
                compiled: true,
                persona_count: 3,
                personas: [
                  { name: 'Researcher' },
                  { name: 'Writer' },
                  { name: 'Reviewer' },
                ],
              },
            ],
          }),
        } as Response
      }),
    )
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Squad \(team\)/ })
    expect(team).toHaveAttribute('data-persona-count', '3')
    expect(team).toHaveAttribute('data-roster', 'declared')
    const rosterEl = within(team).getByTestId('os-group-avatar')
    expect(rosterEl).toHaveAttribute('data-member-count', '3')
    // #1362: a declared group draws its personas as circle faces — three
    // fit the ring, so there is no remainder.
    expect(team).toHaveAttribute('data-stack-count', '3')
    expect(team).toHaveAttribute('data-remainder', '0')
    expect(rosterEl).toHaveAttribute('data-count', '3')
    expect(rosterEl).toHaveAttribute('aria-label', '3 members: Researcher, Writer, Reviewer')
    expect(within(team).getAllByTestId('os-group-avatar-face')).toHaveLength(3)
    expect(within(team).queryByTestId('os-group-avatar-remainder')).toBeNull()
  })

  it('#525: a team row renders no Team badge and no definition-pane button', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Demo Team \(team\)/ })

    expect(within(team).queryByText('Team')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Open Demo Team team settings' }),
    ).not.toBeInTheDocument()
    // Team membership is still declared on the row itself (semantics kept).
    expect(team).toHaveAttribute('data-kind', 'team')
    expect(team).toHaveAttribute('aria-label', 'Demo Team (team) — Concurrent group, 1 member')
  })

  it('selects a team like an agent via ?team=', async () => {
    renderSidebar('/chat?team=demo-team')

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Demo Team \(team\)/ })
    expect(team).toHaveAttribute('aria-current', 'page')
    expect(within(list).getByRole('link', { name: /Codey/ })).not.toHaveAttribute(
      'aria-current',
    )
  })

  it('REQ-24 #342: hides a team roster row as team:<id> and Unhide restores it', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Demo Team \(team\)/ })
    dragToHidden(team)

    await waitFor(() => {
      expect(within(list).queryByRole('link', { name: /Demo Team \(team\)/ })).not.toBeInTheDocument()
    })
    expect(storedHidden()).toEqual(['gate', 'skeptic', 'team:demo-team'])

    fireEvent.click(hiddenBotsButton(3))
    await unhideFromSearch('Demo Team', 'team:demo-team')
    await waitFor(() => {
      expect(within(list).getByRole('link', { name: /Demo Team \(team\)/ })).toBeInTheDocument()
    })
    expect(storedHidden()).toEqual(['gate', 'skeptic'])
  })
})

describe('AgentSidebar favourites grid (REQ-94)', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('seeds Primary as the first-load favourite when prefs are missing', async () => {
    localStorage.removeItem(PINNED_AGENTS_STORAGE_KEY)
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const grid = screen.getByTestId('agent-fav-grid')
    const supportTile = await within(grid).findByRole('link', { name: 'OS Bot' })
    expect(supportTile.querySelector('.os-fav-tile__badge')).toHaveAttribute('data-role', 'primary')
    expect(within(list).queryByRole('link', { name: /Primary/ })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'support', name: 'Support' },
    ])
  })

  it('keeps an empty favourites grid bare with a quiet + until a drag starts', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    const grid = screen.getByTestId('agent-fav-grid')
    expect(grid).toHaveClass('os-fav-grid--bare')
    expect(grid).toHaveAttribute('data-fav-empty', 'true')
    expect(screen.getByTestId('fav-empty-hint')).toHaveTextContent('+')
    expect(within(grid).queryByRole('link')).not.toBeInTheDocument()

    const dt = mockDataTransfer()
    fireEvent.dragStart(codey, { dataTransfer: dt })
    expect(grid).not.toHaveClass('os-fav-grid--bare')
    expect(screen.getByTestId('fav-empty-hint')).toHaveTextContent('drop')
    fireEvent.dragEnd(codey, { dataTransfer: dt })
  })

  it('drops a row onto the 2-up grid as a named large avatar and removes it from the list', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    const stewie = within(list).getByRole('link', { name: /Stewie/ })
    const grid = screen.getByTestId('agent-fav-grid')
    expect(grid).toHaveAttribute('data-fav-layout', '2-up')
    expect(screen.queryByText(/Favourites/i)).not.toBeInTheDocument()

    dragTo(codey, grid)
    const first = await within(grid).findByRole('link', { name: 'Codey' })
    expect(first.querySelector('.os-agent-avatar--lg')).toBeTruthy()
    expect(first.querySelector('.os-fav-tile__name')).toHaveTextContent('Codey')
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()

    dragTo(stewie, grid)
    const tiles = within(grid).getAllByRole('link')
    expect(tiles.map((link) => link.getAttribute('aria-label'))).toEqual(['Codey', 'Stewie'])
    expect(tiles[1].querySelector('.os-fav-tile__name')).toHaveTextContent('Stewie')
    expect(within(list).queryByRole('link', { name: /Stewie/ })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'codey', name: 'Codey' },
      { id: 'stewie', name: 'Stewie' },
    ])
  })

  it('keeps named tiles and list exclusion after remount', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([
        { id: 'codey', name: 'Codey' },
        { id: 'stewie', name: 'Stewie' },
      ]),
    )
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const grid = screen.getByTestId('agent-fav-grid')
    const tiles = await within(grid).findAllByRole('link')
    expect(tiles.map((link) => link.getAttribute('aria-label'))).toEqual(['Codey', 'Stewie'])
    expect(tiles[0].querySelector('.os-agent-avatar--lg')).toBeTruthy()
    expect(tiles[0].querySelector('.os-fav-tile__name')).toHaveTextContent('Codey')
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Stewie/ })).not.toBeInTheDocument()
  })

  it('overlays a role badge inside a favourite tile when the agent has a role', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const support = await within(list).findByRole('link', { name: /Primary/ })
    const codey = within(list).getByRole('link', { name: /Codey/ })
    const grid = screen.getByTestId('agent-fav-grid')
    dragTo(support, grid)
    dragTo(codey, grid)

    const supportTile = await within(grid).findByRole('link', { name: 'OS Bot' })
    const badge = supportTile.querySelector('.os-fav-tile__badge')
    expect(badge).toBeTruthy()
    expect(badge).toHaveClass('os-agent-role-badge')
    expect(badge).toHaveAttribute('data-role', 'primary')
    expect(badge).toHaveTextContent('Primary')
    expect(support.contains(badge)).toBe(false)

    const codeyTile = within(grid).getByRole('link', { name: 'Codey' })
    expect(codeyTile.querySelector('.os-fav-tile__badge')).toBeNull()
    expect(codeyTile.querySelector('.os-agent-role-badge')).toBeNull()
  })

  it('keeps favourite tiles ghost until hover or selected', async () => {
    renderSidebar('/chat?blueprint=codey')
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    const stewie = within(list).getByRole('link', { name: /Stewie/ })
    const grid = screen.getByTestId('agent-fav-grid')
    dragTo(codey, grid)
    dragTo(stewie, grid)

    const codeyTile = await within(grid).findByRole('link', { name: 'Codey' })
    const stewieTile = within(grid).getByRole('link', { name: 'Stewie' })
    expect(codeyTile).toHaveClass('os-fav-tile--active')
    expect(stewieTile).not.toHaveClass('os-fav-tile--active')
    expect(stewieTile.className).toMatch(/\bos-fav-tile\b/)
    expect(getComputedStyle(stewieTile).backgroundColor).toMatch(/rgba?\(0,\s*0,\s*0,\s*0\)|transparent/)
  })

  it('unfavourites when a tile is dropped onto the agents list (no duplicate)', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    const grid = screen.getByTestId('agent-fav-grid')
    dragTo(codey, grid)

    const tile = await within(grid).findByRole('link', { name: 'Codey' })
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()

    const drop = screen.getByTestId('agent-list-drop')
    dragTo(tile, drop)

    await waitFor(() => {
      expect(within(grid).queryByRole('link', { name: 'Codey' })).not.toBeInTheDocument()
    })
    expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(within(list).getAllByRole('link', { name: /Codey/ })).toHaveLength(1)
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([])
  })

  it('unfavourites when a tile is dropped onto a list row', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    const grid = screen.getByTestId('agent-fav-grid')
    dragTo(codey, grid)
    const tile = await within(grid).findByRole('link', { name: 'Codey' })
    const stewie = within(list).getByRole('link', { name: /Stewie/ })
    dragTo(tile, stewie)

    await waitFor(() => {
      expect(within(grid).queryByRole('link', { name: 'Codey' })).not.toBeInTheDocument()
    })
    expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([])
  })

  it('reorders favourite tiles within the grid and persists', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    const stewie = within(list).getByRole('link', { name: /Stewie/ })
    const grid = screen.getByTestId('agent-fav-grid')
    dragTo(codey, grid)
    dragTo(stewie, grid)

    let tiles = within(grid).getAllByRole('link')
    expect(tiles.map((link) => link.getAttribute('aria-label'))).toEqual(['Codey', 'Stewie'])

    dragTo(tiles[1], tiles[0])
    await waitFor(() => {
      expect(
        within(grid)
          .getAllByRole('link')
          .map((link) => link.getAttribute('aria-label')),
      ).toEqual(['Stewie', 'Codey'])
    })
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'stewie', name: 'Stewie' },
      { id: 'codey', name: 'Codey' },
    ])
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Stewie/ })).not.toBeInTheDocument()
  })
})

describe('AgentSidebar favourite kind hrefs (REQ-171B #608)', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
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
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 'demo',
                  object: 'team_roster',
                  name: 'Demo',
                  description: 'Example roster',
                  members: [{ id: 'codey', name: 'Codey', kind: 'agent', role: 'coder' }],
                },
              ],
            }),
          } as Response
        }
        if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 'omb',
                  title: 'OpenMousBot',
                  configured: true,
                  agents: [],
                },
              ],
            }),
          } as Response
        }
        if (url.includes('/v1/herdr-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 1,
                  object: 'herdr.agent',
                  kind: 'herdr',
                  name: 'w3:p1',
                  remote: '',
                  created_at: '2026-09-03T00:00:00Z',
                  updated_at: '2026-09-03T00:00:00Z',
                },
              ],
            }),
          } as Response
        }
        if (url.includes('/v1/cli-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              clis: [],
              native_consensus: {},
              catalog: {},
              rail: [],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: blueprints }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('pins blueprint / team / remote / herdr and uses kind-aware hrefs', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    const team = await within(list).findByRole('link', { name: /Demo \(team\)/ })
    const remote = await within(list).findByRole('link', { name: /OpenMousBot \(remote\)/ })
    const herdr = await within(list).findByRole('link', { name: /herdr/i })
    const grid = screen.getByTestId('agent-fav-grid')

    fireEvent.contextMenu(codey)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))
    fireEvent.contextMenu(team)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))
    fireEvent.contextMenu(remote)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))
    fireEvent.contextMenu(herdr)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))

    const codeyTile = await within(grid).findByRole('link', { name: 'Codey' })
    const teamTile = within(grid).getByRole('link', { name: 'Demo' })
    const remoteTile = within(grid).getByRole('link', { name: 'OpenMousBot' })
    const herdrTile = within(grid).getByRole('link', { name: 'herdr' })

    expect(codeyTile).toHaveAttribute('href', '/chat?blueprint=codey')
    expect(teamTile).toHaveAttribute('href', '/chat?team=demo')
    expect(teamTile.getAttribute('href')).not.toMatch(/blueprint=/)
    // Issue #432 fix: 1-member team falls back to the single member's face rather than blank
    expect(teamTile.querySelector('[data-agent-id="codey"]')).toBeInTheDocument()
    expect(remoteTile).toHaveAttribute('href', '/chat?remote=omb')
    expect(remoteTile.getAttribute('href')).not.toMatch(/blueprint=/)
    // #543 revision: herdr pins chat like every other kind.
    expect(herdrTile).toHaveAttribute('href', '/chat?remote=herdr&session=w3%3Ap1')

    // #1088: Alt+digit slot navigation is gone (native tab-switch collision).
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '2', altKey: true, bubbles: true, cancelable: true }),
      )
    })
    expect(screen.getByTestId('os-test-search')).not.toHaveTextContent('team=demo')
  })

  it('#542 highlights the pinned team when the pane is on that team', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([
        { id: 'team:demo', name: 'Demo' },
        { id: 'remote:omb', name: 'OpenMousBot' },
        { id: 'codey', name: 'Codey' },
      ]),
    )
    renderSidebar('/chat?team=demo')
    await screen.findByTestId('agent-fav-grid')
    await waitFor(() => expect(pinTile('team:demo')).toBeTruthy())
    expect(isPinActive('team:demo')).toBe(true)
    expect(isPinActive('remote:omb')).toBe(false)
    expect(isPinActive('codey')).toBe(false)
  })

  it('#542 highlights the pinned remote when the pane is on that remote', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([
        { id: 'team:demo', name: 'Demo' },
        { id: 'remote:omb', name: 'OpenMousBot' },
        { id: 'codey', name: 'Codey' },
      ]),
    )
    renderSidebar('/chat?remote=omb')
    await screen.findByTestId('agent-fav-grid')
    await waitFor(() => expect(pinTile('remote:omb')).toBeTruthy())
    expect(isPinActive('remote:omb')).toBe(true)
    expect(isPinActive('team:demo')).toBe(false)
  })
})

describe('AgentSidebar Django prefs (REQ-144)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('applies server favourites and hidden ids over localStorage', async () => {
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify([{ id: 'old', name: 'Old' }]))
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify(['stale']))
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
              principal: 'user:alice',
              guest: false,
              empty: false,
              favourites: [{ id: 'codey', name: 'Codey' }],
              hidden_agents: ['stewie'],
            }),
          } as Response
        }
        return mockFetch()(url)
      }),
    )

    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const grid = await screen.findByTestId('agent-fav-grid')
    await waitFor(() => {
      expect(within(grid).getByRole('link', { name: 'Codey' })).toBeInTheDocument()
    })
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Stewie/ })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([
      { id: 'codey', name: 'Codey' },
    ])
    expect(JSON.parse(localStorage.getItem(HIDDEN_AGENTS_STORAGE_KEY) || '[]')).toEqual(['stewie'])
  })
})

describe('AgentSidebar pin unpin + plugins (REQ-5c #322)', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('unpins from the context menu and clears swarm_pinned_agents', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })
    fireEvent.contextMenu(codey)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Pin$/i }))
    const grid = screen.getByLabelText('Pinned agents')
    const tile = within(grid).getByRole('link', { name: 'Codey' })
    expect(tile).toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Codey/ })).not.toBeInTheDocument()

    fireEvent.contextMenu(tile)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Unpin$/i }))
    await waitFor(() => {
      expect(within(grid).queryByRole('link', { name: 'Codey' })).not.toBeInTheDocument()
    })
    expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([])
  })

  it('opens the Plugins search popup and closes it', async () => {
    renderSidebar()
    await screen.findByRole('navigation', { name: 'Agent list' })
    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_PLUGINS_EVENT))
    })
    const dialog = await screen.findByRole('dialog', { name: 'Plugins' })
    expect(within(dialog).getByRole('combobox', { name: 'Filter tools' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close plugins' }))
    expect(screen.queryByRole('dialog', { name: 'Plugins' })).not.toBeInTheDocument()
  })
})

const SCALE_MEMBERS = [
  { id: 'cos', name: 'Pat', kind: 'agent', role: 'chief_of_staff', started_at: '2026-09-03T00:00:00Z', status: 'running' },
  { id: 'ada', name: 'Ada', kind: 'agent', started_at: '2026-09-03T00:00:01Z', status: 'finished' },
  { id: 'bea', name: 'Bea', kind: 'agent', started_at: '2026-09-03T00:00:02Z', status: 'running' },
  { id: 'cyd', name: 'Cyd', kind: 'agent', started_at: '2026-09-03T00:00:03Z', status: 'running' },
  { id: 'dee', name: 'Dee', kind: 'agent', started_at: '2026-09-03T00:00:04Z', status: 'running' },
]

const STACK_REMOTES = {
  object: 'list',
  data: [
    {
      id: 'omb',
      title: 'OMB',
      configured: true,
      agents: [
        { id: 'omb-cos', name: 'CoS', started_at: '2026-09-03T00:00:00Z', role: 'chief_of_staff' },
        { id: 'w1', name: 'Worker 1', started_at: '2026-09-03T00:00:01Z' },
        { id: 'w2', name: 'Worker 2', started_at: '2026-09-03T00:00:02Z' },
        { id: 'w3', name: 'Worker 3', started_at: '2026-09-03T00:00:03Z' },
        { id: 'w4', name: 'Worker 4', started_at: '2026-09-03T00:00:04Z' },
      ],
    },
    {
      id: 'hermes',
      title: 'Hermes',
      configured: true,
      agents: [{ id: 'hermes-1', name: 'Hermes', started_at: '2026-09-03T00:00:00Z' }],
    },
    {
      id: 'empty-box',
      title: 'Empty Box',
      configured: true,
      agents: [],
    },
    {
      id: 'rakazo',
      title: 'Rakazo',
      configured: true,
      agents: [
        { id: 'r1', name: 'Rakazo A', started_at: '2026-09-03T00:00:00Z' },
        { id: 'r2', name: 'Rakazo B', started_at: '2026-09-03T00:00:01Z' },
      ],
    },
    {
      id: 'lab-swarm',
      kind: 'open-swarm',
      title: 'Lab swarm',
      configured: true,
      agents: [
        { id: 'ns-cos', name: 'CoS', started_at: '2026-09-03T00:00:00Z' },
        { id: 'ns-w', name: 'Nested worker', started_at: '2026-09-03T00:00:01Z' },
      ],
    },
  ],
}

describe('AgentSidebar stacked avatars (REQ-68)', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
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
        if (url.includes('/v1/remotes')) {
          return {
            ok: true,
            status: 200,
            json: async () => STACK_REMOTES,
          } as Response
        }
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 'scale-out',
                  object: 'team_roster',
                  name: 'Scale Out',
                  description: 'Five workers',
                  members: SCALE_MEMBERS,
                },
              ],
            }),
          } as Response
        }
        if (url.includes('/v1/herdr-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: [] }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: blueprints }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('#1362: a 5-member group row shows three circle faces and +2', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Scale Out \(team\)/ })
    // #1362 supersedes #438: a team's rail avatar is its membership — the shared
    // circle group avatar caps at three faces and reports the rest as +N.
    expect(team).toHaveAttribute('data-stack-count', '3')
    expect(team).toHaveAttribute('data-remainder', '2')
    expect(team.querySelector('.os-avatar-stack__face')).toBeNull()
    expect(within(team).getByTestId('team-chat-face')).toBeInTheDocument()
    expect(within(team).getByTestId('os-group-avatar-remainder')).toHaveTextContent('+2')
    expect(within(team).getAllByTestId('os-group-avatar-face')).toHaveLength(3)
  })

  it('#1362: the group avatar shows the most recently active members', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Scale Out \(team\)/ })
    // Recency ordering is unchanged; the circle now paints the three newest
    // members rather than collapsing the roster to the chat target.
    const face = within(team).getByTestId('team-chat-face')
    expect(face).toHaveAttribute('data-remainder', '2')
    expect(face.querySelector('[data-agent-avatar]')).toBeInTheDocument()
    expect(
      within(team)
        .getAllByTestId('os-group-avatar-face')
        .map((el) => el.getAttribute('data-face-id')),
    ).toEqual(['dee', 'cyd', 'bea'])
  })

  it('keeps a single-agent remote as one normal avatar (no mini stack)', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const hermes = await within(list).findByRole('link', { name: /Hermes \(remote\)/ })
    expect(hermes).toHaveAttribute('data-stack-count', '1')
    expect(hermes).toHaveAttribute('data-remainder', '0')
    expect(within(hermes).queryByLabelText('Hermes members')).not.toBeInTheDocument()
    expect(within(hermes).queryByText(/^\+\d+$/)).not.toBeInTheDocument()
    expect(hermes.querySelector('[data-agent-avatar]')).toBeInTheDocument()
    expect(hermes.querySelectorAll('.os-avatar-stack__face')).toHaveLength(0)
  })

  it('labels OpenMousBot (not OMB) and stacks CoS + workers; left-click opens directly, right-click Select Agent opens picker', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const omb = await within(list).findByRole('link', { name: /OpenMousBot \(remote\)/ })
    expect(omb).toHaveTextContent('OpenMousBot')
    expect(omb).not.toHaveTextContent(/\bOMB\b/)
    // #438: one face + a +N for the remaining members (this asserted a 3-face
    // fan with no remainder before — the fan REQ-891 asked for and #438 removes).
    expect(omb).toHaveAttribute('data-stack-count', '1')
    expect(omb).toHaveAttribute('data-remainder', '4')
    expect(within(omb).getByTestId('team-remainder')).toHaveTextContent('+4')
    expect(within(list).getByRole('link', { name: /Rakazo \(remote\)/ })).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: /Lab swarm \(remote\)/ })).toBeInTheDocument()

    // REQ-130: primary click opens chat immediately with no intermediate picker
    fireEvent.click(omb)
    expect(screen.queryByRole('dialog', { name: 'OpenMousBot sessions' })).not.toBeInTheDocument()

    // REQ-130: right-click menu provides Select Agent to open the member picker
    fireEvent.contextMenu(omb)
    const selectAgent = await screen.findByRole('menuitem', { name: 'Select Agent' })
    fireEvent.click(selectAgent)

    const dialog = await screen.findByRole('dialog', { name: 'OpenMousBot sessions' })
    expect(within(dialog).getAllByRole('option')).toHaveLength(5)
    expect(dialog).toHaveTextContent('OpenMousBot')
    expect(dialog).not.toHaveTextContent(/\bOMB\b/)
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Filter sessions' }), {
      target: { value: 'Worker 1' },
    })
    expect(within(dialog).getAllByRole('option')).toHaveLength(1)
    fireEvent.click(within(dialog).getByRole('option', { name: /Worker 1/ }))
    expect(screen.queryByRole('dialog', { name: 'OpenMousBot sessions' })).not.toBeInTheDocument()
  })

  it('omits Select Agent on a one-bot remote (Hermes is implicit)', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const hermes = await within(list).findByRole('link', { name: /Hermes \(remote\)/ })
    fireEvent.contextMenu(hermes)
    const menu = await screen.findByRole('menu', { name: 'Actions for Hermes' })
    expect(within(menu).queryByRole('menuitem', { name: 'Select Agent' })).not.toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Hide from sidebar' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: /sessions/i })).not.toBeInTheDocument()
  })

  it('omits Select Agent on a remote with no listed bots', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const empty = await within(list).findByRole('link', { name: /Empty Box \(remote\)/ })
    fireEvent.contextMenu(empty)
    const menu = await screen.findByRole('menu', { name: 'Actions for Empty Box' })
    expect(within(menu).queryByRole('menuitem', { name: 'Select Agent' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: /sessions/i })).not.toBeInTheDocument()
  })

  it('shows Select Agent for a two-bot remote and lists both names', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const rakazo = await within(list).findByRole('link', { name: /Rakazo \(remote\)/ })
    fireEvent.contextMenu(rakazo)
    const selectAgent = await screen.findByRole('menuitem', { name: 'Select Agent' })
    fireEvent.click(selectAgent)
    const dialog = await screen.findByRole('dialog', { name: 'Rakazo sessions' })
    const options = within(dialog).getAllByRole('option')
    expect(options).toHaveLength(2)
    expect(dialog).toHaveTextContent('Rakazo A')
    expect(dialog).toHaveTextContent('Rakazo B')
  })

  it('opens the team picker filtered to that roster via Select Agent, and opens CoS directly on click', async () => {
    renderSidebar('/chat?team=scale-out')
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Scale Out \(team\)/ })

    // REQ-130: primary click navigates directly to CoS chat context
    fireEvent.click(team)
    expect(screen.queryByRole('dialog', { name: 'Scale Out sessions' })).not.toBeInTheDocument()
    expect(screen.getByTestId('os-test-search')).toHaveTextContent('team=scale-out&session=cos')

    // REQ-130: right-click context menu opens member picker via Select Agent
    fireEvent.contextMenu(team)
    const selectAgent = await screen.findByRole('menuitem', { name: 'Select Agent' })
    fireEvent.click(selectAgent)

    const dialog = await screen.findByRole('dialog', { name: 'Scale Out sessions' })
    expect(within(dialog).getAllByRole('option')).toHaveLength(5)
    expect(within(dialog).getByRole('option', { name: /Pat/ })).toHaveAttribute(
      'data-session-id',
      'scale-out:cos',
    )
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Filter sessions' }), {
      target: { value: 'cyd' },
    })
    expect(within(dialog).getAllByRole('option')).toHaveLength(1)
    fireEvent.click(within(dialog).getByRole('option', { name: /Cyd/ }))
    expect(screen.queryByRole('dialog', { name: 'Scale Out sessions' })).not.toBeInTheDocument()
  })
})

describe('AgentSidebar special roles', () => {
  const roster = [
    {
      id: 'codey',
      object: 'blueprint' as const,
      name: 'Codey',
      description: 'Code',
      abbreviation: null,
      required_mcp_servers: [],
      tags: [],
      installed: true,
      compiled: true,
      role: null,
      rail: true,
    },
    {
      id: 'skeptic',
      object: 'blueprint' as const,
      name: 'Skeptic',
      description: 'Retry stub',
      abbreviation: null,
      required_mcp_servers: [],
      tags: [],
      installed: true,
      compiled: true,
      role: 'skeptic',
      rail: true,
    },
    {
      id: 'gate',
      object: 'blueprint' as const,
      name: 'Gate',
      description: 'Approve stub',
      abbreviation: null,
      required_mcp_servers: [],
      tags: [],
      installed: true,
      compiled: true,
      role: 'gate',
      rail: true,
    },
    {
      id: 'support',
      object: 'blueprint' as const,
      name: 'Support',
      description: 'Onboarding. First team.',
      abbreviation: null,
      required_mcp_servers: [],
      tags: [],
      installed: true,
      compiled: true,
      role: 'support',
      rail: true,
    },
  ]

  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([]))
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = typeof input === 'string' ? input : (input as Request).url
        if (url.includes('herdr')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: [] }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: roster }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('lists Primary first with a role=primary look, not a diamond', async () => {
    renderSidebar('/chat?blueprint=support')
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await waitFor(() => {
      expect(within(list).getAllByRole('link').length).toBeGreaterThan(0)
    })
    const links = within(list).getAllByRole('link')
    expect(links[0]).toHaveTextContent('Support')
    expect(links[0]).toHaveAttribute('data-role', 'support')
    expect(links[0].querySelector('.os-agent-dot')).toBeNull()
    expect(links[0].querySelector('.os-agent-role-badge')).not.toBeNull()
    expect(within(list).getByRole('link', { name: /Gate/ })).toHaveAttribute('data-role', 'gate')
    expect(within(list).getByRole('link', { name: /Skeptic/ })).toHaveAttribute(
      'data-role',
      'skeptic',
    )
  })
})

describe('AgentSidebar REQ-129 — Hidden Agents row chrome', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('renders EyeOff affordance in hamburger at ultra-compact width (#1193)', async () => {
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify(['gate']))
    localStorage.setItem('swarm_rail_width_v1', '68')
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    const btn = await screen.findByTestId('os-hidden-bots-button')
    expect(btn).toBeInTheDocument()
    const icon = within(btn).getByTestId('os-hidden-bots-icon')
    expect(icon).toBeInTheDocument()
    expect(btn).toHaveAttribute('title', 'Hidden Agents (1)')
    expect(btn).toHaveAttribute('aria-label', expect.stringContaining('Hidden Agents 1'))
  })
})

describe('AgentSidebar REQ-116 — Resizable left rail', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('renders resizer handle on desktop and sets avatar-only state when narrow', async () => {
    renderSidebar('/chat?narrow=false')
    const resizer = await screen.findByTestId('rail-resize-handle')
    expect(resizer).toBeInTheDocument()
    expect(resizer).toHaveAttribute('role', 'separator')

    const rail = screen.getByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'false')

    // Simulate resizing with keyboard ArrowLeft to shrink past threshold
    fireEvent.keyDown(resizer, { key: 'Home' }) // jumps to MIN_RAIL_WIDTH (68px)
    expect(rail).toHaveAttribute('data-avatar-only', 'true')
    expect(rail).toHaveClass('os-agent-sidebar--avatar-only')

    // Simulate expanding back
    fireEvent.keyDown(resizer, { key: 'End' }) // jumps to MAX_RAIL_WIDTH (420px)
    expect(rail).toHaveAttribute('data-avatar-only', 'false')
    expect(rail).not.toHaveClass('os-agent-sidebar--avatar-only')
  })

  it('initializes in avatar-only mode if stored width is <= threshold', async () => {
    // Derived from the constants, not a literal: a hand-written 80 was a
    // threshold-relative probe that silently stopped probing the moment the
    // tier moved. `MIN_RAIL_WIDTH` is the interesting case — the floor is
    // inside the tier's band, so a restored or Home-keyed rail still shows the
    // tier's chrome rather than a half-expanded pane.
    localStorage.setItem('swarm_rail_width', String(MIN_RAIL_WIDTH))
    renderSidebar('/chat?narrow=false')
    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'true')
    expect(rail).toHaveClass('os-agent-sidebar--avatar-only')
  })

  it('restores a legacy width just above avatar-only at the two-column labelled minimum', async () => {
    localStorage.setItem('swarm_rail_width', String(AVATAR_ONLY_THRESHOLD + 1))
    renderSidebar('/chat?narrow=false')
    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'false')
    expect(rail).not.toHaveClass('os-agent-sidebar--avatar-only')
    expect(rail.style.width).toBe(`${TWO_COL_RAIL_WIDTH}px`)
  })

  it('defaults to the two-column labelled rail on laptop viewports', async () => {
    renderSidebar('/chat?narrow=false', undefined, 1280)
    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'false')
    expect(rail.style.width).toBe(`${TWO_COL_RAIL_WIDTH}px`)
  })

  it.each([
    ['left', 'ArrowLeft', 'ArrowRight'],
    ['right', 'ArrowRight', 'ArrowLeft'],
  ])('steps directly between the labelled and avatar-only widths in the %s dock', async (side, shrink, grow) => {
    localStorage.setItem('swarm_rail_side', side)
    renderSidebar('/chat', undefined, 1280)
    const rail = await screen.findByTestId('os-agent-rail')
    const handle = screen.getByTestId('rail-resize-handle')

    fireEvent.keyDown(handle, { key: shrink })
    expect(rail.style.width).toBe(`${ULTRACOMPACT_RAIL_WIDTH}px`)
    expect(rail).toHaveAttribute('data-avatar-only', 'true')
    expect(localStorage.getItem('swarm_rail_width')).toBe(String(ULTRACOMPACT_RAIL_WIDTH))

    fireEvent.keyDown(handle, { key: grow })
    expect(rail.style.width).toBe(`${TWO_COL_RAIL_WIDTH}px`)
    expect(rail).toHaveAttribute('data-avatar-only', 'false')
    expect(localStorage.getItem('swarm_rail_width')).toBe(String(TWO_COL_RAIL_WIDTH))
  })

  it('defaults to expanded mode on desktop viewports (> 1440px) when not configured in localStorage (#1083)', async () => {
    renderSidebar('/chat?narrow=false', undefined, 1920)
    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'false')
    expect(rail).not.toHaveClass('os-agent-sidebar--avatar-only')
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument()
  })

  it('respects stored rail width on laptop viewports if previously persisted (#1083)', async () => {
    localStorage.setItem('swarm_rail_width', '256')
    renderSidebar('/chat?narrow=false', undefined, 1280)
    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'false')
    expect(rail).not.toHaveClass('os-agent-sidebar--avatar-only')
  })
})

describe('AgentSidebar #1088 — Alt+Up / Alt+Down sequential rail navigation', () => {
  beforeEach(() => {
    localStorage.clear()
    global.fetch = mockFetch()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders no Alt+N slot badges anywhere (#1088 removes the slot model)', async () => {
    rememberEmptyFavourites()
    renderSidebar()

    await waitFor(() => {
      expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument()
    })

    expect(screen.queryByTestId('spill-hotkey')).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/(Alt\+|⌥)\d/)
  })

  it('Alt+ArrowDown navigates to the first rail target (no slot arithmetic)', async () => {
    renderSidebar()

    await waitFor(() => {
      expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument()
    })

    const down = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      window.dispatchEvent(down)
    })
    // preventDefault means the rail handled the navigation itself.
    expect(down.defaultPrevented).toBe(true)
  })

  it('Alt+ArrowDown targets the first pinned tile, not its unpinned row', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'stewie', name: 'Stewie' }]),
    )
    renderSidebar()

    await waitFor(() => {
      expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument()
    })

    // The pin lives in the favourite grid, never duplicated into the list.
    const grid = screen.getByLabelText('Pinned agents')
    const list = screen.getByRole('navigation', { name: 'Agent list' })
    expect(within(grid).getByRole('link', { name: 'Stewie' })).toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Stewie/ })).not.toBeInTheDocument()

    const down = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      window.dispatchEvent(down)
    })
    // The pinned position wins: the first target is the pin, not the row that
    // would sit in Unassigned/section order.
    expect(screen.getByTestId('os-test-search').textContent).toContain('blueprint=stewie')
  })
})

describe('AgentSidebar drag-to-delete recycle bin', () => {
  beforeEach(() => {
    localStorage.clear()
    global.fetch = mockFetch()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders normal footer buttons when not dragging', async () => {
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    await waitFor(() => {
      expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('os-rail-feedback-button')).toBeInTheDocument()
    expect(screen.queryByTestId('os-rail-fleet-link')).not.toBeInTheDocument()
    expect(screen.getByTestId('os-rail-settings-button')).toBeInTheDocument()
    expect(screen.getByTestId('os-teams-button')).toBeInTheDocument()
    expect(screen.getByTestId('os-plugins-button')).toBeInTheDocument()
    expect(screen.queryByTestId('os-recycle-bin')).not.toBeInTheDocument()
  })

  it('replaces static menu with recycle bin when dragging an agent row', async () => {
    renderSidebar()
    await waitFor(() => {
      expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument()
    })

    const codeyRow = screen.getByRole('link', { name: /codey/i })
    expect(codeyRow).toBeInTheDocument()

    const dt = {
      setData: vi.fn(),
      getData: vi.fn(),
      clearData: vi.fn(),
      effectAllowed: 'uninitialized',
      dropEffect: 'none',
      types: [],
    }

    fireEvent.dragStart(codeyRow, { dataTransfer: dt })

    // When dragging, recycle bin replaces Teams & Plugins
    const bin = screen.getByTestId('os-recycle-bin')
    expect(bin).toBeInTheDocument()
    expect(within(bin).getByText('Delete')).toBeInTheDocument()
    expect(screen.queryByTestId('os-teams-button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('os-plugins-button')).not.toBeInTheDocument()

    // Drag over bin
    fireEvent.dragOver(bin, { dataTransfer: dt })

    // Drop onto bin triggers delete confirmation
    fireEvent.drop(bin, { dataTransfer: dt })

    await waitFor(() => {
      expect(screen.getByText(/Delete Codey\?/i)).toBeInTheDocument()
    })
  })
})

describe('AgentSidebar REQ-861 conceal', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('#432 a pinned team tile lights its working face, and the sheet moves that face', async () => {
    // The old assertion here was `expect(tile).toHaveClass('os-fav-tile--working-stack')`,
    // which is not a weaker version of the one below — it is a different one
    // that cannot fail: a tile with no styles at all satisfies it. It did
    // satisfy it, while the rules hanging off that class named
    // `.os-stacked-avatar--stacked`, a class only `AvatarStack` emits and no pin
    // tile renders. So the tile was "working" and stationary. What is asserted
    // now is the effect on both sides: the member's face is marked, and the
    // stylesheet animates the face slot this tile actually renders.
    resetCliRunState()
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'team:research', name: 'Research' }]),
    )
    renderSidebar()
    const tile = await screen.findByRole('link', { name: 'Research' })
    expect(tile.classList.contains('os-fav-tile')).toBe(true)
    expect(tile.querySelector('.os-fav-tile__face')).toBeInTheDocument()
    // Idle: no working face, and nothing for the sheet to move.
    expect(tile.querySelector('[data-avatar-active="true"]')).toBeNull()
    expect(busySeatMotion(readSeatCss(), tile)).toBeUndefined()

    act(() => {
      notifyCliRunState('ada', true)
    })

    expect(tile.querySelector('[data-avatar-active="true"]')).toBeInTheDocument()
    expect(busySeatMotion(readSeatCss(), tile)).toBeDefined()

    act(() => {
      notifyCliRunState('ada', false)
    })

    expect(tile.querySelector('[data-avatar-active="true"]')).toBeNull()
    resetCliRunState()
  })

  it('REQ-891 a sidepane team row lights its working face, and the sheet moves that face', async () => {
    // Same conversion as the pinned tile above, for the sidepane row. The row
    // renders `GroupAvatar` — `.os-group-avatar__face`, not
    // `.os-stacked-avatar--stacked` — which is why the class-name assertion
    // passed over a rule that matched nothing.
    resetCliRunState()
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Research \(team\)/ })
    expect(team.classList.contains('os-agent-row--team')).toBe(true)
    expect(team.querySelector('.os-team-face')).toBeInTheDocument()
    expect(team.querySelector('[data-avatar-active="true"]')).toBeNull()
    expect(busySeatMotion(readSeatCss(), team)).toBeUndefined()

    act(() => {
      notifyCliRunState('ada', true)
    })

    // The working member's own face is marked, so N working members read as N
    // marked faces rather than one animated row.
    expect(team.querySelector('.os-group-avatar__face--working')).toBeInTheDocument()
    expect(team.querySelector('[data-avatar-active="true"]')).toBeInTheDocument()
    expect(busySeatMotion(readSeatCss(), team)).toBeDefined()

    act(() => {
      notifyCliRunState('ada', false)
    })

    expect(team.querySelector('.os-group-avatar__face--working')).toBeNull()
    expect(team.querySelector('[data-avatar-active="true"]')).toBeNull()
    resetCliRunState()
  })

  it('every busy-seat rule names a class the rail actually renders', async () => {
    // The gate that would have caught the original defect. Parsed selectors,
    // resolved against the real DOM of a busy pin tile and a busy team row —
    // so a rule that names a class from a widget these rows do not render is a
    // failure, not a comment nobody reads. Remote rows take the same
    // `.os-agent-row--working-stack .os-team-face` selector, so they add no
    // class this pair could miss.
    resetCliRunState()
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'team:research', name: 'Research' }]),
    )
    renderSidebar()
    const tile = await screen.findByRole('link', { name: 'Research' })
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Research \(team\)/ })

    act(() => {
      notifyCliRunState('ada', true)
    })

    const css = readSeatCss()
    expect(tile.classList.contains('os-fav-tile--working-stack')).toBe(true)
    expect(team.classList.contains('os-agent-row--working-stack')).toBe(true)
    expect(unrenderableBusySelectors(css, [tile, team])).toEqual([])
    // Both seats are busy, so at least one busy rule must be a live motion.
    expect(animatedBusySelectors(css).length).toBeGreaterThan(0)

    act(() => {
      notifyCliRunState('ada', false)
    })
    resetCliRunState()
  })

  it('reduced motion cancels the seat breath but leaves a static busy mark', () => {
    // `prefers-reduced-motion` asks for no motion, not for no state. A working
    // seat with no affordance at all reads as broken rather than busy, so the
    // reduced-motion block has to paint something — the same call the avatar eye
    // indicator makes in components/AgentAvatarEyes.tsx.
    const css = readSeatCss()
    const selectors = animatedBusySelectors(css)
    expect(selectors.length).toBeGreaterThan(0)
    const gate = "html:not([data-avatar-motion='always']) "
    for (const selector of selectors) {
      // The enabling rule must not wear the avatar-motion gate. That attribute
      // is the unset default, so a gate on the breath itself silences a working
      // seat for everyone who did not save `system`. The reduced-motion
      // cancellation is the rule that wears it, on this selector, not on some
      // other busy prelude that happens to mention the attribute.
      expect(selector.includes('data-avatar-motion'), selector).toBe(false)
      expect(reducedMotionStillMarksBusy(css, selector)).toBe(true)
      const cancellation = css.reducedMotion.find(
        (rule) =>
          rule.decls.animation?.trim() === 'none' &&
          rule.selector === `${gate}${selector}`,
      )
      expect(cancellation, selector).toBeTruthy()
    }
  })

  it('#542 keeps the seat row active for a blueprint scope', async () => {
    renderSidebar('/chat?blueprint=stewie')
    await waitFor(() => expect(railRow('stewie')).toBeTruthy())
    expect(isRowActive('stewie')).toBe(true)
  })

  it('#549 lists a hidden team in the hidden view so the badge and the list agree', async () => {
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify(['team:research']))
    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    const button = await screen.findByTestId('os-hidden-bots-button')
    // The badge counts it…
    await waitFor(()=>expect(button.getAttribute('aria-label')).toContain('Hidden Agents 1'))
    fireEvent.click(button)
    // …and now the list it opens shows the same thing, instead of nothing.
    const dialog = await screen.findByRole('dialog', { name: 'Search' })
    await waitFor(() => expect(within(dialog).getByText('Research')).toBeInTheDocument())
    expect(within(dialog).getByTestId('unhide-team:research')).toBeInTheDocument()
  })

  it('#1246 moves collapse to the pane top-right and expand to the collapsed top', async () => {
    renderSidebar()
    // The collapse control lives in the pane header (search row), not on the
    // divider — and the resizer owns the divider without a floating pill.
    const conceal = await screen.findByRole('button', { name: 'Collapse sidebar' })
    const searchRow = screen.getByTestId('rail-search-trigger').parentElement!
    expect(searchRow.contains(conceal)).toBe(true)
    expect(screen.queryByTestId('rail-divider-pill')).not.toBeInTheDocument()
    expect(screen.getByTestId('rail-resize-handle')).toBeInTheDocument()

    // Collapsed (0px): the expand control sits at the top of the divider, on
    // the content side, and is visible without hover.
    fireEvent.click(conceal)
    const rail = screen.getByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-collapsed', 'true')
    const expand = screen.getByRole('button', { name: 'Expand sidebar' })
    expect(expand).toBeInTheDocument()
    expect(rail.querySelector('.os-rail-collapsed-expand')?.contains(expand)).toBe(true)

    // Expanding restores the header collapse control.
    fireEvent.click(expand)
    expect(rail).not.toHaveAttribute('data-collapsed', 'true')
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument()
  })

  it('renders standard pane icons for collapse/expand (#417, #767)', async () => {
    renderSidebar()
    const conceal = await screen.findByRole('button', { name: 'Collapse sidebar' })
    expect(conceal).toHaveAttribute('title', 'Collapse sidebar')
    expect(conceal).toHaveAttribute('data-testid', 'sidebar-conceal')
    expect(conceal.querySelector('svg.lucide-panel-left-close')).toBeTruthy()
    expect(conceal.querySelector('.os-brand-mark-geometric')).toBeNull()
    expect(screen.getByTestId('os-agent-rail')).toHaveAttribute('data-avatar-only', 'false')
    expect(screen.queryByRole('button', { name: 'Expand sidebar' })).not.toBeInTheDocument()

    fireEvent.click(conceal)
    // #1246: the click fully collapses to 0px (divider-only); the search-row
    // collapse control folds away and the top-of-divider expand control shows.
    const rail = screen.getByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-collapsed', 'true')
    const expand = screen.getByRole('button', { name: 'Expand sidebar' })
    expect(expand).toHaveAttribute('data-testid', 'sidebar-expand')
    expect(expand.querySelector('svg.lucide-panel-left-open')).toBeTruthy()
  })

  // #1911 SUPERSEDES the "info-i" half of this one — the title keeps its #421
  // number because the collapsed-rail claim it also makes is unchanged. What
  // moved is the control it named: the circled-i that used to sit right of the
  // hostname is now a named Feedback row in the footer, and in the idle state it
  // does not render at all. So "the chrome is present in the expanded rail" is
  // no longer true and cannot be: there is nothing to report.
  it('#421 collapsed rail hides Calendar label and the hostname chrome', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const css = readFileSync(join(process.cwd(), 'src/index.css'), 'utf8')
    expect(css).toMatch(/os-agent-sidebar--avatar-only \.os-calendar-label/)
    // The suppression rule survives as defence in depth even though the idle
    // chrome no longer mounts there at all: the alarm states must not appear in
    // the compact rail if a future caller drops the `!isAvatarOnly` guard.
    expect(css).toMatch(/os-agent-sidebar--avatar-only \[data-testid="rail-update-chrome"\]/)

    renderSidebar()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    // Idle: no update chrome, in the expanded rail or anywhere else. The
    // hostname field is still there, because that is what #421 was protecting
    // when it asserted the two together.
    expect(screen.queryByTestId('rail-update-chrome')).not.toBeInTheDocument()
    expect(document.getElementById('os-rail-hostname')).toBeNull()
    expect(screen.getByTestId('rail-server-icon')).toHaveAttribute('aria-label', 'Remote sessions (localhost)')
    // …and the issue tracker is a footer row, which is where the affordance that
    // replaced the circled-i lives — asserted in RailFeedbackItem1911.test.tsx.
    expect(screen.getByTestId('os-rail-feedback-button')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Collapse sidebar' }))
    expect(screen.getByTestId('os-agent-rail')).toHaveAttribute('data-collapsed', 'true')
    expect(screen.getByTestId('os-rail-settings-button').querySelector('.os-settings-label')).toBeTruthy()
    expect(screen.queryByTestId('rail-update-chrome')).not.toBeInTheDocument()
    expect(document.getElementById('os-rail-hostname')).toBeNull()
  })

  it('restores the rail from the collapsed expand control (#417)', async () => {
    renderSidebar()
    fireEvent.click(await screen.findByRole('button', { name: 'Collapse sidebar' }))
    expect(screen.getByTestId('os-agent-rail')).toHaveAttribute('data-collapsed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }))
    expect(screen.getByTestId('os-agent-rail')).not.toHaveAttribute('data-collapsed', 'true')
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toBeInTheDocument()
  })

  it('conceals the mobile drawer via the close button and backdrop', async () => {
    // #555/#1246: the narrow overlay's dismiss is the dedicated close button.
    // The desktop collapse control (search-row header button) has no divider
    // to ride on the mobile drawer, so it is absent here.
    const onClose = vi.fn()
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AgentSidebar open narrow onClose={onClose} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(screen.queryByTestId('rail-resize-handle')).not.toBeInTheDocument()
    // The room header's aria-controls targets this id. A fixture aside in the
    // room test cannot see it, so the real drawer has to carry it.
    expect(screen.getByTestId('os-agent-rail')).toHaveAttribute('id', 'os-agents-sidebar')
    // [0] is the backdrop, [1] is the drawer's own close button.
    const drawerClose = screen.getAllByRole('button', { name: 'Close agents sidebar' })[1]
    fireEvent.click(drawerClose)
    expect(onClose).toHaveBeenCalledTimes(1)

    const backdrop = screen.getAllByRole('button', { name: 'Close agents sidebar' })[0]
    fireEvent.click(backdrop)
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

describe('AgentSidebar #446 awaiting-approval attention', () => {
  beforeEach(() => {
    resetAgentAttention()
    localStorage.clear()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    resetAgentAttention()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('paints the rail row snippet slot and restores it when the decision lands', async () => {
    rememberEmptyFavourites()
    renderSidebar()
    const row = await screen.findByRole('link', { name: /Codey/ })
    expect(within(row).queryByTestId('rail-needs-approval')).not.toBeInTheDocument()
    expect(within(row).getByText('Code assistant')).toBeInTheDocument()

    act(() => {
      notifyApprovalWait('codey', 'tool-1', true)
    })
    const mark = within(row).getByTestId('rail-needs-approval')
    expect(mark).toHaveTextContent(NEEDS_APPROVAL_LABEL)
    expect(mark).toHaveClass('os-rail-attention')
    expect(within(row).queryByText('Code assistant')).not.toBeInTheDocument()

    act(() => {
      notifyApprovalWait('codey', 'tool-1', false)
    })
    expect(within(row).queryByTestId('rail-needs-approval')).not.toBeInTheDocument()
    expect(within(row).getByText('Code assistant')).toBeInTheDocument()
  })

  it('overlays the pinned tile for the waiting agent', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'codey', name: 'Codey' }]),
    )
    renderSidebar()
    const tile = await screen.findByRole('link', { name: 'Codey' })
    expect(tile).toHaveClass('os-fav-tile')
    expect(within(tile).queryByTestId('pin-needs-approval')).not.toBeInTheDocument()

    act(() => {
      notifyApprovalWait('codey', 'tool-7', true)
    })
    expect(within(tile).getByTestId('pin-needs-approval')).toHaveTextContent(NEEDS_APPROVAL_LABEL)

    act(() => {
      notifyApprovalWait('codey', 'tool-7', false)
    })
    expect(within(tile).queryByTestId('pin-needs-approval')).not.toBeInTheDocument()
  })

  it('flags a pinned team while it still has other tools outstanding', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'team:research', name: 'Research' }]),
    )
    renderSidebar()
    const tile = await screen.findByRole('link', { name: 'Research' })

    act(() => {
      notifyApprovalWait('ada', 'tool-a', true)
      notifyApprovalWait('ada', 'tool-b', true)
    })
    expect(within(tile).getByTestId('pin-needs-approval')).toBeInTheDocument()

    act(() => {
      notifyApprovalWait('ada', 'tool-a', false)
    })
    expect(within(tile).getByTestId('pin-needs-approval')).toBeInTheDocument()

    act(() => {
      notifyApprovalWait('ada', 'tool-b', false)
    })
    expect(within(tile).queryByTestId('pin-needs-approval')).not.toBeInTheDocument()
  })
})



describe('#687 one delete removes at most one seat', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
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
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: [] }),
          } as Response
        }
        if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                {
                  id: 'omb',
                  title: 'OpenMousBot',
                  configured: true,
                  agents: [],
                },
              ],
            }),
          } as Response
        }
        if (url.includes('/v1/herdr-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: [] }),
          } as Response
        }
        if (url.includes('/v1/agents/designs')) {
          // #687: an explicit empty designs list — a blueprint-shaped fallback
          // here used to mint a designed-agent row per blueprint and duplicate
          // every name in the rail.
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: [] }),
          } as Response
        }
        if (url.includes('/v1/cli-agents')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              clis: [],
              native_consensus: {},
              catalog: {},
              rail: [],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            data: [
              ...blueprints,
              blueprint('omb', 'Hermes', 'Agent sharing its id with a remote'),
            ],
          }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('deleting the Hermes agent keeps the same-id remote row', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const hermesAgent = await within(list).findByRole('link', { name: /Hermes/ })
    const ombRemote = await within(list).findByRole('link', { name: /OpenMousBot \(remote\)/ })
    expect(hermesAgent).toBeInTheDocument()
    expect(ombRemote).toBeInTheDocument()

    fireEvent.contextMenu(hermesAgent)
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Delete$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(within(list).queryByRole('link', { name: /Hermes/ })).not.toBeInTheDocument()
    })
    // The showstopper: the remote shares the bare id `omb` with the deleted
    // agent. It must survive — 1 delete = at most 1 seat lost.
    expect(
      await within(list).findByRole('link', { name: /OpenMousBot \(remote\)/ }),
    ).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(DELETED_RAIL_IDS_KEY) || '[]')).toEqual(['omb'])
  })
})

describe('#783/#781/#784 — drag footer: zero shift, distinct drop zones, centered compact icons', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  async function css() {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    return readFileSync(join(process.cwd(), 'src/index.css'), 'utf8')
  }

  it('#783: the recycle bin reserves the idle footer cluster height — no drag layout jump', async () => {
    // jsdom has no layout engine, so the zero-shift contract is pinned as a
    // PAIR: the stylesheet must take the reserve from the one custom property
    // the component publishes, and the rendered bin must actually publish it.
    //
    // The old assertion was a needle — `\.os-recycle-bin\s*\{[^}]*min-height:\s*10rem`
    // — which could not catch either half of what it was protecting. It passed
    // on a rule that restated the number in the sheet, so editing the
    // component's height would have left the sheet lying and the reserve
    // silently stale; and `[^}]*` let a `min-height` belonging to an unrelated
    // declaration satisfy it. Reading the rule through the brace-matched CSS
    // helper binds the assertion to the actual `min-height` PROPERTY of
    // `.os-recycle-bin`, and the DOM half below ties the token's two ends
    // together.
    const sheet = await css()
    const binRule = declarations(rule(sheet, '.os-recycle-bin'))
    expect(binRule['min-height']).toBeDefined()
    const reserved = binRule['min-height']
    // The reserve is a var() over the shared token, not a second literal.
    expect(reserved).toMatch(/var\(\s*--os-footer-cluster-h/)
    // …with a guarded fallback: an unguarded var() resolves to nothing if the
    // token is ever dropped, and the drag would jolt the rail — the exact
    // regression the reserve exists to prevent.
    expect(reserved).toMatch(/var\(\s*--os-footer-cluster-h\s*,\s*10rem\s*\)/)

    renderSidebar()
    await waitFor(() => {
      expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument()
    })
    fireEvent.dragStart(screen.getByRole('link', { name: /codey/i }), {
      dataTransfer: { setData: vi.fn(), getData: vi.fn(), types: [] },
    })
    const bin = screen.getByTestId('os-recycle-bin')
    expect(bin).toBeInTheDocument()
    // The token the rule consumes is the one this element carries, and its
    // fallback agrees — so the sheet and the component cannot drift apart in
    // one direction without this failing.
    const published = bin.style.getPropertyValue('--os-footer-cluster-h').trim()
    expect(published).not.toBe('')
    expect(reserved).toContain(`--os-footer-cluster-h, ${published}`)
    // …and the bin replaces — never stacks with — the menu cluster it reserves
    // space for.
    expect(screen.queryByTestId('os-teams-button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('os-plugins-button')).not.toBeInTheDocument()
  })

  it('#781: the Unassigned drop zone carries a distinct, non-error affordance', async () => {
    const sheet = await css()
    expect(sheet).toMatch(/\.os-rail-section-empty--unassigned/)
    expect(sheet).not.toMatch(/\.os-rail-section-empty--unassigned[^}]*border-error/)
  })

  it('#784: compact-rail footer icons are center-aligned with the avatars', async () => {
    const sheet = await css()
    expect(sheet).toMatch(/\.os-agent-sidebar--avatar-only \[data-testid='sidebar-footer-container'\]/)
    expect(sheet).toMatch(/\.os-agent-sidebar--avatar-only \.os-rail-hostname-row/)
  })
})

describe('#765 — drag the divider to the edge: full collapse to 0px and back', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('dragging the resizer below the collapse threshold snaps the rail fully shut', async () => {
    renderSidebar('/chat', undefined, 1920)
    const rail = await screen.findByTestId('os-agent-rail')
    const handle = await screen.findByTestId('rail-resize-handle')

    fireEvent.pointerDown(handle, { clientX: 200, pointerId: 1 })
    // A pointer position in the skipped band snaps to the labelled minimum.
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 130, pointerId: 1 }))
    })
    expect(rail.style.width).toBe(`${TWO_COL_RAIL_WIDTH}px`)
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 130, pointerId: 1 }))
    })
    expect(localStorage.getItem('swarm_rail_width')).toBe(String(TWO_COL_RAIL_WIDTH))

    // A subsequent drag past the collapse threshold still closes the divider.
    fireEvent.pointerDown(handle, { clientX: 256, pointerId: 2 })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 26, pointerId: 2 }))
    })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 26, pointerId: 2 }))
    })
    expect(rail).toHaveAttribute('data-collapsed', 'true')
    expect(rail).toHaveClass('os-agent-sidebar--collapsed')
    expect(rail.style.width).toBe('0px')
    // Persisted, so a reload restores the divider-only state.
    expect(localStorage.getItem('swarm_rail_width')).toBe('0')
  })

  it('dragging open from the collapsed state snaps first to avatar width', async () => {
    localStorage.setItem('swarm_rail_width', '0')
    renderSidebar('/chat', undefined, 1920)
    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-collapsed', 'true')

    // The expand pill is the only way back and is visible without hover.
    const expand = screen.getByRole('button', { name: 'Expand sidebar' })
    fireEvent.click(expand)
    expect(rail).toHaveAttribute('data-collapsed', 'false')
    expect(rail.style.width).toBe('256px')
    expect(localStorage.getItem('swarm_rail_width')).toBe('256')
  })

  it('the collapse button now conceals fully (0px) and keyboard Home matches', async () => {
    renderSidebar()
    const rail = await screen.findByTestId('os-agent-rail')
    const handle = await screen.findByTestId('rail-resize-handle')

    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(rail).toHaveAttribute('data-collapsed', 'true')
    expect(rail.style.width).toBe('0px')

    // End re-opens from the collapsed state.
    fireEvent.keyDown(handle, { key: 'End' })
    expect(rail).not.toHaveAttribute('data-collapsed', 'true')
    expect(rail.getAttribute('data-avatar-only')).toBe('false')
  })
})

describe('#741 — the divider strip is the resize handle; the header button toggles', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('dragging the divider strip resizes the rail', async () => {
    // #1683: the detent the drag sticks to depends on whether the pinned grid
    // is rendered. With the empty pin pool from `beforeEach` there is no grid,
    // so 306 is not "one column short of the 3-col detent" — it is simply
    // where the operator let go. The pinned half of the contract is asserted
    // below; this one is the free-track half.
    renderSidebar()
    const rail = await screen.findByTestId('os-agent-rail')
    const handle = await screen.findByTestId('rail-resize-handle')

    fireEvent.pointerDown(handle, { clientX: 256, pointerId: 7 })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 306, pointerId: 7 }))
    })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 306, pointerId: 7 }))
    })
    // 256 + 50 = 306 — free-tracked: no pinned grid to protect, so no
    // quantisation (#1683). Persisted verbatim.
    expect(rail.style.width).toBe('306px')
    expect(localStorage.getItem('swarm_rail_width')).toBe('306')
  })

  it('#1683: the same drag sticks to the 3-col detent while 3 pins are rendered (#1262)', async () => {
    // The #1262 wobble guard is conditional on the pinned grid, never removed —
    // and it is now conditional on the pin COUNT too: the dragged width is inside
    // the rigid region only when the topmost column detent is at or above it. Three
    // pins earn the 3-column detent, so a width within ±14px of it sticks.
    //
    // The release point is 10px above the 3-column detent and the EXPECTATION is
    // that detent, read from `railResize.ts` rather than typed. #2005 moved the
    // 3-column detent 302 → 296, and this test used to assert the literal '302px'
    // — so it failed on a deliberate re-tune while the behaviour it names (a release
    // inside the slop sticks to the detent) was untouched. The 10px offset is what
    // makes the test about the slop rather than about a number.
    const release = THREE_COL_RAIL_WIDTH + 10
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([
        { id: 'support', name: 'Support' },
        { id: 'sales', name: 'Sales' },
        { id: 'ops', name: 'Ops' },
      ]),
    )
    renderSidebar()
    const rail = await screen.findByTestId('os-agent-rail')
    const handle = await screen.findByTestId('rail-resize-handle')

    fireEvent.pointerDown(handle, { clientX: 256, pointerId: 7 })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: release, pointerId: 7 }))
    })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: release, pointerId: 7 }))
    })
    // 256 + (296 - 256) + 10 = 306 — within ±14px of the 3-col detent (296) →
    // sticks, and the persisted width agrees with the rendered one.
    expect(rail.style.width).toBe(`${THREE_COL_RAIL_WIDTH}px`)
    expect(localStorage.getItem('swarm_rail_width')).toBe(String(THREE_COL_RAIL_WIDTH))
  })

  it('#1683: 306 free-tracks with 2 pins, because the 3-col detent is not a stop', async () => {
    // Same gesture, one pin fewer. 2 pins top out at the 2-column detent (210),
    // so 306 is above the rigid region and is where the operator let go. This is
    // the operator's rule end to end: rigidity is a function of the pin count,
    // and 306 is not a width 2 pins ever asked for.
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([
        { id: 'support', name: 'Support' },
        { id: 'sales', name: 'Sales' },
      ]),
    )
    renderSidebar()
    const rail = await screen.findByTestId('os-agent-rail')
    const handle = await screen.findByTestId('rail-resize-handle')

    fireEvent.pointerDown(handle, { clientX: 256, pointerId: 7 })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 306, pointerId: 7 }))
    })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 306, pointerId: 7 }))
    })
    expect(rail.style.width).toBe('306px')
    expect(localStorage.getItem('swarm_rail_width')).toBe('306')
  })

  it('a header collapse click collapses the rail, and the next click is not swallowed', async () => {
    renderSidebar()
    const rail = await screen.findByTestId('os-agent-rail')

    // Click collapse → collapses (0px).
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(rail).toHaveAttribute('data-collapsed', 'true')

    // Click expand → expands. (A leaked drag-guard would eat this.)
    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }))
    expect(rail).not.toHaveAttribute('data-collapsed', 'true')
    expect(rail.style.width).toBe('256px')

    // And collapse works again — the intent gate is fully reset.
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(rail).toHaveAttribute('data-collapsed', 'true')
  })
})

describe('remote rows render a seat face, never a platform brand mark', () => {
  beforeEach(() => {
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('an AnythingLLM remote with no member faces shows the blob seat, not the generic Users mark', async () => {
    // Patch the remotes fixture for this test by re-stubbing fetch: the
    // shared mockFetch serves omb; this test needs an anythingllm row.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [
                { id: 'anythingllm-1', kind: 'anythingllm', title: 'AnythingLLM Core', configured: true, agents: [] },
              ],
            }),
          } as Response
        }
        return (mockFetch() as unknown as (u: RequestInfo) => Promise<Response>)(input)
      }),
    )

    renderSidebar()
    const row = await waitFor(() => {
      const node = document.querySelector("[data-remote-id='anythingllm-1']")
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    // The seat still has its own face — a themed blob or the sphere engine —
    // because a provider's name is not a licence to wear its brand art.
    expect(
      row.querySelector('.os-blob-avatar, [data-animated-avatar]'),
    ).not.toBeNull()
    expect(row.querySelector('.os-agent-team-icon')).toBeNull()
    expect(row.querySelector('.os-remote-face')).toBeNull()
    expect(row.querySelector('[data-remote-kind]')).toBeNull()
  })
})

describe('AgentSidebar #1118 agent turns avatar animation', () => {
  beforeEach(() => {
    resetTurnRegistry()
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    resetTurnRegistry()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('retains animating avatar motion when another agent is selected/focused (#1118)', async () => {
    // Focus Stewie
    renderSidebar('/chat?blueprint=stewie')

    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })

    // Initially, Codey is idle
    expect(codey.querySelector('[data-avatar-active="true"]')).toBeNull()

    // Agent A (Codey) starts a turn in agentTurns registry
    act(() => {
      recordTurnFrame({
        kind: 'turn_started',
        turnId: 'turn-codey-1',
        agentId: 'codey',
      })
    })

    // Codey's rail avatar animates even though Stewie is focused!
    expect(codey.querySelector('[data-avatar-active="true"]')).toBeInTheDocument()

    // When turn completes, animation clears
    act(() => {
      recordTurnFrame({
        kind: 'turn_finished',
        turnId: 'turn-codey-1',
        agentId: 'codey',
      })
    })

    expect(codey.querySelector('[data-avatar-active="true"]')).toBeNull()
  })

  it('retains animating avatar motion on pinned tile when another agent is selected (#1118)', async () => {
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify(['codey']))
    renderSidebar('/chat?blueprint=stewie')

    const tile = await screen.findByRole('link', { name: 'Codey' })
    expect(tile.querySelector('[data-avatar-active="true"]')).toBeNull()

    act(() => {
      recordTurnFrame({
        kind: 'turn_started',
        turnId: 'turn-codey-2',
        agentId: 'codey',
      })
    })

    expect(tile.querySelector('[data-avatar-active="true"]')).toBeInTheDocument()

    act(() => {
      recordTurnFrame({
        kind: 'turn_finished',
        turnId: 'turn-codey-2',
        agentId: 'codey',
      })
    })

    expect(tile.querySelector('[data-avatar-active="true"]')).toBeNull()
  })

  it('#1244: working avatar survives switching seats away and back', async () => {
    // Stewie is focused; Codey owns the live turn.
    const view = renderSidebar('/chat?blueprint=stewie')
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const codey = await within(list).findByRole('link', { name: /Codey/ })

    act(() => {
      recordTurnFrame({ kind: 'turn_started', turnId: 'turn-codey-3', agentId: 'codey' })
    })
    expect(codey.querySelector('[data-avatar-active="true"]')).toBeInTheDocument()

    // Switch away (unmount), then switch back (fresh mount). The animation is
    // read from the shared turn registry, so a remount must still animate the
    // agent that owns the live turn.
    view.unmount()
    const back = renderSidebar('/chat?blueprint=stewie')
    const listBack = await screen.findByRole('navigation', { name: 'Agent list' })
    const codeyBack = await within(listBack).findByRole('link', { name: /Codey/ })
    expect(codeyBack.querySelector('[data-avatar-active="true"]')).toBeInTheDocument()

    act(() => {
      recordTurnFrame({ kind: 'turn_finished', turnId: 'turn-codey-3', agentId: 'codey' })
    })
    expect(codeyBack.querySelector('[data-avatar-active="true"]')).toBeNull()
    back.unmount()
  })
})

describe('AgentSidebar #1979 fan-out leg liveness reaches the rail', () => {
  /**
   * A five-member roster, so a lit face can only come from the registry: the
   * rail's own `status` field is not part of this fixture at all, and the ring
   * renders three of the five members. That is enough to tell "several legs
   * live" apart from "one row-level spinner".
   */
  const FANOUT_MEMBERS = [
    { id: 'cos', name: 'Pat', kind: 'api', team_id: 'fanout', role: 'chief_of_staff', source: 'blueprint:cos' },
    { id: 'ada', name: 'Ada', kind: 'api', team_id: 'fanout', role: 'default', source: 'blueprint:ada' },
    { id: 'bea', name: 'Bea', kind: 'api', team_id: 'fanout', role: 'default', source: 'blueprint:bea' },
    { id: 'cyd', name: 'Cyd', kind: 'api', team_id: 'fanout', role: 'default', source: 'blueprint:cyd' },
    { id: 'dee', name: 'Dee', kind: 'api', team_id: 'fanout', role: 'default', source: 'blueprint:dee' },
  ]
  const FANOUT_ROSTER = {
    id: 'fanout',
    object: 'team_roster' as const,
    name: 'Fan Out',
    description: 'Five workers',
    members: FANOUT_MEMBERS,
    wires: { handoff: true, as_tool: true },
  }

  beforeEach(() => {
    resetTurnRegistry()
    localStorage.clear()
    rememberEmptyFavourites()
    vi.stubGlobal('fetch', mockFetch(blueprints, [...rosters, FANOUT_ROSTER]))
  })

  afterEach(() => {
    resetTurnRegistry()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  /** The member ids whose face is marked working, in ring order. */
  function workingFaces(row: HTMLElement): (string | null)[] {
    return Array.from(row.querySelectorAll('.os-group-avatar__face--working')).map((el) =>
      el.getAttribute('data-face-id'),
    )
  }

  it('marks each running leg member, and only those, on the team row', async () => {
    // A fan-out turn registers ONE turn, not one per member: for `target="all"`
    // the server leaves `member_key` empty (`swarm/consumers.py`) and emits one
    // `turn_started` keyed on the seat. So `isSeatWorking(memberId)` was false
    // for every member for the whole batch, and a roster could be visibly
    // running in the transcript while the sidepane showed a still, idle team.
    //
    // The ring shows three of the five members (dee, cyd, bea), so this is also
    // the check that a fan-out reads as several things happening at once rather
    // than as one row-level spinner.
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Fan Out \(team\)/ })
    expect(workingFaces(team)).toEqual([])
    expect(team.querySelectorAll('[data-avatar-active="true"]')).toHaveLength(0)

    act(() => {
      recordFanOutLegTurn({ legId: 'dee', status: 'running', batchId: 'b1' })
      recordFanOutLegTurn({ legId: 'cyd', status: 'running', batchId: 'b1' })
    })

    expect(workingFaces(team)).toEqual(['dee', 'cyd'])
    expect(team.querySelectorAll('[data-avatar-active="true"]')).toHaveLength(2)
  })

  it('does not mark the whole roster, and never the team seat itself', async () => {
    // One leg running is one member, not five. Painting the whole roster is how
    // a single-active team would end up with every face spinning (#1978 tracks
    // that case separately); painting the team seat is what #1814 ruled out by
    // not offering the seat half of a lock key.
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Fan Out \(team\)/ })

    act(() => {
      recordFanOutLegTurn({ legId: 'cyd', status: 'running', batchId: 'b1' })
    })

    expect(workingFaces(team)).toEqual(['cyd'])
    expect(team.querySelectorAll('[data-avatar-active="true"]')).toHaveLength(1)
    // The answer the team seat id gets is "not running".
    expect(isAgentTurnActive('team:fanout')).toBe(false)
  })

  it('clears one member on its terminal leg and leaves its sibling lit', async () => {
    // `cancel_turn {leg_id}` cancels exactly one leg, so the registry has to as
    // well — otherwise one Stop blanks the whole roster.
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Fan Out \(team\)/ })

    act(() => {
      recordFanOutLegTurn({ legId: 'dee', status: 'running', batchId: 'b1' })
      recordFanOutLegTurn({ legId: 'cyd', status: 'running', batchId: 'b1' })
      recordFanOutLegTurn({ legId: 'cyd', status: 'cancelled', batchId: 'b1' })
    })

    expect(workingFaces(team)).toEqual(['dee'])

    act(() => {
      recordFanOutLegTurn({ legId: 'dee', status: 'done', batchId: 'b1' })
    })
    expect(workingFaces(team)).toEqual([])
    expect(team.querySelectorAll('[data-avatar-active="true"]')).toHaveLength(0)
  })

  it('leaves the roster still for a fan-out with no running leg', async () => {
    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    const team = await within(list).findByRole('link', { name: /Fan Out \(team\)/ })

    act(() => {
      recordFanOutLegTurn({ legId: 'dee', status: 'queued', batchId: 'b1' })
      recordFanOutLegTurn({ legId: 'cyd', status: 'queued', batchId: 'b1' })
      recordFanOutLegTurn({ legId: 'bea', status: 'queued', batchId: 'b1' })
    })

    expect(workingFaces(team)).toEqual([])
    expect(team.querySelectorAll('[data-avatar-active="true"]')).toHaveLength(0)
  })

  it('survives an unmount and remount, because it reads the shared registry', async () => {
    // Same contract as #1118/#1244: the rail must not need to be mounted when a
    // leg starts. The dispatcher folds the leg into the process-wide registry,
    // so a remount reads it back rather than losing the face.
    const view = renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await within(list).findByRole('link', { name: /Fan Out \(team\)/ })
    view.unmount()

    const back = renderSidebar()
    const listBack = await screen.findByRole('navigation', { name: 'Agent list' })
    const teamBack = await within(listBack).findByRole('link', { name: /Fan Out \(team\)/ })
    expect(workingFaces(teamBack)).toEqual([])

    act(() => {
      recordFanOutLegTurn({ legId: 'dee', status: 'running', batchId: 'b2' })
    })
    expect(workingFaces(teamBack)).toEqual(['dee'])
    back.unmount()
  })
})

describe('AgentSidebar read-only remote filtering', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('excludes send-disabled read-only remotes such as Orca from the chat rail', async () => {
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify([
      { id: 'remote:orca', name: 'Local Orca' },
    ]))
    const baseFetch = mockFetch()
    global.fetch = vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
      if (String(input).includes('/v1/remotes')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            configured: [
              {
                id: 'orca',
                kind: 'orca',
                title: 'Local Orca',
                configured: true,
                usable: true,
                capabilities: { health: true, list: false, send: false, sessions: false, agents: false },
              },
              {
                id: 'hermes',
                kind: 'hermes',
                title: 'Hermes',
                configured: true,
                usable: true,
                capabilities: { health: true, list: true, send: true, sessions: true, agents: true },
              },
            ],
          }),
        } as Response
      }
      return baseFetch(input, init)
    })

    renderSidebar()
    const list = await screen.findByRole('navigation', { name: 'Agent list' })
    await waitFor(() => {
      expect(within(list).getByRole('link', { name: /Hermes/i })).toBeInTheDocument()
    })
    expect(within(list).queryByRole('link', { name: /Local Orca/i })).not.toBeInTheDocument()
    expect(pinTile('remote:orca')).toBeNull()
  })
})

describe('Hermes one server rail projection',()=>{
  beforeEach(()=>{localStorage.clear();__resetRailPreviewScopeForTests()})
  afterEach(()=>{vi.restoreAllMocks()})
  function stubHermes(){
    const base=mockFetch()
    const remote=(id:string,title:string,base_url:string)=>({id,kind:'hermes',title,base_url,configured:true,usable:true,capabilities:{list:true,send:true,sessions:true}})
    const configured=[
      remote('hermes-os','Operating Swarm','http://127.0.0.1:18642/p/operatingswarm'),
      remote('hermes-worker','Worker','http://127.0.0.1:18642/p/worker'),
      remote('hermes-orchestrator','Orchestrator','http://127.0.0.1:18642/p/orchestrator'),
      remote('nemo','NemoHermes','http://127.0.0.1:8642'),
      remote('hermes','Hermes GTX','http://192.0.2.36:18642'),
    ]
    global.fetch=vi.fn().mockImplementation((input:RequestInfo,init?:RequestInit)=>
      /\/v1\/remotes|remotes_catalog/.test(String(input))
      ? Promise.resolve({ok:true,status:200,json:async()=>({object:'list',configured})})
      :base(input,init))
  }
  it('renders one server row with active sibling profile, separate Nemo/GTX, and exact profile route',async()=>{
    rememberEmptyFavourites();stubHermes()
    renderSidebar('/chat?remote=hermes-worker&session=worker-old')
    const list=await screen.findByRole('navigation',{name:'Agent list'})
    const group=await within(list).findByRole('link',{name:'Hermes (127.0.0.1:18642) (remote)'})
    expect(group).toHaveAttribute('aria-current','page')
    expect(within(list).queryByRole('link',{name:'Worker (remote)'})).not.toBeInTheDocument()
    expect(within(list).getByRole('link',{name:'NemoHermes (remote)'})).toBeInTheDocument()
    expect(within(list).getByRole('link',{name:'Hermes GTX (remote)'})).toBeInTheDocument()
    expect(group).toHaveAttribute('href',expect.stringContaining('remote=hermes-worker'))
  })
  it('projects existing sibling favourites to a single visual pin without rewriting their stored IDs',async()=>{
    const saved=[{id:'remote:hermes-os',name:'Operating Swarm'},{id:'remote:hermes-worker',name:'Worker'}]
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY,JSON.stringify(saved));stubHermes()
    renderSidebar('/chat?remote=hermes-worker')
    const pin=await screen.findByRole('link',{name:'Hermes (127.0.0.1:18642)'})
    expect(pin).toHaveAttribute('href',expect.stringContaining('remote=hermes-worker'))
    expect(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY)).toBe(JSON.stringify(saved))
    expect(screen.queryByRole('link',{name:'Worker'})).not.toBeInTheDocument()
  })
})
