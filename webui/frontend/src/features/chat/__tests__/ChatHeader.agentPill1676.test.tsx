/**
 * #1676 — the foreground agent's avatar + name ride a CENTERED floating pill in
 * the chat header, and clicking that pill opens the right-side edit-agent pane.
 *
 * Pinned contract:
 *
 * 1. Geometry. The header stays the #560 flex band and the pill floats out of
 *    flow, centered on it. #1879 changed WHERE it floats and WHO floats it: the
 *    pill is no longer a child of the band but a sibling in a layer above it,
 *    because a band that is `z-index: 30` over a `backdrop-filter` is a
 *    stacking context and no descendant of one can paint over it. The geometry
 *    here is asserted against `index.css` because jsdom computes no layout.
 * 2. Click to edit. A click on the pill surface opens the ONE existing editor
 *    (`AgentConfigSidepane`, the same pane the avatar has opened since #1258) —
 *    no second editor is introduced.
 * 3. The pill is not a greedy overlay: the rail toggle and the controls cluster
 *    keep their own place in the band, and inner controls (rename, folder,
 *    pencil) still own their clicks instead of leaking to the pill.
 * 4. The pill follows the foreground seat, and degrades to a documented inert
 *    placeholder when no seat resolves.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import fs from 'fs'
import path from 'path'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'

const css = fs.readFileSync(path.resolve(__dirname, '../../../index.css'), 'utf8')

/** Comments carry issue numbers, so the token checks below must not see them. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * The LAST top-level block for a selector. `index.css` layers history, so
 * `.os-chat-header` is declared by #560 and re-declared by #1676 — the winning
 * declaration is the one the cascade uses, and that is the one under test.
 */
function cssBlock(selector: string): string {
  const index = css.lastIndexOf(`\n${selector} {`)
  expect(index, `index.css declares ${selector}`).toBeGreaterThan(-1)
  return stripComments(css.slice(index, css.indexOf('}', index)))
}

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => <span data-testid="avatar">{agentId}</span>,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: ({ members }: { members: Array<{ id: string }> }) => (
      <span data-testid="group-avatar">{members.map((member) => member.id).join(',')}</span>
    ),
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: () => <span data-testid="panel-left-glyph" />,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => <span data-testid="theme-toggle" />,
    activeChatAgentId: 'codey',
    selectedBlueprint: 'codey',
    selectedAgentName: 'Codey',
    selectedAgent: { id: 'codey', name: 'Codey' },
    headerFaceAgentId: 'codey',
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

function stubProfileFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ profiles: [], data: [] }),
    }),
  )
}

beforeEach(() => stubProfileFetch())
afterEach(() => vi.unstubAllGlobals())

describe('#1676 — the header centers the agent as a floating pill', () => {
  it('keeps the header as a flex band and floats the pill out of flow', () => {
    const header = cssBlock('.os-chat-header')
    // #560 pin: fixed chrome height. #1676 must not reintroduce a taller grid band.
    expect(header).toMatch(/height:\s*var\(--os-top-chrome-h\)/)
    expect(header).toMatch(/display:\s*flex/)
    expect(cssBlock('.os-agent-pill')).not.toMatch(/grid-column:\s*2/)
    expect(cssBlock('.os-agent-pill')).toMatch(/position:\s*absolute/)
    expect(cssBlock('.os-agent-pill')).toMatch(/left:\s*50%/)
    // #1879: the badge is anchored ON the navbar's bottom edge, so it overlaps the
    // band rather than hanging clear below it. It was `calc(100% + 0.5rem)`, which
    // pinned its TOP just below the band — a badge that cannot overlap the navbar
    // at all, which was the whole defect.
    expect(cssBlock('.os-agent-pill')).toMatch(/top:\s*var\(--os-top-chrome-h\)/)
    // The vertical anchor is asserted as a PROPERTY, not as the literal `50%` it
    // used to be. Two reasons, and the first is the original defect: a `calc()`
    // offset pins the badge at a fixed distance and slides it off the edge the
    // moment the avatar tier, a second bottom label or a longer name grows it, so
    // the anchor must stay a fraction of the badge's OWN height. The second is
    // that at 50% exactly, half the badge hung below the edge and painted over the
    // opening message of every chat — measured at 12.59px at the role tier and
    // 10.20px with a single label. The fraction is therefore free to change, and
    // pinning it here would make this the test that stops the fix.
    //
    // What is NOT free is the clearance, so that is asserted — measured, in a real
    // browser, by `scripts/measure-chat-chrome.mjs`, which fails if the badge's
    // lower edge comes within 2px of the first transcript row.
    const pillTransform = cssBlock('.os-agent-pill').match(/transform:\s*translate\((-50%),\s*(-?[\d.]+)%\)/)
    expect(pillTransform).not.toBeNull()
    // Horizontal centring is unchanged and load-bearing.
    expect(pillTransform?.[1]).toBe('-50%')
    // A fraction of the badge's OWN height, not a calc() offset — that is the
    // original defect, because a fixed offset slides the badge off the edge the
    // moment the avatar tier, a second bottom label or a longer name grows it.
    expect(pillTransform?.[2]).toMatch(/^-?\d+(\.\d+)?$/)
    // And it must still OVERLAP the band, which is the property #1879 was about:
    // anchoring the badge's bottom on the edge would satisfy the fraction rule and
    // silently re-break it. The magnitude, not the sign — `translate(-50%, -87.5%)`
    // moves UP by 87.5% of the badge, so seven eighths of it stays over the glass. A
    // signed comparison here reads -87.5 and fails a badge behaving correctly.
    expect(Math.abs(Number(pillTransform?.[2]))).toBeGreaterThan(50)
  })

  it('anchors the pill to a layer over the band, not inside the left-flush identity', () => {
    const { container } = renderHeader()
    const header = container.querySelector('header.os-chat-header')!
    const pill = screen.getByTestId('selected-agent-header')
    // #1879: a peer of the band, not a child. Being a child meant being trapped
    // in the band's stacking context (`z-index: 30` over a `backdrop-filter`),
    // which is why no z-index could ever float this badge over the navbar.
    const layer = container.querySelector('.os-chat-header__layer')!
    expect(pill.parentElement).toBe(layer)
    expect(layer.contains(pill)).toBe(true)
    expect(header.contains(pill), 'the badge must not live inside the band').toBe(false)
    expect(pill).toHaveClass('os-agent-pill')
    expect(pill).toHaveAttribute('data-pill', 'agent')
    // The band's own children are untouched: the lead slot is still the rail
    // toggle alone, and the controls cluster is still inside the band.
    const lead = header.querySelector('.os-chat-header__identity')!
    expect(lead.querySelector('.os-agent-pill')).toBeNull()
    expect(header.querySelector('.os-chat-header__controls')).toBeTruthy()
  })

  it('styles the pill with theme tokens only, so dark and light both work', () => {
    const pill = cssBlock('.os-agent-pill')
    // AGENTS.md: no raw hex where a theme token exists.
    expect(pill).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(pill).toMatch(/var\(--color-base-100\)/)
    expect(pill).toMatch(/var\(--color-base-content\)/)
    expect(pill).toMatch(/border-radius:\s*9999px/)
    // Clamped so a long name truncates inside the pill rather than shoving the
    // controls cluster off the band.
    expect(pill).toMatch(/max-width:\s*min\(26rem/)
  })

  it('reveals folder and pencil together and never reserves the unset-folder slot at rest', () => {
    const activeCss = stripComments(css)
    expect(activeCss).not.toMatch(/\.os-agent-pill:has\(\.os-navbar-identity-subtitle--unset\)/)
    expect(activeCss).not.toMatch(/\.os-agent-pill\s+\.os-navbar-identity-subtitle--unset\s*,/)
    expect(activeCss).not.toMatch(/\.os-agent-pill\s+\.os-agent-pill__action:has\(>\s*\.os-navbar-identity-subtitle--unset\)/)
    expect(activeCss).toMatch(/transition:\s*max-width 180ms ease, margin-inline-start 180ms ease/)
  })

  it('reveals the pill pencil on pill hover, not on the lead slot hover', () => {
    // The pencil moved into the pill with the identity; a lead-scoped reveal
    // would leave it permanently invisible.
    expect(css).toMatch(/\.os-agent-pill:hover \.os-navbar-edit-btn/)
    expect(css).not.toMatch(/\.os-chat-header__identity:hover \.os-navbar-edit-btn/)
  })
})

describe('#1676 — clicking the pill opens the edit-agent pane', () => {
  it('opens the existing AgentConfigSidepane for the pill agent', () => {
    renderHeader({ selectedBlueprint: 'codey', selectedAgentName: 'Codey' })
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()

    fireEvent.click(screen.getByTestId('selected-agent-header'))

    const pane = screen.getByTestId('agent-config-sidepane')
    expect(pane).toBeInTheDocument()
    expect(screen.getByTestId('agent-config-name-heading')).toHaveTextContent('Codey')
    // The pane is the ONE config surface (#1447), mounted as a right-side sheet.
    expect(screen.getByRole('dialog', { name: 'Agent configuration' })).toBeInTheDocument()
  })

  it('opens the pane for whichever agent the pill is showing', () => {
    const { rerender } = renderHeader({ selectedBlueprint: 'agy', selectedAgentName: 'Agy' })
    fireEvent.click(screen.getByTestId('selected-agent-header'))
    expect(screen.getByTestId('agent-config-name-input')).toHaveValue('Agy')

    rerender(
      <ChatHeader
        {...(baseProps({
          selectedBlueprint: 'codey',
          selectedAgentName: 'Codey',
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    // The pane follows the foreground seat rather than stranding the old one.
    expect(screen.getByTestId('agent-config-name-input')).toHaveValue('Codey')
  })

  it('scopes generic CLI activity, library, and computer to the active provider seat', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const scoped = url.match(/\/agents\/([^/]+)\/(routines|media|sandbox-display)\/$/)
      const [, agent, resource] = scoped ?? []
      let body: unknown = { profiles: [], data: [] }
      let status = 200

      if (resource === 'routines') {
        body = { routines: [{ id: agent, name: `${agent} routine`, active: true, next_run: '2099-04-12T09:00:00Z' }] }
      } else if (resource === 'media' && agent === 'codex_agent') {
        body = { media: [{ id: 'codex-log', name: 'codex-log.txt' }] }
      } else if (resource === 'media') {
        body = { error: 'No provider media index' }
        status = 404
      }

      return { ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) } as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const openEditor = vi.fn()
    const renderSeat = (agentId: string, label: string) => (
      <QueryClientProvider client={client}>
        <ChatHeader {...baseProps({
          preferenceHost: document.body,
          showAgentActivity: true,
          agentKind: 'cli',
          selectedBlueprint: 'cli_agent',
          selectedAgent: { id: 'cli_agent' },
          activeChatAgentId: agentId,
          selectedAgentName: label,
          openAgentEditor: openEditor,
          ComputerControlStub: ({ agentDetails }: { agentDetails: { id: string } | null }) => (
            <span data-testid="computer-seat">{agentDetails?.id}</span>
          ),
        })} />
      </QueryClientProvider>
    )

    const view = render(renderSeat('codex_agent', 'Codex'))
    fireEvent.click(screen.getByTestId('header-avatar-generations'))
    let pane = within(screen.getByTestId('agent-activity-sidepane'))
    expect(await pane.findByText('codex_agent routine')).toBeVisible()
    fireEvent.click(pane.getByRole('tab', { name: 'Library' }))
    expect(await pane.findByText('codex-log.txt')).toBeVisible()
    expect(screen.queryByTestId('computer-seat')).not.toBeInTheDocument()

    view.rerender(renderSeat('claude_agent', 'Claude'))
    pane = within(screen.getByTestId('agent-activity-sidepane'))
    expect(await pane.findByText('claude_agent routine')).toBeVisible()
    expect(pane.queryByText('codex_agent routine')).toBeNull()
    expect(screen.queryByTestId('computer-seat')).not.toBeInTheDocument()

    expect(pane.queryByRole('button',{name:'Computer'})).not.toBeInTheDocument()
    fireEvent.click(pane.getByRole('tab', { name: 'Library' }))
    expect(await pane.findByText('Media list unavailable.')).toBeVisible()
    expect(pane.queryByText('codex-log.txt')).toBeNull()
    fireEvent.click(pane.getByRole('tab', { name: 'Activity' }))
    fireEvent.click(pane.getByRole('button', { name: 'Routines' }))
    expect(openEditor).toHaveBeenCalledWith({ agentId: 'claude_agent', agentName: 'Claude', section: 'routines' })

    view.rerender(renderSeat('cli_agent', 'CLI'))
    fireEvent.click(screen.getByTestId('header-avatar-generations'))
    expect(screen.getByText('Choose a CLI to see its activity.')).toBeVisible()
    expect(fetchMock.mock.calls.some(([path]) => /\/agents\/cli_agent\/(routines|media|sandbox-display)\//.test(String(path)))).toBe(false)
  })

  it('clicking the avatar still opens the same pane exactly once', () => {
    renderHeader({ selectedBlueprint: 'codey', selectedAgentName: 'Codey' })
    fireEvent.click(screen.getByTestId('header-avatar-generations'))
    // stopPropagation on the avatar keeps the pill handler from double-firing;
    // a second open would remount the sheet and drop the pane's focus.
    expect(screen.getAllByTestId('agent-config-sidepane')).toHaveLength(1)
  })

  it('keeps rename separate from agent settings', () => {
    const openAgentEditor = vi.fn()
    const openSettingsSheet = vi.fn()
    renderHeader({
      selectedBlueprint: 'codey',
      selectedAgentName: 'Codey',
      openAgentEditor,
      openSettingsSheet,
      workspaceSubtitle: '/srv/work',
      workspaceSubtitleDisplay: '/srv/work',
      workspaceSubtitleAccessible: '/srv/work',
    })

    // The name keeps its #1233 click-to-rename; the pane is not a rename field.
    fireEvent.click(screen.getByTestId('os-identity-name'))
    expect(screen.getByTestId('os-identity-name-input')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()

    expect(screen.queryByTestId('os-navbar-workspace-subtitle')).toBeNull()
    expect(openAgentEditor).not.toHaveBeenCalled()
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
  })

  it('renames a concrete CLI seat without editing the shared transport name', () => {
    const saveAgentEdit = vi.fn()
    renderHeader({
      selectedBlueprint: 'cli_agent',
      activeChatAgentId: 'cli:grok',
      selectedAgentName: 'Grok',
      saveAgentEdit,
    })
    fireEvent.click(screen.getByTestId('os-identity-name'))
    const input = screen.getByTestId('os-identity-name-input')
    expect(input).toHaveValue('Grok')
    fireEvent.change(input, { target: { value: 'Research' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(saveAgentEdit).toHaveBeenCalledExactlyOnceWith('cli:grok', { name: 'Research' })
  })

  it('routes a team seat to the team editor from the channel name', () => {
    const openTeamEditor = vi.fn()
    renderHeader({
      teamFromUrl: 'demo-team',
      selectedBlueprint: '',
      selectedAgentName: 'Demo Team',
      selectedTeam: { id: 'demo-team', name: 'Demo Team', members: [] },
      openTeamEditor,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Demo Team' }))
    expect(openTeamEditor).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: 'demo-team', teamName: 'Demo Team' }),
    )
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
  })
})

describe('#1676 — the pill follows the foreground seat', () => {
  it('re-renders name, seat stamp and avatar when the foreground agent changes', () => {
    const { rerender } = renderHeader({
      selectedBlueprint: 'codey',
      selectedAgentName: 'Codey',
      headerFaceAgentId: 'codey',
    })
    const pill = () => screen.getByTestId('selected-agent-header')
    expect(pill()).toHaveTextContent('Codey')
    expect(pill()).toHaveAttribute('data-seat', 'api:codey')
    expect(screen.getByTestId('avatar')).toHaveTextContent('codey')

    rerender(
      <ChatHeader
        {...(baseProps({
          selectedBlueprint: 'agy',
          selectedAgentName: 'Agy',
          headerFaceAgentId: 'agy',
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(pill()).toHaveTextContent('Agy')
    expect(pill()).toHaveAttribute('data-seat', 'api:agy')
    expect(screen.getByTestId('avatar')).toHaveTextContent('agy')
  })

  it('keeps the pill live for a remote seat', () => {
    renderHeader({
      remoteFromUrl: 'anythingllm',
      selectedBlueprint: 'hermes-bot',
      selectedAgentName: 'Hermes',
      selectedRemote: { id: 'anythingllm', kind: 'anythingllm', title: 'AnythingLLM' },
    })
    const pill = screen.getByTestId('selected-agent-header')
    expect(pill).toHaveAttribute('data-seat', 'remote:anythingllm')
    fireEvent.click(pill)
    expect(screen.getByTestId('agent-config-sidepane')).toBeInTheDocument()
  })
})

describe('#1676 — empty / no-seat states', () => {
  it('renders a documented placeholder pill and no dead edit control', () => {
    renderHeader({
      selectedBlueprint: '',
      selectedAgentName: '',
      headerFaceAgentId: '',
      selectedAgent: null,
    })
    const pill = screen.getByTestId('selected-agent-header')
    expect(pill).toHaveAttribute('data-empty', 'true')
    expect(pill).toHaveAttribute('data-pill-action', 'none')
    expect(pill).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('os-agent-pill-placeholder')).toHaveTextContent('No agent selected')
    // Nothing to rename and nothing to configure on an empty seat.
    expect(screen.queryByTestId('os-identity-name')).toBeNull()

    fireEvent.click(pill)
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
  })

  it('closes the pane when the seat it was editing goes away', () => {
    const { rerender } = renderHeader({ selectedBlueprint: 'codey', selectedAgentName: 'Codey' })
    fireEvent.click(screen.getByTestId('selected-agent-header'))
    expect(screen.getByTestId('agent-config-sidepane')).toBeInTheDocument()

    rerender(
      <ChatHeader
        {...(baseProps({
          selectedBlueprint: '',
          selectedAgentName: '',
          headerFaceAgentId: '',
          selectedAgent: null,
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
    expect(screen.getByTestId('os-agent-pill-placeholder')).toBeInTheDocument()
  })

  it('recovers the live pill when a seat resolves again', () => {
    const { rerender } = renderHeader({
      selectedBlueprint: '',
      selectedAgentName: '',
      headerFaceAgentId: '',
      selectedAgent: null,
    })
    expect(screen.getByTestId('selected-agent-header')).toHaveAttribute('data-empty', 'true')

    rerender(
      <ChatHeader
        {...(baseProps({
          selectedBlueprint: 'codey',
          selectedAgentName: 'Codey',
        }) as React.ComponentProps<typeof ChatHeader>)}
      />,
    )
    const pill = screen.getByTestId('selected-agent-header')
    expect(pill).toHaveAttribute('data-empty', 'false')
    expect(pill).toHaveAttribute('data-pill-action', 'open-agent-config')
    fireEvent.click(pill)
    expect(screen.getByTestId('agent-config-sidepane')).toBeInTheDocument()
  })
})

it('mounts computer control only for the verified API capability, not a CLI or remote',()=>{
  const props={preferenceHost:document.body,selectedBlueprint:'api_agent',selectedAgent:{id:'api_agent'},activeChatAgentId:'api_agent',
    ComputerControlStub:()=> <button type="button">Open computer</button>}
  const {rerender}=render(<ChatHeader {...baseProps({...props,isApiAgent:true,computerControlSupported:true})}/>)
  expect(screen.getByRole('button',{name:'Open computer'})).toBeVisible()
  rerender(<ChatHeader {...baseProps({...props,isApiAgent:false,isCliAgent:true,computerControlSupported:false})}/>)
  expect(screen.queryByRole('button',{name:'Open computer'})).not.toBeInTheDocument()
  rerender(<ChatHeader {...baseProps({...props,isApiAgent:false,remoteFromUrl:'remote-one',computerControlSupported:false})}/>)
  expect(screen.queryByRole('button',{name:'Open computer'})).not.toBeInTheDocument()
})
